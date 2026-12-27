#version 300 es
// The running averages as a picture, or as an illuminance map.
precision highp float;

uniform sampler2D uSun;
uniform sampler2D uSky;
uniform vec2 uResolution;
uniform int uProjection;
uniform vec3 uForward;
uniform vec3 uRight;
uniform vec3 uUp;
uniform vec2 uHalfExtent;
uniform vec3 uSunDirection;
uniform float uSunRadius;
// Illuminance facing the sun, and of open ground from the sky.
uniform float uSunLux;
uniform float uSkyLux;
uniform vec3 uSunColor;
uniform vec3 uSkyColor;
// Lux that shows as white on a surface that reflects everything, or the top of the map's scale.
uniform float uWhiteLux;
uniform bool uIlluminance;

out vec4 fragColor;

vec3 encode(vec3 linear) {
    vec3 c = clamp(linear, 0.0, 1.0);
    return mix(12.92 * c, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}

// The same stops as DAYLIGHT_RAMP in sun-renderer.ts.
vec3 ramp(float x) {
    const vec3 stops[5] = vec3[5](__RAMP__);
    float at = clamp(x, 0.0, 1.0) * 4.0;
    int low = min(int(at), 3);
    return mix(stops[low], stops[low + 1], at - float(low));
}

vec3 skyLight(vec3 rd) {
    float up = max(rd.y, 0.0);
    // Paler towards the horizon and around the sun.
    vec3 colour = mix(vec3(1.25), uSkyColor * 0.8, pow(up, 0.45));
    float angle = acos(clamp(dot(rd, uSunDirection), -1.0, 1.0));
    float share = uSunLux > 0.0 ? 1.0 : 0.0;
    colour += share * uSunColor * (0.9 * exp(-angle * 9.0) + 0.35 * exp(-angle * 2.5));
    vec3 light = colour * uSkyLux;
    if (angle < uSunRadius) { light += uSunColor * uSunLux * 1000.0; }
    return light;
}

void main() {
    vec2 uv = gl_FragCoord.xy / uResolution;
    float sun = texture(uSun, uv).r;
    vec2 sky = texture(uSky, uv).rg;
    if (uIlluminance) {
        float lux = sun * uSunLux + sky.r * uSkyLux;
        fragColor = vec4(mix(vec3(0.10, 0.11, 0.13), ramp(lux / uWhiteLux), sky.g), 1.0);
        return;
    }
    vec3 light = sun * uSunLux * uSunColor + sky.r * uSkyLux * uSkyColor;
    if (sky.g < 1.0 && uProjection == 0) {
        vec2 offset = (uv * 2.0 - 1.0) * uHalfExtent;
        light += (1.0 - sky.g) * skyLight(normalize(uForward + uRight * offset.x + uUp * offset.y));
    }
    fragColor = vec4(encode(light / uWhiteLux), 1.0);
}
