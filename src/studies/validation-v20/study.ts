import { absorber, analytic, camera, cameraReadout, cameraSensor, defineStudy, dielectric, glslBody, measure, mirror, regions, sphereSource, thinSheet, whiteLed, type Vec3 } from 'implicit/study';

// Validation V20 (OPTICS-PLAN.md section 6): the camera pass. A camera looks
// down on three Lambertian sphere sources (luminance L = Φ / (4π² R²)) that
// it sees only through something light tracing cannot connect it through:
//
// - A, in a flat mirror under it: ρ L, at A's mirror image.
// - B, sealed in a block of dispersive resin painted black but for its top,
//   seen straight down through the top: (1 − R₀) L / n² per wavelength,
//   R₀ = ((n − 1)/(n + 1))², averaged over the spectrum.
// - C, under a clear thin sheet that reflects nothing: T L.
//
// Nothing the photons light shows at those pixels: the mirror, the resin's
// top and the clear sheet are dark to light tracing.
const SLAB_GLSL = `
float field(vec3 p) {
    vec2 d = vec2(length(p.xz) - uRadiusMm, abs(p.y) - 0.5);
    return min(max(d.x, d.y), 0.0) + length(max(d, 0.0));
}
`;

const BLOCK_GLSL = `
float field(vec3 p) {
    vec3 q = abs(p) - vec3(uHalfMm);
    return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0);
}
`;

// The clear top; the sides and bottom are paint.
const BLOCK_REGIONS = `
int region(vec3 p) {
    return p.y > uHalfMm - 0.1 ? 0 : 1;
}
`;

const SHEET_GLSL = `
float field(vec3 p) {
    return p.y;
}
`;

const RADIUS_MM = 8;
const MIRROR_SOURCE: Vec3 = [-80, 40, 0];
const RESIN_SOURCE: Vec3 = [0, 20, 0];
const SHEET_SOURCE: Vec3 = [80, 20, 0];
const BLOCK_HALF_MM = 30;
const SHEET_Y_MM = 50;

export default defineStudy({
    title: 'Validation V20: camera pass',
    description: 'Three sphere sources seen only through something light tracing cannot connect a camera through: one in a mirror, one sealed in resin, one under a clear thin sheet. Checks each one\'s luminance in the picture.',

    params: {
        mirrorReflectance: { default: 0.9, min: 0.05, max: 1, step: 0.01, label: 'Mirror reflectance', section: 'Setup' },
        ior: { default: 1.55, min: 1.1, max: 2.5, step: 0.01, label: 'Resin index (d line)', section: 'Setup' },
        abbe: { default: 30, min: 10, max: 100, step: 1, label: 'Resin Abbe number', section: 'Setup' },
        sheetTransmittance: { default: 0.6, min: 0.05, max: 1, step: 0.01, label: 'Sheet transmittance', section: 'Setup' },
        photonBudgetM: { default: 200, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 20, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    build({ params }) {
        const source = (center: Vec3) => sphereSource({ center, radiusMm: RADIUS_MM, spectrum: whiteLed(4000), power: { luminousLm: 1000 } });
        const half = BLOCK_HALF_MM;
        return {
            bodies: [
                glslBody({
                    id: 'mirror',
                    glsl: SLAB_GLSL,
                    uniforms: { uRadiusMm: 50 },
                    boundsMm: { min: [-50, -0.5, -50], max: [50, 0.5, 50] },
                    material: mirror({ reflectance: params.mirrorReflectance }),
                    transform: { translateMm: [MIRROR_SOURCE[0], -0.5, MIRROR_SOURCE[2]] },
                }),
                glslBody({
                    id: 'resin',
                    glsl: BLOCK_GLSL,
                    uniforms: { uHalfMm: half },
                    boundsMm: { min: [-half, -half, -half], max: [half, half, half] },
                    material: regions({
                        glsl: BLOCK_REGIONS,
                        uniforms: { uHalfMm: half },
                        materials: [dielectric({ ior: params.ior, abbe: params.abbe }), absorber()],
                    }),
                    transform: { translateMm: [RESIN_SOURCE[0], half, RESIN_SOURCE[2]] },
                }),
                glslBody({
                    id: 'sheet',
                    glsl: SHEET_GLSL,
                    shellMm: 1,
                    boundsMm: { min: [-30, -1, -30], max: [30, 1, 30] },
                    material: thinSheet({ reflectance: 0, transmittance: params.sheetTransmittance, diffusion: 0 }),
                    transform: { translateMm: [SHEET_SOURCE[0], SHEET_Y_MM, SHEET_SOURCE[2]] },
                }),
            ],
            emitters: [source(MIRROR_SOURCE), source(RESIN_SOURCE), source(SHEET_SOURCE)],
            sensors: [camera({ position: [0, 300, 0], target: [0, 0, 0], up: [0, 0, -1], fovDeg: 40, resolution: [160, 120] })],
            trace: { maxBounces: 8, photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },

    checks({ params, world, readout, emission }) {
        const sensor = cameraSensor(world);
        const picture = cameraReadout(readout);
        const luminance = (lumens: number) => lumens / (4 * Math.PI ** 2 * (RADIUS_MM * 1e-3) ** 2);
        const [mirrorLm, resinLm, sheetLm] = emission.emitterLm;
        const resinFactor = analytic.luminousAverage(world.emitters[1].spectrum, (nm) => {
            const n = analytic.refractiveIndex({ ior: params.ior, abbe: params.abbe }, nm);
            return (1 - analytic.fresnel(1, 1, n)) / (n * n);
        });
        const at = (label: string, point: Vec3, expected: number) => {
            const pixel = analytic.cameraPixel(sensor, point);
            if (!pixel) {
                throw new Error(`${label}: the point lies outside the picture.`);
            }
            const block: [number, number] = [Math.round(pixel[0]) - 1, Math.round(pixel[1]) - 1];
            const measured = measure.cameraBlock(picture, block[0], block[1], 2);
            return { label, expected, measured: measured.luminance, sigma: measured.luminanceSigma, unit: 'cd/m²' };
        };
        return [
            at('Source in the mirror', [MIRROR_SOURCE[0], -MIRROR_SOURCE[1], MIRROR_SOURCE[2]], params.mirrorReflectance * luminance(mirrorLm)),
            at('Source in resin', RESIN_SOURCE, resinFactor * luminance(resinLm)),
            at('Source under a clear sheet', SHEET_SOURCE, params.sheetTransmittance * luminance(sheetLm)),
        ];
    },
});
