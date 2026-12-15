import { defineStudy, farField, farFieldReadout, led, measure, planck, sphereSource } from 'implicit/study';

// Validation V8 (OPTICS-PLAN.md section 6): several emitters in one world. A
// grey-body sphere sends half its light down and half up; a grid of white
// LED dies, far to its side, faces straight up. Each photon picks its emitter
// in proportion to the in-band flux and its wavelength from that emitter's
// spectrum, so the lower hemisphere must hold half the sphere's lumens and
// the upper one the other half plus all of the grid's. The two kinds of
// source sit edge-on to each other, so neither shades the other measurably.
export default defineStudy({
    title: 'Validation V8: several emitters',
    description: 'A grey-body sphere and an upward LED grid in one world. Checks each hemisphere of the far field against the lumens of the sources that light it.',

    params: {
        gridLm: { default: 400, min: 10, max: 5000, step: 10, unit: 'lm', label: 'Grid flux', section: 'Setup' },
        temperatureK: { default: 2700, min: 1500, max: 3500, step: 50, unit: 'K', label: 'Sphere temperature', section: 'Setup' },
        photonBudgetM: { default: 200, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 8, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    build({ params }) {
        return {
            emitters: [
                sphereSource({
                    center: [-50, 0, 0],
                    radiusMm: 0.5,
                    spectrum: planck(params.temperatureK),
                    power: { electricalW: 25, radiatedFraction: 0.9 },
                }),
                ...led.grid({
                    center: [50, 0, 0],
                    normal: [0, 1, 0],
                    count: [2, 2],
                    pitchMm: 4,
                    diameterMm: 2,
                    cct: 4000,
                    power: { luminousLm: params.gridLm },
                }),
            ],
            sensors: [farField()],
            trace: { photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },

    checks({ readout, emission }) {
        const far = farFieldReadout(readout);
        const [sphereLm, ...dieLm] = emission.emitterLm;
        const gridLm = dieLm.reduce((total, lumens) => total + lumens, 0);
        const lower = measure.farFieldBand(far, 0, 90);
        const upper = measure.farFieldBand(far, 90, 180);
        return [
            {
                label: 'Lower hemisphere (sphere only)',
                expected: sphereLm / 2,
                measured: lower.lumens,
                sigma: lower.lumensSigma,
                unit: 'lm',
            },
            {
                label: 'Upper hemisphere (sphere and grid)',
                expected: sphereLm / 2 + gridLm,
                measured: upper.lumens,
                sigma: upper.lumensSigma,
                unit: 'lm',
            },
        ];
    },
});
