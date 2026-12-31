#pragma once
#include "encoder.hpp"
#include <array>
#include <chrono>
#include <map>
#include <span>

// Grid and decoder configuration follow HIF Assist v0.1.3 Heif.cs (MIT).
// Build an upright grid. The only retained items describe the primary image.
namespace hevc {
constexpr int edge=512;
struct Media {
    Media() {
        // mfplat is delay-loaded so Windows N without the media pack can still use WIC.
        if (!GetModuleHandleW(L"mfplat.dll")) {
            static auto module=LoadLibraryExW(L"mfplat.dll",nullptr,LOAD_LIBRARY_SEARCH_SYSTEM32);
            require(module!=nullptr);
        }
        check(MFStartup(MF_VERSION));
    }
    ~Media() { MFShutdown(); }
};

struct Buffer : Bytes {
    void n(unsigned v, int bytes=4) {
        for (int i=bytes-1;i>=0;--i) push_back(BYTE(v>>(8*i)));
    }
    void text(const char* name) { insert(end(),name,name+4); }
    void data(const Bytes& b) { insert(end(),b.begin(),b.end()); }
    void patch(size_t pos, unsigned v) {
        for (int i=3;i>=0;--i) { at(pos+i)=BYTE(v); v>>=8; }
    }
    void box(const char* name, auto body) {
        const auto pos=size();
        n(0); text(name); body();
        require(size()-pos<=UINT_MAX);
        patch(pos,unsigned(size()-pos));
    }
};

struct MetadataItem {
    const char* type;
    Bytes payload;
};

// HEIF Exif starts with a big-endian offset from the end of that offset
// field. Keep TIFF and MakerNote offsets intact. Pixels are already upright.
inline void uprightExif(Bytes& data,unsigned width,unsigned height,bool srgb) {
    require(data.size()>=4);
    size_t offset=0;
    for (unsigned i=0;i<4;++i) offset=(offset<<8)|data[i];
    require(offset<=data.size()-4 && data.size()-4-offset>=8);
    auto t=std::span<BYTE>(data).subspan(4+offset);
    const bool little=t[0]=='I';
    auto get=[&](size_t pos,unsigned n=2) {
        require(pos<=t.size() && n<=t.size()-pos);
        unsigned v=0;
        for (unsigned i=0;i<n;++i) v=(v<<8)|t[pos+(little?n-1-i:i)];
        return v;
    };
    require(get(0)==(little?0x4949u:0x4d4du) && get(2)==42);
    auto directory=[&](size_t dir,bool sub) {
        require(dir>=8);
        const auto count=get(dir);
        require(count<=4096 && dir+2+12*count+4<=t.size());
        unsigned exifDir=0;
        for (unsigned i=0;i<count;++i) {
            size_t p=dir+2+12*i;
            const auto tag=get(p), type=get(p+2);
            if (get(p+4,4)!=1 || (type!=3 && type!=4)) continue;
            if (!sub && tag==0x8769 && type==4) {
                exifDir=get(p+8,4);
                continue;
            }
            unsigned value;
            if (!sub && tag==0x0112) value=1;
            else if (tag==(sub?0xa002u:0x0100u)) value=width;
            else if (tag==(sub?0xa003u:0x0101u)) value=height;
            else if (sub && tag==0xa001) value=srgb?1:0xffff;
            else continue;
            const unsigned n=type==3?2:4;
            for (unsigned j=0;j<n;++j) t[p+8+(little?j:n-1-j)]=BYTE(value>>(8*j));
        }
        // Do not advertise the original thumbnail via the next-IFD pointer.
        if (!sub) std::fill_n(t.data()+dir+2+12*count,4,0);
        return exifDir;
    };
    if (auto sub=directory(get(4,4),false)) directory(sub,true);
}

struct Packets {
    const BYTE* exif;
    size_t exifLen;
    const BYTE* xmp;
    size_t xmpLen;
    std::vector<MetadataItem> items(unsigned w,unsigned h,bool srgb) const {
        std::vector<MetadataItem> result;
        if (exifLen) {
            result.push_back({"Exif",Bytes(exif,exif+exifLen)});
            uprightExif(result.back().payload,w,h,srgb);
        }
        if (xmpLen) result.push_back({"mime",Bytes(xmp,xmp+xmpLen)});
        return result;
    }
};

struct Grid {
    int bits,chroma;
    Signal signal;
    std::array<Bytes,3> headers;
    std::vector<Buffer> items;

    void append(const Bytes& coded) {
        Buffer image;
        size_t pos=0;
        unsigned found=0;
        while (pos<coded.size()) {
            // Encoder::normalize always writes four-byte start codes.
            const size_t start=pos+4;
            pos=start;
            while (pos+4<=coded.size() && (coded[pos] || coded[pos+1] || coded[pos+2] || coded[pos+3]!=1)) ++pos;
            if (pos+4>coded.size()) pos=coded.size();
            require(pos>=start+3);
            unsigned type=(coded[start]>>1)&63;
            if (type>=32 && type<=34) {
                require(pos-start<=65535);
                auto& h=headers[type-32];
                if (items.empty()) h.assign(coded.begin()+start,coded.begin()+pos);
                require(std::equal(h.begin(),h.end(),coded.begin()+start,coded.begin()+pos));
                found|=1u<<(type-32);
            } else {
                require(type==19 || type==20);
                image.n(unsigned(pos-start));
                image.insert(image.end(),coded.begin()+start,coded.begin()+pos);
            }
        }
        require(found==7 && !image.empty());
        items.push_back(std::move(image));
    }

    void configuration(Buffer& b) const {
        const auto& sps=headers[1];
        Bytes rbsp;
        for (size_t i=2;i<sps.size() && rbsp.size()<13;++i) {
            if (sps[i]!=3 || sps[i-1] || sps[i-2]) rbsp.push_back(sps[i]);
        }
        require(rbsp.size()==13);
        b.push_back(1);
        b.insert(b.end(),rbsp.begin()+1,rbsp.end());
        b.n(0xf000fc,3);
        b.push_back(chroma==420 ? 0xfd : chroma==422 ? 0xfe : 0xff);
        b.n(bits==10 ? 0xfafa : 0xf8f8,2); b.n(0,2);
        b.push_back(BYTE((((rbsp[0]>>1&7)+1)<<3)|((rbsp[0]&1)<<2)|3));
        b.push_back(3);
        for (unsigned i=0;i<3;++i) {
            b.push_back(BYTE(0xa0+i)); b.n(1,2); b.n(unsigned(headers[i].size()),2); b.data(headers[i]);
        }
    }

    Bytes finish(unsigned w,unsigned h,const std::vector<MetadataItem>& metadata) const {
        const unsigned cols=(w+edge-1)/edge, rows=(h+edge-1)/edge;
        require(w<=65535 && h<=65535 && cols*rows==items.size() && items.size()+metadata.size()<65535);
        Buffer b;
        const char* brand=bits==8 && chroma==420 ? "heic":"heix";
        b.box("ftyp",[&]{ b.text(brand); b.n(0); b.text("mif1"); b.text(brand); });
        size_t offset=0;
        const unsigned images=unsigned(items.size()+1), count=images+unsigned(metadata.size());
        b.box("meta",[&]{
            b.n(0);
            b.box("hdlr",[&]{ b.n(0); b.n(0); b.text("pict"); b.insert(b.end(),13,0); });
            b.box("pitm",[&]{ b.n(0); b.n(1,2); });
            b.box("iinf",[&]{
                b.n(0); b.n(count,2);
                for (unsigned i=1;i<=count;++i) b.box("infe",[&]{
                    b.n(i>1 && i<=images?0x02000001:0x02000000); b.n(i,2); b.n(0,2);
                    const char* type=i>images?metadata[i-images-1].type:(i==1?"grid":"hvc1");
                    b.text(type); b.push_back(0);
                    if (std::strcmp(type,"mime")==0) {
                        const char mime[]="application/rdf+xml\0";
                        b.insert(b.end(),mime,mime+sizeof mime);
                    }
                });
            });
            b.box("iref",[&]{
                b.n(0); b.box("dimg",[&]{
                    b.n(1,2); b.n(images-1,2);
                    for (unsigned i=2;i<=images;++i) b.n(i,2);
                });
                for (unsigned i=images+1;i<=count;++i)
                    b.box("cdsc",[&]{ b.n(i,2); b.n(1,2); b.n(1,2); });
            });
            b.box("iprp",[&]{
                b.box("ipco",[&]{
                    b.box("ispe",[&]{ b.n(0); b.n(w); b.n(h); });
                    b.box("pixi",[&]{ b.n(0); b.push_back(3); b.insert(b.end(),3,BYTE(bits)); });
                    b.box("colr",[&]{ b.text("nclx"); b.n(signal.primaries,2); b.n(signal.transfer,2);
                                      b.n(signal.matrix,2); b.push_back(128); });
                    b.box("ispe",[&]{ b.n(0); b.n(edge); b.n(edge); });
                    b.box("hvcC",[&]{ configuration(b); });
                });
                b.box("ipma",[&]{
                    b.n(0); b.n(images); b.n(1,2); b.n(0x03018203);
                    for (unsigned i=2;i<=images;++i) { b.n(i,2); b.push_back(4); b.n(0x04820385); }
                });
            });
            b.box("iloc",[&]{
                b.n(0); b.n(0x4400,2); b.n(count,2);
                for (unsigned i=1;i<=count;++i) {
                    b.n(i,2); b.n(0,2); b.n(1,2);
                    if (i==1) offset=b.size();
                    b.n(0);
                    if (i>images) b.n(unsigned(metadata[i-images-1].payload.size()));
                    else b.n(i==1?8u:unsigned(items[i-2].size()));
                }
            });
        });
        b.box("mdat",[&]{
            b.patch(offset,unsigned(b.size()));
            b.n(0,2); b.n(rows-1,1); b.n(cols-1,1); b.n(w,2); b.n(h,2);
            auto appendItem=[&](const Bytes& data) {
                offset+=14;
                b.patch(offset,unsigned(b.size()));
                b.data(data);
            };
            for (const auto& tile:items) appendItem(tile);
            for (const auto& item:metadata) appendItem(item.payload);
        });
        return b;
    }
};

// Keep a speed ranking, never a live COM object. Probe real IDRs, including a
// second tile for asynchronous devices. Synchronous MFTs drain after each tile.
struct Route {
    GUID clsid{};
    UINT64 luid{};
    unsigned profile;
    double time;
    bool matches(IMFActivate* item) const {
        GUID id{};
        item->GetGUID(MFT_TRANSFORM_CLSID_Attribute,&id);
        return id==clsid && MFGetAttributeUINT64(item,MFT_ENUM_ADAPTER_LUID,0)==luid;
    }
};
inline std::unique_ptr<Encoder> start(IMFActivate* item, unsigned profile, const Grid& g,int quality) {
    auto e=std::make_unique<Encoder>(edge,edge,g.chroma,g.bits,quality);
    e->color=g.signal;
    e->open(item); e->configure(profile);
    return e;
}
inline std::vector<Route> routes(const Providers& list, const Grid& g) {
    static std::mutex lock;
    static std::map<int,std::vector<Route>> cache;
    std::lock_guard guard(lock);
    int key=(g.signal.transfer*100+g.bits)*1000+g.chroma;
    if (cache.contains(key)) return cache.at(key);
    std::vector<Route> result;
    std::vector<unsigned short> yuv(edge*edge*3,512);
    for (int i=0;i<edge*edge;++i) yuv[i]=(i*29+i/edge)%1024;
    using Clock=std::chrono::steady_clock;
    auto base=profileFor(g.chroma,g.bits);
    for (unsigned i=0;i<list.count;++i) {
        auto item=list.list[i];
        for (auto profile:{base,base+10}) try {
            auto t=Clock::now();
            auto e=start(item,profile,g,1);
            e->tile(yuv.data());
            if (e->events) { t=Clock::now(); e->tile(yuv.data()); }
            Route route{};
            route.time=std::chrono::duration<double>(Clock::now()-t).count();
            route.profile=profile;
            item->GetGUID(MFT_TRANSFORM_CLSID_Attribute,&route.clsid);
            route.luid=MFGetAttributeUINT64(item,MFT_ENUM_ADAPTER_LUID,0);
            result.push_back(route);
            break;
        } catch (HRESULT) {}
    }
    std::sort(result.begin(),result.end(),[](auto a,auto b){return a.time<b.time;});
    cache.emplace(key,result);
    return result;
}
} // namespace hevc
