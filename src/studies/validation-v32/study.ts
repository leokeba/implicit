import { cylinder } from 'implicit/shape';
import { bodyGlow, defineStudy, glowReadout, shapeBody, sphereSource, thinSheet, whiteLed, type GlowReadout } from 'implicit/study';

// Validation V32 (OPTICS-PLAN.md section 6): how bright a wall looks from
// outside. A small sphere sits in the middle of an open tube that reflects
// nothing, so each photon meets the wall once: the share T gets through, d of
// it diffusely. That part leaves the outer face, whose luminance is its
// exitance over π, the light landing on the inner face by the inverse square
// law. What goes straight through is not the wall's glow.
const RADIUS_MM = 40;
const HALF_HEIGHT_MM = 50;
const WALL_MM = 2;
const TRANSMITTANCE = 0.5;
const DIFFUSION = 0.6;
const ROWS = 24;

/** Mean of a map's rows [first, last), all around, with its standard error. */
function rowsMean(glow: GlowReadout, first: number, last: number): { value: number; sigma: number } {
    let sum = 0;
    let variance = 0;
    for (let bin = first * glow.binsU; bin < last * glow.binsU; bin++) {
        sum += glow.luminance[bin];
        variance += Number.isFinite(glow.relativeError[bin]) ? (glow.luminance[bin] * glow.relativeError[bin]) ** 2 : 0;
    }
    const count = (last - first) * glow.binsU;
    return { value: sum / count, sigma: Math.sqrt(variance) / count };
}

export default defineStudy({
    title: 'Validation V32: glow of a wall',
    description: 'A small source inside an open tube that lets half the light through, part of it straight. Checks how bright the outer face looks at mid-height and near the bottom, and the light it sends out in all, against the inverse square law.',

    params: {
        photonBudgetM: { default: 20, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 32, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    build({ params }) {
        const outer = RADIUS_MM + 2;
        return {
            bodies: [shapeBody({
                id: 'tube',
                shape: cylinder({ radius: RADIUS_MM, halfHeight: 2 * HALF_HEIGHT_MM }),
                shellMm: WALL_MM,
                boundsMm: { min: [-outer, -HALF_HEIGHT_MM, -outer], max: [outer, HALF_HEIGHT_MM, outer] },
                material: thinSheet({ reflectance: 0, transmittance: TRANSMITTANCE, diffusion: DIFFUSION }),
            })],
            emitters: [sphereSource({ center: [0, 0, 0], radiusMm: 0.5, spectrum: whiteLed(4000), power: { luminousLm: 1000 } })],
            sensors: [bodyGlow({ body: 'tube', bins: [24, ROWS] })],
            trace: { photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },

    checks({ readout, emission }) {
        const glow = glowReadout(readout, 'tube');
        const through = TRANSMITTANCE * DIFFUSION * emission.luminousLm;
        // The share of the light landing on the inner face below y; it leaves the outer face straight across.
        const inner = RADIUS_MM - WALL_MM / 2;
        const outer = RADIUS_MM + WALL_MM / 2;
        const below = (y: number): number => y / (2 * Math.hypot(y, inner));
        const rowMm = (2 * HALF_HEIGHT_MM) / ROWS;
        const luminance = (first: number, last: number): number => {
            const [y0, y1] = [first * rowMm - HALF_HEIGHT_MM, last * rowMm - HALF_HEIGHT_MM];
            return (through * (below(y1) - below(y0))) / (2 * Math.PI * outer * (y1 - y0) * 1e-6) / Math.PI;
        };
        const middle = rowsMean(glow, ROWS / 2 - 1, ROWS / 2 + 1);
        const low = rowsMean(glow, 2, 4);
        return [
            { label: 'Light leaving the outer face', expected: through * 2 * below(HALF_HEIGHT_MM), measured: glow.lumens, sigma: glow.lumensSigma, unit: 'lm' },
            { label: 'Glow at mid-height', expected: luminance(ROWS / 2 - 1, ROWS / 2 + 1), measured: middle.value, sigma: middle.sigma, unit: 'cd/m²' },
            { label: 'Glow near the bottom', expected: luminance(2, 4), measured: low.value, sigma: low.sigma, unit: 'cd/m²' },
        ];
    },
});
