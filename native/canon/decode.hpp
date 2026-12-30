#pragma once
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <memory>
#include "heif.hpp"

namespace canon::assist {
class Decoder {
    struct Session;
    std::unique_ptr<Session> session;
public:
    Decoder();
    ~Decoder();
    // Each visible pixel occupies one word, Y | Cb << 10 | Cr << 20.
    std::vector<uint32_t> read(Bytes bytes, unsigned w, unsigned h, unsigned chroma, bool thumbnail) const;
};
}
