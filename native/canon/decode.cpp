// HEVC input path derived from HIF Assist for Canon v0.1.3 (MIT).
#include "decode.hpp"
#include <roapi.h>
#include <winrt/Windows.ApplicationModel.h>
#include <winrt/Windows.Management.Deployment.h>
#include <winrt/Windows.Foundation.Collections.h>
#include <wrl/client.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mferror.h>
#pragma comment(lib,"oleaut32.lib")
#pragma comment(lib,"runtimeobject.lib")
#pragma comment(lib,"mfplat.lib")
#pragma comment(lib,"mfuuid.lib")
#pragma comment(lib,"delayimp.lib")

namespace canon::assist {
namespace {
using Microsoft::WRL::ComPtr;
#define CHECK(call) do { const HRESULT result_ = (call); if (FAILED(result_)) return result_; } while (0)

// Query the current user's actual package status. A failed query, a license
// problem or an unusable installation never enables the codec. Check the
// full package name too, so a second installation cannot authorize the first.
using Packages = std::vector<winrt::hstring>;
Packages availablePackages() noexcept {
    HRESULT hr = RoInitialize(RO_INIT_MULTITHREADED);
    if (hr == RPC_E_CHANGED_MODE) hr = RoInitialize(RO_INIT_SINGLETHREADED);
    if (FAILED(hr)) return {};
    struct Apartment { ~Apartment() { RoUninitialize(); } } apartment;
    try {
        Packages names;
        const winrt::Windows::Management::Deployment::PackageManager manager;
        for (auto family : {L"Microsoft.HEVCVideoExtension_8wekyb3d8bbwe",
                            L"Microsoft.HEVCVideoExtensions_8wekyb3d8bbwe"}) {
            for (const auto& package : manager.FindPackagesForUser(L"", family)) {
                const auto status = package.Status();
                if (!status.LicenseIssue() && status.VerifyIsOK()) names.push_back(package.Id().FullName());
            }
        }
        return names;
    } catch (...) {
        return {};
    }
}

bool microsoftExtension(IMFActivate* activation, const Packages& packages) {
    // Packaged MFTs advertise their full name in the activation attributes.
    UINT32 count = 0;
    activation->GetCount(&count);
    for (UINT32 i = 0; i < count; ++i) {
        GUID key;
        PROPVARIANT value{};
        if (FAILED(activation->GetItemByIndex(i, &key, &value))) continue;
        const bool registeredHere = value.vt == VT_LPWSTR && value.pwszVal &&
            std::any_of(packages.begin(), packages.end(), [&](const auto& name) {
                return !wcscmp(name.c_str(), value.pwszVal);
            });
        PropVariantClear(&value);
        if (registeredHere) return true;
    }
    return false;
}

HRESULT decoder(const Packages& packages, ComPtr<IMFTransform>& transform) {
    if (packages.empty()) return MF_E_TOPO_CODEC_NOT_FOUND;
    MFT_REGISTER_TYPE_INFO type{MFMediaType_Video, MFVideoFormat_HEVC};
    IMFActivate** entries = nullptr;
    UINT32 count = 0;
    CHECK(MFTEnumEx(MFT_CATEGORY_VIDEO_DECODER, MFT_ENUM_FLAG_SYNCMFT |
                    MFT_ENUM_FLAG_LOCALMFT | MFT_ENUM_FLAG_SORTANDFILTER, &type, nullptr, &entries, &count));
    HRESULT hr = MF_E_TOPO_CODEC_NOT_FOUND;
    for (UINT32 i = 0; i < count; ++i) {
        if (!transform && microsoftExtension(entries[i], packages)) {
            hr = entries[i]->ActivateObject(IID_PPV_ARGS(&transform));
            if (SUCCEEDED(hr)) entries[i]->DetachObject();
        }
        entries[i]->Release();
    }
    CoTaskMemFree(entries);
    return hr;
}


// The SPS can expose more lines or columns than HEIF ispe. Canon thumbnails
// can have right/bottom padding even when the MFT reports the full coded area.
struct Layout { unsigned width, height, pitch, x, y; bool verifyTight; };
HRESULT selectOutput(IMFTransform* transform, unsigned w, unsigned h, unsigned chroma, bool thumbnail, Layout& layout) {
    const GUID subtype=chroma==1 ? MFVideoFormat_P010 : chroma==2 ? MFVideoFormat_Y210 : MFVideoFormat_Y410;
    for (DWORD i=0;;++i) {
        ComPtr<IMFMediaType> type;
        CHECK(transform->GetOutputAvailableType(0,i,&type));
        GUID format;
        CHECK(type->GetGUID(MF_MT_SUBTYPE,&format));
        if (format!=subtype) continue;
        Layout m{};
        CHECK(MFGetAttributeSize(type.Get(),MF_MT_FRAME_SIZE,&m.width,&m.height));
        if (m.width<w || m.height<h || m.width>w+256 || m.height>h+256) continue;
        if ((chroma!=3 && (m.width&1)) || (chroma==1 && (m.height&1))) continue;
        // Constrain this convention to aligned Canon thumbnails only. The
        // dimension checks above bound the padding and prevent upscaling.
        const bool padded=thumbnail && (m.width==w || m.width%64==0) &&
                          (m.height==h || m.height%64==0);
        MFVideoArea area{};
        if (SUCCEEDED(type->GetBlob(MF_MT_MINIMUM_DISPLAY_APERTURE,(BYTE*)&area,sizeof area,nullptr)) ||
            SUCCEEDED(type->GetBlob(MF_MT_GEOMETRIC_APERTURE,(BYTE*)&area,sizeof area,nullptr))) {
            if (area.OffsetX.fract || area.OffsetY.fract) continue;
            const bool visible=area.Area.cx==LONG(w) && area.Area.cy==LONG(h);
            const bool coded=area.Area.cx==LONG(m.width) && area.Area.cy==LONG(m.height) &&
                             !area.OffsetX.value && !area.OffsetY.value;
            if (!visible && !(padded && coded)) continue;
            m.x=area.OffsetX.value; m.y=area.OffsetY.value;
            if (m.x>m.width-w || m.y>m.height-h) continue;
        } else if (!padded && (m.width!=w || m.height!=h)) continue;
        const unsigned row=m.width*(chroma==1 ? 2u : 4u);
        m.pitch=MFGetAttributeUINT32(type.Get(),MF_MT_DEFAULT_STRIDE,row);
        // The Microsoft HEVC MFT may advertise one unit per pixel for
        // packed Y210/Y410. Accept this only with an exact packed byte count.
        if (chroma!=1 && m.pitch==m.width) {
            m.pitch=row;
            m.verifyTight=true;
        }
        if (m.pitch<row || (m.pitch&3) || m.pitch>row+4096) continue;
        CHECK(transform->SetOutputType(0,type.Get(),0));
        layout=m;
        return S_OK;
    }
}

HRESULT unpack(IMFSample* sample, unsigned w, unsigned h, unsigned chroma, const Layout& m, uint32_t* out) {
    ComPtr<IMFMediaBuffer> data;
    CHECK(sample->ConvertToContiguousBuffer(&data));
    BYTE* bytes;
    DWORD size;
    CHECK(data->Lock(&bytes,nullptr,&size));
    const size_t uv=size_t(m.height)*m.pitch;
    if ((m.verifyTight && size!=uv) || size < uv+(chroma==1 ? uv/2 : 0)) {
        data->Unlock();
        return MF_E_INVALIDMEDIATYPE;
    }
    for (unsigned j=m.y; j<m.y+h; ++j) {
        const BYTE* row=bytes+size_t(j)*m.pitch;
        auto src=reinterpret_cast<const uint16_t*>(row);
        if (chroma==1) {
            auto pair=reinterpret_cast<const uint16_t*>(bytes+uv+(j/2)*m.pitch);
            for (unsigned i=m.x; i<m.x+w; ++i) {
                unsigned u=pair[i&~1u]>>6, v=pair[i|1u]>>6;
                *out++=(src[i]>>6)|(u<<10)|(v<<20);
            }
        } else if (chroma==2) {
            for (unsigned i=m.x; i<m.x+w; ++i) {
                unsigned k=4*(i/2), u=src[k+1]>>6, v=src[k+3]>>6;
                *out++=(src[2*i]>>6)|(u<<10)|(v<<20);
            }
        } else {
            auto packed=reinterpret_cast<const uint32_t*>(row);
            for (unsigned i=m.x; i<m.x+w; ++i) {
                unsigned p=packed[i];
                *out++=((p>>10)&1023)|((p&1023)<<10)|(p&0x3ff00000);
            }
        }
    }
    return data->Unlock();
}

HRESULT tile(IMFTransform* transform, const BYTE* bytes, DWORD size, unsigned w, unsigned h, unsigned chroma, bool thumbnail, uint32_t* output) {
    Layout layout{};
    ComPtr<IMFMediaType> input;
    CHECK(MFCreateMediaType(&input));
    CHECK(input->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video));
    CHECK(input->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_HEVC));
    CHECK(MFSetAttributeSize(input.Get(), MF_MT_FRAME_SIZE, w, h));
    CHECK(MFSetAttributeRatio(input.Get(), MF_MT_FRAME_RATE, 30, 1));
    CHECK(input->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive));
    CHECK(transform->SetInputType(0, input.Get(), 0));
    CHECK(selectOutput(transform, w, h, chroma, thumbnail, layout));

    ComPtr<IMFSample> source;
    ComPtr<IMFMediaBuffer> data;
    CHECK(MFCreateSample(&source));
    CHECK(MFCreateMemoryBuffer(size, &data));
    BYTE* dest;
    CHECK(data->Lock(&dest, nullptr, nullptr));
    memcpy(dest, bytes, size);
    CHECK(data->Unlock());
    CHECK(data->SetCurrentLength(size));
    CHECK(source->AddBuffer(data.Get()));
    CHECK(source->SetSampleTime(0));
    CHECK(source->SetSampleDuration(333333));
    CHECK(source->SetUINT32(MFSampleExtension_CleanPoint, TRUE));
    CHECK(transform->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0));
    CHECK(transform->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0));
    CHECK(transform->ProcessInput(0, source.Get(), 0));
    CHECK(transform->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0));
    CHECK(transform->ProcessMessage(MFT_MESSAGE_COMMAND_DRAIN, 0));

    // The SPS can trigger a second negotiation after the first access unit.
    for (int attempt = 0; attempt < 2; ++attempt) {
        MFT_OUTPUT_STREAM_INFO info{};
        CHECK(transform->GetOutputStreamInfo(0, &info));
        if (!info.cbSize || info.cbSize > 160u*1024*1024) return MF_E_INVALIDMEDIATYPE;
        ComPtr<IMFSample> result;
        ComPtr<IMFMediaBuffer> storage;
        CHECK(MFCreateSample(&result));
        CHECK(MFCreateMemoryBuffer(info.cbSize, &storage));
        CHECK(result->AddBuffer(storage.Get()));
        MFT_OUTPUT_DATA_BUFFER buffer{};
        buffer.pSample = result.Get();
        DWORD status;
        const HRESULT hr = transform->ProcessOutput(0, 1, &buffer, &status);
        if (buffer.pEvents) buffer.pEvents->Release();
        if (hr != MF_E_TRANSFORM_STREAM_CHANGE) {
            CHECK(hr);
            return unpack(result.Get(), w, h, chroma, layout, output);
        }
        CHECK(selectOutput(transform, w, h, chroma, thumbnail, layout));
    }
    return MF_E_TRANSFORM_STREAM_CHANGE;
}


#undef CHECK
} // namespace

struct Decoder::Session {
    HMODULE media=LoadLibraryExW(L"mfplat.dll",nullptr,LOAD_LIBRARY_SEARCH_SYSTEM32);
    bool ready=media && SUCCEEDED(MFStartup(MF_VERSION));
    Packages packages=ready ? availablePackages() : Packages{};
    ~Session() {
        if (ready) MFShutdown();
        if (media) FreeLibrary(media);
    }
};

Decoder::Decoder(): session(std::make_unique<Session>()) { require(!session->packages.empty()); }
Decoder::~Decoder()=default;
std::vector<uint32_t> Decoder::read(Bytes bytes, unsigned w, unsigned h, unsigned chroma, bool thumbnail) const {
    require(w && h && w<=32768 && h<=32768 && uint64_t(w)*h<=32'000'000 && !bytes.empty());
    ComPtr<IMFTransform> transform;
    require(SUCCEEDED(decoder(session->packages,transform)) && transform);
    std::vector<uint32_t> samples(size_t(w)*h);
    require(SUCCEEDED(tile(transform.Get(),bytes.data(),static_cast<DWORD>(bytes.size()),w,h,chroma,thumbnail,samples.data())));
    return samples;
}
} // namespace canon::assist
