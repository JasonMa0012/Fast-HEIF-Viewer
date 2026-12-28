#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <shellapi.h>
#include <shlobj.h>
#include <wincodec.h>
#include <wrl/client.h>

#include "../api.h"

#include <algorithm>
#include <memory>
#include <string>

#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "gdi32.lib")

namespace {
using Microsoft::WRL::ComPtr;

struct Apartment {
    // A third-party icon/thumbnail handler may be apartment-threaded. Activate
    // it on the current worker instead of marshaling it to the window thread.
    HRESULT hr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
    ~Apartment() { if (SUCCEEDED(hr)) CoUninitialize(); }
};

// The Shell returns a premultiplied HBITMAP. Produce straight BGRA for the
// WebView canvas and retain the icon's transparent border in both themes.
HRESULT copyBitmap(IWICBitmap* bitmap, FhvImage& out) {
    UINT w{}, h{};
    if (FAILED(bitmap->GetSize(&w, &h)) || !w || !h || w > 2048 || h > 2048)
        return WINCODEC_ERR_IMAGESIZEOUTOFRANGE;
    ComPtr<IWICBitmapSource> pixels;
    HRESULT hr = WICConvertBitmapSource(GUID_WICPixelFormat32bppBGRA, bitmap, &pixels);
    if (FAILED(hr)) return hr;
    const UINT size = w * h * 4;
    std::unique_ptr<BYTE, decltype(&CoTaskMemFree)> bytes(
        static_cast<BYTE*>(CoTaskMemAlloc(size)), &CoTaskMemFree);
    if (!bytes) return E_OUTOFMEMORY;
    hr = pixels->CopyPixels(nullptr, w * 4, size, bytes.get());
    if (FAILED(hr)) return hr;
    out = {bytes.release(), w, h, 0};
    return S_OK;
}

HRESULT fromItem(IShellItemImageFactory* item, IWICImagingFactory* wic,
                 LONG size, SIIGBF flags, FhvImage& out) {
    HBITMAP handle{};
    HRESULT hr = item->GetImage({size, size}, flags, &handle);
    if (FAILED(hr) || !handle) return E_FAIL;
    ComPtr<IWICBitmap> bitmap;
    hr = wic->CreateBitmapFromHBITMAP(handle, nullptr, WICBitmapUsePremultipliedAlpha, &bitmap);
    if (SUCCEEDED(hr)) hr = copyBitmap(bitmap.Get(), out);
    if (SUCCEEDED(hr)) {
        // Some providers return 32-bit RGB with all reserved alpha bytes
        // cleared. Re-read it as opaque instead of sending a blank canvas.
        bool visible = false;
        for (UINT i = 3; i < out.width * out.height * 4 && !visible; i += 4)
            visible = out.pixels[i] != 0;
        if (!visible) {
            CoTaskMemFree(out.pixels);
            out = {};
            bitmap.Reset();
            hr = wic->CreateBitmapFromHBITMAP(handle, nullptr, WICBitmapIgnoreAlpha, &bitmap);
            if (SUCCEEDED(hr)) hr = copyBitmap(bitmap.Get(), out);
        }
    }
    DeleteObject(handle);
    return hr;
}
} // namespace

// Host-only fallback, independent of plugin ABI. Distinguish thumbnail and
// icon explicitly: scaling a file-type icon to fill a photo tile looks wrong.
extern "C" int32_t fhv_shell_preview(const wchar_t* path, uint32_t edge,
                                     FhvImage* out, uint32_t* icon) {
    if (!path || !*path || !out || !icon) return E_INVALIDARG;
    *out = {};
    *icon = 0;
    try {
        Apartment apartment;
        if (FAILED(apartment.hr) && apartment.hr != RPC_E_CHANGED_MODE) return apartment.hr;
        ComPtr<IWICImagingFactory> wic;
        HRESULT hr = CoCreateInstance(CLSID_WICImagingFactory2, nullptr, CLSCTX_INPROC_SERVER,
                                      IID_PPV_ARGS(&wic));
        if (FAILED(hr)) return hr;
        std::wstring name(path);
        if (name.starts_with(L"\\\\?\\UNC\\")) name.replace(0, 8, L"\\\\");
        else if (name.starts_with(L"\\\\?\\")) name.erase(0, 4);
        ComPtr<IShellItemImageFactory> item;
        if (SUCCEEDED(SHCreateItemFromParsingName(name.c_str(), nullptr, IID_PPV_ARGS(&item)))) {
            const auto side = LONG(edge ? std::min(edge, 1024u) : 1024u);
            if (SUCCEEDED(fromItem(item.Get(), wic.Get(), side, SIIGBF_THUMBNAILONLY, *out)))
                return S_OK;
            *icon = 1;
            if (SUCCEEDED(fromItem(item.Get(), wic.Get(), std::min(side, 256L), SIIGBF_ICONONLY, *out)))
                return S_OK;
        }
        // A thumbnail provider can fail, or the folder may have gone offline.
        // Ask for the registered file-type icon without touching the file.
        *icon = 1;
        SHFILEINFOW info{};
        SHGetFileInfoW(name.c_str(), FILE_ATTRIBUTE_NORMAL, &info, sizeof(info),
                       SHGFI_USEFILEATTRIBUTES | SHGFI_ICON | SHGFI_LARGEICON);
        // An unknown extension can lack a registered icon, particularly on a
        // clean Windows profile. Prefer Explorer's unassociated document icon.
        if (!info.hIcon) {
            SHSTOCKICONINFO stock{};
            stock.cbSize = sizeof(stock);
            if (SUCCEEDED(SHGetStockIconInfo(SIID_DOCNOASSOC, SHGSI_ICON | SHGSI_LARGEICON, &stock)))
                info.hIcon = stock.hIcon;
        }
        ComPtr<IWICBitmap> bitmap;
        if (info.hIcon) {
            hr = wic->CreateBitmapFromHICON(info.hIcon, &bitmap);
            DestroyIcon(info.hIcon);
            if (SUCCEEDED(hr)) return copyBitmap(bitmap.Get(), *out);
        }
        // LoadIcon returns a shared handle. Do not destroy it.
        HICON shared = LoadIconW(nullptr, MAKEINTRESOURCEW(32512)); // IDI_APPLICATION
        if (!shared) return E_FAIL;
        hr = wic->CreateBitmapFromHICON(shared, &bitmap);
        return FAILED(hr) ? hr : copyBitmap(bitmap.Get(), *out);
    } catch (const std::bad_alloc&) { return E_OUTOFMEMORY; }
    catch (...) { return E_FAIL; }
}
