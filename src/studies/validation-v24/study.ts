import { absorber, analytic, camera, cameraReadout, cameraSensor, defineStudy, glslBody, measure, medium, plane, planeReadout, planeSensor, slice, spectral, sphereSource, whiteLed, type CameraSensorSpec, type Vec3 } from 'implicit/study';

// Validation V24 (OPTICS-PLAN.md section 6): V18's hazy air, coloured: it
// scatters blue more than red and absorbs red more than blue. One free path
// serves a photon's four wavelengths, drawn from their mix, so each must
// come out weighted by its own chance of getting where the photon got.
//
// - The plane under the source, and a slice halfway to it (which the photon
//   crosses without ending): E = Φ d e^(−σt(λ) ρ) / (4π ρ³), averaged over
//   the light. The slice counts the single-pass light only: with maxBounces
//   0 every collision ends the photon.
// - The haze seen by the camera: V18's integral with σs(λ) and σt(λ).
const SHELL_GLSL = `
float field(vec3 p) {
    return uRadiusMm - length(p);
}
`;

const SHELL_MM = 400;

const CAMERA_AT: Vec3 = [0, 0, 300];
const ANISOTROPY = 0.6;
const SOURCE = whiteLed(4000);
const SCATTERING = spectral([[450, 0.006], [550, 0.002], [650, 0.0005]]);
const ABSORPTION = spectral([[480, 0.0002], [560, 0.002], [640, 0.008]]);
/** Wavelength bands (nm) the haze integral is evaluated in, linear between their edges. */
const HAZE_STEP_NM = 20;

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
    const steps = 400;
    const ds = exit / steps;
    let total = 0;
    for (let step = 0; step < steps; step++) {
        const s = (step + 0.5) * ds;
        const x: Vec3 = [origin[0] + ray[0] * s, origin[1] + ray[1] * s, origin[2] + ray[2] * s];
        const r = Math.hypot(...x);
        // The light travels from the source along x / r, then back along -ray to the camera.
        const cos = -(x[0] * ray[0] + x[1] * ray[1] + x[2] * ray[2]) / r;
        const illuminance = intensityCd / (r * 1e-3) ** 2;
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
    title: 'Validation V24: coloured haze',
    description: 'A small source in air that scatters blue and absorbs red, inside a black sphere, single scattering only. Checks the illuminance on a slice and on a plane through the haze, and the luminance of the lit haze seen by a camera, each averaged over the spectrum.',

    params: {
        photonBudgetM: { default: 300, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 24, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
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
            ],
            emitters: [sphereSource({ center: [0, 0, 0], radiusMm: 0.2, spectrum: SOURCE, power: { luminousLm: 1000 } })],
            sensors: [
                plane({ id: 'floor', center: [0, -100, 0], normal: [0, 1, 0], sizeMm: [40, 40], bins: [8, 8] }),
                slice({ id: 'halfway', measure: 'irradiance', center: [0, -50, 0], normal: [0, 1, 0], sizeMm: [20, 20], bins: [8, 8] }),
                camera({ position: CAMERA_AT, target: [0, 0, 0], fovDeg: 40, resolution: [160, 120] }),
            ],
            air: medium({ scatteringPerMm: SCATTERING, absorptionPerMm: ABSORPTION, anisotropy: ANISOTROPY }),
            trace: { maxBounces: 0, photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },

    checks({ world, readout, emission }) {
        const scattering = (nm: number) => analytic.spectralAt(SCATTERING, nm);
        const extinction = (nm: number) => scattering(nm) + analytic.spectralAt(ABSORPTION, nm);
        const through = (label: string, id: string, depthMm: number) => {
            const measured = planeReadout(readout, id);
            // The transmittance depends on ρ alone: near the centre, linear in it.
            const transmittance = (rhoMm: number) => analytic.luminousAverage(SOURCE, (nm) => Math.exp(-extinction(nm) * rhoMm));
            const near = transmittance(depthMm);
            const slope = (transmittance(depthMm + 1) - near);
            const expected = analytic.centreAverage(planeSensor(world, id), (rMm) => {
                const rhoMm = Math.hypot(depthMm, rMm);
                return (emission.luminousLm * depthMm * 1e-3 * (near + slope * (rhoMm - depthMm))) / (4 * Math.PI * (rhoMm * 1e-3) ** 3);
            });
            return { label, expected, measured: measured.centreLux, sigma: measured.centreLuxSigma, unit: 'lx' };
        };
        // The haze's luminance per wavelength, on a coarse grid (it varies slowly).
        const grid = Array.from({ length: (780 - 380) / HAZE_STEP_NM + 1 }, (_, index) => 380 + index * HAZE_STEP_NM);
        const sensor = cameraSensor(world);
        const picture = cameraReadout(readout);
        const intensity = emission.luminousLm / (4 * Math.PI);
        const size = 4;
        const haze = (label: string, point: Vec3) => {
            const pixel = analytic.cameraPixel(sensor, point);
            if (!pixel) {
                throw new Error(`${label}: the point lies outside the picture.`);
            }
            const block: [number, number] = [Math.round(pixel[0]) - size / 2, Math.round(pixel[1]) - size / 2];
            const perNm = grid.map((nm) => blockLuminance(sensor, block, size, (ray) => hazeLuminance(sensor.position, ray, intensity, scattering(nm), extinction(nm), ANISOTROPY)));
            const at = (nm: number) => {
                const position = Math.min(grid.length - 1.000001, Math.max(0, (nm - grid[0]) / HAZE_STEP_NM));
                const low = Math.floor(position);
                return perNm[low] + (perNm[low + 1] - perNm[low]) * (position - low);
            };
            const measured = measure.cameraBlock(picture, block[0], block[1], size);
            return {
                label,
                expected: analytic.luminousAverage(SOURCE, at),
                measured: measured.luminance,
                sigma: measured.luminanceSigma,
                unit: 'cd/m²',
            };
        };
        return [
            through('Floor illuminance through the haze', 'floor', 100),
            through('Slice halfway', 'halfway', 50),
            haze('Haze 67 mm off the source', [60, 30, 0]),
            haze('Haze 92 mm off the source', [-90, -20, 0]),
        ];
    },
});
