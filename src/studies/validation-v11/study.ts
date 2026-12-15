import { defineStudy, farField, farFieldReadout, glossExponent, glossy, glslBody, lambertDisc, measure, whiteLed } from 'implicit/study';

// Validation V11 (OPTICS-PLAN.md section 6): a Lambertian disc facing down
// onto a wide glossy floor. All the light the floor reflects goes up, into
// the far field's upper half or back onto the disc; it must equal ρ Φ times
// the share the lobe keeps above the surface, averaged over the disc's
// cosine-weighted incidence: ∫ (1 − loss(θ)) 2 sin θ cos θ dθ, where
// loss(θ) = ∫ acos(cot θ cot α) / π · (e + 1) cos^e α sin α dα over the
// lobe angles α that can reach under the surface (α > 90° − θ).
const FLOOR_GLSL = `
float field(vec3 p) {
    vec2 d = vec2(length(p.xz) - uRadiusMm, abs(p.y) - uHalfThicknessMm);
    return min(max(d.x, d.y), 0.0) + length(max(d, 0.0));
}
`;

/** The share of a cosine-weighted incidence the glossy lobe keeps above the surface, up to θmax. */
function keptShare(e: number, thetaMax: number): number {
    const steps = 360;
    let kept = 0;
    for (let i = 0; i < steps; i++) {
        const theta = ((i + 0.5) / steps) * thetaMax;
        let loss = 0;
        // α from 90° − θ to 90°: the only lobe angles that can dip under.
        const alpha0 = Math.PI / 2 - theta;
        const alphaSteps = 240;
        for (let j = 0; j < alphaSteps; j++) {
            const alpha = alpha0 + ((j + 0.5) / alphaSteps) * theta;
            const k = Math.min(1, Math.max(0, 1 / (Math.tan(theta) * Math.tan(alpha))));
            loss += (Math.acos(k) / Math.PI) * (e + 1) * Math.cos(alpha) ** e * Math.sin(alpha) * (theta / alphaSteps);
        }
        kept += (1 - loss) * 2 * Math.sin(theta) * Math.cos(theta) * (thetaMax / steps);
    }
    return kept;
}

export default defineStudy({
    title: 'Validation V11: glossy floor',
    description: 'A Lambertian disc facing down onto a wide glossy floor. Checks the reflected flux against the reflectance times the share of the glossy lobe that stays above the surface.',

    params: {
        spreadDeg: { default: 20, min: 1, max: 60, step: 1, unit: '°', label: 'Gloss spread', section: 'Setup' },
        reflectance: { default: 0.9, min: 0.1, max: 1, step: 0.01, label: 'Reflectance', section: 'Setup' },
        heightMm: { default: 10, min: 2, max: 100, step: 1, unit: 'mm', label: 'Disc above the floor', section: 'Setup' },
        photonBudgetM: { default: 100, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 11, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    build({ params }) {
        const radius = 1000;
        return {
            bodies: [
                glslBody({
                    id: 'floor',
                    glsl: FLOOR_GLSL,
                    uniforms: { uRadiusMm: radius, uHalfThicknessMm: 0.5 },
                    boundsMm: { min: [-radius, -0.5, -radius], max: [radius, 0.5, radius] },
                    material: glossy({ reflectance: params.reflectance, spreadDeg: params.spreadDeg }),
                    transform: { translateMm: [0, -params.heightMm - 0.5, 0] },
                }),
            ],
            emitters: [lambertDisc({
                center: [0, 0, 0],
                normal: [0, -1, 0],
                radiusMm: 0.5,
                spectrum: whiteLed(4000),
                power: { luminousLm: 1000 },
            })],
            sensors: [farField()],
            trace: { maxBounces: 2, photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },

    checks({ params, readout, emission }) {
        const far = farFieldReadout(readout);
        const up = measure.farFieldBand(far, 90, 180);
        const back = readout.events.find((share) => share.key === 'emitter');
        const backLm = back?.lumens ?? 0;
        // Back on the disc: binomial in the photons, each carrying the mean lumens.
        const backSigma = back && back.photons > 0 ? backLm / Math.sqrt(back.photons) : 0;
        const thetaMax = Math.atan(1000 / params.heightMm);
        return [
            {
                label: 'Reflected flux',
                expected: emission.luminousLm * params.reflectance * keptShare(glossExponent(params.spreadDeg), thetaMax),
                measured: up.lumens + backLm,
                sigma: Math.hypot(up.lumensSigma, backSigma),
                unit: 'lm',
            },
        ];
    },
});
