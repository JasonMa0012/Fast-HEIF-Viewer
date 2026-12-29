#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <wincodec.h>
#include <wrl/client.h>
#include "../../api.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <future>
#include <map>
#include <stdexcept>
#include <vector>

using Microsoft::WRL::ComPtr;
#define CHECK(expr) do { if (!(expr)) throw std::runtime_error("Check failed: " #expr); } while(false)

extern "C" int32_t fhv_shell_preview(const wchar_t*, uint32_t, FhvImage*, uint32_t*);
extern "C" int32_t fhv_metadata_fields(const wchar_t*, void*,
    void (*)(void*, const wchar_t*, size_t, const wchar_t*, size_t));

struct Image : FhvImage {
    Image() : FhvImage{} {}
    Image(const Image&) = delete;
    ~Image() { CoTaskMemFree(pixels); }
    const BYTE* at(UINT x, UINT y) const { return pixels+4*(x + y*width); }
};

// An asymmetric 3:2 photo, with different colors at each corner.
std::vector<uint8_t> jpeg() {
    ComPtr<IWICImagingFactory> factory;
    CHECK(SUCCEEDED(CoCreateInstance(CLSID_WICImagingFactory2, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&factory))));
    ComPtr<IStream> stream;
    CHECK(SUCCEEDED(CreateStreamOnHGlobal(nullptr, TRUE, &stream)));
    ComPtr<IWICBitmapEncoder> encoder;
    CHECK(SUCCEEDED(factory->CreateEncoder(GUID_ContainerFormatJpeg, nullptr, &encoder)));
    CHECK(SUCCEEDED(encoder->Initialize(stream.Get(), WICBitmapEncoderNoCache)));
    ComPtr<IWICBitmapFrameEncode> frame;
    CHECK(SUCCEEDED(encoder->CreateNewFrame(&frame, nullptr)));
    CHECK(SUCCEEDED(frame->Initialize(nullptr)));
    CHECK(SUCCEEDED(frame->SetSize(96, 64)));
    auto format = GUID_WICPixelFormat24bppBGR;
    CHECK(SUCCEEDED(frame->SetPixelFormat(&format)) && format == GUID_WICPixelFormat24bppBGR);
    BYTE raw[64][96][3]{};
    for (int y = 0; y < 64; ++y) for (int x = 0; x < 96; ++x) {
        raw[y][x][0] = BYTE(2 * x);
        raw[y][x][1] = BYTE(3 * y);
        raw[y][x][2] = BYTE(255 - x - y);
    }
    CHECK(SUCCEEDED(frame->WritePixels(64, 96*3, sizeof raw, &raw[0][0][0])));
    CHECK(SUCCEEDED(frame->Commit()));
    CHECK(SUCCEEDED(encoder->Commit()));
    STATSTG stats{};
    CHECK(SUCCEEDED(stream->Stat(&stats, STATFLAG_NONAME)));
    std::vector<BYTE> bytes(stats.cbSize.LowPart);
    CHECK(SUCCEEDED(stream->Seek({}, STREAM_SEEK_SET, nullptr)));
    ULONG count{};
    CHECK(SUCCEEDED(stream->Read(bytes.data(), ULONG(bytes.size()), &count)) && count == bytes.size());
    CHECK(bytes.size() > 2 && bytes[0] == 255 && bytes[1] == 216);
    return bytes;
}

std::vector<BYTE> withOrientation(std::vector<BYTE> bytes, BYTE orientation) {
    const BYTE app1[] = {
        0xff, 0xe1, 0, 34, 'E','x','i','f',0,0, 'I','I',42,0,8,0,0,0,
        1,0, 0x12,1, 3,0, 1,0,0,0, orientation,0,0,0, 0,0,0,0
    };
    bytes.insert(bytes.begin()+2, std::begin(app1), std::end(app1));
    return bytes;
}

void generic() {
    const auto input = jpeg();
    Image reference;
    FhvRequest req{};
    req.hdr = 1;
    CHECK(!fhv_decode(nullptr, input.data(), UINT(input.size()), &req, &reference));
    CHECK(reference.width == 96 && reference.height == 64 && !reference.hdr);
    CHECK(reference.at(0,0)[2] > 240 && reference.at(0,0)[3] == 255);
    const std::array<const BYTE*,4> corners = {
        reference.at(0,0), reference.at(95,0), reference.at(0,63), reference.at(95,63)
    };
    // In displayed TL, TR, BL, BR order. Detect both mirrored and rotated errors.
    const unsigned expected[8][4] = {
        {0,1,2,3}, {1,0,3,2}, {3,2,1,0}, {2,3,0,1},
        {0,2,1,3}, {2,0,3,1}, {3,1,2,0}, {1,3,0,2}
    };
    for (int o = 1; o <= 8; ++o) {
        auto bytes = withOrientation(input, BYTE(o));
        Image upright;
        CHECK(!fhv_decode(nullptr, bytes.data(), UINT(bytes.size()), &req, &upright));
        CHECK(upright.width == (o <= 4 ? 96u : 64u) && upright.height == (o <= 4 ? 64u : 96u));
        for (int i=0; i<4; ++i) {
            auto actual = upright.at((i%2)*(upright.width-1), (i/2)*(upright.height-1));
            CHECK(std::memcmp(actual, corners[expected[o-1][i]], 4) == 0);
        }
        Image region;
        FhvRequest crop{0,0,9,12,19,17};
        CHECK(!fhv_decode(nullptr, bytes.data(), UINT(bytes.size()), &crop, &region));
        CHECK(region.width == 19 && region.height == 17);
        for (UINT y = 0; y < region.height; ++y)
            CHECK(!std::memcmp(region.at(0,y), upright.at(9,y+12), 4*19));
        crop.x = UINT_MAX;
        Image invalid;
        CHECK(fhv_decode(nullptr, bytes.data(), UINT(bytes.size()), &crop, &invalid) == E_INVALIDARG);
        CHECK(!invalid.pixels);
    }

    FhvRequest scaled{41,0,0,0,0,0};
    Image reduced;
    CHECK(!fhv_decode(nullptr, input.data(), UINT(input.size()), &scaled, &reduced));
    CHECK(reduced.width == 41 && reduced.height == 27 && !reduced.hdr);
    Image invalid;
    CHECK(fhv_decode(nullptr, nullptr, 0, &req, &invalid) && !invalid.pixels);
    const BYTE corrupt[32]{};
    CHECK(fhv_decode(nullptr, corrupt, UINT(sizeof corrupt), &req, &invalid) && !invalid.pixels);
    CHECK(fhv_decode(nullptr, input.data(), UINT(input.size()), nullptr, &invalid) == E_POINTER);
    CHECK(fhv_hdr(GetDesktopWindow()) <= 1);
    std::puts("PASS synthetic JPEG: SDR, 8 EXIF orientations, ROI, scale, invalid input");
}

void canonSample(const wchar_t* path, bool portrait) {
    FhvInfo info{};
    CHECK(fhv_info(path, &info) == 0);
    CHECK(info.width == (portrait ? 5464u : 8192u));
    CHECK(info.height == (portrait ? 8192u : 5464u));
    CHECK(std::strstr(info.camera, "Canon") && info.lens[0] && info.exposure[0] && info.aperture[0]);
    CHECK(info.iso[0] && info.focal[0] && info.date[4] == '-');
    using Fields = std::map<std::wstring, std::wstring>;
    Fields fields;
    CHECK(!fhv_metadata_fields(path, &fields,
        [](void* context, const wchar_t* key, size_t n, const wchar_t* value, size_t m) {
            static_cast<Fields*>(context)->emplace(std::wstring(key, n), std::wstring(value, m));
        }));
    CHECK(fields.at(L"/ifd/{ushort=272}").find(L"Canon") != std::wstring::npos);
    CHECK(fields.at(L"/ifd/{ushort=34665}/{ushort=34855}") == std::to_wstring(std::stoi(info.iso)));
    CHECK(std::stod(fields.at(L"/ifd/{ushort=34665}/{ushort=33437}")) > 0);
    const bool pattern = !std::strcmp(info.camera, "Canon layout test");
    const auto checkSdr = [pattern, portrait](const Image& image) {
        if (!pattern) return;
        const auto a = image.at(image.width / 4, image.height / 4)[1];
        const auto b = image.at(image.width * 3 / 4, image.height * 3 / 4)[1];
        // Coded left half is dark. A 90-degree counterclockwise rotation
        // must put the bright right half on top.
        CHECK(portrait ? a > b + 80 : b > a + 80);
    };
    std::ifstream file(std::filesystem::path(path), std::ios::binary);
    auto encoded = std::vector<BYTE>(std::istreambuf_iterator<char>(file), std::istreambuf_iterator<char>{});
    for (UINT hdr : {0u,1u}) {
        FhvRequest req{320,hdr,0,0,0,0};
        Image direct, memory;
        CHECK(!fhv_decode(path, nullptr, 0, &req, &direct));
        CHECK(direct.width == (portrait ? 214u : 320u) && direct.height == (portrait ? 320u : 214u));
        CHECK(direct.hdr == hdr);
        CHECK(!fhv_decode(nullptr, encoded.data(), UINT(encoded.size()), &req, &memory));
        CHECK(memory.width == direct.width && memory.height == direct.height && memory.hdr == hdr);
        const UINT count = memory.width * memory.height;
        CHECK(!std::memcmp(direct.pixels, memory.pixels, count*(hdr ? 8u : 4u)));
        if (hdr) {
            const auto* data = reinterpret_cast<const uint16_t*>(memory.pixels);
            bool highlights = false;
            for (UINT n = 0; n < count; ++n) if (data[4*n+1] > 0x4000 && data[4*n+1] < 0x7c00) highlights = true;
            CHECK(highlights);
            req.edge = 800;
            Image mid;
            CHECK(!fhv_decode(path, nullptr, 0, &req, &mid));
            CHECK(mid.hdr && std::max(mid.width,mid.height) <= 800 && std::max(mid.width,mid.height) >= 798);
        } else {
            double sum = 0;
            for (UINT n=0; n<count; ++n) {
                CHECK(memory.pixels[4*n+3] == 255);
                sum += memory.pixels[4*n+1];
            }
            CHECK(sum > 0 && sum < count * 255.0);
            checkSdr(memory);
        }
        FhvRequest crop{0,hdr,100,120,501,411};
        Image region;
        CHECK(!fhv_decode(path, nullptr, 0, &crop, &region));
        CHECK(region.width == crop.width && region.height == crop.height && region.hdr == hdr);
    }
#if defined(__IWICImagingFactory3_INTERFACE_DEFINED__) && defined(__IWICBitmapToneMapper_INTERFACE_DEFINED__)
    ComPtr<IWICImagingFactory> factory;
    ComPtr<IWICImagingFactory3> advanced;
    CHECK(SUCCEEDED(CoCreateInstance(CLSID_WICImagingFactory2, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&factory))));
    if (SUCCEEDED(factory.As(&advanced))) {
        FhvRequest reduced{800,0,0,0,0,0};
        Image image;
        CHECK(!fhv_decode(path, nullptr, 0, &reduced, &image) && !image.hdr);
        CHECK(std::max(image.width,image.height) <= 800 && std::max(image.width,image.height) >= 798);
        double green = 0;
        for (unsigned i=0; i<image.width*image.height; ++i) green += image.pixels[4*i+1];
        green /= (image.width*image.height);
        checkSdr(image);
        if (portrait && pattern) {
            // The native HEIF decoder can produce a false horizontal exposure
            // boundary of -18 levels across this photo when resizing to 800.
            // Check the intentionally uniform part, away from the bright/dark edge.
            for (UINT y = image.height/4-1; y <= image.height/4+1; ++y) {
                std::vector<int> delta;
                for (UINT x = 0; x < image.width; ++x)
                    delta.push_back(int(image.at(x,y)[1]) - image.at(x,y-1)[1]);
                std::sort(delta.begin(), delta.end());
                CHECK(std::abs(delta[delta.size()/2]) <= 3);
            }
        }
        std::printf("PASS WIC tone map, reduced SDR mean G %.2f\n", green);
    }
#endif
    std::printf("PASS HIF %ux%u %s, %s, %s, ISO %s, %s, %s, %s\n", info.width, info.height,
        info.camera, info.lens, info.exposure, info.iso, info.aperture, info.focal, info.date);
}

void shellSample(const wchar_t* path) {
    Image image;
    UINT icon{};
    CHECK(fhv_shell_preview(path, 320, &image, &icon) == 0);
    CHECK(!image.hdr && image.width && image.height && image.pixels);
    UINT visible = 0;
    for (UINT n = 0; n < image.width * image.height; ++n)
        visible += image.pixels[4*n+3] != 0;
    CHECK(visible);
    std::printf("PASS Explorer %s %ux%u (%u visible pixels)\n",
                icon ? "icon" : "thumbnail", image.width, image.height, visible);
}

void rawSample(const wchar_t* path) {
    FhvInfo info{};
    CHECK(fhv_info(path, &info) == 0);
    CHECK(info.width && info.height);
    FhvRequest req{320,0,0,0,0,0};
    Image image;
    CHECK(!fhv_decode(path, nullptr, 0, &req, &image));
    CHECK(std::max(image.width, image.height) <= 320 && image.width && image.height);
    CHECK(!image.hdr && image.pixels);
    std::printf("PASS RAW %ux%u, WIC %ux%u, %s, %s, %s, ISO %s, %s, %s, %s\n",
        info.width, info.height, image.width, image.height, info.camera, info.lens, info.exposure,
        info.iso, info.aperture, info.focal, info.date);
}

int wmain(int argc, wchar_t** argv) {
    const HRESULT init = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    try {
        CHECK(SUCCEEDED(init));
        generic();
        std::vector<std::future<void>> tests;
        for (int i=1; i+1<argc; i+=2) {
            if (!std::wcscmp(argv[i], L"-raw"))
                tests.push_back(std::async(std::launch::async, rawSample, argv[i+1]));
            else if (std::wcscmp(argv[i], L"-shell"))
                tests.push_back(std::async(std::launch::async, canonSample, argv[i+1], !std::wcscmp(argv[i], L"-portrait")));
        }
        for (auto& task:tests) task.get();
        // Shell handlers may require STA activation. Run on this apartment
        // after the concurrent WIC checks, never while it is waiting on them.
        for (int i=1; i+1<argc; i+=2)
            if (!std::wcscmp(argv[i], L"-raw") || !std::wcscmp(argv[i], L"-shell"))
                shellSample(argv[i+1]);
        const auto active = fhv_hdr(GetDesktopWindow()), white = fhv_white(GetDesktopWindow());
        CHECK(active ? white > 0 : white == 203);
        std::printf("Active monitor HDR flag: %u, reference white: %u nits\n", active, white);
    } catch (const std::exception& ex) {
        std::fprintf(stderr, "%s\n", ex.what());
        if (SUCCEEDED(init)) CoUninitialize();
        return 1;
    }
    CoUninitialize();
    return 0;
}
