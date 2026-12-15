/**
 * Sphere-tracing step scales by height band, shared by the viewport and the
 * light tracer.
 *
 * A shape program's distance bound L is computed over the whole slicing box
 * and per horizontal band of it (shape/bounds.ts). A loose feature (a thread,
 * a shoulder) then only shrinks the steps near its own height. Stepping by
 * d / L_band is safe as long as the step stays where L_band holds, so each
 * band packs:
 *
 * - x: 1 / max(L of the band and its two neighbours);
 * - y, z: the heights of the nearest bands below and above whose L exceeds
 *   that (±BAND_OPEN when there is none). A step is capped so it ends
 *   before either: it is at least a band high, because the neighbours are
 *   covered by x.
 *
 * Outside the band range the scene's global bound applies, as before.
 */

export const STEP_BAND_COUNT = 32;

/** "No tighter band this way": far beyond any scene. */
const BAND_OPEN = 1e9;

export interface StepBands {
    minY: number;
    maxY: number;
    /** L per band, STEP_BAND_COUNT of them, evenly from minY to maxY. */
    lipschitz: number[];
}

/**
 * The packed vec4 per band (see the module comment). `toScale` turns an L
 * into the step factor the shader multiplies by (the viewport keeps a 0.9
 * margin, the tracer uses 1 / L); `bands` null fills every band with `fallback`.
 */
export function packStepBands(bands: StepBands | null, fallback: number, toScale: (lipschitz: number) => number): Float32Array {
    const data = new Float32Array(STEP_BAND_COUNT * 4);
    const values = bands?.lipschitz.length === STEP_BAND_COUNT ? bands.lipschitz : null;
    const height = bands ? (bands.maxY - bands.minY) / STEP_BAND_COUNT : 0;
    for (let index = 0; index < STEP_BAND_COUNT; index++) {
        if (!values || !bands || !(height > 0)) {
            data.set([toScale(fallback), -BAND_OPEN, BAND_OPEN, 0], index * 4);
            continue;
        }
        const widened = Math.max(values[Math.max(0, index - 1)], values[index], values[Math.min(STEP_BAND_COUNT - 1, index + 1)]);
        let below = -BAND_OPEN;
        for (let other = index - 2; other >= 0; other--) {
            if (values[other] > widened) {
                below = bands.minY + (other + 1) * height;
                break;
            }
        }
        let above = BAND_OPEN;
        for (let other = index + 2; other < STEP_BAND_COUNT; other++) {
            if (values[other] > widened) {
                above = bands.minY + other * height;
                break;
            }
        }
        data.set([toScale(widened), below, above, 0], index * 4);
    }
    return data;
}

/** Bands from minY to maxY; with no bands, a range no point is in. */
export function stepBandRange(bands: StepBands | null): { minY: number; height: number } {
    return bands && bands.maxY > bands.minY
        ? { minY: bands.minY, height: (bands.maxY - bands.minY) / STEP_BAND_COUNT }
        : { minY: BAND_OPEN, height: 1 };
}
