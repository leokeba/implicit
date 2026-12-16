import { absorber, analytic, defineStudy, dielectric, farField, farFieldReadout, glslBody, measure, regions, sphereSource, whiteLed } from 'implicit/study';

// Validation V17 (OPTICS-PLAN.md section 6): the escape cone. A small
// isotropic source sits inside a block of dispersive glass whose sides and
// bottom are painted black (a region function), so only its clear top lets
// light out, and only once: whatever it reflects, by Fresnel or totally
// beyond the critical angle, goes down into the paint. Per wavelength the
// escaping share is
//
//     ½ ∫₀^θc (1 − R(θ)) sin θ dθ,   sin θc = 1 / n(λ),
//
// averaged over the spectrum by luminous flux: about 10 % for n = 1.6, and
// sensitive to n, so it checks the photons' wavelength-dependent index too.
const BLOCK_GLSL = `
float field(vec3 p) {
    vec2 d = vec2(length(p.xz) - uRadiusMm, abs(p.y) - uHalfHeightMm);
    return min(max(d.x, d.y), 0.0) + length(max(d, 0.0));
}
`;

// The clear top: the top face away from its rim; everything else is paint.
const REGION_GLSL = `
int region(vec3 p) {
    return p.y > uHalfHeightMm - 0.1 && length(p.xz) < uRadiusMm - 10.0 ? 0 : 1;
}
`;

export default defineStudy({
    title: 'Validation V17: escape cone',
    description: 'An isotropic source inside a block of dispersive glass painted black but for its top. Checks the light escaping through the top against Fresnel transmission inside the critical angle.',

    params: {
        depthMm: { default: 30, min: 5, max: 80, step: 1, unit: 'mm', label: 'Source depth', section: 'Setup' },
        ior: { default: 1.6, min: 1.1, max: 2.5, step: 0.01, label: 'Index (d line)', section: 'Setup' },
        abbe: { default: 20, min: 10, max: 100, step: 1, label: 'Abbe number', section: 'Setup' },
        photonBudgetM: { default: 100, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 17, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    build({ params }) {
        const radius = 200;
        const half = 50;
        return {
            bodies: [
                glslBody({
                    id: 'block',
                    glsl: BLOCK_GLSL,
                    uniforms: { uRadiusMm: radius, uHalfHeightMm: half },
                    boundsMm: { min: [-radius - 1, -half - 1, -radius - 1], max: [radius + 1, half + 1, radius + 1] },
                    material: regions({
                        glsl: REGION_GLSL,
                        uniforms: { uRadiusMm: radius, uHalfHeightMm: half },
                        materials: [dielectric({ ior: params.ior, abbe: params.abbe }), absorber()],
                    }),
                    transform: { translateMm: [0, -half, 0] },
                }),
            ],
            emitters: [sphereSource({ center: [0, -params.depthMm, 0], radiusMm: 0.3, spectrum: whiteLed(3000), power: { luminousLm: 1000 } })],
            sensors: [farField({ gammaBins: 90, cBins: 4 })],
            trace: { maxBounces: 16, photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },

    checks({ params, world, readout, emission }) {
        const far = farFieldReadout(readout);
        const steps = 4000;
        const escaping = (nm: number): number => {
            const n = analytic.refractiveIndex({ ior: params.ior, abbe: params.abbe }, nm);
            const critical = Math.asin(1 / n);
            let share = 0;
            for (let step = 0; step < steps; step++) {
                const theta = ((step + 0.5) / steps) * critical;
                share += (1 - analytic.fresnel(Math.cos(theta), n, 1)) * Math.sin(theta) * (critical / steps);
            }
            return share / 2;
        };
        const above = measure.farFieldBand(far, 90, 180);
        return [{
            label: 'Escaping through the top',
            expected: emission.luminousLm * analytic.luminousAverage(world.emitters[0].spectrum, escaping),
            measured: above.lumens,
            sigma: above.lumensSigma,
            unit: 'lm',
        }];
    },
});
