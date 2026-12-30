// Compiled as cs_5_0 with IEEE strictness. Input pixels are packed Y, Cb, Cr.
// Layout and dispatch size are defined by gpu.cpp.
Buffer<uint> src : register(t0);
Buffer<uint> table : register(t1);
RWBuffer<uint> result : register(u0);

float f(uint i) { return asfloat(table[i]); }
float linearValue(float p) { return f((uint)clamp(round(p*4),0,4095)); }
uint channel(float x) {
    if (!table[22529] || x >= 256) return table[4096+(uint)clamp(round(x),0,16383)];
    if (x <= 0) return 0;
    // Find the last RGB12 level whose exact float32 input threshold is reached.
    uint k=0;
    [unroll] for (uint bit=2048;bit!=0;bit>>=1) {
        uint probe=k|bit;
        if (table[22553+probe]<=asuint(x)) k=probe;
    }
    return k;
}
[numthreads(256,1,1)]
void main(uint3 tid:SV_DispatchThreadID) {
    uint n;
    src.GetDimensions(n);
    uint i=tid.x;
    if (i>=n) return;
    uint p=src[i];
    precise float l=table[20480+(p&1023)]*f(22530);
    precise float u=asint(table[21504+((p>>10)&1023)]);
    precise float v=asint(table[21504+((p>>20)&1023)]);
    precise float r=linearValue(l+v*f(22531));
    precise float g=linearValue((l+u*f(22532))+v*f(22533));
    precise float b=linearValue(l+u*f(22534));
    precise float lr=(r*f(22535)+g*f(22536))+b*f(22537);
    precise float lg=(g*f(22539)+r*f(22538))+b*f(22540);
    precise float lb=b*f(22543)+(r*f(22541)+g*f(22542));
    uint R=channel(lr), G=channel(lg), B=channel(lb);
    if (table[22528]==3) {
        precise float gain=1;
        precise float peak=max(lr,max(lg,lb));
        if (table[22529] && peak<2) {
            precise double y=(double)max(lr,0.0)*asdouble(table[26649],table[26650])
                +(double)max(lg,0.0)*asdouble(table[26651],table[26652])
                +(double)max(lb,0.0)*asdouble(table[26653],table[26654]);
            precise double t=(double)peak*0.5;
            if (t<y) t=y;
            if (t>1) t=1;
            gain=(float)(t*t*(3-2*t));
        }
        precise float rr=((R*f(22544)+G*f(22545))+B*f(22546))*gain;
        precise float gg=((G*f(22548)+R*f(22547))+B*f(22549))*gain;
        precise float bb=(B*f(22552)+(R*f(22550)+G*f(22551)))*gain;
        R=(uint)clamp(round(rr),0,4095);
        G=(uint)clamp(round(gg),0,4095);
        B=(uint)clamp(round(bb),0,4095);
    }
    result[i]=((R*1023+2047)/4095) | (((G*1023+2047)/4095)<<10) | (((B*1023+2047)/4095)<<20);
}
