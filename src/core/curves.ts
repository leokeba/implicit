/**
 * Profile curves (SHAPE-AUTHORING-PLAN.md Phase S1): a value as a function of
 * one parameter (usually height), given as points [t, value] with t strictly
 * increasing. One evaluator, written twice: `evaluateCurve` in TypeScript
 * (for editors and, later, the shape compiler) and `buildCurveGlsl` for
 * shaders. Keep them in step.
 *
 * - 'smooth': monotone piecewise cubic (PCHIP, Fritsch-Butland tangents).
 *   It passes through every point and never overshoots them, so a radius
 *   stays between its neighbouring points' values.
 * - 'linear': straight segments.
 *
 * Outside its points the curve holds its end values.
 *
 * Each point travels as two scalar uniforms, `<key>_t<i>` and `<key>_v<i>`,
 * holding exactly the numbers in the file; tangents are computed in GLSL.
 */

export type CurvePoint = [number, number];
export type CurveInterpolation = 'smooth' | 'linear';

export const CURVE_INTERPOLATIONS: readonly CurveInterpolation[] = ['smooth', 'linear'];
export const MIN_CURVE_POINTS = 2;
/** The point count is structural (it shapes the GLSL), and each point costs two uniforms. */
export const MAX_CURVE_POINTS = 24;

export function curveUniformName(key: string, axis: 't' | 'v', index: number): string {
    return `${key}_${axis}${index}`;
}

/** Every uniform a curve of `count` points reads, in point order. */
export function curveUniformNames(key: string, count: number): string[] {
    const names: string[] = [];
    for (let index = 0; index < count; index++) {
        names.push(curveUniformName(key, 't', index), curveUniformName(key, 'v', index));
    }
    return names;
}

export function curveUniformValues(key: string, points: readonly CurvePoint[]): Record<string, number> {
    const values: Record<string, number> = {};
    points.forEach(([t, value], index) => {
        values[curveUniformName(key, 't', index)] = t;
        values[curveUniformName(key, 'v', index)] = value;
    });
    return values;
}

/** Why `points` cannot be a curve, or null when they can. */
export function describeCurvePointsProblem(points: unknown): string | null {
    if (!Array.isArray(points)) {
        return 'points must be an array of [t, value] pairs';
    }
    if (points.length < MIN_CURVE_POINTS || points.length > MAX_CURVE_POINTS) {
        return `needs ${MIN_CURVE_POINTS} to ${MAX_CURVE_POINTS} points (has ${points.length})`;
    }
    for (let index = 0; index < points.length; index++) {
        const point = points[index];
        if (!Array.isArray(point) || point.length !== 2 || !point.every((value) => typeof value === 'number' && Number.isFinite(value))) {
            return `point ${index + 1} must be a [t, value] pair of finite numbers`;
        }
        if (index > 0 && !(point[0] > (points[index - 1] as CurvePoint)[0])) {
            return `point ${index + 1}: t must increase from point to point`;
        }
    }
    return null;
}

export function evaluateCurve(points: readonly CurvePoint[], interpolation: CurveInterpolation, t: number): number {
    const count = points.length;
    if (t <= points[0][0]) {
        return points[0][1];
    }
    if (t >= points[count - 1][0]) {
        return points[count - 1][1];
    }

    let i = 0;
    for (let k = 1; k < count - 1; k++) {
        if (t >= points[k][0]) {
            i = k;
        }
    }

    const [t0, v0] = points[i];
    const [t1, v1] = points[i + 1];
    const h = t1 - t0;
    const s = (t - t0) / h;
    if (interpolation === 'linear') {
        return v0 + (v1 - v0) * s;
    }

    const d = (v1 - v0) / h;
    let m0 = d;
    let m1 = d;
    if (count > 2) {
        if (i > 0) {
            const hPrev = t0 - points[i - 1][0];
            m0 = pchipInner(hPrev, h, (v0 - points[i - 1][1]) / hPrev, d);
        } else {
            const hNext = points[2][0] - t1;
            m0 = pchipEnd(h, hNext, d, (points[2][1] - v1) / hNext);
        }
        if (i + 1 < count - 1) {
            const hNext = points[i + 2][0] - t1;
            m1 = pchipInner(h, hNext, d, (points[i + 2][1] - v1) / hNext);
        } else {
            const hPrev = t0 - points[i - 1][0];
            m1 = pchipEnd(h, hPrev, d, (v0 - points[i - 1][1]) / hPrev);
        }
    }
    return hermite(v0, v1, m0, m1, h, s);
}

function pchipInner(hPrev: number, hNext: number, dPrev: number, dNext: number): number {
    if (dPrev * dNext <= 0) {
        return 0;
    }
    const w1 = 2 * hNext + hPrev;
    const w2 = hNext + 2 * hPrev;
    return (w1 + w2) / (w1 / dPrev + w2 / dNext);
}

/** End tangent from the end interval (h0, d0) and the one next to it (h1, d1). */
function pchipEnd(h0: number, h1: number, d0: number, d1: number): number {
    const m = ((2 * h0 + h1) * d0 - h0 * d1) / (h0 + h1);
    if (Math.sign(m) !== Math.sign(d0)) {
        return 0;
    }
    if (Math.sign(d0) !== Math.sign(d1) && Math.abs(m) > Math.abs(3 * d0)) {
        return 3 * d0;
    }
    return m;
}

function hermite(v0: number, v1: number, m0: number, m1: number, h: number, s: number): number {
    const s2 = s * s;
    const s3 = s2 * s;
    return (2 * s3 - 3 * s2 + 1) * v0
        + (s3 - 2 * s2 + s) * h * m0
        + (-2 * s3 + 3 * s2) * v1
        + (s3 - s2) * h * m1;
}

/** GLSL helpers shared by every curve function; emit once, before them. */
export const CURVE_GLSL_HELPERS = `float implicitCurvePchipInner(float hPrev, float hNext, float dPrev, float dNext) {
    if (dPrev * dNext <= 0.0) {
        return 0.0;
    }
    float w1 = 2.0 * hNext + hPrev;
    float w2 = hNext + 2.0 * hPrev;
    return (w1 + w2) / (w1 / dPrev + w2 / dNext);
}

float implicitCurvePchipEnd(float h0, float h1, float d0, float d1) {
    float m = ((2.0 * h0 + h1) * d0 - h0 * d1) / (h0 + h1);
    if (sign(m) != sign(d0)) {
        return 0.0;
    }
    if (sign(d0) != sign(d1) && abs(m) > abs(3.0 * d0)) {
        return 3.0 * d0;
    }
    return m;
}

float implicitCurveHermite(float v0, float v1, float m0, float m1, float h, float s) {
    float s2 = s * s;
    float s3 = s2 * s;
    return (2.0 * s3 - 3.0 * s2 + 1.0) * v0
        + (s3 - 2.0 * s2 + s) * h * m0
        + (-2.0 * s3 + 3.0 * s2) * v1
        + (s3 - s2) * h * m1;
}`;

/** `float <key>(float t)` for a manifest curve, reading its point uniforms (declared elsewhere). */
export function buildCurveGlsl(key: string, count: number, interpolation: CurveInterpolation): string {
    return buildCurveFunctionGlsl(
        key,
        Array.from({ length: count }, (_, index) => curveUniformName(key, 't', index)),
        Array.from({ length: count }, (_, index) => curveUniformName(key, 'v', index)),
        interpolation,
    );
}

/** `float <name>(float t)` over points given as GLSL expressions (uniform names, slots). */
export function buildCurveFunctionGlsl(name: string, tExpressions: string[], valueExpressions: string[], interpolation: CurveInterpolation): string {
    const count = tExpressions.length;
    const last = count - 1;
    const lines = [
        `float ${name}(float t) {`,
        `    float ts[${count}] = float[${count}](${tExpressions.join(', ')});`,
        `    float vs[${count}] = float[${count}](${valueExpressions.join(', ')});`,
        `    if (t <= ts[0]) {`,
        `        return vs[0];`,
        `    }`,
        `    if (t >= ts[${last}]) {`,
        `        return vs[${last}];`,
        `    }`,
        `    int i = 0;`,
        `    for (int k = 1; k < ${last}; k++) {`,
        `        if (t >= ts[k]) {`,
        `            i = k;`,
        `        }`,
        `    }`,
        `    float h = ts[i + 1] - ts[i];`,
        `    float s = (t - ts[i]) / h;`,
    ];

    if (interpolation === 'linear') {
        lines.push(`    return mix(vs[i], vs[i + 1], s);`);
    } else {
        lines.push(
            `    float d = (vs[i + 1] - vs[i]) / h;`,
            `    float m0 = d;`,
            `    float m1 = d;`,
        );
        if (count > 2) {
            lines.push(
                `    if (i > 0) {`,
                `        float hPrev = ts[i] - ts[i - 1];`,
                `        m0 = implicitCurvePchipInner(hPrev, h, (vs[i] - vs[i - 1]) / hPrev, d);`,
                `    } else {`,
                `        float hNext = ts[2] - ts[1];`,
                `        m0 = implicitCurvePchipEnd(h, hNext, d, (vs[2] - vs[1]) / hNext);`,
                `    }`,
                `    if (i + 1 < ${last}) {`,
                `        float hNext = ts[i + 2] - ts[i + 1];`,
                `        m1 = implicitCurvePchipInner(h, hNext, d, (vs[i + 2] - vs[i + 1]) / hNext);`,
                `    } else {`,
                `        float hPrev = ts[i] - ts[i - 1];`,
                `        m1 = implicitCurvePchipEnd(h, hPrev, d, (vs[i] - vs[i - 1]) / hPrev);`,
                `    }`,
            );
        }
        lines.push(`    return implicitCurveHermite(vs[i], vs[i + 1], m0, m1, h, s);`);
    }

    lines.push('}');
    return lines.join('\n');
}
