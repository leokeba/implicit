import { defineStudy, farField, farFieldReadout, planck, sphereSource, tungsten, whiteLed, type SpectrumSpec } from 'implicit/study';

// Validation V5 (OPTICS-PLAN.md section 6): a source alone in the world. The
// luminous flux re-measured from the sampled wavelengths must match the flux
// computed from the spectrum, and the far field must catch all of it.
export default defineStudy({
    title: 'Validation V5: emitted lumens',
    description: 'A grey body (or tungsten, or a white LED) in an empty world. Checks the luminous flux of the traced photons, and of the far field, against the flux the spectrum promises.',

    params: {
        spectrum: { default: 0, options: ['Grey body', 'Tungsten', 'White LED'], label: 'Spectrum', section: 'Setup' },
        temperatureK: { default: 2700, min: 1500, max: 6500, step: 50, unit: 'K', label: 'Temperature / CCT', section: 'Setup' },
        photonBudgetM: { default: 200, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 5, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    build({ params }) {
        const spectra: SpectrumSpec[] = [
            planck(params.temperatureK),
            tungsten(Math.min(3600, params.temperatureK)),
            whiteLed(Math.max(2200, params.temperatureK)),
        ];
        return {
            emitters: [sphereSource({
                center: [0, 0, 0],
                radiusMm: 1,
                spectrum: spectra[params.spectrum],
                power: { electricalW: 25, radiatedFraction: 0.9 },
            })],
            sensors: [farField()],
            trace: { photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },

    checks({ readout, emission }) {
        const far = farFieldReadout(readout);
        return [
            {
                label: 'Traced luminous flux',
                expected: emission.luminousLm,
                measured: readout.tracedLm,
                sigma: readout.tracedLmSigma,
                unit: 'lm',
            },
            {
                label: 'Far-field luminous flux',
                expected: emission.luminousLm,
                measured: far.lumens,
                sigma: far.lumensSigma,
                unit: 'lm',
            },
        ];
    },
});
