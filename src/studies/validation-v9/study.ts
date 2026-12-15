import { defineStudy, farField, filament } from 'implicit/study';

// Validation V9 (OPTICS-PLAN.md section 6): a bent filament alone in the
// world. The inside of the bend sees the rest of the wire, so it catches a
// little of its own light; the share is compared with an independent CPU
// Monte Carlo (scripts/arc-reference.mjs, a capsule chain instead of the
// shader's exact distance to the arc).
const ARCS = [
    // node scripts/arc-reference.mjs 0.1 0.3 300 8000000 → 3.012 % ± 0.006 %
    { label: 'Hairpin (300°, radius 0.3, wire 0.1)', wireDiameterMm: 0.1, arcRadiusMm: 0.3, sweepDeg: 300, backShare: 0.03012, backShareSigma: 0.00006 },
    // node scripts/arc-reference.mjs 0.1 0.5 180 8000000 → 1.020 % ± 0.004 %
    { label: 'Half ring (180°, radius 0.5, wire 0.1)', wireDiameterMm: 0.1, arcRadiusMm: 0.5, sweepDeg: 180, backShare: 0.0102, backShareSigma: 0.00004 },
];

export default defineStudy({
    title: 'Validation V9: bent filament self-absorption',
    description: 'A filament bent along a circular arc, in an empty world. Checks the share of its light caught by the wire itself against an independent CPU Monte Carlo.',

    params: {
        arc: { default: 0, options: ARCS.map((arc) => arc.label), label: 'Arc', section: 'Setup' },
        photonBudgetM: { default: 100, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 9, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    build({ params }) {
        const arc = ARCS[params.arc];
        const point = (deg: number): [number, number, number] => {
            const rad = (deg * Math.PI) / 180;
            return [arc.arcRadiusMm * Math.cos(rad), arc.arcRadiusMm * Math.sin(rad), 0];
        };
        return {
            emitters: [filament.arc({
                from: point(0),
                through: point(arc.sweepDeg / 2),
                to: point(arc.sweepDeg),
                wireDiameterMm: arc.wireDiameterMm,
                temperatureK: 2700,
                power: { electricalW: 25, radiatedFraction: 0.9 },
            })],
            sensors: [farField()],
            trace: { photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },

    checks({ params, readout }) {
        const arc = ARCS[params.arc];
        const back = readout.events.find((share) => share.key === 'emitter');
        const share = back?.fraction ?? 0;
        const binomial = Math.sqrt((share * (1 - share)) / Math.max(1, readout.photons));
        return [
            {
                label: 'Caught by the wire itself',
                expected: arc.backShare * 100,
                measured: share * 100,
                sigma: Math.hypot(binomial, arc.backShareSigma) * 100,
                unit: '%',
            },
        ];
    },
});
