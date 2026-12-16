import { analytic, defineStudy, dielectric, farField, farFieldReadout, glslBody, lambertDisc, measure, medium, whiteLed } from 'implicit/study';

// Validation V16 (OPTICS-PLAN.md section 6): a dielectric slab. A small
// Lambertian disc faces down onto a wide slab of absorbing glass, thickness
// t, with dispersion. Per wavelength, light arriving at θ enters at θt
// (Snell), crosses the slab with transmittance τ = exp(−a t / cos θt) and
// bounces between its faces, each reflecting R(θ) (Fresnel; the same from
// both sides). Summing the bounces:
//
//     reflected   R + (1 − R)² R τ² / (1 − R² τ²)
//     transmitted (1 − R)² τ / (1 − R² τ²)
//
// weighted by the disc's cos θ over the slab (2 sin θ cos θ dθ up to its rim),
// and averaged over the spectrum by luminous flux. The far field above holds
// the reflected light, the one below the transmitted light plus what misses
// the slab (cos² θ_rim).
const SLAB_GLSL = `
float field(vec3 p) {
    vec2 d = vec2(length(p.xz) - uRadiusMm, abs(p.y) - uHalfThicknessMm);
    return min(max(d.x, d.y), 0.0) + length(max(d, 0.0));
}
`;

export default defineStudy({
    title: 'Validation V16: dielectric slab',
    description: 'A Lambertian disc over a wide slab of tinted, dispersive glass. Checks the light the slab reflects and transmits against Fresnel\'s equations summed over its internal bounces.',

    params: {
        heightMm: { default: 50, min: 5, max: 200, step: 1, unit: 'mm', label: 'Disc height', section: 'Setup' },
        thicknessMm: { default: 10, min: 1, max: 50, step: 0.5, unit: 'mm', label: 'Slab thickness', section: 'Setup' },
        ior: { default: 1.5, min: 1.1, max: 2.5, step: 0.01, label: 'Index (d line)', section: 'Setup' },
        abbe: { default: 40, min: 10, max: 100, step: 1, label: 'Abbe number', section: 'Setup' },
        absorptionPerMm: { default: 0.02, min: 0, max: 1, step: 0.001, unit: '/mm', label: 'Absorption', section: 'Setup' },
        photonBudgetM: { default: 100, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 16, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    build({ params }) {
        const radius = 1000;
        const half = params.thicknessMm / 2;
        return {
            bodies: [
                glslBody({
                    id: 'slab',
                    glsl: SLAB_GLSL,
                    uniforms: { uRadiusMm: radius, uHalfThicknessMm: half },
                    boundsMm: { min: [-radius - 1, -half - 1, -radius - 1], max: [radius + 1, half + 1, radius + 1] },
                    material: dielectric({ ior: params.ior, abbe: params.abbe, interior: medium({ absorptionPerMm: params.absorptionPerMm }) }),
                    transform: { translateMm: [0, -half, 0] },
                }),
            ],
            emitters: [lambertDisc({ center: [0, params.heightMm, 0], normal: [0, -1, 0], radiusMm: 0.5, spectrum: whiteLed(4000), power: { luminousLm: 1000 } })],
            sensors: [farField({ gammaBins: 90, cBins: 4 })],
            trace: { maxBounces: 64, photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },

    checks({ params, world, readout, emission }) {
        const far = farFieldReadout(readout);
        const spectrum = world.emitters[0].spectrum;
        const material = { ior: params.ior, abbe: params.abbe };
        const rim = Math.atan(1000 / params.heightMm);
        const steps = 2000;
        const split = (nm: number): { reflected: number; transmitted: number } => {
            const n = analytic.refractiveIndex(material, nm);
            let reflected = 0;
            let transmitted = 0;
            for (let step = 0; step < steps; step++) {
                const theta = ((step + 0.5) / steps) * rim;
                const cos = Math.cos(theta);
                const r = analytic.fresnel(cos, 1, n);
                const cosT = Math.sqrt(1 - (Math.sin(theta) / n) ** 2);
                const tau = Math.exp((-params.absorptionPerMm * params.thicknessMm) / cosT);
                const loop = 1 - r * r * tau * tau;
                const weight = 2 * Math.sin(theta) * cos * (rim / steps);
                reflected += weight * (r + ((1 - r) ** 2 * r * tau * tau) / loop);
                transmitted += weight * (((1 - r) ** 2 * tau) / loop);
            }
            return { reflected, transmitted: transmitted + Math.cos(rim) ** 2 };
        };
        const phi = emission.luminousLm;
        const above = measure.farFieldBand(far, 90, 180);
        const below = measure.farFieldBand(far, 0, 90);
        return [
            { label: 'Reflected (far field above)', expected: phi * analytic.luminousAverage(spectrum, (nm) => split(nm).reflected), measured: above.lumens, sigma: above.lumensSigma, unit: 'lm' },
            { label: 'Transmitted (far field below)', expected: phi * analytic.luminousAverage(spectrum, (nm) => split(nm).transmitted), measured: below.lumens, sigma: below.lumensSigma, unit: 'lm' },
        ];
    },
});
