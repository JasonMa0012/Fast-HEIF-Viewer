#define NOMINMAX
#include <windows.h>
#include <wincodec.h>
#include <wrl/client.h>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <filesystem>
#include <fstream>
#include <stdexcept>

#include "../../api.h"
#include "../heif.hpp"

namespace {
#define CHECK(expr) do { if (!(expr)) throw std::runtime_error(#expr); } while (0)
using Version = uint32_t (*)();
using Probe = int32_t (*)(const wchar_t*, FhvInfo*);
using Preview = int32_t (*)(const wchar_t*, const FhvRequest*, FhvImage*, FhvDecoder);
Probe probe;
Preview preview;
std::atomic<int> memoryCalls, pathCalls, strictCalls, linearTiles, directTiles;

void resetCounters() {
    memoryCalls = pathCalls = strictCalls = linearTiles = directTiles = 0;
}

bool hasMapper() {
#if defined(__IWICImagingFactory3_INTERFACE_DEFINED__) && defined(__IWICBitmapToneMapper_INTERFACE_DEFINED__)
    struct Apartment {
        HRESULT status = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        ~Apartment() { if (SUCCEEDED(status)) CoUninitialize(); }
    } com;
    Microsoft::WRL::ComPtr<IWICImagingFactory3> factory;
    Microsoft::WRL::ComPtr<IWICBitmapToneMapper> mapper;
    return SUCCEEDED(CoCreateInstance(CLSID_WICImagingFactory2, nullptr, CLSCTX_INPROC_SERVER,
                                      IID_PPV_ARGS(&factory))) &&
           SUCCEEDED(factory->CreateBitmapToneMapper(&mapper));
#else
    return false;
#endif
}

struct Image : FhvImage {
    Image() : FhvImage{} {}
    Image(const Image&) = delete;
    ~Image() { CoTaskMemFree(pixels); }
};

template<bool decline = false>
int32_t decode(const wchar_t* path, const uint8_t* bytes, uint32_t size,
               const FhvRequest* request, FhvImage* out) {
    if (bytes) ++memoryCalls;
    if (path) ++pathCalls;
    if (request->tile == 2) {
        ++strictCalls;
        if (decline) return E_NOTIMPL;
    } else if (request->tile == 1) {
        if (request->hdr) {
            ++linearTiles;
            if (decline) return WINCODEC_ERR_UNSUPPORTEDPIXELFORMAT;
        } else ++directTiles;
    }
    return fhv_decode(path, bytes, size, request, out);
}

void rejectMalformed(const wchar_t* path) {
    std::ifstream input(std::filesystem::path(path), std::ios::binary);
    const auto size = std::filesystem::file_size(std::filesystem::path(path));
    std::vector<uint8_t> header(4096);
    CHECK(input.read(reinterpret_cast<char*>(header.data()), header.size()));
    const auto rejected = [](canon::Bytes prefix, uint64_t length) {
        try { canon::Document doc(prefix, length); return false; }
        catch (const canon::Unsupported&) { return true; }
    };
    CHECK(!rejected(header, size));
    CHECK(rejected(header, size - 1));
    for (size_t n = 0; n < 256; ++n) CHECK(rejected(canon::Bytes(header).first(n), size));
    auto edit = [&](std::string_view where, size_t offset, uint8_t value) {
        auto bad = header;
        const auto i = std::search(bad.begin(), bad.end(), where.begin(), where.end());
        CHECK(i != bad.end() && size_t(bad.end() - i) > offset);
        i[offset] = value;
        CHECK(rejected(bad, size));
    };
    edit("CanonHEIF", 0, 'O');  // Other vendor
    edit("iloc", 8, 0xff);      // Invalid field length
    edit("ipma", 12, 0xff);    // Undefined item
    edit("irot", 4, 0x7f);     // Reserved bits
    edit("pitm", 8, 0xff);     // Unknown primary
    edit("idat", 6, 0xff);     // Grid extent/count mismatch
}

void verifyRegion(const wchar_t* path, const Image& original, const FhvRequest& req, int expectedCalls) {
    Image crop;
    resetCounters();
    CHECK(preview(path, &req, &crop, decode<>) == 0);
    CHECK(crop.width == req.width && crop.height == req.height && crop.hdr == 1);
    CHECK(!pathCalls && memoryCalls == expectedCalls && linearTiles == expectedCalls);
    for (uint32_t y = 0; y < req.height; ++y)
        CHECK(std::memcmp(crop.pixels + y * req.width * 8,
                          original.pixels + ((req.y + y) * original.width + req.x) * 8, req.width * 8) == 0);
}

// Compare area averages rather than individual pixels: the embedded thumbnail
// is encoded separately, and the scaled primary has a different resolution.
std::vector<double> cells(const FhvImage& image) {
    constexpr unsigned nx = 30, ny = 20;
    std::vector<double> values(nx * ny * 3);
    for (unsigned gy = 0; gy < ny; ++gy) {
        for (unsigned gx = 0; gx < nx; ++gx) {
            const auto left = gx * image.width / nx, top = gy * image.height / ny;
            const auto right = (gx + 1) * image.width / nx, bottom = (gy + 1) * image.height / ny;
            const unsigned base = (gy * nx + gx) * 3;
            for (unsigned y = top; y < bottom; ++y) {
                for (unsigned x = left; x < right; ++x) {
                    const auto* p = image.pixels + (y * image.width + x) * 4;
                    for (unsigned c = 0; c < 3; ++c) values[base + c] += p[c];
                }
            }
            for (unsigned c = 0; c < 3; ++c) values[base + c] /= (right - left) * (bottom - top);
        }
    }
    return values;
}

void verifySdr(const FhvImage& result, const std::vector<double>& embedded) {
    CHECK(result.pixels && !result.hdr);
    for (size_t i = 3; i < result.width * result.height * 4; i += 4)
        CHECK(result.pixels[i] == 255);
    if (embedded.empty()) return;
    const auto primary = cells(result);
    CHECK(primary.size() == embedded.size());
    double difference = 0;
    for (size_t i = 0; i < primary.size(); ++i) difference += std::abs(primary[i] - embedded[i]);
    difference /= primary.size();
    std::printf("SDR grid mean channel error %.2f / 255\n", difference);
    CHECK(difference < 5.0);
}

void testPhoto(const wchar_t* path, bool portrait, bool mapper, bool portable) {
    using namespace std::chrono;
    FhvInfo info{};
    CHECK(probe(path, &info) == 0);
    CHECK(info.width == (portrait ? 5464 : 8192) && info.height == (portrait ? 8192 : 5464));
    CHECK(info.pq && info.xmp_length && info.exif_length);
    CHECK(info.xmp_length < 65536);
    std::ifstream image(std::filesystem::path(path), std::ios::binary);
    std::string packet(info.xmp_length, 0);
    image.seekg(info.xmp_offset);
    CHECK(image.read(packet.data(), packet.size()));
    CHECK(packet.find("xmp:Rating") != std::string::npos);
    rejectMalformed(path);
    if (portable) {
        std::printf("PASS %ux%u Canon grid probe, PQ, EXIF, XMP and malformed headers (no HEVC decoder)\n",
                    info.width, info.height);
        return;
    }
    std::vector<double> embedded;
    for (uint32_t hdr : {0u, 1u}) {
        for (uint32_t edge : {320u, 800u, 1620u, 2048u, 2181u, 4096u, 5120u, 0u}) {
            if (hdr && (edge > 2048 || !edge)) continue;
            FhvRequest req{edge,hdr};
            resetCounters();
            Image result;
            const auto start = steady_clock::now();
            CHECK(preview(path, &req, &result, decode<>) == 0);
            const double ms = duration<double, std::milli>(steady_clock::now() - start).count();
            std::printf("%s %s %u x %u memory=%d path=%d linear=%d direct=%d %.1f ms\n",
                        portrait ? "portrait" : "landscape", hdr ? "HDR" : "SDR",
                        result.width, result.height, memoryCalls.load(), pathCalls.load(),
                        linearTiles.load(), directTiles.load(), ms);
            CHECK(result.pixels && result.hdr == hdr);
            const auto longSide = portrait ? result.height : result.width;
            if (edge) CHECK(longSide <= edge && longSide + 1 >= edge);
            else CHECK(result.width == info.width && result.height == info.height);
            if (edge && edge <= 1620) CHECK(memoryCalls == 1 && !pathCalls && !linearTiles && !directTiles);
            if (edge == 320) CHECK((portrait ? result.width : result.height) == 214);
            if (edge == 1620) CHECK((portrait ? result.width : result.height) == 1080);
            if (!hdr) {
                verifySdr(result, embedded);
                if (edge == 1620) embedded = cells(result);
                if (!edge || edge > 1620) {
                    const bool half = edge && edge <= 4096;
                    CHECK(pathCalls == int(half) && strictCalls == int(half));
                    CHECK(memoryCalls == (mapper && half ? 0 : 24));
                    CHECK(linearTiles == (mapper && !half ? 24 : 0));
                    CHECK(directTiles == (mapper ? 0 : 24));
                    if (mapper && (edge == 2048 || !edge)) {
                        resetCounters();
                        Image fallback;
                        CHECK(!preview(path, &req, &fallback, decode<true>));
                        CHECK(pathCalls == int(half) && strictCalls == int(half));
                        CHECK(linearTiles == int(!half) && directTiles == 24);
                        CHECK(fallback.width == result.width && fallback.height == result.height);
                        verifySdr(fallback, embedded);
                    }
                }
            } else if (edge == 1620) {
                const auto* half = reinterpret_cast<const uint16_t*>(result.pixels);
                uint16_t peak = 0;
                for (size_t i = 0; i < result.width * result.height * 4; i += 4) {
                    for (size_t c = i; c < i + 3; ++c)
                        if (half[c] < 0x7c00) peak = std::max(peak, half[c]);
                }
                std::printf("FP16 peak 0x%x (1.0 = 0x3c00)\n", peak);
                CHECK(peak > 0);
            }
        }
    }
    Image original;
    const FhvRequest full{0,1};
    CHECK(!fhv_decode(path, nullptr, 0, &full, &original));
    CHECK(original.hdr && original.width == info.width && original.height == info.height);
    verifyRegion(path, original, {0,1,5,3,48,120}, 1);
    verifyRegion(path, original, {0,1,info.width-100,info.height-250,100,250}, 1);
    verifyRegion(path, original, {0,1,portrait ? 914u : 1998u,portrait ? 1998u : 914u,101,101}, 4);
    FhvRequest invalid{0,1,UINT32_MAX,0,2,2};
    Image failed;
    CHECK(preview(path, &invalid, &failed, decode<>) && !failed.pixels);
    resetCounters();
    Image assembled;
    CHECK(!preview(path, &full, &assembled, decode<>));
    CHECK(assembled.hdr == 1 && assembled.width == original.width && assembled.height == original.height);
    CHECK(memoryCalls == 24 && linearTiles == 24 && pathCalls == 0);
    CHECK(!std::memcmp(original.pixels, assembled.pixels, original.width * original.height * 8));
    std::puts("All 24 tiles match WIC FP16 output, including single-tile and four-tile crops.");
}
} // namespace

int wmain(int argc, wchar_t** argv) {
    try {
        CHECK(argc == 4 || (argc == 5 && !std::wcscmp(argv[4], L"-portable")));
        HMODULE mod = LoadLibraryW(argv[1]);
        CHECK(mod);
        const auto version = reinterpret_cast<Version>(GetProcAddress(mod, "fhv_version"));
        probe = reinterpret_cast<Probe>(GetProcAddress(mod, "fhv_probe"));
        preview = reinterpret_cast<Preview>(GetProcAddress(mod, "fhv_preview"));
        CHECK(version && version() == FHV_ABI_VERSION && probe && preview);
        FhvInfo out{};
        CHECK(probe(argv[1], &out) && !out.width);
        const bool portable = argc == 5;
        const bool mapper = !portable && hasMapper();
        if (!portable) std::puts(mapper ? "WIC tone mapper available." : "Legacy WIC tile fallback.");
        testPhoto(argv[2], false, mapper, portable);
        testPhoto(argv[3], true, mapper, portable);
        FreeLibrary(mod);
        return 0;
    } catch (const std::exception& ex) {
        std::fprintf(stderr, "Canon test failed: %s\n", ex.what());
        return 1;
    }
}
