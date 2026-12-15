import { absorber, analytic, defineStudy, farField, glslBody, plane, planck, planeReadout, planeSensor, portal, sphereSource } from 'implicit/study';

// Validation V10 (OPTICS-PLAN.md section 6): V3's screen with a hole, the
// hole small and far, and a portal over it. Half the photons are aimed at
// the hole and weighted, so the flux through it and the centre illuminance
// must still match the closed forms, and the weights must still add up to
// all the light emitted. results() reports how much the portal saved.
const SCREEN_GLSL = `
float field(vec3 p) {
    float slab = abs(p.y) - uThicknessMm * 0.5;
    float hole = uHoleRadiusMm - length(p.xz);
    return max(slab, hole);
}
`;

export default defineStudy({
    title: 'Validation V10: portal sampling',
    description: 'A small sphere source far above a small hole in an absorbing screen, with half the photons aimed at the hole. Checks that the weighted photons still give the closed-form flux and illuminance, and that every emitted lumen is accounted for.',

    params: {
        sourceHeightMm: { default: 100, min: 5, max: 500, step: 1, unit: 'mm', label: 'Source above screen', section: 'Setup' },
        holeRadiusMm: { default: 5, min: 1, max: 100, step: 0.5, unit: 'mm', label: 'Hole radius', section: 'Setup' },
        receiverDropMm: { default: 100, min: 5, max: 1000, step: 1, unit: 'mm', label: 'Receiver below screen', section: 'Setup' },
        portalShare: { default: 0.5, min: 0.05, max: 0.95, step: 0.05, label: 'Share aimed at the hole', section: 'Setup' },
        bins: { default: 64, min: 16, max: 512, step: 16, label: 'Bins', section: 'Setup' },
        photonBudgetM: { default: 100, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 10, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    build({ params }) {
        const height = params.sourceHeightMm;
        const thickness = 0.02;
        const litRadius = ((height + params.receiverDropMm) * params.holeRadiusMm) / height;
        const screenHalf = Math.max(200, 4 * litRadius);
        return {
            bodies: [
                glslBody({
                    id: 'screen',
                    glsl: SCREEN_GLSL,
                    uniforms: { uThicknessMm: thickness, uHoleRadiusMm: params.holeRadiusMm },
                    boundsMm: { min: [-screenHalf, -thickness, -screenHalf], max: [screenHalf, thickness, screenHalf] },
                    material: absorber(),
                    transform: { translateMm: [0, -height, 0] },
                }),
            ],
            emitters: [sphereSource({
                center: [0, 0, 0],
                radiusMm: 0.5,
                spectrum: planck(2700),
                power: { electricalW: 25, radiatedFraction: 0.9 },
            })],
            sensors: [
                plane({
                    center: [0, -(height + params.receiverDropMm), 0],
                    normal: [0, 1, 0],
                    sizeMm: [2.6 * litRadius, 2.6 * litRadius],
                    bins: [params.bins, params.bins],
                }),
                farField(),
            ],
            trace: {
                photonBudget: params.photonBudgetM * 1e6,
                seed: params.seed,
                portal: portal({ center: [0, -height, 0], radiusMm: params.holeRadiusMm + 0.05, share: params.portalShare }),
            },
        };
    },

    checks({ params, world, readout, emission }) {
        const receiver = planeReadout(readout, 'receiver');
        const throughHole = analytic.apertureFraction(params.holeRadiusMm, params.sourceHeightMm + 0.01);
        return [
            {
                label: 'Flux through the hole',
                expected: emission.luminousLm * throughHole,
                measured: receiver.lumens,
                sigma: receiver.lumensSigma,
                unit: 'lm',
            },
            {
                label: 'Centre illuminance',
                expected: analytic.isotropicCentreLux(emission.luminousLm, planeSensor(world, 'receiver'), params.sourceHeightMm + params.receiverDropMm),
                measured: receiver.centreLux,
                sigma: receiver.centreLuxSigma,
                unit: 'lx',
            },
            {
                label: 'All light accounted for',
                expected: emission.luminousLm,
                measured: readout.tracedLm,
                sigma: readout.tracedLmSigma,
                unit: 'lm',
            },
        ];
    },

    results({ params, readout, emission }) {
        const receiver = planeReadout(readout, 'receiver');
        const p = analytic.apertureFraction(params.holeRadiusMm, params.sourceHeightMm + 0.01);
        // Without a portal each photon reaches the receiver with probability p:
        // σ = Φ √(p (1 − p) / N), ignoring the spread of Y over wavelengths.
        const analogSigma = emission.luminousLm * Math.sqrt((p * (1 - p)) / Math.max(1, readout.photons));
        return [
            { label: 'Photons through the hole', value: (readout.events.find((share) => share.key === 'sensor')?.photons ?? 0) / Math.max(1, readout.photons) * 100, unit: '%' },
            { label: 'Variance reduction on the hole flux', value: (analogSigma / Math.max(1e-30, receiver.lumensSigma)) ** 2, unit: '×' },
        ];
    },
});
