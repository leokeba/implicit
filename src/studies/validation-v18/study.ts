import { absorber, analytic, camera, cameraReadout, cameraSensor, defineStudy, glslBody, measure, medium, plane, planeReadout, planeSensor, sphereSource, whiteLed, type CameraSensorSpec, type Vec3 } from 'implicit/study';

// Validation V18 (OPTICS-PLAN.md section 6): hazy air. A small isotropic
// source hangs in air that scatters (Henyey-Greenstein, forward g) and
// absorbs, inside a black sphere that ends every path. One bounce is allowed
// (maxBounces 0), so every collision ends the photon after the camera has
// seen it: what is measured is exactly single scattering.
//
// - Under the source, a plane receives only the light that crossed the
//   haze: E = Φ d e^(−σt ρ) / (4π ρ³), ρ the distance from the source.
// - The camera sees the lit haze: along each pixel's ray from the camera,
//   L = ∫ σs p(θ) (Φ / 4π r²) e^(−σt r) e^(−σt s) ds, r the distance from the
//   source, θ the angle the light turns there towards the camera and s the
//   distance on to it; averaged over each pixel by 3 × 3 rays.
//
// Haze lit right next to a camera gives its pixels unbounded variance (the
// pixel gain grows as 1 / d²), so a small black disc between the source and
// the camera shades the camera's surroundings (and hides the source), and
// the camera looks past it at the haze around the source: each pixel's ray
// starts in unlit air.
const SHELL_GLSL = `
float field(vec3 p) {
    return uRadiusMm - length(p);
}
`;

const SHELL_MM = 400;

const DISC_GLSL = `
float field(vec3 p) {
    vec2 d = vec2(length(p.xy) - uRadiusMm, abs(p.z) - 0.5);
    return min(max(d.x, d.y), 0.0) + length(max(d, 0.0));
}
`;
const DISC_Z_MM = 200;
const DISC_RADIUS_MM = 15;
const CAMERA_AT: Vec3 = [0, 0, 300];

/** Whether the disc shades x from the source at the origin (its face towards the source). */
function shaded(x: Vec3): boolean {
    const face = DISC_Z_MM - 0.5;
    if (x[2] <= face) {
        return false;
    }
    return Math.hypot(x[0], x[1]) * (face / x[2]) < DISC_RADIUS_MM;
}

/** Henyey-Greenstein's density per steradian at cos θ. */
function phase(cos: number, g: number): number {
    const denominator = 1 + g * g - 2 * g * cos;
    return (1 - g * g) / (4 * Math.PI * denominator * Math.sqrt(denominator));
}

/** The single-scattered luminance (cd/m²) along a ray from the camera, source at the origin. */
function hazeLuminance(origin: Vec3, ray: Vec3, intensityCd: number, scatteringPerMm: number, extinctionPerMm: number, g: number): number {
    // Out to the black sphere: |origin + s ray| = SHELL_MM.
    const b = origin[0] * ray[0] + origin[1] * ray[1] + origin[2] * ray[2];
    const c = origin[0] ** 2 + origin[1] ** 2 + origin[2] ** 2 - SHELL_MM ** 2;
    const exit = -b + Math.sqrt(b * b - c);
    const steps = 4000;
    const ds = exit / steps;
    let total = 0;
    for (let step = 0; step < steps; step++) {
        const s = (step + 0.5) * ds;
        const x: Vec3 = [origin[0] + ray[0] * s, origin[1] + ray[1] * s, origin[2] + ray[2] * s];
        const r = Math.hypot(...x);
        // The light travels from the source along x / r, then back along -ray to the camera.
        const cos = -(x[0] * ray[0] + x[1] * ray[1] + x[2] * ray[2]) / r;
        const illuminance = shaded(x) ? 0 : intensityCd / (r * 1e-3) ** 2;
        total += scatteringPerMm * 1e3 * phase(cos, g) * illuminance * Math.exp(-extinctionPerMm * (r + s)) * ds * 1e-3;
    }
    return total;
}

function blockLuminance(sensor: CameraSensorSpec, block: [number, number], size: number, valueAt: (ray: Vec3) => number): number {
    let total = 0;
    let count = 0;
    for (let pu = 0; pu < size; pu++) {
        for (let pv = 0; pv < size; pv++) {
            for (let su = 0; su < 3; su++) {
                for (let sv = 0; sv < 3; sv++) {
                    total += valueAt(analytic.cameraRay(sensor, block[0] + pu + (su + 0.5) / 3, block[1] + pv + (sv + 0.5) / 3));
                    count += 1;
                }
            }
        }
    }
    return total / count;
}

export default defineStudy({
    title: 'Validation V18: haze',
    description: 'A small source in scattering, absorbing air inside a black sphere, single scattering only. Checks the illuminance on a plane below through the haze, and the luminance of the lit haze seen by a camera beside it in two directions.',

    params: {
        scatteringPerMm: { default: 0.002, min: 0, max: 0.01, step: 0.0001, unit: '/mm', label: 'Scattering', section: 'Setup' },
        absorptionPerMm: { default: 0.001, min: 0, max: 0.01, step: 0.0001, unit: '/mm', label: 'Absorption', section: 'Setup' },
        anisotropy: { default: 0.6, min: -0.9, max: 0.9, step: 0.05, label: 'Anisotropy g', section: 'Setup' },
        photonBudgetM: { default: 300, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 18, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    build({ params }) {
        return {
            bodies: [
                glslBody({
                    id: 'shell',
                    glsl: SHELL_GLSL,
                    uniforms: { uRadiusMm: SHELL_MM },
                    boundsMm: { min: [-SHELL_MM - 2, -SHELL_MM - 2, -SHELL_MM - 2], max: [SHELL_MM + 2, SHELL_MM + 2, SHELL_MM + 2] },
                    material: absorber(),
                }),
                glslBody({
                    id: 'shade',
                    glsl: DISC_GLSL,
                    uniforms: { uRadiusMm: DISC_RADIUS_MM },
                    boundsMm: { min: [-DISC_RADIUS_MM - 1, -DISC_RADIUS_MM - 1, -1], max: [DISC_RADIUS_MM + 1, DISC_RADIUS_MM + 1, 1] },
                    material: absorber(),
                    transform: { translateMm: [0, 0, DISC_Z_MM] },
                }),
            ],
            emitters: [sphereSource({ center: [0, 0, 0], radiusMm: 0.2, spectrum: whiteLed(4000), power: { luminousLm: 1000 } })],
            sensors: [
                plane({ id: 'floor', center: [0, -100, 0], normal: [0, 1, 0], sizeMm: [40, 40], bins: [8, 8] }),
                camera({ position: CAMERA_AT, target: [0, 0, 0], fovDeg: 40, resolution: [160, 120] }),
            ],
            air: medium({ scatteringPerMm: params.scatteringPerMm, absorptionPerMm: params.absorptionPerMm, anisotropy: params.anisotropy }),
            trace: { maxBounces: 0, photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },

    checks({ params, world, readout, emission }) {
        const extinction = params.scatteringPerMm + params.absorptionPerMm;
        const floor = planeSensor(world, 'floor');
        const floorReadout = planeReadout(readout, 'floor');
        const d = 0.1;
        const floorLux = analytic.centreAverage(floor, (rMm) => {
            const rho = Math.hypot(d, rMm * 1e-3);
            return (emission.luminousLm * d * Math.exp(-extinction * rho * 1e3)) / (4 * Math.PI * rho ** 3);
        });
        const sensor = cameraSensor(world);
        const picture = cameraReadout(readout);
        const intensity = emission.luminousLm / (4 * Math.PI);
        const size = 8;
        const haze = (label: string, point: Vec3) => {
            const pixel = analytic.cameraPixel(sensor, point);
            if (!pixel) {
                throw new Error(`${label}: the point lies outside the picture.`);
            }
            const block: [number, number] = [Math.round(pixel[0]) - size / 2, Math.round(pixel[1]) - size / 2];
            const measured = measure.cameraBlock(picture, block[0], block[1], size);
            return {
                label,
                expected: blockLuminance(sensor, block, size, (ray) => hazeLuminance(sensor.position, ray, intensity, params.scatteringPerMm, extinction, params.anisotropy)),
                measured: measured.luminance,
                sigma: measured.luminanceSigma,
                unit: 'cd/m²',
            };
        };
        return [
            { label: 'Floor illuminance through the haze', expected: floorLux, measured: floorReadout.centreLux, sigma: floorReadout.centreLuxSigma, unit: 'lx' },
            haze('Haze 67 mm off the source', [60, 30, 0]),
            haze('Haze 92 mm off the source', [-90, -20, 0]),
        ];
    },
});
