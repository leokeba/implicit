import { cylinder } from 'implicit/shape';
import { bodyHeat, defineStudy, farField, filament, heatReadout, led, measuredSpectrum, shapeBody, spectral, thinSheet } from 'implicit/study';

// Will this bulb soften this shade? A printed tube around a filament bulb or
// an LED, and the power its wall absorbs, light and infrared, per m².
//
// The wall's curves are guesses for a white PETG bead: it scatters visible
// light, absorbs more and more beyond 1 µm, and is close to black past
// 2.8 µm. The LED's table is made up too, shaped like a warm white one; put
// a spectrometer's reading in its place.
//
// The temperature is a rough one: a wall in still air sheds about 10 W/m² K
// from each face, by convection and radiation together. Air warmed by the
// bulb is not counted, so the top of a closed shade runs hotter than this.
const FACE_W_PER_M2_K = 10;
const WARM_LED: Array<[number, number]> = [
    [410, 0], [430, 0.06], [450, 0.42], [460, 0.3], [480, 0.12], [500, 0.24], [530, 0.55],
    [560, 0.8], [590, 0.98], [605, 1], [630, 0.86], [660, 0.55], [700, 0.23], [740, 0.09], [780, 0],
];

export default defineStudy({
    title: 'Heat on a shade',
    description: 'A printed tube around a filament bulb or an LED: the power its wall absorbs per m², infrared included, and a rough temperature rise from it. The wall\'s optical curves are guesses.',

    params: {
        source: { default: 0, options: ['Filament', 'LED'], label: 'Source', section: 'Source' },
        filamentW: { default: 40, min: 1, max: 150, step: 1, unit: 'W', label: 'Filament power', section: 'Source' },
        temperatureK: { default: 2700, min: 1800, max: 3200, step: 50, unit: 'K', label: 'Filament temperature', section: 'Source' },
        ledLumens: { default: 470, min: 10, max: 5000, step: 10, unit: 'lm', label: 'LED flux', section: 'Source', description: 'A 40 W filament bulb gives about 470 lm.' },
        radiusMm: { default: 45, min: 15, max: 200, step: 1, unit: 'mm', label: 'Radius', section: 'Shade' },
        heightMm: { default: 140, min: 30, max: 400, step: 1, unit: 'mm', label: 'Height', section: 'Shade' },
        wallMm: { default: 0.8, min: 0.2, max: 3, step: 0.05, unit: 'mm', label: 'Wall', section: 'Shade' },
        maxBounces: { default: 32, min: 1, max: 128, step: 1, label: 'Max bounces', section: 'Trace' },
        photonBudgetM: { default: 50, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 1, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    variants: {
        Filament: { source: 0 },
        LED: { source: 1 },
    },

    sweeps: {
        radius: { param: 'radiusMm', values: [25, 35, 45, 60, 80, 100], with: { photonBudgetM: 20 } },
    },

    build({ params }) {
        const outer = params.radiusMm + params.wallMm;
        const half = params.heightMm / 2;
        return {
            bodies: [shapeBody({
                id: 'shade',
                shape: cylinder({ radius: params.radiusMm, halfHeight: params.heightMm }),
                shellMm: params.wallMm,
                boundsMm: { min: [-outer, -half, -outer], max: [outer, half, outer] },
                material: thinSheet({
                    reflectance: spectral([[400, 0.45], [830, 0.45], [1600, 0.3], [2800, 0.06]]),
                    transmittance: spectral([[400, 0.3], [600, 0.45], [830, 0.48], [1600, 0.35], [2800, 0]]),
                    diffusion: 0.95,
                }),
            })],
            emitters: [params.source === 0
                ? filament.straight({ from: [0, -12, 0], to: [0, 12, 0], wireDiameterMm: 0.3, temperatureK: params.temperatureK, power: { electricalW: params.filamentW, radiatedFraction: 0.9 } })
                : led.die({ center: [0, 0, 0], diameterMm: 8, spectrum: measuredSpectrum(WARM_LED), power: { luminousLm: params.ledLumens } })],
            sensors: [bodyHeat({ body: 'shade' }), farField()],
            trace: { band: 'thermal', maxBounces: params.maxBounces, photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },

    results({ readout }) {
        const heat = heatReadout(readout, 'shade');
        const peak = heat.scaleWattsPerM2;
        return [
            { label: 'Absorbed by the shade', value: heat.watts, sigma: heat.wattsSigma, unit: 'W' },
            { label: 'Mean heat load', value: heat.meanWattsPerM2, unit: 'W/m²' },
            { label: 'Peak heat load', value: peak, unit: 'W/m²' },
            { label: 'Rise at the peak, roughly', value: peak / (2 * FACE_W_PER_M2_K), unit: 'K' },
        ];
    },
});
