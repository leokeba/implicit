import { analytic, defineStudy, lambertDisc, plane, planeReadout, planeSensor, whiteLed } from 'implicit/study';

// Validation V2 (OPTICS-PLAN.md section 6): a Lambertian disc facing a
// coaxial receiver. With the disc's radius comparable to the distance, the
// centre illuminance is well off the inverse-square law, so this checks disc
// sampling and cosine emission rather than distance alone.
export default defineStudy({
    title: 'Validation V2: Lambertian disc',
    description: 'A white-LED disc facing a coaxial receiver plane. Checks the centre illuminance against E = M a² / (a² + h²), M = Φ / (πa²).',

    params: {
        radiusMm: { default: 50, min: 1, max: 200, step: 1, unit: 'mm', label: 'Disc radius', section: 'Setup' },
        distanceMm: { default: 100, min: 10, max: 2000, step: 1, unit: 'mm', label: 'Distance', section: 'Setup' },
        sizeMm: { default: 400, min: 10, max: 4000, step: 10, unit: 'mm', label: 'Receiver size', section: 'Setup' },
        bins: { default: 128, min: 16, max: 512, step: 16, label: 'Bins', section: 'Setup' },
        cct: { default: 4000, min: 2200, max: 6500, step: 100, unit: 'K', label: 'CCT', section: 'Setup' },
        photonBudgetM: { default: 300, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 2, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    build({ params }) {
        return {
            body: null,
            emitter: lambertDisc({
                center: [0, 0, 0],
                normal: [0, -1, 0],
                radiusMm: params.radiusMm,
                spectrum: whiteLed(params.cct),
                power: { luminousLm: 1000 },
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
        return [
            {
                label: 'Centre illuminance',
                expected: analytic.lambertDiscCentreLux(emission.luminousLm, params.radiusMm, planeSensor(world, 'receiver'), params.distanceMm),
                measured: receiver.centreLux,
                sigma: receiver.centreLuxSigma,
                unit: 'lx',
            },
        ];
    },
});
