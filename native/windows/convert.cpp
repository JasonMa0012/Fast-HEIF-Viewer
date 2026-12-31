#include "frame.hpp"
#include "heif_export.hpp"
#include <DirectXPackedVector.h>

namespace {
using hevc::Buffer;
using hevc::check;
using hevc::require;
using Data=hevc::Bytes;
struct Settings {
    unsigned format, bits, chroma, space, quality; // 0 JPEG, 1 PNG, 2 HEIF. 0 sRGB, 1 P3, 2 PQ
    hevc::Signal signal() const {
        if (space==2) return {9,16,9};
        return {space==1 ? 12:1,13,1};
    }
};
struct Stop {
    FhvCancelled poll;
    const void* context;
    void operator()() const { if (poll(context)) throw HRESULT_FROM_WIN32(ERROR_CANCELLED); }
};
struct RGB { uint16_t r,g,b; };
struct Photo { unsigned w,h; std::vector<RGB> pixels; };

double linear(double v) { return v<=0.04045 ? v/12.92 : std::pow((v+.055)/1.055,2.4); }
uint16_t quantize(double v) { return v>0 ? uint16_t(std::min(v*65535.+.5,65535.)) : 0; }
struct Transfers {
    std::array<double,65536> decode;
    std::array<uint16_t,65536> encode,pq;
    Transfers() {
        for (unsigned i=0;i<65536;++i) {
            double v=i/65535.;
            decode[i]=linear(v);
            encode[i]=quantize(v<=.0031308 ? v*12.92 : 1.055*std::pow(v,1/2.4)-.055);
            // ST 2084. Quadratic index preserves precision near black.
            double p=std::pow(v*v,2610./16384);
            pq[i]=quantize(std::pow((3424.+2413.*32*p)/(4096.+2392.*32*p),2523./32));
        }
    }
    RGB target(double r,double g,double b,unsigned space) const {
        if (space==1) return {
            encode[quantize(.822462*r+.177538*g)],
            encode[quantize(.033194*r+.966806*g)],
            encode[quantize(.017083*r+.072397*g+.910520*b)]
        };
        auto code=[&](double nits){return pq[quantize(std::sqrt(std::max(0.,nits)/10000.))];};
        return {code(.627404*r+.329283*g+.043313*b),code(.069097*r+.919540*g+.011363*b),
                code(.016391*r+.088013*g+.895596*b)};
    }
};

// Matrix/TRC profiles in a D50 connection space. P3 uses the sRGB transfer.
Data profile(bool p3) {
    Buffer b;
    b.n(0); b.n(0); b.n(0x02100000); b.text("mntr"); b.text("RGB "); b.text("XYZ ");
    b.n(2026,2); b.n(1,2); b.n(1,2); b.insert(b.end(),6,0); b.text("acsp");
    b.resize(68); b.n(0xf6d6); b.n(0x10000); b.n(0xd32d);
    b.resize(128); b.n(9);
    unsigned next=132;
    b.resize(next+9*12);
    auto tag=[&](const char* name,auto emit){
        auto begin=unsigned(b.size());
        std::memcpy(&b[next],name,4);
        emit();
        b.patch(next+4,begin); b.patch(next+8,unsigned(b.size())-begin);
        next+=12;
        while (b.size()%4) b.push_back(0);
    };
    tag("desc",[&]{
        b.text("desc"); b.n(0);
        const char* label=p3?"Display P3":"sRGB";
        b.n(unsigned(strlen(label)+1)); b.insert(b.end(),label,label+strlen(label)+1);
        b.insert(b.end(),78,0);
    });
    tag("cprt",[&]{ b.text("text"); b.n(0); const char label[]="Fast HEIF Viewer"; b.insert(b.end(),label,label+sizeof(label)); });
    auto xyz=[&](const char* name,double x,double y,double z) {
        tag(name,[&]{ b.text("XYZ "); b.n(0);
            for (double v:{x,y,z}) b.n(unsigned(std::lround(v*65536)));
        });
    };
    xyz("wtpt",.9642,1,.8249);
    if (p3) {
        xyz("rXYZ",.515102,.241182,-.001049);
        xyz("gXYZ",.291965,.692236,.041882);
        xyz("bXYZ",.157153,.066582,.784378);
    } else {
        xyz("rXYZ",.436075,.222505,.013932);
        xyz("gXYZ",.385065,.716879,.097105);
        xyz("bXYZ",.143080,.060616,.714173);
    }
    for (auto name:{"rTRC","gTRC","bTRC"}) tag(name,[&]{
        b.text("curv"); b.n(0); b.n(1024);
        for (int i=0;i<1024;++i) b.n(quantize(linear(i/1023.)),2);
    });
    b.patch(0,unsigned(b.size()));
    return b;
}

Photo load(const wchar_t* path,const FhvImage* canon,unsigned space,Stop stop) {
    Photo result{};
    static const Transfers lut;
    if (canon) {
        require(space!=2 && canon->pixels && canon->width && canon->height &&
                uint64_t(canon->width)*canon->height<=64'000'000);
        result.w=canon->width; result.h=canon->height;
        result.pixels.resize(result.w*result.h);
        const auto* rgb=reinterpret_cast<const uint32_t*>(canon->pixels);
        auto up=[](unsigned code){return uint16_t(((code&1023)*65535+511)/1023);};
        for (unsigned i=0;i<result.pixels.size();++i) {
            if (!(i%65536)) stop();
            const auto p=rgb[i];
            result.pixels[i]={up(p),up(p>>10),up(p>>20)};
        }
    } else {
        Frame frame;
        check(frame.open(path,nullptr,0,false));
        require(uint64_t(frame.w)*frame.h<=64'000'000);
        result.w=frame.swapped()?frame.h:frame.w;
        result.h=frame.swapped()?frame.w:frame.h;
        GUID input{};
        check(frame.frame->GetPixelFormat(&input));
        if (input==GUID_WICPixelFormat64bppRGBAHalf) {
            // Decode the full HEIF directly. No cached preview or Shell fallback.
            FhvRequest req{};
            req.hdr=space==2;
            FhvImage image{};
            check(fhv_decode(path,nullptr,0,&req,&image));
            Bytes bytes(image.pixels,&CoTaskMemFree);
            require(image.width==result.w && image.height==result.h && image.hdr==req.hdr);
            result.pixels.resize(result.w*result.h);
            for (unsigned i=0;i<result.pixels.size();++i) {
                if (!(i%65536)) stop();
                if (image.hdr) {
                    auto p=reinterpret_cast<const uint16_t*>(image.pixels)+4*i;
                    auto nits=[](uint16_t h) {
                        return DirectX::PackedVector::XMConvertHalfToFloat(h)*80.;
                    };
                    result.pixels[i]=lut.target(nits(p[0]),nits(p[1]),nits(p[2]),2);
                } else {
                    auto p=image.pixels+4*i;
                    result.pixels[i]={uint16_t(p[2]*257),uint16_t(p[1]*257),uint16_t(p[0]*257)};
                }
            }
            if (image.hdr) return result;
        } else {
            ComPtr<IWICBitmapSource> source=frame.frame;
            ComPtr<IWICColorContext> src,dst;
            bool targetProfile=false;
            UINT count=0;
            check(frame.factory->CreateColorContext(&src));
            if (SUCCEEDED(frame.frame->GetColorContexts(1,src.GetAddressOf(),&count)) && count==1) {
                WICColorContextType kind{};
                check(src->GetType(&kind));
                if (kind==WICColorContextProfile) {
                    check(frame.factory->CreateColorContext(&dst));
                    auto icc=profile(space==1);
                    check(dst->InitializeFromMemory(icc.data(),UINT(icc.size())));
                    ComPtr<IWICBitmapSource> rgb;
                    check(WICConvertBitmapSource(GUID_WICPixelFormat64bppRGBA,source.Get(),&rgb));
                    ComPtr<IWICColorTransform> transform;
                    check(frame.factory->CreateColorTransformer(&transform));
                    check(transform->Initialize(rgb.Get(),src.Get(),dst.Get(),GUID_WICPixelFormat64bppRGBA));
                    source=transform;
                    targetProfile=space==1;
                }
            }
            ComPtr<IWICBitmapSource> converted;
            check(WICConvertBitmapSource(GUID_WICPixelFormat48bppRGB,source.Get(),&converted));
            std::vector<RGB> raw(frame.w*frame.h);
            check(converted->CopyPixels(nullptr,frame.w*6,frame.w*frame.h*6,reinterpret_cast<BYTE*>(raw.data())));
            if (frame.orientation==1) result.pixels=std::move(raw);
            else {
                result.pixels.resize(raw.size());
                for (unsigned y=0;y<result.h;++y) for (unsigned x=0;x<result.w;++x) {
                    auto pt=sourcePoint(x,y,frame.w,frame.h,frame.orientation);
                    result.pixels[y*result.w+x]=raw[pt.y*frame.w+pt.x];
                }
            }
            if (targetProfile) return result;
        }
    }
    if (space) {
        // SDR diffuse white maps to 203 cd/m² for a PQ target.
        double scale=space==2 ? 203.:1.;
        for (unsigned i=0;i<result.pixels.size();++i) {
            if (!(i%65536)) stop();
            auto& p=result.pixels[i];
            p=lut.target(lut.decode[p.r]*scale,lut.decode[p.g]*scale,lut.decode[p.b]*scale,space);
        }
    }
    return result;
}

Data raster(const Photo& photo,const Settings& s,Stop stop) {
    ComPtr<IWICImagingFactory> factory;
    check(CoCreateInstance(CLSID_WICImagingFactory2,nullptr,CLSCTX_INPROC_SERVER,IID_PPV_ARGS(&factory)));
    ComPtr<IStream> stream;
    check(CreateStreamOnHGlobal(nullptr,TRUE,&stream));
    ComPtr<IWICBitmapEncoder> encoder;
    const bool jpeg=s.format==0;
    check(factory->CreateEncoder(jpeg?GUID_ContainerFormatJpeg:GUID_ContainerFormatPng,nullptr,&encoder));
    check(encoder->Initialize(stream.Get(),WICBitmapEncoderNoCache));
    ComPtr<IWICBitmapFrameEncode> frame;
    ComPtr<IPropertyBag2> bag;
    check(encoder->CreateNewFrame(&frame,&bag));
    if (jpeg) {
        PROPBAG2 prop{};
        VARIANT value{};
        prop.pstrName=const_cast<wchar_t*>(L"ImageQuality");
        value.vt=VT_R4; value.fltVal=s.quality/100.f;
        check(bag->Write(1,&prop,&value));
        prop.pstrName=const_cast<wchar_t*>(L"JpegYCrCbSubsampling");
        value.vt=VT_UI1;
        value.bVal=s.chroma==420?WICJpegYCrCbSubsampling420:s.chroma==422?WICJpegYCrCbSubsampling422:WICJpegYCrCbSubsampling444;
        check(bag->Write(1,&prop,&value));
    }
    check(frame->Initialize(bag.Get()));
    check(frame->SetSize(photo.w,photo.h));
    GUID format=s.bits==16?GUID_WICPixelFormat48bppRGB:GUID_WICPixelFormat24bppBGR;
    GUID actual=format;
    check(frame->SetPixelFormat(&actual));
    require(format==actual);
    auto icc=profile(s.space==1);
    ComPtr<IWICColorContext> context;
    check(factory->CreateColorContext(&context));
    check(context->InitializeFromMemory(icc.data(),UINT(icc.size())));
    check(frame->SetColorContexts(1,context.GetAddressOf()));
    Data row(photo.w*3);
    for (unsigned y=0;y<photo.h;++y) {
        stop();
        auto src=photo.pixels.data()+y*photo.w;
        if (s.bits==16) {
            check(frame->WritePixels(1,photo.w*6,photo.w*6,reinterpret_cast<BYTE*>(const_cast<RGB*>(src))));
        } else {
            for (unsigned x=0;x<photo.w;++x) {
                row[x*3]=BYTE((src[x].b+128)/257);
                row[x*3+1]=BYTE((src[x].g+128)/257);
                row[x*3+2]=BYTE((src[x].r+128)/257);
            }
            check(frame->WritePixels(1,photo.w*3,photo.w*3,row.data()));
        }
    }
    check(frame->Commit()); check(encoder->Commit());
    STATSTG stat{};
    check(stream->Stat(&stat,STATFLAG_NONAME));
    require(stat.cbSize.QuadPart>0 && stat.cbSize.QuadPart<=512ull<<20);
    Data bytes(stat.cbSize.LowPart);
    check(stream->Seek({},STREAM_SEEK_SET,nullptr));
    ULONG read{};
    check(stream->Read(bytes.data(),ULONG(bytes.size()),&read));
    require(read==bytes.size());
    return bytes;
}

void pack(const Photo& photo,const Settings& s,unsigned left,unsigned top,std::vector<uint16_t>& tile) {
    constexpr int side=hevc::edge;
    unsigned dx=s.chroma==444 ? 1:2, dy=s.chroma==420 ? 2:1;
    double kr=s.space==2 ? .2627:.2126, kb=s.space==2 ? .0593:.0722;
    auto code=[](double v){return uint16_t(std::clamp(v+.5,0.,1023.));};
    auto u=tile.data()+side*side, v=u+side*side/(dx*dy);
    for (unsigned y=0;y<side;y+=dy) for (unsigned x=0;x<side;x+=dx) {
        double cb=0,cr=0;
        for (unsigned j=y;j<y+dy;++j) for (unsigned i=x;i<x+dx;++i) {
            auto rgb=photo.pixels[std::min(photo.h-1,top+j)*photo.w+std::min(photo.w-1,left+i)];
            double Y=kr*rgb.r+(1-kr-kb)*rgb.g+kb*rgb.b;
            tile[j*side+i]=code(Y*(1023./65535));
            cb+=rgb.b-Y; cr+=rgb.r-Y;
        }
        *u++=code(512+cb*(1023./65535)/(2*(1-kb)*dx*dy));
        *v++=code(512+cr*(1023./65535)/(2*(1-kr)*dx*dy));
    }
}

Data heif(const Photo& photo,const Settings& s,Stop stop,const hevc::Packets& packets) {
    using namespace hevc;
    Media media;
    Providers providers;
    Grid format{int(s.bits),int(s.chroma),s.signal()};
    const auto metadata=packets.items(photo.w,photo.h,s.space==0);
    std::vector<uint16_t> tile(edge*edge*3);
    for (auto route:routes(providers,format)) for (unsigned i=0;i<providers.count;++i) {
        if (!route.matches(providers.list[i])) continue;
        stop();
        try {
            Grid grid=format;
            std::unique_ptr<Encoder> codec;
            for (unsigned y=0;y<photo.h;y+=edge) for (unsigned x=0;x<photo.w;x+=edge) {
                stop();
                pack(photo,s,x,y,tile);
                if (!codec) codec=start(providers.list[i],route.profile,grid,int(s.quality));
                grid.append(codec->tile(tile.data()));
                if (!codec->events) codec.reset();
            }
            return grid.finish(photo.w,photo.h,metadata);
        } catch (HRESULT) { stop(); } // Retry the complete image with the next compatible encoder.
    }
    throw MF_E_INVALIDMEDIATYPE;
}
} // namespace

extern "C" unsigned fhv_heif_caps() {
    unsigned mask=0;
    try {
        Apartment apartment;
        hevc::check(apartment.hr);
        hevc::Media media;
        hevc::Providers providers;
        unsigned bit=1;
        for (int mode:{0,1,2}) for (int sampling:{420,422,444}) {
            hevc::Grid grid{mode==0?8:10,sampling,mode==2?hevc::Signal{9,16,9}:hevc::Signal{1,13,1}};
            if (!hevc::routes(providers,grid).empty()) mask|=bit;
            bit<<=1;
        }
    } catch (...) {}
    return mask;
}

using Sink=int (*)(void*, const uint8_t*, size_t);
extern "C" HRESULT fhv_convert(const wchar_t* path,const FhvImage* canon,const Settings* options,
                               const hevc::Packets* packets,FhvCancelled poll,void* context,Sink sink) {
    try {
        Apartment apartment;
        check(apartment.hr);
        const auto& s=*options;
        Stop stop{poll,context};
        stop();
        auto photo=load(path,canon,s.space,stop);
        stop();
        auto encoded=s.format==2 ? heif(photo,s,stop,*packets) : raster(photo,s,stop);
        stop();
        return sink(context,encoded.data(),encoded.size()) ? S_OK:E_FAIL;
    } catch (HRESULT hr) { return hr; }
      catch (const std::bad_alloc&) { return E_OUTOFMEMORY; }
      catch (...) { return E_FAIL; }
}
