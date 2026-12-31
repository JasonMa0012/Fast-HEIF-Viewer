#pragma once
#include <stdint.h>
// ABI V2. Windows x64, default packing, cdecl. No exceptions across this boundary.
constexpr uint32_t FHV_ABI_VERSION = 2;
// All return codes: zero success, non-zero HRESULT/failure (host tries native fallback).
// Output structs start zero. Dimensions/regions are in oriented display pixels.
struct FhvInfo {
    uint32_t width, height;
    uint64_t xmp_offset, xmp_length, exif_offset, exif_length;
    uint32_t pq; // 1 for confirmed PQ
    char camera[128], lens[160], exposure[48], aperture[32], iso[32], focal[48], date[48]; // UTF-8
};
struct FhvRequest {
    uint32_t edge;  // max long side, 0 = original. For a crop use 0.
    uint32_t hdr;   // prefer linear RGBA half scRGB. Report actual format in image.
    uint32_t x, y, width, height; // source crop, zero width and height for full frame
    // 0: automatic, 1: isolated tile (skip tone estimation), 2: require
    // whole-frame SDR tone mapping or return E_NOTIMPL for a plugin fallback.
    uint32_t tile;
};
struct FhvImage {
    uint8_t* pixels; // CoTaskMemAlloc, caller frees with CoTaskMemFree, tight rows
    uint32_t width, height;
    uint32_t hdr; // 0=BGRA8 (opaque), 1=linear scRGB RGBA16F
};
typedef int32_t (*FhvDecoder)(const wchar_t* path, const uint8_t* memory, uint32_t size,
                             const FhvRequest* request, FhvImage* out);
// If memory is non-null, decode it instead of the path. Path may then be null.
extern "C" {
int32_t fhv_decode(const wchar_t* path,const uint8_t* memory,uint32_t size,const FhvRequest*,FhvImage*);
int32_t fhv_info(const wchar_t* path, FhvInfo* out);
uint32_t fhv_hdr(void* hwnd); // nonzero if current output has HDR active
uint32_t fhv_white(void* hwnd); // Windows SDR white in nits
}
// Optional Canon extension. All V2 requests and exports keep their layout.
// camera: 0 = file, otherwise a 1-based catalog index. type 1..3 overrides
// camera and selects an explicit peak. Zero lanes benchmarks local paths.
struct FhvCanonOptions { uint32_t camera, type, peak, optimized, lanes; };
struct FhvCanonResult { uint32_t type, peak, lanes, device; }; // 0 = CPU, 1 = D3D11
using FhvCancelled = uint32_t (*)(const void*);
using FhvCanonPreview = int32_t (*)(const wchar_t*, const FhvRequest*, const FhvCanonOptions*,
                                    FhvCancelled, const void*, FhvImage*, FhvCanonResult*);
// Call fhv_canon_release_v1 after joining preview jobs and before FreeLibrary.
using FhvCanonRelease = void (*)();
// fhv_canon_assist_v1: only S_OK replaces a previously rendered preview.
// DLL exports, use extern "C" __declspec(dllexport). The host calls these from multiple threads.
// uint32_t fhv_version() => FHV_ABI_VERSION
// int32_t fhv_probe(const wchar_t* path, FhvInfo* out)  (EXIF text optional)
// int32_t fhv_preview(const wchar_t* path, const FhvRequest*, FhvImage*, FhvDecoder)

// Optional export extension. Null output probes eligibility without decoding.
// On success the output owns upright RGB10 (R in the low bits), never BGRA8.
using FhvCanonExport = int32_t (*)(const wchar_t*, FhvCancelled, const void*, FhvImage*);
