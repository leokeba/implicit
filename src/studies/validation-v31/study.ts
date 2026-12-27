import { sphere } from 'implicit/shape';
import { bodyHeat, defineStudy, heatReadout, measuredSpectrum, shapeBody, spectral, sphereSource, thinSheet } from 'implicit/study';

// Validation V31 (OPTICS-PLAN.md section 6): a source with a measured
// spectrum. Its table is a triangle over 450–650 nm peaking at 500, and the
// globe around it absorbs the share (λ − 450) / 200, so the absorbed share
// is the triangle's centroid read on that line: (450 + 500 + 650) / 3 nm.
const [START_NM, PEAK_NM, END_NM] = [450, 500, 650];
const RADIUS_MM = 40;
const WALL_MM = 0.4;
const SOURCE_W = 5;

export default defineStudy({
    title: 'Validation V31: a measured spectrum',
    description: 'A sphere with a tabulated spectrum inside a globe that absorbs more towards the red. Checks the absorbed power and heat load against the table\'s centroid, and the traced lumens against the table\'s.',

    params: {
        photonBudgetM: { default: 20, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 31, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    build({ params }) {
        const outer = RADIUS_MM + 1;
        return {
            bodies: [shapeBody({
                id: 'globe',
                shape: sphere({ radius: RADIUS_MM }),
                shellMm: WALL_MM,
                boundsMm: { min: [-outer, -outer, -outer], max: [outer, outer, outer] },
                material: thinSheet({ reflectance: 0, transmittance: spectral([[START_NM, 1], [END_NM, 0]]), diffusion: 0 }),
            })],
            emitters: [sphereSource({
                center: [0, 0, 0],
                radiusMm: 0.5,
                spectrum: measuredSpectrum([[START_NM, 0], [PEAK_NM, 1], [END_NM, 0]]),
                power: { radiantW: SOURCE_W },
            })],
            sensors: [bodyHeat({ body: 'globe', bins: [12, 12] })],
            trace: { photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },

    checks({ readout, emission }) {
        const heat = heatReadout(readout, 'globe');
        const watts = (SOURCE_W * ((START_NM + PEAK_NM + END_NM) / 3 - START_NM)) / (END_NM - START_NM);
        return [
            { label: 'Absorbed power', expected: watts, measured: heat.watts, sigma: heat.wattsSigma, unit: 'W' },
            {
                label: 'Mean heat load',
                expected: watts / (4 * Math.PI * RADIUS_MM ** 2 * 1e-6),
                measured: heat.meanWattsPerM2,
                sigma: heat.meanWattsPerM2 * Math.hypot(heat.wattsSigma / heat.watts, heat.areaSigmaM2 / heat.areaM2),
                unit: 'W/m²',
            },
            { label: 'Traced luminous flux', expected: emission.luminousLm, measured: readout.tracedLm, sigma: readout.tracedLmSigma, unit: 'lm' },
        ];
    },
});
