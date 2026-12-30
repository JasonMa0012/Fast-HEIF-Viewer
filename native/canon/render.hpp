#pragma once
#include <atomic>
#include <chrono>
#include <mutex>
#include <thread>
#include "curves.hpp"

namespace canon::assist {
struct Stop {
    FhvCancelled poll;
    const void* context;
    bool operator()() const { return poll && poll(context); }
};

void releaseGpu();
bool gpu(const Curve& curve, bool optimized, bool full, const uint32_t* samples, uint32_t* rgb, unsigned count);

// Output is interleaved RGB10 packed into one word, before any display quantization.
inline bool cpu(const Curve& curve, bool optimized, bool full, const uint32_t* samples, uint32_t* rgb,
                unsigned count, unsigned lanes, Stop stop) {
    const auto& l=levels(full);
    const double power=optimized ? curve.power : 0.;
    std::atomic<unsigned> next{};
    const auto work=[&] {
        for (;;) {
            unsigned begin=next.fetch_add(8192);
            if (begin>=count || stop()) return;
            const auto end=std::min(begin+8192,count);
            for (auto i=begin; i<end; ++i) {
                const auto p=samples[i];
                Code v[3];
                convert(curve,curve.type,l.y[p&1023],l.uv[(p>>10)&1023],l.uv[(p>>20)&1023],v,power);
                rgb[i]=v[0]|(unsigned(v[1])<<10)|(unsigned(v[2])<<20);
            }
        }
    };
    std::vector<std::jthread> helpers;
    for (unsigned i=1;i<lanes && i*8192<count;++i) helpers.emplace_back(work);
    work();
    helpers.clear();
    return !stop();
}

struct Plan { unsigned lanes=1, device=0; };
inline Plan tune(const Curve& curve, bool optimized, bool full, unsigned count, Stop stop) {
    // Only one background job runs at a time in the host. Limit calibration
    // to one bounded strip per candidate, not an extra full photograph.
    static std::mutex mutex;
    static std::map<unsigned,Plan> plans;
    const auto bucket=count<=128*1024 ? 0u : 1u;
    const auto key=(((bucket*2+optimized)*4+curve.type)*2+full)*1024+curve.peak;
    const std::scoped_lock lock(mutex);
    if (auto it=plans.find(key);it!=plans.end()) return it->second;
    unsigned n=bucket ? 262144u : std::min(count,65536u);
    std::vector<uint32_t> sample(n), reference(n), output(n);
    uint32_t state=0x67d3ac41;
    for (unsigned i=0;i<n;++i) {
        state^=state<<13;
        state^=state>>17;
        state^=state<<5;
        // Include a grey ramp, near-neutral shadows and independent chroma samples.
        if (!(i%4)) sample[i]=(i/4%1024)|(512u<<10)|(512u<<20);
        else if (i%4==1) sample[i]=(state&127)|((496u+((state>>10)&31))<<10)|((496u+((state>>20)&31))<<20);
        else sample[i]=state&0x3fffffff;
    }
    require(cpu(curve,optimized,full,sample.data(),reference.data(),n,1,stop));
    using Clock=std::chrono::steady_clock;
    auto best=Clock::duration::max();
    Plan selected{};
    const unsigned max=std::clamp(std::thread::hardware_concurrency(),1u,16u);
    for (unsigned threads:{1u,2u,4u,8u,16u,0u}) {
        require(!stop());
        if (threads>max || (threads>1 && threads*8192>n)) continue;
        // GPU cost includes resource upload and readback, excluding one-time shader creation.
        if (!threads && !gpu(curve,optimized,full,sample.data(),output.data(),n)) continue;
        const auto start=Clock::now();
        const bool ok=threads ? cpu(curve,optimized,full,sample.data(),output.data(),n,threads,stop) :
                               gpu(curve,optimized,full,sample.data(),output.data(),n);
        const auto duration=Clock::now()-start;
        if (ok && duration<best && output==reference) {
            best=duration;
            selected={threads,threads?0u:1u};
        }
    }
    require(!stop());
    plans.emplace(key,selected);
    return selected;
}

inline uint32_t bgra(unsigned p) {
    const auto code8=[](unsigned k){return ((k&1023)*255+511)/1023;};
    return 0xff000000 | (code8(p)<<16) | (code8(p>>10)<<8) | code8(p>>20);
}
} // namespace canon::assist
