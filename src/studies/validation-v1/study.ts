import { analytic, defineStudy, plane, planck, planeReadout, planeSensor, sphereSource } from 'implicit/study';

// Validation V1 (OPTICS-PLAN.md section 6): a small isotropic source over an
// absorbing plane, nothing else in the world. Run it after any change under
// src/optics/: both checks should stay within 3 sigma.
export default defineStudy({
    title: 'Validation V1: inverse square',
    description: 'A small isotropic sphere over a receiver plane in an empty world. Checks the centre illuminance against E = Φ/(4πd²) and the captured flux against the plane\'s solid angle.',

    params: {
        distanceMm: { default: 150, min: 10, max: 2000, step: 1, unit: 'mm', label: 'Distance', section: 'Setup' },
        sizeMm: { default: 400, min: 10, max: 4000, step: 10, unit: 'mm', label: 'Receiver size', section: 'Setup' },
        bins: { default: 128, min: 16, max: 512, step: 16, label: 'Bins', section: 'Setup' },
        temperatureK: { default: 2700, min: 1500, max: 6500, step: 50, unit: 'K', label: 'Temperature', section: 'Setup' },
        photonBudgetM: { default: 300, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 1, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    build({ params }) {
        return {
            body: null,
            emitter: sphereSource({
                center: [0, 0, 0],
                radiusMm: 1,
                spectrum: planck(params.temperatureK),
                power: { electricalW: 25, radiatedFraction: 0.9 },
            }),
            sensors: [
                plane({
                    center: [0, -params.distanceMm, 0],
                    normal: [0, 1, 0],
                    sizeMm: [params.sizeMm, params.sizeMm],
                    bins: [params.bins, params.bins],
                }),
            ],
            trace: { photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },

    checks({ params, world, readout, emission }) {
        const receiver = planeReadout(readout, 'receiver');
        const fraction = analytic.isotropicRectangleFraction(params.sizeMm, params.sizeMm, params.distanceMm);
        return [
            {
                label: 'Centre illuminance',
                expected: analytic.isotropicCentreLux(emission.luminousLm, planeSensor(world, 'receiver'), params.distanceMm),
                measured: receiver.centreLux,
                sigma: receiver.centreLuxSigma,
                unit: 'lx',
            },
            {
                label: 'Flux on the receiver',
                expected: emission.luminousLm * fraction,
                measured: receiver.lumens,
                sigma: receiver.lumensSigma,
                unit: 'lm',
            },
        ];
    },
});
