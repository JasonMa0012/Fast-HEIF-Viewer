#pragma once
#include <optional>
#include "curves.hpp"

namespace canon::assist {
// Unlike general metadata display, the color path accepts only unambiguous,
// primary-image Canon identity. Unknown models must never inherit catalog[0].
struct Identity { unsigned type, peak; };

class Tiff {
    Bytes b;
    bool little;
    uint32_t get(size_t pos, unsigned count=2) const {
        require(pos <= b.size() && count <= b.size()-pos);
        uint32_t n=0;
        for (unsigned i=0;i<count;++i) n=(n<<8)|b[pos+(little ? count-1-i : i)];
        return n;
    }
    size_t entry(size_t dir, unsigned tagId, unsigned format, unsigned count=0, size_t end=SIZE_MAX) const {
        if (!dir) return 0;
        auto n=get(dir);
        require(n <= 4096 && dir+2+12*n <= std::min(end,b.size()));
        size_t result=0;
        for (size_t i=0; i<n; ++i) {
            const auto p=dir+2+12*i;
            if (get(p)!=tagId) continue;
            require(!result && get(p+2)==format && (!count || get(p+4,4)==count));
            result=p+8;
        }
        return result;
    }
    std::string field(size_t dir, unsigned id) const {
        auto p=entry(dir,id,2);
        require(p!=0);
        const auto n=get(p-4,4);
        require(n && n<=1024);
        if (n>4) p=get(p,4);
        require(p<=b.size() && n<=b.size()-p);
        std::string s;
        for (auto c:b.subspan(p,n)) {
            if (!c) break;
            require(c>=32 && c<=126);
            if (c!=' ' && c!='-') s+=char(c>='a' && c<='z' ? c-32 : c);
        }
        return s;
    }
    unsigned peak(size_t dir) const {
        auto sub=entry(dir,0x8769,4,1);
        if (!sub) return 0;
        auto maker=entry(get(sub,4),0x927c,7);
        if (!maker) return 0;
        const size_t start=get(maker,4), length=get(maker-4,4);
        require(length>4 && start<=b.size() && length<=b.size()-start);
        auto value=entry(start,0x404b,3,2,start+length);
        return value && !get(value+2) && get(value)<1024 ? get(value) : 0;
    }
public:
    explicit Tiff(Bytes blob) {
        Reader r{blob};
        r.take(r.dword());
        b=r.b;
        require(b.size()>=8);
        little=b[0]=='I';
        require(get(0)==(little?0x4949u:0x4d4du) && get(2)==42);
    }
    Identity identify() const {
        const auto dir=get(4,4);
        require(field(dir,0x10f)=="CANON");
        auto model=field(dir,0x110);
        if (model.starts_with("CANON")) model.erase(0,5);
        // Camera EXIF may use "EOS R5m2" instead of the catalog's
        // "EOS R5 Mark II". Expand only a terminal revision, then require
        // the entire name to match the same catalog as explicit selection.
        if (model.ends_with("M2")) model.replace(model.size()-2,2,"MARKII");
        else if (model.ends_with("M3")) model.replace(model.size()-2,2,"MARKIII");
        for (auto row:cameras) if (model==row.name) {
            unsigned code=0;
            try { code=peak(dir); } catch (const Unsupported&) {} // Optional MakerNote.
            return {row.type,code};
        }
        throw Unsupported{};
    }
};

struct Format {
    std::optional<bool> full;
    unsigned chroma=0;
    Bytes record;
    explicit Format(const Item& item, std::optional<bool> inherited={}) : full(inherited) {
        for (auto p:item.props) {
            Reader r{p.data};
            if (p.kind==tag("colr")) {
                require(r.dword()==tag("nclx") && r.word()==9 && r.word()==16 && r.word()==9);
                const auto flag=r.byte();
                require((flag==0 || flag==128) && (!full || *full==bool(flag)) && r.b.empty());
                full=bool(flag);
            } else if (p.kind==tag("pixi")) {
                require(!r.dword() && r.byte()==3 && r.byte()==10 && r.byte()==10 && r.byte()==10 && r.b.empty());
            } else if (p.kind==tag("hvcC")) {
                require(record.empty() && r.byte()==1);
                r.take(15);
                chroma=r.byte()&3;
                require(chroma && (r.byte()&7)==2 && (r.byte()&7)==2);
                record=p.data;
            }
        }
        if (item.kind==tag("hvc1")) require(chroma && full.has_value());
        else require(item.kind==tag("grid"));
    }
    std::vector<uint8_t> annexB(Bytes payload) const {
        Reader header{record}, data{payload};
        header.take(21);
        const auto length=(header.byte()&3)+1;
        unsigned found=0;
        std::vector<uint8_t> result;
        result.reserve(payload.size()+record.size());
        auto append=[&](Bytes nal) {
            require(nal.size()>=2 && result.size()+nal.size()+4<=64*1024*1024);
            result.insert(result.end(),{0,0,0,1});
            result.insert(result.end(),nal.begin(),nal.end());
        };
        for (unsigned i=header.byte();i;--i) {
            auto type=header.byte()&63u;
            for (unsigned k=header.word();k;--k) {
                auto nal=header.take(header.word());
                require(nal.size()>=2 && ((nal[0]>>1)&63u)==type);
                if (type>=32 && type<=34) found|=1u<<(type-32);
                append(nal);
            }
        }
        require(found==7 && !data.b.empty());
        while (!data.b.empty()) append(data.take(data.number(length)));
        return result;
    }
};

inline bool primaryRange(const Document& doc) {
    const auto root=Format(doc.main()).full;
    auto range=root;
    unsigned chroma=0;
    for (unsigned i=0;i<doc.rows*doc.columns;++i) {
        const Format f(doc.tile(i),root);
        require((!range || range==f.full) && (!chroma || chroma==f.chroma));
        range=f.full;
        chroma=f.chroma;
    }
    require(range.has_value());
    return *range;
}
} // namespace canon::assist
