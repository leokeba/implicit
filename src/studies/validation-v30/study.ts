import { cylinder } from 'implicit/shape';
import { bodyHeat, defineStudy, heatReadout, planck, shapeBody, spectral, sphereSource, thinSheet, type HeatReadout } from 'implicit/study';

// Validation V30 (OPTICS-PLAN.md section 6): the heat a body absorbs, light
// and infrared. A small grey-body sphere sits in the middle of an open tube
// whose wall lets the visible through and, more and more of it from 600 to
// 2000 nm, absorbs the infrared; nothing is reflected, so each photon meets
// the wall once. The absorbed share follows from Planck's law, integrated
// here on its own grid, and the pattern from the inverse square law.
const RADIUS_MM = 40;
const HALF_HEIGHT_MM = 50;
const WALL_MM = 0.4;
const SOURCE_W = 40;
const ROWS = 24;
const COLUMNS = 24;

const CLEAR_TO_NM = 600;
const OPAQUE_FROM_NM = 2000;
const absorbed = (nm: number): number => Math.min(1, Math.max(0, (nm - CLEAR_TO_NM) / (OPAQUE_FROM_NM - CLEAR_TO_NM)));

/** The share of a grey body's radiation the wall absorbs, up to the thermal band's end (50 µm). */
function absorbedShare(temperatureK: number): number {
    const steps = 40_000;
    const [from, to] = [Math.log(100), Math.log(1e6)];
    let total = 0;
    let taken = 0;
    for (let step = 0; step < steps; step++) {
        const nm = Math.exp(from + ((step + 0.5) * (to - from)) / steps);
        // Planck's radiance per ln λ, up to a constant.
        const power = nm ** -4 / Math.expm1(1.438776877e7 / (nm * temperatureK));
        total += power;
        taken += nm < 50_000 ? power * absorbed(nm) : 0;
    }
    return taken / total;
}

/** Mean of a map's rows [first, last), all around, with its standard error. */
function rowsMean(heat: HeatReadout, first: number, last: number): { value: number; sigma: number } {
    let sum = 0;
    let variance = 0;
    for (let bin = first * heat.binsU; bin < last * heat.binsU; bin++) {
        sum += heat.wattsPerM2[bin];
        variance += Number.isFinite(heat.relativeError[bin]) ? (heat.wattsPerM2[bin] * heat.relativeError[bin]) ** 2 : 0;
    }
    const count = (last - first) * heat.binsU;
    return { value: sum / count, sigma: Math.sqrt(variance) / count };
}

export default defineStudy({
    title: 'Validation V30: heat on a wall',
    description: 'A grey-body sphere inside a tube that is clear to the visible and absorbs the infrared. Checks the absorbed power, and how much of it lands per m² at mid-height and near the ends, against Planck\'s law and the inverse square law.',

    params: {
        temperatureK: { default: 2700, min: 1500, max: 6500, step: 50, unit: 'K', label: 'Temperature', section: 'Setup' },
        photonBudgetM: { default: 20, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 30, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    build({ params }) {
        const outer = RADIUS_MM + 1;
        return {
            bodies: [shapeBody({
                id: 'tube',
                shape: cylinder({ radius: RADIUS_MM, halfHeight: 2 * HALF_HEIGHT_MM }),
                shellMm: WALL_MM,
                boundsMm: { min: [-outer, -HALF_HEIGHT_MM, -outer], max: [outer, HALF_HEIGHT_MM, outer] },
                material: thinSheet({ reflectance: 0, transmittance: spectral([[CLEAR_TO_NM, 1], [OPAQUE_FROM_NM, 0]]), diffusion: 0 }),
            })],
            emitters: [sphereSource({ center: [0, 0, 0], radiusMm: 0.5, spectrum: planck(params.temperatureK), power: { electricalW: SOURCE_W, radiatedFraction: 1 } })],
            sensors: [bodyHeat({ body: 'tube', bins: [COLUMNS, ROWS] })],
            trace: { band: 'thermal', photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },

    checks({ params, readout }) {
        const heat = heatReadout(readout, 'tube');
        const watts = SOURCE_W * absorbedShare(params.temperatureK);
        // Light lands on the inner face; the area is the wall's, at mid-thickness.
        const inner = RADIUS_MM - WALL_MM / 2;
        const below = (y: number): number => y / (2 * Math.hypot(y, inner));
        const rowMm = (2 * HALF_HEIGHT_MM) / ROWS;
        const density = (first: number, last: number): number => {
            const [y0, y1] = [first * rowMm - HALF_HEIGHT_MM, last * rowMm - HALF_HEIGHT_MM];
            return (watts * (below(y1) - below(y0))) / (2 * Math.PI * RADIUS_MM * (y1 - y0) * 1e-6);
        };
        const middle = rowsMean(heat, ROWS / 2 - 1, ROWS / 2 + 1);
        const low = rowsMean(heat, 2, 4);
        return [
            { label: 'Absorbed power', expected: watts * 2 * below(HALF_HEIGHT_MM), measured: heat.watts, sigma: heat.wattsSigma, unit: 'W' },
            { label: 'Heat load at mid-height', expected: density(ROWS / 2 - 1, ROWS / 2 + 1), measured: middle.value, sigma: middle.sigma, unit: 'W/m²' },
            { label: 'Heat load near the bottom', expected: density(2, 4), measured: low.value, sigma: low.sigma, unit: 'W/m²' },
        ];
    },
});
