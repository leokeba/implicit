import { defineStudy, farField, filament } from 'implicit/study';

// Validation V7 (OPTICS-PLAN.md section 6): a coiled filament alone in the
// world. Its turns catch part of its own light; the share they catch is
// compared with an independent CPU Monte Carlo (scripts/coil-reference.mjs,
// a capsule chain instead of the shader's distance to the helix). A straight
// wire of the same length catches none, so the coil always gives out less.
const COILS = [
    // node scripts/coil-reference.mjs 0.08 0.3 0.12 12 4000000 → 44.885 % ± 0.025 %
    { label: 'Tight (Ø 0.3, pitch 0.12, wire 0.08)', wireDiameterMm: 0.08, coilDiameterMm: 0.3, pitchMm: 0.12, lengthMm: 12, backShare: 0.44885, backShareSigma: 0.00025 },
    // node scripts/coil-reference.mjs 0.05 0.4 0.2 8 4000000 → 20.742 % ± 0.020 %
    { label: 'Loose (Ø 0.4, pitch 0.2, wire 0.05)', wireDiameterMm: 0.05, coilDiameterMm: 0.4, pitchMm: 0.2, lengthMm: 8, backShare: 0.20742, backShareSigma: 0.0002 },
];

export default defineStudy({
    title: 'Validation V7: coil self-absorption',
    description: 'A coiled filament in an empty world. Checks the share of its light caught by its own turns against an independent CPU Monte Carlo.',

    params: {
        coil: { default: 0, options: COILS.map((coil) => coil.label), label: 'Coil', section: 'Setup' },
        photonBudgetM: { default: 100, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 7, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    build({ params }) {
        const coil = COILS[params.coil];
        return {
            emitters: [filament.helix({
                from: [0, -coil.lengthMm / 2, 0],
                to: [0, coil.lengthMm / 2, 0],
                wireDiameterMm: coil.wireDiameterMm,
                coilDiameterMm: coil.coilDiameterMm,
                pitchMm: coil.pitchMm,
                temperatureK: 2700,
                power: { electricalW: 25, radiatedFraction: 0.9 },
            })],
            sensors: [farField()],
            trace: { photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },

    checks({ params, readout }) {
        const coil = COILS[params.coil];
        const back = readout.events.find((share) => share.key === 'emitter');
        const share = back?.fraction ?? 0;
        const binomial = Math.sqrt((share * (1 - share)) / Math.max(1, readout.photons));
        return [
            {
                label: 'Caught by its own turns',
                expected: coil.backShare * 100,
                measured: share * 100,
                sigma: Math.hypot(binomial, coil.backShareSigma) * 100,
                unit: '%',
            },
        ];
    },
});
