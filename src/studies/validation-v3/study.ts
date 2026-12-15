import { absorber, analytic, defineStudy, farField, glslBody, plane, planck, planeReadout, planeSensor, sphereSource } from 'implicit/study';

// Validation V3 (OPTICS-PLAN.md section 6): a small sphere source above an
// absorbing screen with a circular hole, a receiver below. Exercises a
// study's own GLSL body: the flux through the hole has a closed form, and
// the receiver's centre sees the source as if the screen were not there.
const SCREEN_GLSL = `
float field(vec3 p) {
    float slab = abs(p.y) - uThicknessMm * 0.5;
    float hole = uHoleRadiusMm - length(p.xz);
    return max(slab, hole);
}
`;

export default defineStudy({
    title: 'Validation V3: aperture',
    description: 'A small sphere source over an absorbing screen with a round hole, receiver below. Checks the flux through the hole against the aperture\'s solid angle, and the centre illuminance against the unobstructed inverse square.',

    params: {
        sourceHeightMm: { default: 50, min: 5, max: 500, step: 1, unit: 'mm', label: 'Source above screen', section: 'Setup' },
        holeRadiusMm: { default: 10, min: 1, max: 100, step: 0.5, unit: 'mm', label: 'Hole radius', section: 'Setup' },
        receiverDropMm: { default: 100, min: 5, max: 1000, step: 1, unit: 'mm', label: 'Receiver below screen', section: 'Setup' },
        bins: { default: 128, min: 16, max: 512, step: 16, label: 'Bins', section: 'Setup' },
        photonBudgetM: { default: 300, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 3, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    build({ params }) {
        const height = params.sourceHeightMm;
        const thickness = 0.02;
        // The lit disc on the receiver, with room for the penumbra.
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
            trace: { photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },

    checks({ params, world, readout, emission }) {
        const receiver = planeReadout(readout, 'receiver');
        // The bottom face of the screen is the one that limits the cone.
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
        ];
    },
});
