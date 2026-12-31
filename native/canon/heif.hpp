#pragma once

#include <algorithm>
#include <array>
#include <cstdint>
#include <cstring>
#include <map>
#include <span>
#include <string_view>
#include <vector>

namespace canon {
using Bytes = std::span<const uint8_t>;
struct Unsupported {};
struct MoreHeader : Unsupported {
    size_t needed;
    explicit MoreHeader(size_t size) : needed(size) {}
};
inline void require(bool ok) {
    if (!ok) throw Unsupported{};
}
constexpr uint32_t tag(const char (&s)[5]) {
    return (uint32_t(s[0]) << 24) | (uint32_t(s[1]) << 16) | (uint32_t(s[2]) << 8) | uint32_t(s[3]);
}

// All offsets parsed from a box are relative to a checked subspan of its parent.
struct Reader {
    Bytes b;
    Bytes take(size_t n) {
        require(n <= b.size());
        const auto part = b.first(n);
        b = b.subspan(n);
        return part;
    }
    uint64_t number(unsigned n) {
        require(n <= 8);
        uint64_t v = 0;
        for (auto c : take(n)) v = (v << 8) | c;
        return v;
    }
    uint32_t byte() { return static_cast<uint32_t>(number(1)); }
    uint32_t word() { return static_cast<uint32_t>(number(2)); }
    uint32_t dword() { return static_cast<uint32_t>(number(4)); }
    uint32_t id(bool wide) { return wide ? dword() : word(); }
    std::string_view terminated() {
        const auto end = std::find(b.begin(), b.end(), 0);
        require(end != b.end());
        const auto s = take(static_cast<size_t>(end - b.begin()) + 1);
        return {reinterpret_cast<const char*>(s.data()), s.size() - 1};
    }
    uint64_t header(uint32_t& type, uint64_t available) {
        uint64_t size = dword();
        type = dword();
        const uint32_t h = size == 1 ? 16 : 8;
        if (size == 1) size = number(8);
        else if (!size) size = available;
        require(size >= h && size <= available);
        return size - h;
    }
    template<typename Fn> void boxes(Fn fn) {
        unsigned count = 0;
        while (!b.empty()) {
            require(++count <= 4096);
            uint32_t type;
            const auto n = header(type, b.size());
            fn(type, take(n));
        }
    }
};

struct Range {
    uint64_t offset = 0, length = 0;
};
struct Property {
    uint32_t kind;
    Bytes data;
};
struct Item {
    uint32_t kind = 0, w = 0, h = 0, rotation = 0;
    bool xmp = false, hasRotation = false, internal = false;
    Bytes nclx;
    std::vector<Range> parts;
    std::vector<Property> props;
    uint64_t length = 0;
    uint32_t edge() const { return std::max(w, h); }
    uint32_t width() const { return (rotation & 1) ? h : w; }
    uint32_t height() const { return (rotation & 1) ? w : h; }
};

// The optimized reader handles the camera's local, unprotected grid layout only.
// Unsupported files and edited containers are left to the general WIC backend.
class Document {
    Range mdat;
    Bytes idat;
    uint32_t primaryId = 0;
    std::map<uint32_t, Item> items;
    std::vector<uint32_t> thumbs, tiles;
    std::vector<Property> properties;

    Item& item(uint32_t id) {
        auto i = items.find(id);
        require(i != items.end());
        return i->second;
    }
    void parseInfo(Reader info) {
        const auto version = info.dword();
        require(version == 0 || version == 0x01000000);
        const uint32_t n = info.id(version != 0);
        require(n > 0 && n <= 1024);
        info.boxes([&](uint32_t type, Bytes raw) {
            require(type == tag("infe") && items.size() < n);
            Reader entry{raw};
            const auto v = entry.byte();
            require(v == 2 || v == 3);
            entry.take(3);
            const auto id = entry.id(v == 3);
            require(id != 0 && entry.word() == 0 && !items.contains(id));
            auto& it = items[id];
            it.kind = entry.dword();
            entry.terminated();
            if (it.kind == tag("mime") && entry.terminated() == "application/rdf+xml") {
                it.xmp = entry.b.empty() || entry.terminated().empty();
            }
        });
        require(items.size() == n);
    }
    void parseLocations(Reader loc) {
        const auto v = loc.byte();
        require(v <= 2 && loc.number(3) == 0);
        const auto sizes = loc.word();
        const unsigned off = sizes >> 12, len = (sizes >> 8) & 15;
        const unsigned base = (sizes >> 4) & 15, idx = sizes & 15;
        require(v != 0 || idx == 0);
        const auto n = loc.id(v == 2);
        require(n == items.size());
        std::vector<Range> all;
        for (uint32_t i = 0; i < n; ++i) {
            auto& it = item(loc.id(v == 2));
            const auto method = v == 0 ? 0 : loc.word();
            require(method <= 1 && loc.word() == 0 && it.parts.empty());
            it.internal = method == 1;
            const uint64_t begin = it.internal ? 0 : mdat.offset;
            const uint64_t end = it.internal ? idat.size() : mdat.offset + mdat.length;
            const uint64_t origin = loc.number(base);
            const auto count = loc.word();
            require(origin <= end && count && count <= 256);
            for (uint32_t j = 0; j < count; ++j) {
                loc.number(idx);
                const auto delta = loc.number(off), length = loc.number(len);
                require(delta <= end - origin && length && length <= end - origin - delta);
                const uint64_t pos = origin + delta;
                require(pos >= begin && length <= 64 * 1024 * 1024 - it.length);
                it.parts.push_back({pos, length});
                it.length += length;
                if (!it.internal) all.push_back(it.parts.back());
            }
        }
        require(loc.b.empty());
        std::sort(all.begin(), all.end(), [](Range a, Range b) { return a.offset < b.offset; });
        for (size_t i = 1; i < all.size(); ++i)
            require(all[i].offset - all[i - 1].offset >= all[i - 1].length);
    }
    void parseRefs(Reader ref) {
        const auto v = ref.dword();
        require(v == 0 || v == 0x01000000);
        ref.boxes([&](uint32_t kind, Bytes data) {
            Reader r{data};
            const auto from = r.id(v != 0);
            const auto& src = item(from);
            const auto n = r.word();
            require(n && n <= items.size());
            for (uint32_t i = 0; i < n; ++i) {
                const auto to = r.id(v != 0);
                const auto& dst = item(to);
                if (kind == tag("dimg") && from == primaryId) {
                    require(dst.kind == tag("hvc1") && tiles.size() < items.size());
                    tiles.push_back(to);
                }
                if (kind == tag("thmb") && to == primaryId && src.kind == tag("hvc1")) {
                    require(thumbs.size() < 64);
                    thumbs.push_back(from);
                }
                if (kind == tag("cdsc") && to == primaryId && !src.internal &&
                    src.parts.size() == 1 && n == 1) {
                    if (src.xmp) {
                        require(!xmp.length);
                        xmp = src.parts.front();
                    }
                    if (src.kind == tag("Exif")) {
                        require(!exif.length);
                        exif = src.parts.front();
                    }
                }
            }
            require(r.b.empty());
        });
    }
    void parseProperties(Reader iprp) {
        std::vector<Bytes> links;
        iprp.boxes([&](uint32_t kind, Bytes raw) {
            if (kind == tag("ipco")) {
                require(properties.empty());
                Reader{raw}.boxes([&](uint32_t t, Bytes data) {
                    properties.push_back({t, data});
                });
            } else if (kind == tag("ipma")) links.push_back(raw);
        });
        for (auto raw : links) {
            Reader r{raw};
            const auto v = r.byte();
            const auto flags = r.number(3);
            require(v <= 1 && flags <= 1);
            const auto count = r.dword();
            require(count <= items.size());
            for (uint32_t i = 0; i < count; ++i) {
                auto& it = item(r.id(v != 0));
                require(it.props.empty());
                const auto n = r.byte();
                for (uint32_t j = 0; j < n; ++j) {
                    const auto index = flags ? r.word() : r.byte();
                    const uint32_t mask = flags ? 0x8000u : 0x80u;
                    const auto id = index & (mask - 1);
                    if (!id) continue;
                    require(id <= properties.size());
                    const auto& p = properties[id - 1];
                    Reader data{p.data};
                    switch (p.kind) {
                    case tag("ispe"):
                        require(!it.w && data.dword() == 0);
                        it.w = data.dword();
                        it.h = data.dword();
                        require(it.w && it.h && it.edge() <= 32768 && data.b.empty());
                        break;
                    case tag("irot"):
                        require(!it.hasRotation);
                        it.rotation = data.byte();
                        require(it.rotation < 4 && data.b.empty());
                        it.hasRotation = true;
                        break;
                    case tag("colr"):
                        require(it.nclx.empty() && p.data.size() == 11 && data.dword() == tag("nclx"));
                        it.nclx = data.b;
                        break;
                    case tag("hvcC"):
                    case tag("pixi"):
                        break;
                    default:
                        require(!(index & mask) && p.kind != tag("imir") && p.kind != tag("clap"));
                        continue;
                    }
                    it.props.push_back(p);
                }
            }
            require(r.b.empty());
        }
    }
    void parseGrid() {
        const auto& image = main();
        require(image.kind == tag("grid") && image.internal && image.parts.size() == 1);
        const auto grid = image.parts.front();
        Reader r{idat.subspan(grid.offset, grid.length)};
        require(r.byte() == 0);
        const auto width32 = r.byte();
        require(width32 <= 1);
        rows = r.byte() + 1;
        columns = r.byte() + 1;
        require(rows * columns == tiles.size());
        require(r.id(width32 != 0) == image.w && r.id(width32 != 0) == image.h && r.b.empty());
        const auto& first = tile(0);
        tileW = first.w;
        tileH = first.h;
        require(tileW * columns >= image.w && tileH * rows >= image.h &&
                tileW * (columns - 1) < image.w && tileH * (rows - 1) < image.h);
        for (const auto id : tiles) {
            const auto& t = item(id);
            require(!t.internal && !t.rotation && t.w == tileW && t.h == tileH);
        }
        for (const auto id : thumbs) {
            const auto& t = item(id);
            require(!t.internal && t.w && t.h && t.rotation == image.rotation && t.edge() <= image.edge());
        }
    }
public:
    uint32_t columns = 0, rows = 0, tileW = 0, tileH = 0;
    Range xmp{}, exif{};
    explicit Document(Bytes prefix, uint64_t size) {
        Reader top{prefix};
        Reader meta{};
        require(prefix.size() <= size);
        bool heix = false, canon = false;
        for (unsigned i = 0; i < 64; ++i) {
            uint32_t type;
            if (top.b.size() < 16 && prefix.size() < size) throw MoreHeader(prefix.size() + 16);
            const auto n = top.header(type, size - (prefix.size() - top.b.size()));
            if (type == tag("mdat")) {
                mdat = {prefix.size() - top.b.size(), n};
                break;
            }
            require(n <= 1024 * 1024);
            if (n > top.b.size()) throw MoreHeader(prefix.size() - top.b.size() + n + 16);
            Reader value{top.take(n)};
            if (type == tag("ftyp")) {
                require(!heix && value.dword() == tag("heix"));
                heix = true;
            } else if (type == tag("meta")) {
                require(value.dword() == 0 && meta.b.empty());
                meta = value;
            } else require(type == tag("free") || type == tag("skip"));
        }
        require(heix && mdat.length && !meta.b.empty());
        std::map<uint32_t, Bytes> children;
        meta.boxes([&](uint32_t type, Bytes data) {
            if (type == tag("uuid")) {
                static constexpr uint8_t uuid[] = {0x85,0xc0,0xb6,0x87,0x82,0x0f,0x11,0xe0,
                                                   0x81,0x11,0xf4,0xce,0x46,0x2b,0x6a,0x48};
                require(data.size() >= 33 && std::memcmp(data.data(), uuid, 16) == 0 &&
                        std::memcmp(data.data() + 20, "CNCVCanonHEIF", 13) == 0);
                canon = true;
            } else if (type != tag("free")) {
                require(children.emplace(type, data).second);
            }
        });
        require(canon);
        idat = children[tag("idat")];
        Reader pitm{children[tag("pitm")]};
        const auto v = pitm.dword();
        require(v == 0 || v == 0x01000000);
        primaryId = pitm.id(v != 0);
        parseInfo({children[tag("iinf")]});
        item(primaryId);
        parseLocations({children[tag("iloc")]});
        parseRefs({children[tag("iref")]});
        parseProperties({children[tag("iprp")]});
        parseGrid();
        // A signature or an additional metadata store might follow the media data.
        // Never recommend this packet for an in-place edit on such a container.
        if (mdat.length != size - mdat.offset ||
            std::count_if(items.begin(), items.end(), [](const auto& pair) { return pair.second.xmp; }) != 1)
            xmp = {};
    }
    const Item& main() const { return items.at(primaryId); }
    const Item& tile(size_t index) const { return items.at(tiles.at(index)); }
    Bytes primaryColor() const { return main().nclx.empty() ? tile(0).nclx : main().nclx; }
    bool pq() const {
        Reader color{primaryColor()};
        return !color.b.empty() && color.word() == 9 && color.word() == 16;
    }
    const Item* preview(uint32_t edge) const {
        // Some converted SDR grids retain the camera's original PQ thumbnails.
        // Compare the complete nclx, including range, before ranking by size.
        const auto color = primaryColor();
        if (color.empty()) return nullptr;
        for (auto id : tiles) {
            const auto& t = items.at(id);
            if (!t.nclx.empty() && !std::ranges::equal(t.nclx, color)) return nullptr;
        }
        return preview(edge,[&](const Item& t) { return std::ranges::equal(t.nclx, color); });
    }
    template<class Accept>
    const Item* preview(uint32_t edge, Accept accept) const {
        const Item* best = nullptr;
        for (auto id : thumbs) {
            const auto& t = items.at(id);
            if (!accept(t)) continue;
            if (!best || (best->edge() < edge ? t.edge() > best->edge() :
                              (t.edge() >= edge && t.edge() < best->edge()))) best = &t;
        }
        return best;
    }
};
} // namespace canon
