#define NOMINMAX
#include <windows.h>
#include <cstdio>
#include <fstream>
#include <stdexcept>
#include "../render.hpp"

namespace {
#define CHECK(expr) do { if (!(expr)) throw std::runtime_error(#expr); } while (0)
using namespace canon::assist;

void numeric() {
    std::ifstream file("vectors.bin",std::ios::binary);
    unsigned n=0;
    CHECK(file.read(reinterpret_cast<char*>(&n),4) && n==131072);
    std::vector<uint32_t> data(n), expected(n), actual(n);
    CHECK(file.read(reinterpret_cast<char*>(data.data()),n*4));
    unsigned passes=0, dispatched=0;
    for (bool full:{false,true}) for (auto& curve:curves) for (bool opt:{false,true}) {
        CHECK(file.read(reinterpret_cast<char*>(expected.data()),n*4));
        auto compare=[&](const char* label){
            auto diff=std::mismatch(expected.begin(),expected.end(),actual.begin());
            if (diff.first==expected.end()) return;
            auto pixel=data[diff.first-expected.begin()];
            std::printf("%s Type %u peak %u optimized %d full %d at YUV %u/%u/%u expected %08x got %08x\n",
                label,curve.type,curve.peak,opt,full,pixel&1023,(pixel>>10)&1023,pixel>>20,*diff.first,*diff.second);
            throw std::runtime_error("RGB10 mismatch");
        };
        CHECK(cpu(curve,opt,full,data.data(),actual.data(),n,4,{}));
        compare("CPU");
        ++passes;
        if (gpu(curve,opt,full,data.data(),actual.data(),n)) {
            compare("D3D11");
            ++dispatched;
        }
    }
    CHECK(passes==80 && file.peek()==EOF);
    std::printf("PASS independent RGB10 reference %u x %u CPU, %u D3D11 (0 if unavailable)\n",passes,n,dispatched);
    CHECK(dispatched==0 || dispatched==passes);
}

struct Output : FhvImage {
    Output() : FhvImage{} {}
    ~Output() { CoTaskMemFree(pixels); }
    Output(const Output&)=delete;
};
unsigned polls;
uint32_t cancel(const void*) { return ++polls>=7; }

void plugin(bool portable) {
    auto lib=LoadLibraryW(L".\\canon.dll");
    CHECK(lib);
    const auto convert=reinterpret_cast<FhvCanonPreview>(GetProcAddress(lib,"fhv_canon_assist_v1"));
    const auto release=reinterpret_cast<FhvCanonRelease>(GetProcAddress(lib,"fhv_canon_release_v1"));
    const auto exportImage=reinterpret_cast<FhvCanonExport>(GetProcAddress(lib,"fhv_canon_export_v1"));
    CHECK(convert && release && exportImage);
    CHECK(!exportImage(L"landscape.hif",nullptr,nullptr,nullptr));
    FhvRequest request{320};
    const FhvCanonOptions automatic{0,0,721,1,0}, single{0,0,721,1,1}, manual{0,2,633,0,2};
    FhvCanonResult info{};
    Output none;
    auto probe=reinterpret_cast<int32_t(*)(const wchar_t*,FhvInfo*)>(GetProcAddress(lib,"fhv_probe"));
    auto preview=reinterpret_cast<int32_t(*)(const wchar_t*,const FhvRequest*,FhvImage*,FhvDecoder)>(
        GetProcAddress(lib,"fhv_preview"));
    FhvInfo attrs{};
    CHECK(probe && preview && !probe(L"retained.hif",&attrs));
    CHECK(!attrs.pq && attrs.exif_length && attrs.xmp_length);
    for (auto edge:{320u,800u,1620u}) for (auto hdr:{0u,1u}) {
        FhvRequest req{edge,hdr};
        auto primary=[](const wchar_t* path,const uint8_t* data,uint32_t,const FhvRequest* r,FhvImage*) -> int32_t {
            return path && !data && !r->tile && r->edge ? 123 : E_FAIL;
        };
        CHECK(preview(L"retained.hif",&req,&none,primary)==123);
    }
    std::puts("PASS SDR primary bypasses retained PQ previews for both display modes");
    for (auto file:{L"other.hif",L"unknown.hif",L"nearMatch.hif",L"sdr.hif",L"matrix.hif",L"depth.hif",
                   L"chroma.hif",L"truncated.hif",L"uuid.hif",L"retained.hif"}) {
        CHECK(exportImage(file,nullptr,nullptr,nullptr)!=0);
        CHECK(exportImage(file,nullptr,nullptr,&none)!=0 && !none.pixels);
        for (auto settings:{automatic,manual}) {
            CHECK(convert(file,&request,&settings,nullptr,nullptr,&none,&info)!=0 && !none.pixels);
        }
    }
    for (auto invalid:{FhvCanonOptions{0,3,769,1,0},FhvCanonOptions{1,1,721,1,0},FhvCanonOptions{0,0,721,1,17}})
        CHECK(convert(L"landscape.hif",&request,&invalid,nullptr,nullptr,&none,&info)!=0 && !none.pixels);
    std::puts("PASS reject invalid HDR, camera, metadata, controls and overrides");
    if (!portable) {
        for (bool vertical:{false,true}) {
            auto file=vertical?L"portrait.hif":L"landscape.hif";
            Output rgb10;
            CHECK(!exportImage(file,nullptr,nullptr,&rgb10));
            CHECK(rgb10.width==(vertical?5464u:8192u) && rgb10.height==(vertical?8192u:5464u));
            const auto words=reinterpret_cast<const uint32_t*>(rgb10.pixels);
            for (auto size:{320u,800u,1620u,0u}) {
                auto req=size ? FhvRequest{size} : FhvRequest{0,0,1890,830,500,500};
                Output a,b;
                CHECK(!convert(file,&req,&single,nullptr,nullptr,&a,&info));
                CHECK(info.device==0 && info.lanes==1);
                CHECK(!convert(file,&req,&automatic,nullptr,nullptr,&b,&info));
                CHECK(info.type==(vertical?1:3) && info.peak==(vertical?769:721));
                CHECK(a.width==b.width && a.height==b.height && !a.hdr && !b.hdr);
                CHECK(size ? (vertical?a.height:a.width)==size : a.width==500 && a.height==500);
                CHECK(!std::memcmp(a.pixels,b.pixels,a.width*a.height*4));
                if (!size) {
                    for (unsigned y=0;y<a.height;++y) for (unsigned x=0;x<a.width;++x) {
                        auto rgb=words[(y+req.y)*rgb10.width+x+req.x];
                        CHECK(rgb<(1u<<30) && bgra(rgb)==reinterpret_cast<const uint32_t*>(a.pixels)[y*a.width+x]);
                    }
                }
            }
        }
        for (auto file:{L"color422.hif",L"color444.hif"}) {
            Output pixels;
            CHECK(!convert(file,&request,&automatic,nullptr,nullptr,&pixels,&info));
            CHECK(pixels.width==320 && pixels.height==256);
            const auto words=reinterpret_cast<const uint32_t*>(pixels.pixels);
            for (unsigned i=0;i<320*256;++i)
                CHECK(words[i]==(i%320<160 ? 0xff090807u : 0xff008cccu));
        }
        std::puts("PASS packed Y210 and Y410 HEVC, 320 x 256, all BGRA8 pixels");
        for (auto size:{320u,1620u}) {
            FhvRequest req{size};
            Output pixels;
            CHECK(!convert(L"padded.hif",&req,&automatic,nullptr,nullptr,&pixels,&info));
            CHECK(info.type==3 && info.peak==721);
            CHECK(pixels.width==size && pixels.height==(size==320?214u:1080u));
            const auto words=reinterpret_cast<const uint32_t*>(pixels.pixels);
            const unsigned split=size==320?160:832; // coded midpoint, not scaled to ispe
            for (unsigned i=0;i<size*pixels.height;++i)
                CHECK(words[i]==(i%size<split ? 0xff090807u : 0xff008cccu));
        }
        std::puts("PASS EOS R5m2, crop padded 320 x 320 and 1664 x 1088 previews, all pixels");
        for (auto file:{L"missing.hif",L"badNote.hif",L"unsupported.hif",L"mark3.hif"}) {
            Output out;
            CHECK(!convert(file,&request,&single,nullptr,nullptr,&out,&info));
            CHECK(info.peak==721 && info.type==(std::wstring_view(file)==L"missing.hif"?1:3));
        }
        Output out;
        CHECK(!convert(L"landscape.hif",&request,&manual,nullptr,nullptr,&out,&info));
        CHECK(info.peak==633 && info.type==2 && info.lanes==2);
        request={0,0,1890,830,500,500};
        CHECK(convert(L"landscape.hif",&request,&single,cancel,nullptr,&none,&info)!=0 && !none.pixels);
        CHECK(polls>=7);
        polls=0;
        CHECK(exportImage(L"landscape.hif",cancel,nullptr,&none)!=0 && !none.pixels && polls>=7);
        std::puts("PASS RGB10 full-size exports vs optimized Type 1 and 3 crops, eligibility and cancellation");
        std::puts("PASS Canon HEVC landscape/portrait, II/MM, peaks, fallback, manual, ROI and mid-flight cancellation");
    }
    release();
    CHECK(FreeLibrary(lib));
    std::puts("PASS clean plug-in shutdown");
}
}

int main(int argc,char**) {
    std::setvbuf(stdout,nullptr,_IONBF,0);
    try {
        numeric();
        releaseGpu();
        plugin(argc>1);
        plugin(true);
        return 0;
    } catch (const std::exception& e) {
        std::fprintf(stderr,"Canon Assist test failed: %s\n",e.what());
        return 1;
    }
}
