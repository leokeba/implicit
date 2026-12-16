import { analytic, camera, cameraReadout, cameraSensor, defineStudy, glslBody, lambert, measure, sphereSource, whiteLed, type CameraSensorSpec } from 'implicit/study';

// Validation V13 (OPTICS-PLAN.md section 6): the camera. A Lambertian sphere
// source hangs over a Lambertian disc floor, and a camera looks down at the
// floor's centre with the sphere in the frame.
//
// - The sphere seen directly: a Lambertian sphere of radius R emitting Φ has
//   luminance L = Φ / (4π² R²), on every pixel its disc covers.
// - The floor: L = ρ E / π, with E = Φ h / (4π (h² + r²)^{3/2}) at the
//   distance r from the point under the source (exact for a sphere source
//   above the floor), averaged over each pixel's footprint.
const FLOOR_GLSL = `
float field(vec3 p) {
    vec2 d = vec2(length(p.xz) - uRadiusMm, abs(p.y) - uHalfThicknessMm);
    return min(max(d.x, d.y), 0.0) + length(max(d, 0.0));
}
`;

/** The 2 × 2 block of pixels around the point a picture position falls on. */
function blockAround(pixel: [number, number]): [number, number] {
    return [Math.round(pixel[0]) - 1, Math.round(pixel[1]) - 1];
}

/** The floor's mean luminance over a 2 × 2 block, each pixel sampled 4 × 4. */
function floorBlockLuminance(sensor: CameraSensorSpec, block: [number, number], luminanceAt: (rMm: number) => number): number {
    let total = 0;
    let count = 0;
    for (let pu = 0; pu < 2; pu++) {
        for (let pv = 0; pv < 2; pv++) {
            for (let su = 0; su < 4; su++) {
                for (let sv = 0; sv < 4; sv++) {
                    const ray = analytic.cameraRay(sensor, block[0] + pu + (su + 0.5) / 4, block[1] + pv + (sv + 0.5) / 4);
                    // Down to the floor (y = 0).
                    const t = -sensor.position[1] / ray[1];
                    total += luminanceAt(Math.hypot(sensor.position[0] + ray[0] * t, sensor.position[2] + ray[2] * t));
                    count += 1;
                }
            }
        }
    }
    return total / count;
}

export default defineStudy({
    title: 'Validation V13: camera',
    description: 'A Lambertian sphere source over a Lambertian disc floor, seen by a camera. Checks the luminance of the sphere seen directly and of the lit floor at two points.',

    params: {
        sourceHeightMm: { default: 100, min: 30, max: 300, step: 1, unit: 'mm', label: 'Source height', section: 'Setup' },
        sourceRadiusMm: { default: 10, min: 2, max: 25, step: 0.5, unit: 'mm', label: 'Source radius', section: 'Setup' },
        reflectance: { default: 0.6, min: 0.05, max: 1, step: 0.01, label: 'Floor reflectance', section: 'Setup' },
        photonBudgetM: { default: 100, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 13, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    build({ params }) {
        const radius = 400;
        return {
            bodies: [
                glslBody({
                    id: 'floor',
                    glsl: FLOOR_GLSL,
                    uniforms: { uRadiusMm: radius, uHalfThicknessMm: 0.5 },
                    boundsMm: { min: [-radius, -0.5, -radius], max: [radius, 0.5, radius] },
                    material: lambert({ reflectance: params.reflectance }),
                    transform: { translateMm: [0, -0.5, 0] },
                }),
            ],
            emitters: [sphereSource({
                center: [0, params.sourceHeightMm, 0],
                radiusMm: params.sourceRadiusMm,
                spectrum: whiteLed(4000),
                power: { luminousLm: 1000 },
            })],
            sensors: [camera({ position: [0, 300, 300], target: [0, 0, 0], fovDeg: 40, resolution: [160, 120] })],
            // One bounce: the flat floor cannot light itself.
            trace: { maxBounces: 1, photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },

    checks({ params, world, readout, emission }) {
        const sensor = cameraSensor(world);
        const picture = cameraReadout(readout);
        const phi = emission.luminousLm;
        const h = params.sourceHeightMm * 1e-3;
        const floorLuminance = (rMm: number) => {
            const r = rMm * 1e-3;
            return (params.reflectance / Math.PI) * (phi * h) / (4 * Math.PI * (h * h + r * r) ** 1.5);
        };
        const rows: Array<{ label: string; point: [number, number, number]; expected: (block: [number, number]) => number }> = [
            {
                label: 'Source luminance',
                point: [0, params.sourceHeightMm, 0],
                expected: () => phi / (4 * Math.PI ** 2 * (params.sourceRadiusMm * 1e-3) ** 2),
            },
            { label: 'Floor luminance, centre', point: [0, 0, 0], expected: (block) => floorBlockLuminance(sensor, block, floorLuminance) },
            { label: 'Floor luminance, 100 mm off', point: [100, 0, 0], expected: (block) => floorBlockLuminance(sensor, block, floorLuminance) },
        ];
        return rows.map((row) => {
            const pixel = analytic.cameraPixel(sensor, row.point);
            if (!pixel) {
                throw new Error(`${row.label}: the point lies behind the camera.`);
            }
            const block = blockAround(pixel);
            const measured = measure.cameraBlock(picture, block[0], block[1], 2);
            return {
                label: row.label,
                expected: row.expected(block),
                measured: measured.luminance,
                sigma: measured.luminanceSigma,
                unit: 'cd/m²',
            };
        });
    },
});
