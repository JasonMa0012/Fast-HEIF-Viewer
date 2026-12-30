#define NOMINMAX
#include <d3d11.h>
#include <d3dcompiler.h>
#include <wrl/client.h>
#include <bit>
#include <mutex>
#include "curves.hpp"
#pragma comment(lib,"d3d11.lib")
#pragma comment(lib,"d3dcompiler.lib")

namespace canon::assist {
namespace {
using Microsoft::WRL::ComPtr;
constexpr char shader[] =
#include "canon_shader.inc"
;

void check(HRESULT hr) { require(SUCCEEDED(hr)); }

// R32_UINT typed resources avoid conversion by the graphics runtime.
struct Compute {
    ComPtr<ID3D11Device> device;
    ComPtr<ID3D11DeviceContext> context;
    ComPtr<ID3D11ComputeShader> kernel;
    ComPtr<ID3D11ShaderResourceView> table;
    unsigned version=0;
    Compute() {
        D3D_FEATURE_LEVEL level{};
        check(D3D11CreateDevice(nullptr,D3D_DRIVER_TYPE_HARDWARE,nullptr,0,nullptr,0,
                                D3D11_SDK_VERSION,&device,&level,&context));
        require(level>=D3D_FEATURE_LEVEL_11_0);
        D3D11_FEATURE_DATA_DOUBLES doubles{};
        check(device->CheckFeatureSupport(D3D11_FEATURE_DOUBLES,&doubles,sizeof doubles));
        require(doubles.DoublePrecisionFloatShaderOps!=FALSE);
        ComPtr<ID3DBlob> blob;
        check(D3DCompile(shader,sizeof(shader)-1,nullptr,nullptr,nullptr,"main","cs_5_0",
            D3DCOMPILE_IEEE_STRICTNESS|D3DCOMPILE_OPTIMIZATION_LEVEL3,0,&blob,nullptr));
        check(device->CreateComputeShader(blob->GetBufferPointer(),blob->GetBufferSize(),nullptr,&kernel));
    }
    ComPtr<ID3D11ShaderResourceView> upload(const uint32_t* data, unsigned n) {
        D3D11_BUFFER_DESC desc{n*4,D3D11_USAGE_IMMUTABLE,D3D11_BIND_SHADER_RESOURCE};
        D3D11_SUBRESOURCE_DATA initial{data};
        ComPtr<ID3D11Buffer> buffer;
        check(device->CreateBuffer(&desc,&initial,&buffer));
        D3D11_SHADER_RESOURCE_VIEW_DESC view{};
        view.Format=DXGI_FORMAT_R32_UINT;
        view.ViewDimension=D3D11_SRV_DIMENSION_BUFFER;
        view.Buffer.NumElements=n;
        ComPtr<ID3D11ShaderResourceView> srv;
        check(device->CreateShaderResourceView(buffer.Get(),&view,&srv));
        return srv;
    }
    void configure(const Curve& c, bool optimized, bool full) {
        const auto key=(c.type*1024+c.peak)*4+2*optimized+full;
        if (key==version) return;
        std::vector<uint32_t> values(26655);
        std::memcpy(values.data(),c.linear,4096*4);
        std::copy_n(c.curve,16384,values.begin()+4096);
        const auto& l=levels(full);
        std::copy_n(l.y,1024,values.begin()+20480);
        std::copy_n(l.uv,1024,values.begin()+21504);
        values[22528]=c.type;
        values[22529]=optimized;
        std::memcpy(values.data()+22530,c.yuv,5*4);
        std::memcpy(values.data()+22535,c.gamut,9*4);
        std::memcpy(values.data()+22544,c.appearance,9*4);
        if (optimized) {
            // Positive float bit patterns are ordered. Derive the exact
            // transitions using the CPU function, avoiding a shader pow().
            uint32_t lo=0;
            for (unsigned k=1;k<=4095;++k) {
                auto hi=std::bit_cast<uint32_t>(256.f);
                while (lo<hi) {
                    auto mid=lo+(hi-lo)/2;
                    if (channel(c,std::bit_cast<float>(mid),c.power)>=int(k)) hi=mid;
                    else lo=mid+1;
                }
                values[22553+k]=lo;
            }
        }
        constexpr double weights[]={.2126,.7152,.0722};
        std::memcpy(values.data()+26649,weights,sizeof weights);
        table=upload(values.data(),static_cast<unsigned>(values.size()));
        version=key;
    }
    void run(const uint32_t* src, uint32_t* dest, unsigned n) {
        require(n && n<=4*1024*1024);
        auto input=upload(src,n);
        D3D11_BUFFER_DESC desc{n*4,D3D11_USAGE_DEFAULT,D3D11_BIND_UNORDERED_ACCESS};
        ComPtr<ID3D11Buffer> out,read;
        check(device->CreateBuffer(&desc,nullptr,&out));
        desc.BindFlags=0;
        desc.Usage=D3D11_USAGE_STAGING;
        desc.CPUAccessFlags=D3D11_CPU_ACCESS_READ;
        check(device->CreateBuffer(&desc,nullptr,&read));
        D3D11_UNORDERED_ACCESS_VIEW_DESC view{};
        view.Format=DXGI_FORMAT_R32_UINT;
        view.ViewDimension=D3D11_UAV_DIMENSION_BUFFER;
        view.Buffer.NumElements=n;
        ComPtr<ID3D11UnorderedAccessView> target;
        check(device->CreateUnorderedAccessView(out.Get(),&view,&target));
        ID3D11ShaderResourceView* inputs[]{input.Get(),table.Get()};
        context->CSSetShaderResources(0,2,inputs);
        context->CSSetUnorderedAccessViews(0,1,target.GetAddressOf(),nullptr);
        context->CSSetShader(kernel.Get(),nullptr,0);
        context->Dispatch((n+255)/256,1,1);
        context->ClearState();
        context->CopyResource(read.Get(),out.Get());
        D3D11_MAPPED_SUBRESOURCE map{};
        check(context->Map(read.Get(),0,D3D11_MAP_READ,0,&map));
        std::memcpy(dest,map.pData,n*4);
        context->Unmap(read.Get(),0);
    }
};

// Releasing a D3D device under the Windows loader lock can block its driver.
// The host explicitly shuts this cache down before unloading the plug-in.
// At process termination Windows reclaims any remaining device resources.
std::mutex lock;
Compute* compute=nullptr;
} // namespace

void releaseGpu() {
    const std::scoped_lock guard(lock);
    delete compute;
    compute=nullptr;
}

bool gpu(const Curve& curve, bool optimized, bool full, const uint32_t* samples, uint32_t* rgb, unsigned count) {
    const std::scoped_lock guard(lock);
    try {
        if (!compute) compute=new Compute;
        compute->configure(curve,optimized,full);
        compute->run(samples,rgb,count);
        return true;
    } catch (...) {
        delete compute;
        compute=nullptr;
        return false;
    }
}
} // namespace canon::assist
