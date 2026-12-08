#version 300 es
precision highp float;

out vec4 fragColor;

__ENGINE_UNIFORMS_GLSL__

__SDF_PRIMITIVES_GLSL__

__UTILS_GLSL__

__SCENE_GLSL__

// One texel holds four consecutive grid columns of one row, as exact float32
// distances, so the RGBA32F target reads back at 4 bytes per sample with no
// quantization.
// Rows of every slice in the batch are stacked vertically; columns past the
// grid edge (when gridSize is not a multiple of 4) are padding and ignored.
float sampleSliceDistance(float column, float z, float y, float gridSize) {
    float xT = column / max(gridSize - 1.0, 1.0);
    float x = mix(uSliceMin.x, uSliceMax.x, xT);
    float distance = mapScene(vec3(x, y, z));

    if (uIsoSnapEpsilon > 0.0 && abs(distance) < uIsoSnapEpsilon) {
        distance = 0.0;
    }
    return distance;
}

void main() {
    vec2 texel = floor(gl_FragCoord.xy);
    float gridSize = max(uSliceGridSize, 1.0);
    float sliceIndex = floor(texel.y / gridSize);
    float row = texel.y - sliceIndex * gridSize;
    float zT = row / max(gridSize - 1.0, 1.0);
    float z = mix(uSliceMin.y, uSliceMax.y, zT);
    float y = uSliceY + sliceIndex * uSliceYStep;

    vec4 distances = vec4(0.0);
    for (int k = 0; k < 4; k++) {
        float column = texel.x * 4.0 + float(k);
        if (column < gridSize) {
            distances[k] = sampleSliceDistance(column, z, y, gridSize);
        }
    }
    fragColor = distances;
}
