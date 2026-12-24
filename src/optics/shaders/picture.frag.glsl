#version 300 es
precision highp float;

// The camera's picture on screen (or into a PNG): CIE XYZ in cd/m² to sRGB.
// Two estimates of the same view are mixed: the live one, which reads the
// irradiance grid and follows a moving camera at once, and the traced one,
// sharper and free of the grid's coarseness, once its noise has come down.
// Display only: readings, figures and the CSV come from the traced one.

uniform sampler2D uTraced;      // XYZ, cd/m², and the variance of Y
uniform sampler2D uLive;        // (ΣX, ΣY, ΣZ, samples)
uniform float uLiveNits;        // the live sums' unit, cd/m² (0: no live picture)
uniform float uTracedShare;     // 0 to 1, for the whole picture
uniform float uEvenError;       // above 0: pixel by pixel instead, half and half at this relative error
uniform ivec2 uPixels;          // the picture's size
uniform ivec2 uLivePixels;      // the live sums' size, coarser while the camera moves
uniform vec4 uRect;             // where the picture goes in the target: x, y, width, height
uniform vec3 uToRgb[3];         // XYZ (white adapted) to linear sRGB, by rows
uniform float uWhite;           // cd/m² shown as white
uniform int uShoulder;
uniform vec2 uShoulderShape;    // (knee, white as a multiple of the exposure's)

out vec4 fragColor;

float shoulder(float x) {
    if (x <= uShoulderShape.x) {
        return x;
    }
    // Reinhard's extended curve on the excess: the same slope at the knee.
    float span = 1.0 - uShoulderShape.x;
    float t = (x - uShoulderShape.x) / span;
    float tWhite = (uShoulderShape.y - uShoulderShape.x) / span;
    return min(1.0, uShoulderShape.x + span * t * (1.0 + t / (tWhite * tWhite)) / (1.0 + t));
}

float encode(float linear) {
    float x = clamp(linear, 0.0, 1.0);
    return x <= 0.0031308 ? 12.92 * x : 1.055 * pow(x, 1.0 / 2.4) - 0.055;
}

// The live picture at a pixel, cd/m²; w is 0 where there is none.
vec4 livePixel(ivec2 pixel) {
    vec2 at = (vec2(pixel) + 0.5) / vec2(uPixels) * vec2(uLivePixels) - 0.5;
    ivec2 corner = ivec2(floor(at + 1e-3));
    vec2 f = max(vec2(0.0), at - vec2(corner));
    vec4 sum = vec4(0.0);
    for (int i = 0; i < 4; i++) {
        ivec2 step = ivec2(i & 1, i >> 1);
        vec2 part = mix(1.0 - f, f, vec2(step));
        vec4 live = texelFetch(uLive, clamp(corner + step, ivec2(0), uLivePixels - 1), 0);
        if (live.w > 0.0) {
            sum += vec4(live.xyz / live.w * uLiveNits, 1.0) * part.x * part.y;
        }
    }
    return sum.w > 0.0 ? vec4(sum.xyz / sum.w, 1.0) : vec4(0.0);
}

vec3 pixelColour(ivec2 pixel) {
    ivec2 p = clamp(pixel, ivec2(0), uPixels - 1);
    vec4 traced = texelFetch(uTraced, p, 0);
    vec3 xyz = traced.xyz;
    vec4 live = uLiveNits > 0.0 ? livePixel(p) : vec4(0.0);
    if (live.w > 0.0) {
        float share = uTracedShare;
        if (uEvenError > 0.0 && share > 0.0) {
            // The denoiser leaves the noise where a pixel has no neighbour like it, at edges.
            float even = uEvenError * uEvenError * xyz.y * xyz.y;
            share = even > 0.0 ? even / (even + traced.w) : 0.0;
        }
        xyz = mix(live.xyz, xyz, share);
    }
    xyz /= uWhite;
    vec3 rgb;
    for (int i = 0; i < 3; i++) {
        // Out-of-gamut colours have a negative channel: clamp before the curve.
        float linear = max(0.0, dot(uToRgb[i], xyz));
        rgb[i] = encode(uShoulder == 1 ? shoulder(linear) : linear);
    }
    return rgb;
}

void main() {
    vec2 at = (gl_FragCoord.xy - uRect.xy) / uRect.zw;
    if (any(lessThan(at, vec2(0.0))) || any(greaterThanEqual(at, vec2(1.0)))) {
        fragColor = vec4(0.03, 0.035, 0.045, 1.0);
        return;
    }
    // Bilinear between displayed colours, so a bright pixel does not bleed.
    vec2 texel = at * vec2(uPixels) - 0.5;
    ivec2 corner = ivec2(floor(texel));
    vec2 f = texel - vec2(corner);
    fragColor = vec4(mix(
        mix(pixelColour(corner), pixelColour(corner + ivec2(1, 0)), f.x),
        mix(pixelColour(corner + ivec2(0, 1)), pixelColour(corner + ivec2(1, 1)), f.x),
        f.y), 1.0);
}
