// Helpers for cell_vase's glsl.field step. A shape program compiles its own
// mapScene; this file only holds functions its glsl.field steps call.

const float CELLS_AROUND = 9.0;
const float CELLS_UP = 5.0;

// One feature point per cell, kept inside its cell so a 3 × 3 search finds
// the two nearest. The column wraps, so the cells close around the axis.
vec2 cellFeature(vec2 cell) {
    vec2 key = vec2(mod(cell.x, CELLS_AROUND), cell.y);
    vec2 h = vec2(dot(key, vec2(127.1, 311.7)), dot(key, vec2(269.5, 183.3)));
    return cell + 0.15 + 0.7 * fract(sin(h) * 43758.5453);
}

// Distance to the nearest cell border, as F2 − F1 in cell units: 0 on the
// borders, rising towards the cell centres. uv is (turn in [0, 1), height in
// [0, 1]), as glsl.field passes it with space: 'surface'.
float cellEdges(vec2 uv) {
    vec2 s = vec2(uv.x * CELLS_AROUND, uv.y * CELLS_UP);
    vec2 base = floor(s);
    float f1 = 8.0;
    float f2 = 8.0;
    for (int j = -1; j <= 1; j++) {
        for (int i = -1; i <= 1; i++) {
            vec2 d = cellFeature(base + vec2(float(i), float(j))) - s;
            float distance2 = dot(d, d);
            if (distance2 < f1) {
                f2 = f1;
                f1 = distance2;
            } else if (distance2 < f2) {
                f2 = distance2;
            }
        }
    }
    return sqrt(f2) - sqrt(f1);
}
