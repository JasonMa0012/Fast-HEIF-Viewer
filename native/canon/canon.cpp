#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <objbase.h>
#include <atomic>
#include <memory>
#include <mutex>
#include <numeric>
#include <thread>
#include <wincodec.h>
#include <wrl/client.h>
#include "../api.h"
#include "heif.hpp"
#include "decode.hpp"
#include "input.hpp"
#include "render.hpp"

#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "windowscodecs.lib")
namespace canon {
namespace {
struct CloseFile {
    void operator()(HANDLE h) const noexcept { if (h != INVALID_HANDLE_VALUE) CloseHandle(h); }
};
class Source {
    std::unique_ptr<void, CloseFile> handle;
    mutable std::mutex filePosition;
    void read(uint8_t* target, uint64_t offset, DWORD bytes) const {
        const std::scoped_lock lock(filePosition);
        LARGE_INTEGER pos{};
        pos.QuadPart = offset;
        DWORD actual{};
        require(SetFilePointerEx(handle.get(), pos, nullptr, FILE_BEGIN) &&
                ReadFile(handle.get(), target, bytes, &actual, nullptr) && actual == bytes);
    }
public:
    uint64_t size = 0;
    std::vector<uint8_t> prefix;
    Source(const wchar_t* path, size_t readAhead) :
        handle(CreateFileW(path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                           nullptr, OPEN_EXISTING, FILE_FLAG_RANDOM_ACCESS, nullptr)) {
        LARGE_INTEGER end{};
        require(handle.get() != INVALID_HANDLE_VALUE && GetFileSizeEx(handle.get(), &end) && end.QuadPart > 0);
        size = end.QuadPart;
        prefix.resize(std::min(size, readAhead));
        read(prefix.data(), 0, static_cast<DWORD>(prefix.size()));
    }
    Document parse() {
        for (;;) {
            try { return Document(prefix, size); }
            catch (const MoreHeader& extra) {
                const auto old = prefix.size();
                const auto next = std::min(size, std::max(old * 2, extra.needed));
                require(next > old && next <= 1024 * 1024);
                prefix.resize(next);
                read(prefix.data() + old, old, static_cast<DWORD>(next - old));
            }
        }
    }
    void collect(uint8_t* target, Range r) const {
        if (r.offset < prefix.size()) {
            const auto used = std::min(r.length, prefix.size() - r.offset);
            std::memcpy(target, prefix.data() + r.offset, used);
            target += used;
            r.offset += used;
            r.length -= used;
        }
        if (r.length) read(target, r.offset, static_cast<DWORD>(r.length));
    }
};

struct Writer {
    std::vector<uint8_t> data;
    void byte(uint32_t n) { data.push_back(static_cast<uint8_t>(n)); }
    void word(uint32_t n) { byte(n >> 8); byte(n); }
    void dword(uint32_t n) { word(n >> 16); word(n); }
    void set(size_t pos, size_t n) {
        for (int i = 3; i >= 0; --i, n >>= 8) data[pos + i] = static_cast<uint8_t>(n);
    }
    template<typename Fn> void box(uint32_t kind, Fn body) {
        const auto pos = data.size();
        dword(0);
        dword(kind);
        body();
        set(pos, data.size() - pos);
    }
};

// Build a self-contained HEIF in memory. Only the requested item's compressed
// payload is read, and its color and transform properties stay attached to it.
std::vector<uint8_t> package(const Source& src, const Item& item) {
    require(!item.internal && item.props.size() <= 64 && uint64_t(item.w) * item.h <= 32'000'000);
    Writer w;
    w.data.reserve(1024 + item.length);
    w.box(tag("ftyp"), [&] {
        w.dword(tag("heix")); w.dword(0); w.dword(tag("mif1")); w.dword(tag("heix"));
    });
    size_t offset = 0;
    w.box(tag("meta"), [&] {
        w.dword(0);
        w.box(tag("hdlr"), [&] {
            w.dword(0); w.dword(0); w.dword(tag("pict"));
            w.dword(0); w.dword(0); w.dword(0); w.byte(0);
        });
        w.box(tag("pitm"), [&] { w.dword(0); w.word(1); });
        w.box(tag("iinf"), [&] {
            w.dword(0); w.word(1);
            w.box(tag("infe"), [&] {
                w.dword(0x02000000); w.word(1); w.word(0); w.dword(tag("hvc1")); w.byte(0);
            });
        });
        w.box(tag("iprp"), [&] {
            w.box(tag("ipco"), [&] {
                bool hasCodec = false;
                for (const auto& p : item.props) {
                    hasCodec |= p.kind == tag("hvcC");
                    w.box(p.kind, [&] { w.data.insert(w.data.end(), p.data.begin(), p.data.end()); });
                }
                require(hasCodec);
            });
            w.box(tag("ipma"), [&] {
                w.dword(0); w.dword(1); w.word(1); w.byte(static_cast<uint32_t>(item.props.size()));
                uint32_t i = 0;
                for (const auto& p : item.props) {
                    const bool essential = p.kind == tag("hvcC") || p.kind == tag("irot");
                    w.byte(++i | (essential ? 0x80 : 0));
                }
            });
        });
        w.box(tag("iloc"), [&] {
            w.dword(0); w.word(0x4400); w.word(1); w.word(1); w.word(0); w.word(1);
            offset = w.data.size();
            w.dword(0); w.dword(static_cast<uint32_t>(item.length));
        });
    });
    w.box(tag("mdat"), [&] {
        w.set(offset, w.data.size());
        for (const auto& range : item.parts) {
            const auto pos = w.data.size();
            w.data.resize(pos + range.length);
            src.collect(w.data.data() + pos, range);
        }
    });
    return std::move(w.data);
}

struct OwnedFrame : FhvImage {
    OwnedFrame() : FhvImage{} {}
    OwnedFrame(const OwnedFrame&) = delete;
    ~OwnedFrame() { CoTaskMemFree(pixels); }
    void release(FhvImage* target) {
        *target = *this;
        pixels = nullptr;
    }
    void decode(const Source& file, const Item& it, FhvDecoder decodeFrame, uint32_t edge, uint32_t wantHdr, bool tile = false) {
        const auto bytes = package(file, it);
        const FhvRequest req{edge, wantHdr, 0, 0, 0, 0, tile ? 1u : 0u};
        require(!decodeFrame(nullptr, bytes.data(), static_cast<uint32_t>(bytes.size()), &req, this));
        require(pixels && width && height && this->hdr <= 1 && width <= it.width() && height <= it.height());
    }
};

// HEIF irot rotates counter-clockwise. Tiles are stored in coded orientation,
// even when the top-level grid is portrait. A partial last row is clipped first.
struct Rect { uint32_t left, top, right, bottom; };
Rect orient(const Item& image, Rect r) {
    switch (image.rotation) {
    case 1: return {r.top, image.w - r.right, r.bottom, image.w - r.left};
    case 2: return {image.w - r.right, image.h - r.bottom, image.w - r.left, image.h - r.top};
    case 3: return {image.h - r.bottom, r.left, image.h - r.top, r.right};
    default: return r;
    }
}
template<typename T>
void composite(const Item& image, const FhvImage& tile, FhvImage& target,
               Rect src, Rect region, Rect overlap) {
    const T* pixels = reinterpret_cast<const T*>(tile.pixels);
    const auto length = overlap.right - overlap.left;
    for (uint32_t y = overlap.top; y < overlap.bottom; ++y) {
        T* dest = reinterpret_cast<T*>(target.pixels) + (y - region.top) * target.width + overlap.left - region.left;
        const auto x = overlap.left;
        switch (image.rotation) {
        case 1: {
            auto i = (x - src.top) * tile.width + image.w - 1 - y - src.left;
            for (uint32_t k = 0; k < length; ++k) dest[k] = pixels[i + k * tile.width];
            break;
        }
        case 2: {
            auto i = (image.h - 1 - y - src.top) * tile.width + image.w - 1 - x - src.left;
            for (uint32_t k = 0; k < length; ++k) dest[k] = pixels[i - k];
            break;
        }
        case 3: {
            auto i = (image.h - 1 - x - src.top) * tile.width + y - src.left;
            for (uint32_t k = 0; k < length; ++k) dest[k] = pixels[i - k * tile.width];
            break;
        }
        default:
            std::memcpy(dest, pixels + (y - src.top) * tile.width + (x - src.left), length * sizeof(T));
        }
    }
}
// Use one exact rational reduction for all the tiles, then remove any slight
// oversampling from the complete image so neighboring tiles share a pixel grid.
struct Grid {
    Item image;
    uint32_t tileW, tileH, edge = 0;
    Grid(const Document& doc, uint32_t target) :
        image(doc.main()), tileW(doc.tileW), tileH(doc.tileH) {
        if (!target) return;
        const auto d = std::gcd(tileW, tileH);
        const auto n = (target * d + image.edge() - 1) / image.edge();
        const auto reduce = [=](uint32_t v) { return (v * n + d / 2) / d; };
        tileW = reduce(tileW);
        tileH = reduce(tileH);
        edge = std::max(tileW, tileH);
        image.w = reduce(image.w);
        image.h = reduce(image.h);
    }
};

struct Apartment {
    HRESULT status = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    ~Apartment() { if (SUCCEEDED(status)) CoUninitialize(); }
};
void fitSdr(const Item& image, uint32_t edge, OwnedFrame& out) {
    using Microsoft::WRL::ComPtr;
    const auto fit = [&](uint32_t v) { return std::max(1u, (v * edge + image.edge()/2) / image.edge()); };
    const auto width = fit(image.width()), height = fit(image.height());
    if (width == out.width && height == out.height) return;
    require(!out.hdr);
    Apartment com;
    ComPtr<IWICImagingFactory> factory;
    require(SUCCEEDED(CoCreateInstance(CLSID_WICImagingFactory2, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&factory))));
    ComPtr<IWICBitmap> bitmap;
    require(SUCCEEDED(factory->CreateBitmapFromMemory(out.width, out.height, GUID_WICPixelFormat32bppBGRA,
        out.width * 4, out.width * out.height * 4, out.pixels, &bitmap)));
    ComPtr<IWICBitmapScaler> scaler;
    require(SUCCEEDED(factory->CreateBitmapScaler(&scaler)));
    require(SUCCEEDED(scaler->Initialize(bitmap.Get(), width, height, WICBitmapInterpolationModeFant)));
    require(width <= out.width && height <= out.height);
    const auto size = width * height * 4;
    std::unique_ptr<uint8_t, decltype(&CoTaskMemFree)> scaled(
        static_cast<uint8_t*>(CoTaskMemAlloc(size)), &CoTaskMemFree);
    require(scaled && SUCCEEDED(scaler->CopyPixels(nullptr, width * 4, size, scaled.get())));
    CoTaskMemFree(out.pixels);
    out.pixels = scaled.release();
    out.width = width;
    out.height = height;
}

// A second pass reads only the chosen image items, never a re-encoded RGB preview.
struct Conversion {
    const Source& file;
    const assist::Curve& curve;
    bool full, optimized;
    assist::Stop stop;
    assist::Plan plan;
    assist::Decoder decoder;
    bool keepRgb10=false;

    void read(const Item& item, OwnedFrame& frame, bool thumbnail=false) {
        require(!stop() && !item.internal);
        const assist::Format format(item,full);
        std::vector<uint8_t> data(item.length);
        size_t offset=0;
        for (const auto& part:item.parts) {
            file.collect(data.data()+offset,part);
            offset+=part.length;
        }
        const auto samples=decoder.read(format.annexB(data),item.w,item.h,format.chroma,thumbnail);
        require(!stop());
        const unsigned count=item.w*item.h;
        frame.width=item.w;
        frame.height=item.h;
        frame.pixels=static_cast<uint8_t*>(CoTaskMemAlloc(count*4));
        require(frame.pixels!=nullptr);
        auto rgb=reinterpret_cast<uint32_t*>(frame.pixels);
        constexpr unsigned batch=2*1024*1024;
        for (unsigned i=0;i<count;i+=batch) {
            require(!stop());
            const auto n=std::min(count-i,batch);
            if (plan.device && !assist::gpu(curve,optimized,full,samples.data()+i,rgb+i,n)) plan={};
            if (!plan.device)
                require(assist::cpu(curve,optimized,full,samples.data()+i,rgb+i,n,plan.lanes,stop));
            if (!keepRgb10) for (unsigned j=i;j<i+n;++j) rgb[j]=assist::bgra(rgb[j]);
        }
    }
};

void crop(const Source& file, const Document& doc, const FhvRequest& req, OwnedFrame& out,
          FhvDecoder fn, uint32_t fitEdge = 0, Conversion* assistPass=nullptr) {
    const Grid grid(doc, fitEdge);
    const auto& image = grid.image;
    const auto whole = !req.width && !req.height;
    const auto w = whole ? image.width() : req.width, h = whole ? image.height() : req.height;
    require(w && h && w <= image.width() && h <= image.height() && req.x <= image.width() - w &&
            req.y <= image.height() - h && uint64_t(w) * h <= 64'000'000);
    const Rect region{req.x, req.y, req.x + w, req.y + h};
    struct Job { uint32_t index; Rect src, overlap; };
    std::vector<Job> jobs;
    for (uint32_t i = 0; i < doc.rows * doc.columns; ++i) {
        const auto x = (i % doc.columns) * grid.tileW, y = (i / doc.columns) * grid.tileH;
        const Rect src{x, y, std::min(x + grid.tileW, image.w), std::min(y + grid.tileH, image.h)};
        const auto rect = orient(image, src);
        const Rect overlap{std::max(region.left, rect.left), std::max(region.top, rect.top),
                           std::min(region.right, rect.right), std::min(region.bottom, rect.bottom)};
        if (overlap.left >= overlap.right || overlap.top >= overlap.bottom) continue;
        jobs.push_back({i, src, overlap});
    }
    // Decode once before fanning out: the WIC backend can choose a non-HDR
    // format. Remaining calls write to disjoint rectangles in that same format.
    const auto execute = [&](const Job& job) {
        OwnedFrame tile;
        if (assistPass) assistPass->read(doc.tile(job.index),tile);
        else tile.decode(file, doc.tile(job.index), fn, grid.edge, out.pixels ? out.hdr : req.hdr, true);
        require(tile.width == grid.tileW && tile.height == grid.tileH);
        if (!out.pixels) {
            out.width = w;
            out.height = h;
            out.hdr = tile.hdr;
            out.pixels = static_cast<uint8_t*>(CoTaskMemAlloc(size_t(w) * h * (out.hdr ? 8 : 4)));
            require(out.pixels != nullptr);
        }
        require(tile.hdr == out.hdr);
        if (out.hdr) composite<uint64_t>(image, tile, out, job.src, region, job.overlap);
        else composite<uint32_t>(image, tile, out, job.src, region, job.overlap);
    };
    require(!jobs.empty());
    Apartment com;
    execute(jobs[0]);
    if (jobs.size() < 3 || assistPass) {
        // The color pass itself fans out over rows, or dispatches to the GPU.
        for (size_t i=1;i<jobs.size();++i) execute(jobs[i]);
    } else {
        std::atomic<size_t> next{1};
        std::atomic<bool> failed{false};
        const auto worker = [&] {
            try {
                while (!failed.load()) {
                    const auto i = next.fetch_add(1);
                    if (i >= jobs.size()) break;
                    execute(jobs[i]);
                }
            } catch (...) { failed.store(true); }
        };
        // The application also decodes other photographs concurrently.
        // Limit the plugin to one helper, and join it before releasing the DLL.
        std::jthread helper([&] { Apartment threadCom; worker(); });
        worker();
        helper.join();
        require(!failed.load());
    }
    require(out.pixels != nullptr);
    if (fitEdge && !out.hdr) fitSdr(doc.main(), fitEdge, out);
}

// Above half resolution the WIC HEIF decoder can take the slow, full-grid
// path. Decode linear tiles in parallel, then use one tone curve for the whole
// assembled frame. This also avoids treating a local tile as a separate scene.
#if defined(__IWICImagingFactory3_INTERFACE_DEFINED__) && defined(__IWICBitmapToneMapper_INTERFACE_DEFINED__)
bool mapGrid(const Source& file, const Document& doc, const FhvRequest& request,
             FhvImage* out, FhvDecoder decoder, uint32_t fitEdge) {
    using Microsoft::WRL::ComPtr;
    Apartment com;
    ComPtr<IWICImagingFactory3> factory;
    ComPtr<IWICBitmapToneMapper> mapper;
    if (FAILED(CoCreateInstance(CLSID_WICImagingFactory2, nullptr, CLSCTX_INPROC_SERVER,
                                IID_PPV_ARGS(&factory))) ||
        FAILED(factory->CreateBitmapToneMapper(&mapper))) return false;
    auto hdr = request;
    hdr.hdr = 1;
    OwnedFrame linear;
    crop(file, doc, hdr, linear, decoder, fitEdge);
    if (!linear.hdr) return false;
    const uint32_t w = linear.width, h = linear.height;
    ComPtr<IWICBitmap> bitmap;
    if (FAILED(factory->CreateBitmapFromMemory(w, h, GUID_WICPixelFormat64bppRGBAHalf,
            w * 8, w * h * 8, linear.pixels, &bitmap))) return false;
    CoTaskMemFree(linear.pixels);
    linear.pixels = nullptr;
    if (FAILED(mapper->InitializeForSdrTarget(bitmap.Get(), GUID_WICPixelFormat32bppBGR,
                                               WICBitmapToneMappingMode_Default))) return false;
    OwnedFrame sdr;
    sdr.width = w;
    sdr.height = h;
    sdr.pixels = static_cast<uint8_t*>(CoTaskMemAlloc(w * h * 4));
    if (!sdr.pixels || FAILED(mapper->CopyPixels(nullptr, w * 4, w * h * 4, sdr.pixels))) return false;
    mapper.Reset();
    bitmap.Reset();
    for (uint32_t i = 3; i < w * h * 4; i += 4) sdr.pixels[i] = 255;
    if (fitEdge) fitSdr(doc.main(), fitEdge, sdr);
    sdr.release(out);
    return true;
}
#endif

void highResolutionSdr(const wchar_t* path, const Source& file, const Document& doc,
                       const FhvRequest& req, FhvImage* out, FhvDecoder decodeFrame) {
    const auto edge = req.edge < doc.main().edge() ? req.edge : 0;
    if (edge && edge <= doc.main().edge() / 2) {
        auto strict = req;
        strict.tile = 2;
        OwnedFrame mapped;
        if (decodeFrame(path, nullptr, 0, &strict, &mapped) == 0 && mapped.pixels && !mapped.hdr &&
            mapped.width && mapped.height && std::max(mapped.width, mapped.height) <= edge) {
            mapped.release(out);
            return;
        }
    }
#if defined(__IWICImagingFactory3_INTERFACE_DEFINED__) && defined(__IWICBitmapToneMapper_INTERFACE_DEFINED__)
    else if (doc.pq()) {
        try {
            if (mapGrid(file, doc, req, out, decodeFrame, edge)) return;
        } catch (const Unsupported&) {
            // The runtime may expose the mapper without a working FP16 decode.
        } catch (const std::bad_alloc&) {
            // The direct SDR tile path uses less temporary memory.
        }
    }
#endif
    OwnedFrame fallback;
    crop(file, doc, req, fallback, decodeFrame, edge);
    fallback.release(out);
}
} // namespace
} // namespace canon

extern "C" __declspec(dllexport) void fhv_canon_release_v1() {
    canon::assist::releaseGpu();
}

static int32_t renderCanon(const wchar_t* path,
        const FhvRequest* req, const FhvCanonOptions* options, FhvCancelled poll,
        const void* context, FhvImage* out, FhvCanonResult* info, bool exporting) {
    using namespace canon;
    if (!path || !req || !options || (!exporting && !out) || !info) return E_INVALIDARG;
    if (out) *out={};
    *info={};
    try {
        const assist::Stop stop{poll,context};
        require(!stop() && !req->hdr && req->edge<=16384 && !req->tile);
        // During a folder scan most files may not be HEIF. Grow only for real headers.
        Source file(path,out ? 96*1024 : 4096);
        const Document doc=file.parse();
        require(doc.exif.length && doc.exif.length<=1024*1024);
        std::vector<uint8_t> metadata(doc.exif.length);
        file.collect(metadata.data(),doc.exif);
        const auto identity=assist::Tiff(metadata).identify();
        const auto& curve=assist::choose(identity.type,identity.peak,*options);
        const bool full=assist::primaryRange(doc), optimized=options->optimized!=0;
        if (exporting) require(uint64_t(doc.main().w)*doc.main().h<=64'000'000);
        if (!out) return S_OK;
        const Item* preview=nullptr;
        if (req->edge && req->edge<doc.main().edge() && !req->width && !req->height) {
            preview=doc.preview(req->edge,[&](const Item& item) {
                if (item.edge()<req->edge) return false;
                try {
                    const assist::Format own(item);
                    return own.full==full;
                } catch (const Unsupported&) { return false; }
            });
        }
        const auto& unit=preview ? *preview : doc.tile(0);
        require(!stop() && uint64_t(unit.w)*unit.h<=32'000'000);
        Apartment com;
        require(SUCCEEDED(com.status));
        const auto plan=options->lanes ? assist::Plan{options->lanes,0} :
            assist::tune(curve,optimized,full,unit.w*unit.h,stop);
        require(!stop());
        Conversion pass{file,curve,full,optimized,stop,plan,{},exporting};
        OwnedFrame frame;
        if (preview) {
            OwnedFrame raw;
            pass.read(*preview,raw,true);
            if (!preview->rotation) raw.release(&frame);
            else {
                frame.width=preview->width();
                frame.height=preview->height();
                frame.pixels=static_cast<uint8_t*>(CoTaskMemAlloc(size_t(frame.width)*frame.height*4));
                require(frame.pixels!=nullptr);
                Rect region{0,0,frame.width,frame.height};
                composite<uint32_t>(*preview,raw,frame,{0,0,preview->w,preview->h},region,region);
            }
        } else crop(file,doc,*req,frame,nullptr,0,&pass);
        require(!stop());
        if (req->edge && std::max(frame.width,frame.height)>req->edge)
            fitSdr(preview ? *preview : doc.main(),req->edge,frame);
        require(!stop());
        *info={curve.type,curve.peak,pass.plan.lanes,pass.plan.device};
        frame.release(out);
        return S_OK;
    } catch (const Unsupported&) { return S_FALSE; }
      catch (...) { return E_FAIL; }
}

extern "C" __declspec(dllexport) int32_t fhv_canon_assist_v1(const wchar_t* path,
        const FhvRequest* req, const FhvCanonOptions* options, FhvCancelled poll,
        const void* context, FhvImage* out, FhvCanonResult* info) {
    return renderCanon(path,req,options,poll,context,out,info,false);
}

extern "C" __declspec(dllexport) int32_t fhv_canon_export_v1(const wchar_t* path,
        FhvCancelled poll, const void* context, FhvImage* out) {
    const FhvRequest full{};
    const FhvCanonOptions automatic{0,0,0,1,0};
    FhvCanonResult info{};
    return renderCanon(path,&full,&automatic,poll,context,out,&info,true);
}

extern "C" __declspec(dllexport) uint32_t fhv_version() { return FHV_ABI_VERSION; }

extern "C" __declspec(dllexport) int32_t fhv_probe(const wchar_t* path, FhvInfo* out) {
    using namespace canon;
    if (!out || !path) return E_INVALIDARG;
    *out = {};
    try {
        Source file(path, 4096);
        const Document doc = file.parse();
        out->width = doc.main().width();
        out->height = doc.main().height();
        out->xmp_offset = doc.xmp.offset;
        out->xmp_length = doc.xmp.length;
        out->exif_offset = doc.exif.offset;
        out->exif_length = doc.exif.length;
        out->pq = doc.pq();
        return S_OK;
    } catch (...) { return E_FAIL; }
}

extern "C" __declspec(dllexport) int32_t fhv_preview(const wchar_t* path, const FhvRequest* req,
                                                    FhvImage* out, FhvDecoder decodeFrame) {
    using namespace canon;
    if (!out || !path || !req || !decodeFrame) return E_INVALIDARG;
    *out = {};
    try {
        Source file(path, req->edge ? 96 * 1024 : 4096);
        const Document doc = file.parse();
        OwnedFrame frame;
        const auto* selected = req->edge ? doc.preview(req->edge) : nullptr;
        if (req->width || req->height) {
            crop(file, doc, *req, frame, decodeFrame);
        } else if (selected && req->edge <= selected->edge() && req->edge < doc.main().edge()) {
            frame.decode(file, *selected, decodeFrame, req->edge, req->hdr);
        } else if (!doc.pq() && req->edge && req->edge < doc.main().edge()) {
            // The SDR primary can be scaled directly without an HDR tone mapper.
            return decodeFrame(path, nullptr, 0, req, out);
        } else if (!req->hdr) {
            highResolutionSdr(path, file, doc, *req, out, decodeFrame);
            return S_OK;
        } else if (!req->edge || req->edge >= doc.main().edge()) {
            crop(file, doc, *req, frame, decodeFrame);
        } else {
            return decodeFrame(path, nullptr, 0, req, out);
        }
        frame.release(out);
        return S_OK;
    } catch (...) { return E_FAIL; }
}
