import { box, cylinder, sphere, translate, union } from 'implicit/shape';
import { absorber, camera, defineStudy, emissiveBody, lambert, lambertDisc, measure, mirror, pinnedScene, planck, planeReadout, planeSensor, room, shapeBody, slice, srgb, thinSheet, whiteLed, type BodySpec, type EmitterSpec, type SpectralValue, type Vec3 } from 'implicit/study';

// Two printed lamps in a painted room at dusk: Bloom Pendant over a table,
// Woven Lamp standing on it, a mirror on the wall behind them, and the last
// cool daylight from a round window out of the picture.
//
// - The colours are spectra: srgb() makes a paint-like reflectance from a
//   colour, and a tinted shade lets the same colour through. Each photon
//   carries four wavelengths, so the walls take on the lamps' light.
// - Both shades are pinned scenes, printed walls resolved from their files.
//   Woven Lamp's distance bound is measured before the run starts.
// - The mirror shows the pendant from behind and the far wall, read from
//   the light the photons left on each body.
// - The bulbs are glowing bodies with a white surface, which sends back
//   most of the light its shade returns, as an opal bulb does.
//
// The shades' reflectance and transmittance are plausible values, not
// measurements of a filament.
const TABLE_TOP_MM = 740;
const PENDANT_X = 160;
const LAMP_X = -330;
const BULB_RADIUS_MM = 20;

const SHADE_COLOURS: Array<{ name: string; hex: string }> = [
    { name: 'White', hex: '#ffffff' },
    { name: 'Amber', hex: '#f0a848' },
    { name: 'Coral', hex: '#ee7f68' },
    { name: 'Sea green', hex: '#7fc4ae' },
];

/** The share of a colour's reflectance curve. */
function tinted(hex: string, share: number): SpectralValue {
    const value = srgb(hex);
    return typeof value === 'number' ? value * share : { ...value, points: value.points.map(([nm, level]): [number, number] => [nm, level * share]) };
}

const shadeMaterial = (option: number) => thinSheet({
    reflectance: tinted(SHADE_COLOURS[option].hex, 0.42),
    transmittance: tinted(SHADE_COLOURS[option].hex, 0.5),
});

export default defineStudy({
    title: 'Evening room',
    description: 'Two printed lamps, Bloom Pendant and Woven Lamp, in a painted room at dusk, with a table and a mirror. Shows coloured materials, glowing bulbs, pinned scenes and the camera; reports the light on the table. Compare runs dusk, night and each lamp alone.',

    params: {
        pendantLumens: { default: 250, min: 0, max: 1500, step: 10, unit: 'lm', label: 'Pendant bulb', section: 'Lamps', description: '0 turns it off.' },
        lampLumens: { default: 100, min: 0, max: 1500, step: 10, unit: 'lm', label: 'Table lamp bulb', section: 'Lamps', description: '0 turns it off.' },
        cct: { default: 2700, min: 2200, max: 4000, step: 100, unit: 'K', label: 'CCT', section: 'Lamps' },
        pendantColour: { default: 2, options: SHADE_COLOURS.map((entry) => entry.name), label: 'Pendant shade', section: 'Lamps' },
        lampColour: { default: 0, options: SHADE_COLOURS.map((entry) => entry.name), label: 'Table lamp shade', section: 'Lamps' },
        hangMm: { default: 560, min: 300, max: 1000, step: 10, unit: 'mm', label: 'Pendant above the table', section: 'Lamps', description: 'From the table to the shade\'s mouth.' },
        windowLumens: { default: 4000, min: 0, max: 20000, step: 100, unit: 'lm', label: 'Window', section: 'Room', description: 'Dusk light from the window; 0 is night.' },
        walls: { default: 0, options: ['Sage', 'Terracotta', 'Dusk blue', 'White'], label: 'Walls', section: 'Room' },
        photonBudgetM: { default: 40, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 1, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    variants: {
        Dusk: {},
        Night: { windowLumens: 0 },
        'Pendant only': { lampLumens: 0, windowLumens: 0 },
        'Table lamp only': { pendantLumens: 0, windowLumens: 0 },
    },

    build({ params, scenes }) {
        if (params.pendantLumens + params.lampLumens + params.windowLumens <= 0) {
            throw new Error('Everything is off: give a lamp or the window some lumens.');
        }
        const pendantSize = scenes.info('bloom_pendant').boundsMm;
        const lampSize = scenes.info('woven_lamp').boundsMm;
        const pendantY = TABLE_TOP_MM + params.hangMm - pendantSize.min[1];
        const neckY = pendantY + pendantSize.max[1];
        const lampY = TABLE_TOP_MM + 0.5 - lampSize.min[1];
        const ceilingMm = 2500;
        const r = BULB_RADIUS_MM;
        const pendantBulb: Vec3 = [PENDANT_X, pendantY + 5, 0];
        const lampBulb: Vec3 = [LAMP_X, lampY - 5, 0];

        const bulb = (id: string, at: Vec3): BodySpec => shapeBody({
            id,
            shape: sphere({ radius: r }),
            boundsMm: { min: [-r, -r, -r], max: [r, r, r] },
            material: lambert({ reflectance: 0.8 }),
            transform: { translateMm: at },
        });
        // Holder and cable, from the bulb to the ceiling.
        const holderFrom = pendantBulb[1] + r;
        const holderTop = neckY + 12 - holderFrom;
        const cableTop = ceilingMm - 1 - holderFrom;
        const wallColour = ['#93a78d', '#c27a5c', '#6f86a3', '#eeeae0'][params.walls];

        const bodies: BodySpec[] = [
            room({
                sizeMm: [3600, ceilingMm, 3200],
                floor: lambert({ reflectance: srgb('#a9764a') }),
                walls: lambert({ reflectance: srgb(wallColour) }),
                ceiling: lambert({ reflectance: srgb('#f4efe6') }),
            }),
            pinnedScene({ scene: 'bloom_pendant', id: 'pendant', material: shadeMaterial(params.pendantColour), transform: { translateMm: [PENDANT_X, pendantY, 0] } }),
            bulb('pendant-bulb', pendantBulb),
            shapeBody({
                id: 'cable',
                shape: union(
                    translate(cylinder({ radius: 13, halfHeight: holderTop / 2 }), [0, holderTop / 2, 0]),
                    translate(cylinder({ radius: 3, halfHeight: cableTop / 2 }), [0, cableTop / 2, 0]),
                ),
                boundsMm: { min: [-13, 0, -13], max: [13, cableTop, 13] },
                material: absorber(),
                transform: { translateMm: [PENDANT_X, holderFrom, 0] },
            }),
            pinnedScene({ scene: 'woven_lamp', id: 'lamp', material: shadeMaterial(params.lampColour), transform: { translateMm: [LAMP_X, lampY, 0] } }),
            bulb('lamp-bulb', lampBulb),
            shapeBody({
                id: 'table',
                shape: union(
                    translate(box({ halfSize: [600, 14, 350], rounding: 6 }), [0, TABLE_TOP_MM - 14, 0]),
                    translate(cylinder({ radius: 45, halfHeight: 350 }), [0, 370, 0]),
                    translate(cylinder({ radius: 240, halfHeight: 10 }), [0, 11, 0]),
                ),
                boundsMm: { min: [-600, 1, -350], max: [600, TABLE_TOP_MM, 350] },
                material: lambert({ reflectance: srgb('#c79a6b') }),
            }),
            shapeBody({
                id: 'mirror',
                shape: cylinder({ radius: 330, halfHeight: 5 }),
                boundsMm: { min: [-330, -5, -330], max: [330, 5, 330] },
                material: mirror({ reflectance: 0.9 }),
                transform: { translateMm: [250, 1430, -1590], rotateDeg: [90, 0, 0] },
            }),
        ];

        const emitters: EmitterSpec[] = [];
        if (params.pendantLumens > 0) {
            emitters.push(emissiveBody({ body: 'pendant-bulb', spectrum: whiteLed(params.cct), power: { luminousLm: params.pendantLumens } }));
        }
        if (params.lampLumens > 0) {
            emitters.push(emissiveBody({ body: 'lamp-bulb', spectrum: whiteLed(params.cct), power: { luminousLm: params.lampLumens } }));
        }
        if (params.windowLumens > 0) {
            emitters.push(lambertDisc({ center: [1795, 1500, 700], normal: [-1, 0, 0], radiusMm: 450, spectrum: planck(7500), power: { luminousLm: params.windowLumens } }));
        }
        return {
            bodies,
            emitters,
            sensors: [
                camera({ position: [420, 1350, 1100], target: [-70, 1080, 0], fovDeg: 48, resolution: [480, 340] }),
                slice({ id: 'table', measure: 'irradiance', center: [PENDANT_X, TABLE_TOP_MM + 1, 0], normal: [0, 1, 0], sizeMm: [600, 600], bins: [60, 60] }),
            ],
            trace: { maxBounces: 48, photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },

    results({ world, readout }) {
        const table = planeReadout(readout, 'table');
        const rings = measure.radialProfile(table, planeSensor(world, 'table'), 30);
        const last = rings.lux.length - 1;
        return [
            { label: 'Table, under the pendant', value: table.centreLux, sigma: table.centreLuxSigma, unit: 'lx' },
            { label: `Table, ${Math.round(rings.radiusMm[last])} mm off`, value: rings.lux[last], sigma: rings.luxSigma[last], unit: 'lx' },
        ];
    },
});
