#include "frame.hpp"

namespace {
HRESULT render(Frame& f, const FhvRequest& request, FhvImage& out) {
    ComPtr<IWICBitmapSource> source = f.frame;
    UINT w = f.w, h = f.h;
    WICRect roi{};
    const bool crop = request.width || request.height;
    if (crop) {
        const auto dw = f.swapped() ? h : w, dh = f.swapped() ? w : h;
        if (!request.width || !request.height || request.edge ||
            request.x >= dw || request.y >= dh || request.width > dw-request.x || request.height > dh-request.y)
            return E_INVALIDARG;
        auto a = sourcePoint(request.x, request.y, w, h, f.orientation);
        auto b = sourcePoint(request.x + request.width-1, request.y + request.height-1, w, h, f.orientation);
        w = f.swapped() ? request.height : request.width;
        h = f.swapped() ? request.width : request.height;
        roi = {int(std::min(a.x, b.x)), int(std::min(a.y, b.y)), int(w), int(h)};
    } else if (request.edge && request.edge <= 320 && std::max(w, h) > request.edge) {
        ComPtr<IWICBitmapSource> thumb;
        UINT sw{}, sh{};
        // A converted HEIF may still expose an FP16 PQ thumbnail for an SDR frame.
        GUID primaryFormat{}, thumbFormat{};
        if (SUCCEEDED(f.frame->GetThumbnail(&thumb)) && thumb && SUCCEEDED(thumb->GetSize(&sw, &sh))
            && (f.container != GUID_ContainerFormatHeif ||
                (SUCCEEDED(f.frame->GetPixelFormat(&primaryFormat)) &&
                 SUCCEEDED(thumb->GetPixelFormat(&thumbFormat)) && primaryFormat == thumbFormat))
            && sw && sh && std::max(sw, sh) >= request.edge && std::abs((double(sw)*h)/(double(sh)*w)-1) < .02) {
            source = thumb;
            w = sw;
            h = sh;
        }
    }
    const bool scale = request.edge && request.edge < std::max(w,h);
    if (scale) {
        UINT edge = std::max(w, h);
        w = std::max(1u, UINT((uint64_t(w) * request.edge + edge/2) / edge));
        h = std::max(1u, UINT((uint64_t(h) * request.edge + edge/2) / edge));
    }
    GUID input;
    WIC_TRY(source->GetPixelFormat(&input));
    // Do not elevate SDR JPEGs to "HDR". On this HEIF codec the native half-float
    // representation is already linear scRGB with extended highlight values.
    const bool hdr = request.hdr && input == GUID_WICPixelFormat64bppRGBAHalf;
    const GUID target = hdr ? GUID_WICPixelFormat64bppRGBAHalf : GUID_WICPixelFormat32bppBGR;
    // The HEIF implementation computes height from width. A portrait can come
    // back one pixel too tall even after a nearest-integer aspect fit. Ask for
    // the next smaller width before allocating. The generic WIC scaler only
    // emits PBGRA8 on this path and would clip the extended range.
    ComPtr<IWICBitmapSourceTransform> transform;
    bool native = false;
    if (!crop && SUCCEEDED(source.As(&transform))) {
        for (UINT attempt = 0; attempt < 3 && attempt < w; ++attempt) {
            UINT tw = w-attempt, th = h;
            if (FAILED(transform->GetClosestSize(&tw, &th)) || !tw || !th) break;
            if (scale && std::max(tw, th) > request.edge) continue;
            if ((!scale && (tw != w || th != h)) || tw+3 < w || th+4 < h) break;
            GUID format = target;
            if (SUCCEEDED(transform->GetClosestPixelFormat(&format)) && format == target) {
                native = true;
                w = tw;
                h = th;
            }
            break;
        }
    }
    const UINT bpp = hdr ? 8 : 4;
    const uint64_t pixels = uint64_t(w) * h;
    if (pixels > (512ull << 20) / bpp) return WINCODEC_ERR_IMAGESIZEOUTOFRANGE;
    UINT stride = w*bpp, size = stride*h;
    Bytes bytes(static_cast<BYTE*>(CoTaskMemAlloc(size)), &CoTaskMemFree);
    if (!bytes) return E_OUTOFMEMORY;
    HRESULT hr = E_NOINTERFACE;
    if (native) {
        GUID format = target;
        hr = transform->CopyPixels(nullptr, w, h, &format, WICBitmapTransformRotate0, stride, size, bytes.get());
    }
    if (FAILED(hr)) {
        // Convert directly off the decoder frame: detaching its FP16 pixels first
        // would discard the HEIF codec's SDR tone mapping.
        if (input != target) {
            ComPtr<IWICFormatConverter> converter;
            WIC_TRY(f.factory->CreateFormatConverter(&converter));
            WIC_TRY(converter->Initialize(source.Get(), target, WICBitmapDitherTypeNone,
                                          nullptr, 0, WICBitmapPaletteTypeCustom));
            source = converter;
        }
        if (scale) {
            ComPtr<IWICBitmapScaler> scaler;
            WIC_TRY(f.factory->CreateBitmapScaler(&scaler));
            WIC_TRY(scaler->Initialize(source.Get(), w, h, WICBitmapInterpolationModeLinear));
            GUID scaled{};
            WIC_TRY(scaler->GetPixelFormat(&scaled));
            if (scaled != target) return WINCODEC_ERR_UNSUPPORTEDPIXELFORMAT;
            source = scaler;
        }
        WIC_TRY(source->CopyPixels(crop ? &roi : nullptr, stride, size, bytes.get()));
    }
    if (!hdr) for (UINT i = 3; i < size; i += 4) bytes.get()[i] = 255;
    if (f.orientation != 1) {
        Bytes upright(static_cast<BYTE*>(CoTaskMemAlloc(size)), &CoTaskMemFree);
        if (!upright) return E_OUTOFMEMORY;
        const UINT dw = f.swapped() ? h : w, dh = f.swapped() ? w : h;
        for (UINT y = 0; y < dh; ++y) {
            for (UINT x = 0; x < dw; ++x) {
                auto p = sourcePoint(x,y,w,h,f.orientation);
                std::memcpy(upright.get() + (y*dw+x)*bpp, bytes.get() + (p.y*w+p.x)*bpp, bpp);
            }
        }
        bytes.swap(upright);
        w = dw;
        h = dh;
    }
    out = {bytes.release(), w, h, hdr ? 1u : 0u};
    return S_OK;
}

#if defined(__IWICImagingFactory3_INTERFACE_DEFINED__) && defined(__IWICBitmapToneMapper_INTERFACE_DEFINED__)
// Tone-map the whole preview in one pass. The built-in HEIF decoder can apply
// different curves on opposite sides of a tiled HDR image when asked for a
// reduced-size SDR frame. Never use a plain FP16-to-8bpc pixel converter here.
HRESULT toneMap(Frame& f, FhvRequest request, FhvImage& out) {
    GUID input{};
    WIC_TRY(f.frame->GetPixelFormat(&input));
    if (input != GUID_WICPixelFormat64bppRGBAHalf) return WINCODEC_ERR_UNSUPPORTEDPIXELFORMAT;
    ComPtr<IWICImagingFactory3> factory;
    ComPtr<IWICBitmapToneMapper> mapper;
    WIC_TRY(f.factory.As(&factory));
    WIC_TRY(factory->CreateBitmapToneMapper(&mapper));
    FhvImage linear{};
    request.hdr = 1;
    WIC_TRY(render(f, request, linear));
    Bytes pixels(linear.pixels, &CoTaskMemFree);
    if (!linear.hdr) return WINCODEC_ERR_UNSUPPORTEDPIXELFORMAT;
    const UINT w = linear.width, h = linear.height;
    ComPtr<IWICBitmap> bitmap;
    WIC_TRY(f.factory->CreateBitmapFromMemory(w, h, input, w*8, w*h*8, pixels.get(), &bitmap));
    pixels.reset();
    WIC_TRY(mapper->InitializeForSdrTarget(bitmap.Get(), GUID_WICPixelFormat32bppBGR,
                                           WICBitmapToneMappingMode_Default));
    pixels.reset(static_cast<BYTE*>(CoTaskMemAlloc(w*h*4)));
    if (!pixels) return E_OUTOFMEMORY;
    WIC_TRY(mapper->CopyPixels(nullptr, w*4, w*h*4, pixels.get()));
    for (UINT i=3; i<w*h*4; i+=4) pixels.get()[i] = 255;
    out = {pixels.release(), w, h, 0};
    return S_OK;
}
#endif

} // namespace

#include "metadata.hpp"

extern "C" int32_t fhv_info(const wchar_t* path, FhvInfo* out) {
    if (!out) return E_POINTER;
    *out = {};
    try {
        Frame f;
        WIC_TRY(f.open(path, nullptr, 0, true));
        f.details(*out);
        return S_OK;
    } catch (const std::bad_alloc&) { return E_OUTOFMEMORY; }
    catch (...) { return E_FAIL; }
}

extern "C" int32_t fhv_decode(const wchar_t* path, const uint8_t* memory, uint32_t size,
                             const FhvRequest* request, FhvImage* out) {
    if (!out) return E_POINTER;
    *out = {};
    if (!request) return E_POINTER;
    try {
        Frame f;
        WIC_TRY(f.open(path, memory, size, false));
#if defined(__IWICImagingFactory3_INTERFACE_DEFINED__) && defined(__IWICBitmapToneMapper_INTERFACE_DEFINED__)
        // A crop or a single encoded tile lacks the full scene's luminance
        // distribution. Retain the codec's direct SDR result for those items.
        if ((request->tile == 0 || request->tile == 2) && !request->hdr && !request->width && !request->height &&
            f.container == GUID_ContainerFormatHeif &&
            SUCCEEDED(toneMap(f, *request, *out))) return S_OK;
#endif
        // A requesting plugin has its own fallback for legacy SDKs/runtimes.
        if (request->tile == 2) return E_NOTIMPL;
        const HRESULT hr = render(f, *request, *out);
        if (request->hdr && (hr == WINCODEC_ERR_UNSUPPORTEDPIXELFORMAT || hr == WINCODEC_ERR_UNSUPPORTEDOPERATION)) {
            auto sdr = *request;
            sdr.hdr = 0;
            return render(f, sdr, *out);
        }
        return hr;
    } catch (const std::bad_alloc&) { return E_OUTOFMEMORY; }
    catch (...) { return E_FAIL; }
}

extern "C" uint32_t fhv_hdr(void* hwnd) {
    const auto monitor = MonitorFromWindow(static_cast<HWND>(hwnd), MONITOR_DEFAULTTONEAREST);
    ComPtr<IDXGIFactory1> factory;
    if (!monitor || FAILED(CreateDXGIFactory1(IID_PPV_ARGS(&factory)))) return 0;
    for (UINT i = 0; ; ++i) {
        ComPtr<IDXGIAdapter1> adapter;
        if (FAILED(factory->EnumAdapters1(i, &adapter))) break;
        for (UINT j = 0; ; ++j) {
            ComPtr<IDXGIOutput> output;
            if (FAILED(adapter->EnumOutputs(j, &output))) break;
            ComPtr<IDXGIOutput6> extended;
            DXGI_OUTPUT_DESC1 desc{};
            if (SUCCEEDED(output.As(&extended)) && SUCCEEDED(extended->GetDesc1(&desc)) &&
                desc.Monitor == monitor && desc.AttachedToDesktop)
                return desc.ColorSpace == DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020;
        }
    }
    return 0;
}

extern "C" uint32_t fhv_white(void* hwnd) {
    constexpr uint32_t fallback = 203;
    const auto monitor = MonitorFromWindow(static_cast<HWND>(hwnd), MONITOR_DEFAULTTONEAREST);
    MONITORINFOEXW info{};
    info.cbSize = sizeof info;
    if (!monitor || !GetMonitorInfoW(monitor, &info) || !fhv_hdr(hwnd)) return fallback;
    try {
        for (int attempt = 0; attempt < 3; ++attempt) {
            UINT32 nPaths{}, nModes{};
            if (GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &nPaths, &nModes) != ERROR_SUCCESS)
                break;
            std::vector<DISPLAYCONFIG_PATH_INFO> paths(nPaths);
            std::vector<DISPLAYCONFIG_MODE_INFO> modes(nModes);
            const auto hr = QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, &nPaths, paths.data(), &nModes, modes.data(), nullptr);
            if (hr == ERROR_INSUFFICIENT_BUFFER) continue; // display hotplug
            if (hr != ERROR_SUCCESS) break;
            for (UINT32 i=0; i<nPaths; ++i) {
                const auto& p = paths[i];
                DISPLAYCONFIG_SOURCE_DEVICE_NAME name{};
                name.header = {DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME, sizeof name, p.sourceInfo.adapterId, p.sourceInfo.id};
                if (DisplayConfigGetDeviceInfo(&name.header) != ERROR_SUCCESS ||
                    lstrcmpiW(info.szDevice, name.viewGdiDeviceName)) continue;
                DISPLAYCONFIG_SDR_WHITE_LEVEL white{};
                white.header = {DISPLAYCONFIG_DEVICE_INFO_GET_SDR_WHITE_LEVEL, sizeof white, p.targetInfo.adapterId, p.targetInfo.id};
                if (DisplayConfigGetDeviceInfo(&white.header) == ERROR_SUCCESS && white.SDRWhiteLevel) {
                    const auto nits = (uint64_t(white.SDRWhiteLevel)*80 + 500) / 1000;
                    if (nits && nits <= 10000) return uint32_t(nits);
                }
            }
            break;
        }
    } catch (...) { return fallback; }
    return fallback;
}
