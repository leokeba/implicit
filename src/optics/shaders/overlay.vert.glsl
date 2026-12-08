#version 300 es
precision highp float;

// Viewport overlay: sensor quads and emitters, projected with the scene
// camera exactly as the toolpath overlay does (shorter-side framing).

in vec3 aPosition;   // scene units
in vec2 aUv;

uniform vec3 uCameraPos;
uniform vec3 uCameraRight;
uniform vec3 uCameraUp;
uniform vec3 uCameraForward;
uniform float uFocalLength;
uniform float uAspect;
uniform float uPointSize;

out vec2 vUv;

const float NEAR = 0.01;
const float FAR = 1000.0;

void main() {
    vec3 rel = aPosition - uCameraPos;
    float cx = dot(rel, uCameraRight);
    float cy = dot(rel, uCameraUp);
    float cz = dot(rel, uCameraForward);
    float depth = ((FAR + NEAR) / (FAR - NEAR)) * cz - (2.0 * FAR * NEAR) / (FAR - NEAR);
    gl_Position = vec4(cx * uFocalLength / uAspect, cy * uFocalLength, depth, cz);
    gl_PointSize = uPointSize;
    vUv = aUv;
}
