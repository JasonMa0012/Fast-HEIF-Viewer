// On-demand metadata for the selected photo. The album index and plugin ABI
// keep their fixed-size summary fields even for files with large XMP packets.
namespace {
using FieldSink = void (*)(void*, const wchar_t*, size_t, const wchar_t*, size_t);

std::wstring decimal(double value) {
    wchar_t text[48]{};
    std::swprintf(text, std::size(text), L"%.10g", value);
    return text;
}

// WIC packs TIFF (S)RATIONAL in the low and high words of (U)LARGE_INTEGER.
std::wstring rational(LONGLONG numerator, LONGLONG denominator) {
    return denominator ? decimal(double(numerator) / double(denominator)) : L"—";
}

std::wstring narrowText(const char* text, size_t maxBytes) {
    if (!text || !maxBytes) return {};
    const int n = int(strnlen_s(text, std::min<size_t>(maxBytes, 2048)));
    if (!n) return {};
    std::wstring out(n, 0);
    int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text, n, out.data(), n);
    if (!size) size = MultiByteToWideChar(CP_ACP, 0, text, n, out.data(), n);
    out.resize(size);
    return out;
}

template<class T, class F> std::wstring list(const T& values, F format) {
    if (!values.pElems) return {};
    std::wstring out;
    for (ULONG i = 0; i < std::min(values.cElems, 32ul); ++i) {
        if (i) out += L", ";
        out += format(values.pElems[i]);
    }
    if (values.cElems > 32) out += L", …";
    return out;
}

std::wstring fieldText(const PROPVARIANT& v) {
    const auto integer = [](auto n) { return std::to_wstring(n); };
    const auto fraction = [](ULARGE_INTEGER n) { return rational(n.LowPart, n.HighPart); };
    const auto signedFraction = [](LARGE_INTEGER n) { return rational(LONG(n.LowPart), n.HighPart); };
    switch (v.vt) {
    case VT_LPSTR: return narrowText(v.pszVal, 2048);
    case VT_LPWSTR: return {v.pwszVal ? v.pwszVal : L"", wcsnlen_s(v.pwszVal, 2048)};
    case VT_UI1: return integer(v.bVal);
    case VT_UI2: return integer(v.uiVal);
    case VT_UI4: return integer(v.ulVal);
    case VT_I1: return integer(v.cVal);
    case VT_I2: return integer(v.iVal);
    case VT_I4: return integer(v.lVal);
    case VT_R4: return decimal(v.fltVal);
    case VT_R8: return decimal(v.dblVal);
    case VT_BOOL: return v.boolVal ? L"true" : L"false";
    case VT_UI8: return fraction(v.uhVal);
    case VT_I8: return signedFraction(v.hVal);
    case VT_VECTOR | VT_UI8: return list(v.cauh, fraction);
    case VT_VECTOR | VT_I8: return list(v.cah, signedFraction);
    case VT_VECTOR | VT_UI1: return list(v.caub, integer);
    case VT_VECTOR | VT_UI2: return list(v.caui, integer);
    case VT_VECTOR | VT_UI4: return list(v.caul, integer);
    case VT_VECTOR | VT_I2: return list(v.cai, integer);
    case VT_VECTOR | VT_I4: return list(v.cal, integer);
    case VT_VECTOR | VT_R4: return list(v.caflt, decimal);
    case VT_VECTOR | VT_R8: return list(v.cadbl, decimal);
    case VT_BLOB: {
        const auto p = v.blob.pBlobData;
        const auto n = v.blob.cbSize;
        if (!p || !n) return {};
        if (n >= 8 && !std::memcmp(p, "ASCII\0\0\0", 8))
            return narrowText(reinterpret_cast<const char*>(p + 8), n - 8);
        if (n <= 32) {
            if (std::all_of(p, p + n, [](BYTE b) { return b >= 32 && b < 127; }))
                return narrowText(reinterpret_cast<const char*>(p), n);
            return list(CAUB{n, p}, integer);
        }
        // Maker notes, embedded thumbnails and profiles are binary payloads.
        return integer(n) + L" B";
    }
    default: return {};
    }
}

struct MetadataReader {
    void* context;
    FieldSink emit;
    unsigned remaining = 1024;

    void walk(IWICMetadataQueryReader* reader, const std::wstring& prefix, unsigned depth) {
        if (!reader || depth > 10 || !remaining) return;
        ComPtr<IEnumString> tags;
        if (FAILED(reader->GetEnumerator(&tags)) || !tags) return;
        while (remaining) {
            LPWSTR raw{};
            ULONG count{};
            const HRESULT hr = tags->Next(1, &raw, &count);
            std::unique_ptr<wchar_t, decltype(&CoTaskMemFree)> name(raw, CoTaskMemFree);
            // Some codecs return S_OK and a zero count at the end.
            if (hr != S_OK || !count || !raw) break;
            --remaining;
            if (prefix.size() + wcsnlen_s(raw, 513) > 512) continue;
            const auto key = prefix + raw;
            Value value;
            if (FAILED(reader->GetMetadataByName(raw, &value.v))) continue;
            if (value.v.vt == VT_UNKNOWN && value.v.punkVal) {
                ComPtr<IWICMetadataQueryReader> child;
                if (SUCCEEDED(value.v.punkVal->QueryInterface(IID_PPV_ARGS(&child))))
                    walk(child.Get(), key, depth + 1);
            } else {
                const auto text = fieldText(value.v);
                if (!text.empty()) emit(context, key.data(), key.size(), text.data(), text.size());
            }
        }
    }
};
} // namespace

extern "C" int32_t fhv_metadata_fields(const wchar_t* path, void* context, FieldSink emit) {
    if (!context || !emit) return E_POINTER;
    try {
        Frame frame;
        WIC_TRY(frame.open(path, nullptr, 0, true));
        MetadataReader{context, emit}.walk(frame.reader.Get(), L"", 0);
        return S_OK;
    } catch (const std::bad_alloc&) { return E_OUTOFMEMORY; }
    catch (...) { return E_FAIL; }
}
