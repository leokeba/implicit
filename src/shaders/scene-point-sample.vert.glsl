#version 300 es
precision highp float;

// Evaluates the scene at arbitrary points: one vertex per point, with the
// results captured by transform feedback as exact floats (rasterization is
// discarded). The point-outputs placeholder below declares one `out` per
// captured value and `writePointOutputs`, which fills them: for the distance
// sampler that is mapScene, for the field sampler every manifest field.

__ENGINE_UNIFORMS_GLSL__

__SDF_PRIMITIVES_GLSL__

__UTILS_GLSL__

__SCENE_GLSL__

__POINT_OUTPUTS_GLSL__

in vec3 aPointPosition;

void main() {
    writePointOutputs(aPointPosition);
    gl_Position = vec4(0.0, 0.0, 0.0, 1.0);
    gl_PointSize = 1.0;
}
