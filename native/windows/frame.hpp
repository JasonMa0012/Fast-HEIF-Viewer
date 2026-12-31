#pragma once
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <dxgi1_6.h>
#include <wincodec.h>
#include <wrl/client.h>

#include "../api.h"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <memory>
#include <new>
#include <string>
#include <vector>

namespace {
using Microsoft::WRL::ComPtr;
using Bytes = std::unique_ptr<BYTE, decltype(&CoTaskMemFree)>;

#define WIC_TRY(expr) do { const HRESULT result_ = (expr); if (FAILED(result_)) return result_; } while (false)

struct Apartment {
    HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    ~Apartment() { if (SUCCEEDED(hr)) CoUninitialize(); }
};

struct Value {
    PROPVARIANT v{};
    ~Value() { PropVariantClear(&v); }
    double number() const {
        switch (v.vt) {
        case VT_UI2: return v.uiVal;
        case VT_UI4: return v.ulVal;
        case VT_UI8: return v.uhVal.HighPart ? double(v.uhVal.LowPart) / v.uhVal.HighPart : 0;
        default: return 0;
        }
    }
};

struct Frame {
    Apartment apartment; // Declared first, outlives the COM pointers.
    ComPtr<IWICImagingFactory> factory;
    ComPtr<IWICStream> stream;
    ComPtr<IWICBitmapDecoder> decoder;
    ComPtr<IWICBitmapFrameDecode> frame;
    ComPtr<IWICMetadataQueryReader> reader;
    GUID container{};
    UINT w{}, h{}, orientation = 1;
    bool swapped() const { return orientation >= 5; }

    HRESULT open(const wchar_t* path, const BYTE* memory, UINT size, bool info) {
        if (apartment.hr != RPC_E_CHANGED_MODE) WIC_TRY(apartment.hr);
        WIC_TRY(CoCreateInstance(CLSID_WICImagingFactory2, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&factory)));
        if (memory) {
            if (!size) return E_INVALIDARG;
            WIC_TRY(factory->CreateStream(&stream));
            // WIC requires a mutable pointer but the decoder only reads this stream.
            WIC_TRY(stream->InitializeFromMemory(const_cast<BYTE*>(memory), size));
            WIC_TRY(factory->CreateDecoderFromStream(stream.Get(), nullptr, WICDecodeMetadataCacheOnDemand, &decoder));
        } else {
            if (!path || !*path) return E_INVALIDARG;
            WIC_TRY(factory->CreateDecoderFromFilename(path, nullptr, GENERIC_READ, WICDecodeMetadataCacheOnDemand, &decoder));
        }
        WIC_TRY(decoder->GetFrame(0, &frame));
        WIC_TRY(frame->GetSize(&w, &h));
        if (!w || !h || w > INT_MAX || h > INT_MAX) return WINCODEC_ERR_IMAGESIZEOUTOFRANGE;
        WIC_TRY(decoder->GetContainerFormat(&container));
        if (info || container != GUID_ContainerFormatHeif) frame->GetMetadataQueryReader(&reader);
        // Microsoft's HEIF codec already applies irot, including on its thumbnail.
        if (reader && container != GUID_ContainerFormatHeif) {
            const auto o = number(L"{ushort=274}");
            if (o >= 1 && o <= 8) orientation = static_cast<UINT>(o);
        }
        return S_OK;
    }

    bool metadata(const wchar_t* key, Value& result) const {
        if (!reader) return false;
        std::wstring query = container == GUID_ContainerFormatJpeg ? L"/app1/ifd/" : L"/ifd/";
        query += key;
        return SUCCEEDED(reader->GetMetadataByName(query.c_str(), &result.v));
    }
    double number(const wchar_t* key) const {
        Value prop;
        return metadata(key, prop) ? prop.number() : 0;
    }

    template<size_t N> void text(const wchar_t* key, char (&out)[N]) const {
        Value prop;
        if (!metadata(key, prop)) return;
        wchar_t converted[512]{};
        const wchar_t* str = nullptr;
        if (prop.v.vt == VT_LPWSTR) str = prop.v.pwszVal;
        if (prop.v.vt == VT_LPSTR && prop.v.pszVal) {
            int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, prop.v.pszVal, -1, converted, 512);
            if (!n) n = MultiByteToWideChar(CP_ACP, 0, prop.v.pszVal, -1, converted, 512);
            if (n) str = converted;
        }
        if (!str) return;
        if (!WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, str, -1, out, int(N), nullptr, nullptr)) out[0] = 0;
    }

    void details(FhvInfo& out) const {
        out.width = swapped() ? h : w;
        out.height = swapped() ? w : h;
        if (!reader) return;
        text(L"{ushort=272}", out.camera);
        text(L"exif/{ushort=42036}", out.lens);
        text(L"exif/{ushort=36867}", out.date);
        if (!out.date[0]) text(L"{ushort=306}", out.date);
        if (out.date[4] == ':' && out.date[7] == ':') out.date[4] = out.date[7] = '-';
        double seconds = number(L"exif/{ushort=33434}");
        if (seconds > 0 && seconds <= .5 && std::abs(1/seconds - std::round(1/seconds)) < .02)
            std::snprintf(out.exposure, sizeof out.exposure, "1/%.0f s", 1/seconds);
        else if (seconds > 0)
            std::snprintf(out.exposure, sizeof out.exposure, "%.4g s", seconds);
        if (double a = number(L"exif/{ushort=33437}"))
            std::snprintf(out.aperture, sizeof out.aperture, "f/%.3g", a);
        if (double n = number(L"exif/{ushort=34855}"))
            std::snprintf(out.iso, sizeof out.iso, "%.0f", n);
        if (double n = number(L"exif/{ushort=37386}"))
            std::snprintf(out.focal, sizeof out.focal, "%.5g mm", n);
    }
};

struct Point { UINT x, y; };
// EXIF orientation maps, from a displayed pixel back to the coded image.
Point sourcePoint(UINT x, UINT y, UINT w, UINT h, UINT o) {
    switch (o) {
    case 2: return {w-1-x, y};
    case 3: return {w-1-x, h-1-y};
    case 4: return {x, h-1-y};
    case 5: return {y, x};
    case 6: return {y, h-1-x};
    case 7: return {w-1-y, h-1-x};
    case 8: return {w-1-y, x};
    default: return {x, y};
    }
}

} // namespace
