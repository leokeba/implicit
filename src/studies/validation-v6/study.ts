import { analytic, defineStudy, farField, farFieldReadout, lambertDisc, measure, whiteLed } from 'implicit/study';

// Validation V6 (OPTICS-PLAN.md section 6): a Lambertian disc facing down,
// seen from the far field. Its intensity must follow I(γ) = I₀ cos γ with
// I₀ = Φ/π, and nothing may leave upwards.
export default defineStudy({
    title: 'Validation V6: Lambertian far field',
    description: 'A white-LED disc facing down in an empty world. Checks the far-field intensity in four γ bands against I(γ) = (Φ/π) cos γ.',

    params: {
        radiusMm: { default: 5, min: 0.1, max: 100, step: 0.1, unit: 'mm', label: 'Disc radius', section: 'Setup' },
        gammaBins: { default: 90, min: 18, max: 360, step: 18, label: 'γ bins', section: 'Setup' },
        cct: { default: 3000, min: 2200, max: 6500, step: 100, unit: 'K', label: 'CCT', section: 'Setup' },
        photonBudgetM: { default: 200, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 6, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    build({ params }) {
        return {
            body: null,
            emitter: lambertDisc({
                center: [0, 0, 0],
                normal: [0, -1, 0],
                radiusMm: params.radiusMm,
                spectrum: whiteLed(params.cct),
                power: { luminousLm: 1000 },
            }),
            sensors: [farField({ gammaBins: params.gammaBins })],
            trace: { photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },

    checks({ readout, emission }) {
        const far = farFieldReadout(readout);
        return [[0, 10], [30, 40], [60, 70], [80, 90]].map(([from, to]) => {
            const band = measure.farFieldBand(far, from, to);
            return {
                label: `Intensity, γ ${band.gamma0Deg}°–${band.gamma1Deg}°`,
                expected: analytic.lambertianBandCandela(emission.luminousLm, band.gamma0Deg, band.gamma1Deg),
                measured: band.candela,
                sigma: band.candelaSigma,
                unit: 'cd',
            };
        });
    },
});
