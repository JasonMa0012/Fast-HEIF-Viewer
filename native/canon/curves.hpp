#pragma once
// Numerical core from HIF Assist for Canon v0.1.3. See THIRD_PARTY/HIF-Assist-0.1.3.txt.
#include <cmath>
#include <immintrin.h>
#include <string>
#include "heif.hpp"
#include "../api.h"

namespace canon::assist {
using Code = uint16_t;
struct Curve {
    unsigned type, peak;
    double power;
    const float* linear;
    const Code* curve;
    const float *yuv, *gamut, *appearance;
};
struct Camera { std::string_view name; unsigned type; };
#include "canon_tables.inc"

inline const Curve* lookup(unsigned type, unsigned peak) {
    for (const auto& c : curves) if (c.type == type && c.peak == peak) return &c;
    return nullptr;
}

inline const Curve& choose(unsigned fileType, unsigned peak, const FhvCanonOptions& o) {
    require(fileType && o.camera <= std::size(cameras) && o.type <= 3 && o.optimized <= 1 && o.lanes <= 16);
    if (o.type) {
        auto manual = lookup(o.type, o.peak);
        require(manual && !o.camera);
        return *manual;
    }
    auto type = o.camera ? cameras[o.camera - 1].type : fileType;
    if (peak == 769) type = 1;
    if (auto c = lookup(type, peak)) return *c;
    return *lookup(type, 721);
}

static int nearest(float x, int hi) {
    return std::clamp(_mm_cvtss_si32(_mm_set_ss(x)), 0, hi);
}
static Code code(double x) { return Code(std::clamp(int(x + .5), 0, 1023)); }
static Code to10(int x) { return Code((x * 1023 + 2047) / 4095); }

// Match canon.js. Keep negative out-of-gamut components at black. From
// index 256 on, even the steepest table steps by at most four RGB12 codes.
static int channel(const Curve& t, float x, double shadowPower) {
    if (shadowPower == 0 || x >= 256) return t.curve[nearest(x,16383)];
    if (x <= 0) return 0;
    if (shadowPower != 1) return int(4095 * std::pow(x / 1638.3, shadowPower) + .5);
    const int i = int(x);
    return int(t.curve[i] + (double(x) - i) * (t.curve[i+1] - t.curve[i]) + .5);
}

// Preserve Type 3's deep blacks without repeating the 0 -> 1 LUT jump.
// Work in linear table units. Share the gain to avoid accentuating chroma
// noise, and fade it out by index 2 even for saturated, low-luma colors.
static float shadowGain(float r, float g, float b) {
    const float peak = std::max({r,g,b});
    if (peak >= 2) return 1;
    const double luma = .2126*std::max(0.f,r) + .7152*std::max(0.f,g) + .0722*std::max(0.f,b);
    const double t = std::min(1., std::max(luma, .5*peak));
    return float(t*t*(3-2*t));
}

// Keep the binary32 evaluation order from the calibrated reference in canon.js.
// In particular, no contraction of the matrix multiply-adds is allowed.
static void convert(const Curve& t, int type, int y, int u, int v, Code* dst, double shadowPower) {
    const float* c = t.yuv;
    const float l = y*c[0];
    const float r = t.linear[nearest((l + v*c[1])*4,4095)];
    const float g = t.linear[nearest(((l + u*c[2]) + v*c[3])*4,4095)];
    const float b = t.linear[nearest((l + u*c[4])*4,4095)];
    const float* m = t.gamut;
    const float lr = (r*m[0] + g*m[1]) + b*m[2];
    const float lg = (g*m[4] + r*m[3]) + b*m[5];
    const float lb = b*m[8] + (r*m[6] + g*m[7]);
    const int R = channel(t, lr, shadowPower);
    const int G = channel(t, lg, shadowPower);
    const int B = channel(t, lb, shadowPower);
    if (type == 3) {
        const float gain = shadowPower == 0 ? 1.f : shadowGain(lr,lg,lb);
        m = t.appearance;
        dst[0] = to10(nearest(((R*m[0] + G*m[1]) + B*m[2])*gain,4095));
        dst[1] = to10(nearest(((G*m[4] + R*m[3]) + B*m[5])*gain,4095));
        dst[2] = to10(nearest((B*m[8] + (R*m[6] + G*m[7]))*gain,4095));
    } else {
        dst[0] = to10(R); dst[1] = to10(G); dst[2] = to10(B);
    }
}

struct Levels {
    int y[1024], uv[1024];
    explicit Levels(bool full) {
        for (int i=0; i<1024; ++i) {
            y[i] = full ? i : code((i-64)*1023./876);
            uv[i] = full ? i-512 : code((i-512)*1023./896+512)-512;
        }
    }
};

inline const Levels& levels(bool full) {
    static const Levels tables[]{Levels(false),Levels(true)};
    return tables[full];
}
} // namespace canon::assist
