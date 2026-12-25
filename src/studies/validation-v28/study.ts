import { box, cylinder, sphere } from 'implicit/shape';
import { absorber, analytic, camera, cameraReadout, cameraSensor, defineStudy, dielectric, emissiveBody, glslBody, measure, mirror, shapeBody, thinSheet, whiteLed, type Vec3 } from 'implicit/study';

// Validation V28 (OPTICS-PLAN.md section 6): glowing bodies in the camera
// pass. A camera looks down on four glowing bodies of luminance
// L = Φ / (π A), A their area:
//
// - A ball in a flat mirror under it: ρ L, at its mirror image.
// - A ball under a plate of clear glass: (1 − R) / (1 + R) L per wavelength
//   (the plate's two faces, all their inner reflections summed), averaged
//   over the spectrum. The view is within 7° of the normal, where the loss R
//   is that of normal incidence.
// - A ball under a clear thin sheet that reflects nothing: T L.
// - A hollow ball with a clear glowing wall, seen directly: its near face, L
//   from the photons, and the far one's inside through the near wall, T L.
//   A counts both faces of the wall.
const SHEET_GLSL = `
float field(vec3 p) {
    return p.y;
}
`;

const RADIUS_MM = 10;
const SHELL_RADIUS_MM = 14;
const WALL_MM = 1;
const MIRROR_BALL: Vec3 = [-120, 40, 0];
const PLATE_BALL: Vec3 = [-40, 20, 0];
const SHEET_BALL: Vec3 = [40, 20, 0];
const SHELL_BALL: Vec3 = [120, 20, 0];

export default defineStudy({
    title: 'Validation V28: glowing bodies through glass',
    description: 'Glowing balls seen in a mirror, through a glass plate and through a clear thin sheet, and a glowing hollow ball with a clear wall. Checks each one\'s luminance in the picture.',

    params: {
        mirrorReflectance: { default: 0.9, min: 0.05, max: 1, step: 0.01, label: 'Mirror reflectance', section: 'Setup' },
        ior: { default: 1.6, min: 1.1, max: 2.5, step: 0.01, label: 'Glass index (d line)', section: 'Setup' },
        abbe: { default: 40, min: 10, max: 100, step: 1, label: 'Glass Abbe number', section: 'Setup' },
        sheetTransmittance: { default: 0.6, min: 0.05, max: 1, step: 0.01, label: 'Sheet and wall transmittance', section: 'Setup' },
        photonBudgetM: { default: 100, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 28, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    build({ params }) {
        const clear = thinSheet({ reflectance: 0, transmittance: params.sheetTransmittance, diffusion: 0 });
        const ball = (id: string, at: Vec3) => shapeBody({
            id,
            shape: sphere({ radius: RADIUS_MM }),
            boundsMm: { min: [-11, -11, -11], max: [11, 11, 11] },
            material: absorber(),
            transform: { translateMm: at },
        });
        const glow = (body: string) => emissiveBody({ body, spectrum: whiteLed(3000), power: { luminousLm: 500 } });
        return {
            bodies: [
                shapeBody({
                    id: 'mirror',
                    shape: cylinder({ radius: 35, halfHeight: 0.5 }),
                    boundsMm: { min: [-35, -0.5, -35], max: [35, 0.5, 35] },
                    material: mirror({ reflectance: params.mirrorReflectance }),
                    transform: { translateMm: [MIRROR_BALL[0], -0.5, 0] },
                }),
                shapeBody({
                    id: 'plate',
                    shape: box({ halfSize: [30, 4, 30] }),
                    boundsMm: { min: [-30, -4, -30], max: [30, 4, 30] },
                    material: dielectric({ ior: params.ior, abbe: params.abbe }),
                    transform: { translateMm: [PLATE_BALL[0], 60, 0] },
                }),
                glslBody({
                    id: 'sheet',
                    glsl: SHEET_GLSL,
                    shellMm: 1,
                    boundsMm: { min: [-30, -1, -30], max: [30, 1, 30] },
                    material: clear,
                    transform: { translateMm: [SHEET_BALL[0], 60, 0] },
                }),
                shapeBody({
                    id: 'shell',
                    shape: sphere({ radius: SHELL_RADIUS_MM }),
                    shellMm: WALL_MM,
                    boundsMm: { min: [-16, -16, -16], max: [16, 16, 16] },
                    material: clear,
                    transform: { translateMm: SHELL_BALL },
                }),
                ball('mirror-ball', MIRROR_BALL),
                ball('plate-ball', PLATE_BALL),
                ball('sheet-ball', SHEET_BALL),
            ],
            emitters: [glow('mirror-ball'), glow('plate-ball'), glow('sheet-ball'), glow('shell')],
            sensors: [camera({ position: [0, 400, 0], target: [0, 0, 0], up: [0, 0, -1], fovDeg: 30, resolution: [240, 120] })],
            trace: { maxBounces: 12, photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },

    checks({ params, world, readout, emission }) {
        const sensor = cameraSensor(world);
        const picture = cameraReadout(readout);
        const sphereArea = (radiusMm: number) => 4 * Math.PI * (radiusMm * 1e-3) ** 2;
        const luminance = (index: number, areaM2: number) => emission.emitterLm[index] / (Math.PI * areaM2);
        const ballArea = sphereArea(RADIUS_MM);
        const wallArea = sphereArea(SHELL_RADIUS_MM - WALL_MM / 2) + sphereArea(SHELL_RADIUS_MM + WALL_MM / 2);
        const plate = analytic.luminousAverage(world.emitters[1].spectrum, (nm) => {
            const loss = analytic.fresnel(1, 1, analytic.refractiveIndex({ ior: params.ior, abbe: params.abbe }, nm));
            return (1 - loss) / (1 + loss);
        });
        const at = (label: string, point: Vec3, expected: number) => {
            const pixel = analytic.cameraPixel(sensor, point);
            if (!pixel) {
                throw new Error(`${label}: the point lies outside the picture.`);
            }
            const measured = measure.cameraBlock(picture, Math.round(pixel[0]) - 2, Math.round(pixel[1]) - 2, 4);
            return { label, expected, measured: measured.luminance, sigma: measured.luminanceSigma, unit: 'cd/m²' };
        };
        return [
            at('Ball in the mirror', [MIRROR_BALL[0], -MIRROR_BALL[1], MIRROR_BALL[2]], params.mirrorReflectance * luminance(0, ballArea)),
            at('Ball under the plate', PLATE_BALL, plate * luminance(1, ballArea)),
            at('Ball under a clear sheet', SHEET_BALL, params.sheetTransmittance * luminance(2, ballArea)),
            at('Hollow ball, both walls', SHELL_BALL, (1 + params.sheetTransmittance) * luminance(3, wallArea)),
        ];
    },
});
