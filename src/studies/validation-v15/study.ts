import { absorber, analytic, camera, cameraReadout, cameraSensor, defineStudy, emissiveBody, glslBody, measure, whiteLed, type Vec3 } from 'implicit/study';

// Validation V15 (OPTICS-PLAN.md section 6): emissive bodies. A torus and a
// box, both absorbers, glow with their own luminous flux Φ, and a camera
// looks at them. A surface glowing evenly and Lambertian has the same
// luminance L = Φ / (π A) wherever it is seen from, A its area: 4π² R r for
// the torus, 2 (ab + bc + ca) for the box. Uneven sampling (the inside of the
// torus against its outside, a box face against its edges) would show as one
// patch brighter than another.
const TORUS_GLSL = `
float field(vec3 p) {
    return length(vec2(length(p.xz) - uMajorMm, p.y)) - uMinorMm;
}
`;

const BOX_GLSL = `
float field(vec3 p) {
    vec3 q = abs(p) - vec3(uHalfX, uHalfY, uHalfZ);
    return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0);
}
`;

const TORUS_AT: Vec3 = [-50, 0, 0];
const BOX_AT: Vec3 = [50, 0, 0];

export default defineStudy({
    title: 'Validation V15: emissive bodies',
    description: 'A torus and a box glowing evenly over their surfaces, seen by a camera. Checks their luminance, Φ / (π A), on the top and the front of each.',

    params: {
        majorMm: { default: 30, min: 15, max: 40, step: 1, unit: 'mm', label: 'Torus radius', section: 'Setup' },
        minorMm: { default: 8, min: 3, max: 12, step: 0.5, unit: 'mm', label: 'Tube radius', section: 'Setup' },
        photonBudgetM: { default: 100, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 15, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    build({ params }) {
        const outer = params.majorMm + params.minorMm + 1;
        return {
            bodies: [
                glslBody({
                    id: 'torus',
                    glsl: TORUS_GLSL,
                    uniforms: { uMajorMm: params.majorMm, uMinorMm: params.minorMm },
                    boundsMm: { min: [-outer, -params.minorMm - 1, -outer], max: [outer, params.minorMm + 1, outer] },
                    material: absorber(),
                    transform: { translateMm: TORUS_AT },
                }),
                glslBody({
                    id: 'box',
                    glsl: BOX_GLSL,
                    uniforms: { uHalfX: 20, uHalfY: 10, uHalfZ: 15 },
                    boundsMm: { min: [-21, -11, -16], max: [21, 11, 16] },
                    material: absorber(),
                    transform: { translateMm: BOX_AT },
                }),
            ],
            emitters: [
                emissiveBody({ body: 'torus', spectrum: whiteLed(3000), power: { luminousLm: 500 } }),
                emissiveBody({ body: 'box', spectrum: whiteLed(5000), power: { luminousLm: 500 } }),
            ],
            sensors: [camera({ position: [0, 150, 250], target: [0, 0, 0], fovDeg: 40, resolution: [200, 150] })],
            trace: { maxBounces: 1, photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },

    checks({ params, world, readout, emission }) {
        const sensor = cameraSensor(world);
        const picture = cameraReadout(readout);
        const torusArea = 4 * Math.PI ** 2 * params.majorMm * params.minorMm * 1e-6;
        const boxArea = 2 * (40 * 20 + 20 * 30 + 30 * 40) * 1e-6;
        const torusL = emission.emitterLm[0] / (Math.PI * torusArea);
        const boxL = emission.emitterLm[1] / (Math.PI * boxArea);
        const at = (origin: Vec3, offset: Vec3): Vec3 => [origin[0] + offset[0], origin[1] + offset[1], origin[2] + offset[2]];
        const rows: Array<{ label: string; point: Vec3; expected: number }> = [
            { label: 'Torus, top', point: at(TORUS_AT, [0, params.minorMm, params.majorMm]), expected: torusL },
            { label: 'Torus, front', point: at(TORUS_AT, [0, 0, params.majorMm + params.minorMm]), expected: torusL },
            { label: 'Box, top', point: at(BOX_AT, [0, 10, 0]), expected: boxL },
            { label: 'Box, front', point: at(BOX_AT, [0, 0, 15]), expected: boxL },
        ];
        return rows.map((row) => {
            const pixel = analytic.cameraPixel(sensor, row.point);
            if (!pixel) {
                throw new Error(`${row.label}: the point lies outside the picture.`);
            }
            const measured = measure.cameraBlock(picture, Math.round(pixel[0]) - 1, Math.round(pixel[1]) - 1, 2);
            return { label: row.label, expected: row.expected, measured: measured.luminance, sigma: measured.luminanceSigma, unit: 'cd/m²' };
        });
    },
});
