import { absorber, defineStudy, glslBody, lambertDisc, materials, planeReadout, plane, portal, whiteLed, type BodySpec } from 'implicit/study';

// Measuring a filament with a lamp and a lux meter, so that studies of real
// lamps can use its true optics.
//
// PRINT the scene Filament Swatch Tube with the filament and the line width
// of the lamps, and cut it along its corners into four flat panels.
//
// SET UP in a dark room: the meter flat on a table facing up, a small bright
// lamp (a spot or torch is best) 500 mm above it, pointing down. Aim for 500
// lux or more on the bare meter, and let the lamp warm up for ten minutes.
// Dark cloth around the meter keeps light off the walls from coming back.
//
// READ, moving neither the lamp nor the meter:
//   bareLux      the bare meter
//   stackLux     1, 2, 3, then 4 panels lying on the meter, sensor in the middle
//   awayBareLux  a black card with a 40 mm square window held 100 mm above
//                the meter, window over the sensor
//   awayLux      the same, with one panel lying on the window
// Read bareLux again at the end: if it moved by more than 2 %, start over.
//
// WRITE them, with the distances (mm), into optical-materials/<id>.json, laid
// out like example-white.json. gapMm is from the panel down to the sensor.
// An opaque filament also needs "reflectance" (about 0.05 for black).
//
// The filament then appears here. Its figures are fitted to the readings;
// 'Compare: Variants' traces the whole rig with the fitted wall, reading by
// reading, next to what the meter said. A lamp uses it as
//   material: materials.get('<id>').wall(beadMm)
const FILAMENTS = materials.list();

const READINGS = ['Bare', '1 panel', '2 panels', '3 panels', '4 panels', 'Away, bare', 'Away, panel'];
const AWAY_BARE = 5;
const AWAY_PANEL = 6;

const LAMP_RADIUS_MM = 15;
/** Side of the meter's sensor. */
const SENSOR_MM = 10;
/** Air between stacked panels. */
const STACK_GAP_MM = 0.5;

const SHEET_GLSL = `
float field(vec3 p) {
    return p.y;
}
`;
const CARD_GLSL = `
float field(vec3 p) {
    float window = max(abs(p.x), abs(p.z)) - uHalfWindow;
    return max(abs(p.y) - 0.5, -window);
}
`;

export default defineStudy({
    title: 'Filament swatch',
    description: 'A filament\'s optics from lux readings through a printed swatch. Reports the fitted scattering, absorption and diffusion, and traces the measuring rig with the fitted wall to compare each reading with the meter\'s. What to print and measure is written at the top of study.ts.',

    params: {
        filament: { default: 0, options: FILAMENTS.map((filament) => filament.name), label: 'Filament', section: 'Swatch' },
        reading: { default: 1, options: READINGS, label: 'Reading', section: 'Swatch' },
        photonBudgetM: { default: 40, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 1, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    variants: Object.fromEntries(READINGS.map((label, reading) => [label, { reading }])),

    build({ params }) {
        const filament = FILAMENTS[params.filament];
        const { swatch } = filament;
        const away = params.reading >= AWAY_BARE;
        const panels = params.reading === AWAY_PANEL ? 1 : away ? 0 : params.reading;
        const lowest = away ? swatch.awayMm + 1 : swatch.gapMm;
        const half = swatch.panelMm / 2;

        const bodies: BodySpec[] = [];
        for (let index = 0; index < panels; index++) {
            bodies.push(glslBody({
                id: `panel${index + 1}`,
                glsl: SHEET_GLSL,
                shellMm: swatch.beadMm,
                boundsMm: { min: [-half, -swatch.beadMm, -half], max: [half, swatch.beadMm, half] },
                material: filament.wall(),
                transform: { translateMm: [0, lowest + swatch.beadMm / 2 + index * (swatch.beadMm + STACK_GAP_MM), 0] },
            }));
        }
        if (away) {
            bodies.push(glslBody({
                id: 'card',
                glsl: CARD_GLSL,
                uniforms: { uHalfWindow: swatch.windowMm / 2 },
                boundsMm: { min: [-150, -1, -150], max: [150, 1, 150] },
                material: absorber(),
                transform: { translateMm: [0, swatch.awayMm, 0] },
            }));
        }

        // The flux that gives the bare meter its reading.
        const bareLux = away ? swatch.awayBareLux : swatch.bareLux;
        const lumens = bareLux * Math.PI * (swatch.lampMm ** 2 + LAMP_RADIUS_MM ** 2) * 1e-6;
        return {
            bodies,
            emitters: [lambertDisc({ center: [0, swatch.lampMm, 0], normal: [0, -1, 0], radiusMm: LAMP_RADIUS_MM, spectrum: whiteLed(3000), power: { luminousLm: lumens } })],
            sensors: [plane({ id: 'meter', center: [0, 0, 0], normal: [0, 1, 0], sizeMm: [SENSOR_MM, SENSOR_MM], bins: [2, 2] })],
            trace: {
                maxBounces: 128,
                photonBudget: params.photonBudgetM * 1e6,
                seed: params.seed,
                // Most photons go to the panel, or to the meter when nothing is over it.
                portal: portal({ center: [0, panels > 0 ? lowest : 0, 0], radiusMm: panels > 0 ? half * Math.SQRT2 : SENSOR_MM, share: 0.9 }),
            },
        };
    },

    results({ params, readout }) {
        const filament = FILAMENTS[params.filament];
        const { swatch } = filament;
        const measured = [swatch.bareLux, ...Array.from({ length: 4 }, (_, index) => swatch.stackLux[index] ?? null), swatch.awayBareLux, swatch.awayLux][params.reading];
        const meter = planeReadout(readout, 'meter');
        const perLumen = 1e6 / SENSOR_MM ** 2;
        const percent = (label: string, estimate: { value: number; sigma: number }) => ({ label, value: 100 * estimate.value, sigma: 100 * estimate.sigma, unit: '%' });
        return [
            { label: 'Simulated reading', value: meter.lumens * perLumen, sigma: meter.lumensSigma * perLumen, unit: 'lx' },
            ...(measured === null ? [] : [{ label: 'Measured reading', value: measured, unit: 'lx' }]),
            percent('Wall reflects', filament.reflectance),
            percent('Wall lets through', filament.transmittance),
            percent('Wall absorbs', filament.absorptance),
            { label: 'Of that through, diffuse', value: 100 * filament.diffusion, unit: '%' },
            { label: 'Scattering', ...filament.scatteringPerMm, unit: '/mm' },
            { label: 'Absorption', ...filament.absorptionPerMm, unit: '/mm' },
        ];
    },
});
