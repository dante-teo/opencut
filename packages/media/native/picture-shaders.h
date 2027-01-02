static NSString *const pictureShaders = @R"metal(
#include <metal_stdlib>
using namespace metal;

struct Layer {
    float2 canvas, origin, size, pivot, rotation, uv, extent;
    float opacity, matrix;
};
struct Vertex {
    float4 position [[position]];
    float2 uv;
};

vertex Vertex pictureVertex(uint index [[vertex_id]], constant Layer &layer [[buffer(0)]]) {
    float2 corner(index & 1, index >> 1);
    float2 p = layer.origin + corner * layer.size - layer.pivot;
    float2 r = layer.rotation;
    float2 pixel = layer.pivot + float2(r.x*p.x - r.y*p.y, r.y*p.x + r.x*p.y);
    return { float4(pixel / layer.canvas * float2(2,-2) + float2(-1,1), 0, 1),
             layer.uv + corner * layer.extent };
}

fragment float4 composite(Vertex in [[stage_in]], constant Layer &layer [[buffer(0)]],
                          texture2d<float> source [[texture(0)]],
                          texture2d<float> chroma [[texture(1)]]) {
    constexpr sampler smooth(filter::linear, address::clamp_to_edge);
    float4 pixel = source.sample(smooth, in.uv);
    if (layer.matrix != 0) {
        float y = (pixel.r * 255.0 - 16.0) / 219.0;
        constexpr sampler exact(filter::nearest, address::clamp_to_edge);
        float2 size = float2(source.get_width(), source.get_height()) * layer.extent;
        bool aligned = all(abs(size-layer.size) < 0.001) && layer.rotation.y == 0 &&
                       all(abs(round(layer.origin)-layer.origin) < 0.001);
        float2 uv = aligned ? chroma.sample(exact, in.uv).rg : chroma.sample(smooth, in.uv).rg;
        float2 c = (uv * 255.0 - 128.0) / 224.0;
        float3 rgb = layer.matrix == 709
            ? float3(y+1.5748*c.y, y-0.187324*c.x-0.468124*c.y, y+1.8556*c.x)
            : float3(y+1.402*c.y, y-0.344136*c.x-0.714136*c.y, y+1.772*c.x);
        pixel = float4(saturate(rgb), 1);
    }
    return pixel * layer.opacity;
}

kernel void delivery(texture2d<float, access::read> canvas [[texture(0)]],
                     device uchar *out [[buffer(0)]], uint2 block [[thread_position_in_grid]]) {
    uint w = canvas.get_width(), h = canvas.get_height();
    uint2 origin = block * 2;
    float3 sum = 0;
    const float3 weights(0.2126, 0.7152, 0.0722);
    for (uint i=0; i<4; ++i) {
        uint2 p = origin + uint2(i & 1, i >> 1);
        float3 rgb = canvas.read(p).rgb;
        out[p.y*w+p.x] = uchar(round(16 + 219 * dot(weights, rgb)));
        sum += rgb;
    }
    float3 avg = sum * 0.25;
    float y = dot(weights, avg);
    uint uv = w*h + block.y*(w/2) + block.x;
    out[uv] = uchar(round(128 + 224*(avg.b-y)/1.8556));
    out[uv+w*h/4] = uchar(round(128 + 224*(avg.r-y)/1.5748));
}
)metal";
