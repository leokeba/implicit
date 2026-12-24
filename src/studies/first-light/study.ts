import { absorber, defineStudy, dielectric, emissiveBody, farField, filament, followedScene, glossy, lambert, led, medium, mirror, plane, planck, slice, sphereSource, thinSheet, whiteLed, type EmitterSpec, type SensorSpec, type Vec3 } from 'implicit/study';

// The brief's light-trap benchmark with the scene workbench supplying the
// enclosure: one source inside (or near) the followed scene, one receiver
// plane at a distance from the source, and the far field around it all.
export default defineStudy({
    title: 'First light',
    description: 'A straight, coiled or bent filament, small sphere, LED die or LED grid placed relative to the open scene (or the scene itself glowing), one receiver plane, the far-field intensity distribution, and optionally a cross-section through the source.',

    params: {
        bodyForm: { default: 0, options: ['Printed wall', 'Solid', 'Nothing'], label: 'Scene as', section: 'Body', description: 'Printed wall: the vase-mode bead around the surface, clipped to the print height, plus solid bottom layers if any.' },
        material: { default: 0, options: ['Absorber', 'Diffuse (Lambert)', 'Mirror', 'Glossy', 'Glass', 'Translucent wall'], label: 'Material', section: 'Body', description: 'Translucent wall: the printed wall as a thin sheet that reflects, lets light through or absorbs it (printed walls only).' },
        reflectance: { default: 0.8, min: 0, max: 1, step: 0.01, label: 'Reflectance', section: 'Body', description: 'Used by the diffuse, mirror and glossy materials.' },
        glossSpreadDeg: { default: 10, min: 0.5, max: 60, step: 0.5, unit: '°', label: 'Gloss spread', section: 'Body', description: 'Glossy: how far from the mirror direction the reflection falls to half.' },
        wallReflectance: { default: 0.3, min: 0, max: 1, step: 0.01, label: 'Wall reflectance', section: 'Body', description: 'Translucent wall: the share of the light hitting it that it sends back, diffusely.' },
        wallTransmittance: { default: 0.5, min: 0, max: 1, step: 0.01, label: 'Wall transmittance', section: 'Body', description: 'Translucent wall: the share it lets through. With the reflectance at most 1; the rest is absorbed.' },
        wallDiffusion: { default: 0.9, min: 0, max: 1, step: 0.01, label: 'Wall diffusion', section: 'Body', description: 'Translucent wall: the share of the light through that leaves diffusely (0 clear, 1 opal).' },
        glassIor: { default: 1.49, min: 1.05, max: 2.5, step: 0.01, label: 'Glass index', section: 'Body', description: 'Glass: refractive index at 587.6 nm (acrylic 1.49, PETG 1.57, polycarbonate 1.59, crown glass 1.52).' },
        glassAbbe: { default: 58, min: 10, max: 100, step: 1, label: 'Glass Abbe number', section: 'Body', description: 'Glass: dispersion; lower spreads colours more (acrylic 58, polycarbonate 30).' },
        frostPerMm: { default: 0, min: 0, max: 20, step: 0.1, unit: '/mm', label: 'Frost', section: 'Body', description: 'Glass: scattering inside it, per mm; 0 is clear. A printed translucent wall is a few per mm.' },

        sourceKind: { default: 0, options: ['Straight filament', 'Small sphere', 'LED die', 'Coiled filament', 'Bent filament', 'LED grid', 'The scene glows'], label: 'Source', section: 'Source', description: 'The scene glows: its surface emits evenly, with the LED\'s spectrum and flux (both faces of a printed wall).' },
        sourceX: { default: 0, min: -500, max: 500, step: 0.5, unit: 'mm', label: 'Offset X', section: 'Source', description: 'From the centre of the scene bounds.' },
        sourceY: { default: 0, min: -500, max: 500, step: 0.5, unit: 'mm', label: 'Offset Y', section: 'Source' },
        sourceZ: { default: 0, min: -500, max: 500, step: 0.5, unit: 'mm', label: 'Offset Z', section: 'Source' },
        filamentAxis: { default: 0, options: ['Vertical', 'Horizontal'], label: 'Filament axis', section: 'Source' },
        filamentLengthMm: { default: 12, min: 0.5, max: 100, step: 0.5, unit: 'mm', label: 'Filament length', section: 'Source' },
        wireDiameterMm: { default: 0.08, min: 0.01, max: 3, step: 0.01, unit: 'mm', label: 'Wire Ø', section: 'Source' },
        coilDiameterMm: { default: 0.3, min: 0.02, max: 10, step: 0.01, unit: 'mm', label: 'Coil Ø', section: 'Source', description: 'Coiled filament: diameter of the wire\'s centreline.' },
        filamentBendMm: { default: 3, min: 0.1, max: 50, step: 0.1, unit: 'mm', label: 'Bend', section: 'Source', description: 'Bent filament: how far its middle sits off the straight line between its ends (towards +X for a vertical filament, down for a horizontal one).' },
        coilPitchMm: { default: 0.12, min: 0.01, max: 10, step: 0.005, unit: 'mm', label: 'Coil pitch', section: 'Source', description: 'Coiled filament: advance per turn; more than the wire Ø.' },
        sphereRadiusMm: { default: 1, min: 0.05, max: 50, step: 0.05, unit: 'mm', label: 'Sphere radius', section: 'Source' },
        temperatureK: { default: 2700, min: 1500, max: 3600, step: 50, unit: 'K', label: 'Temperature', section: 'Source' },
        electricalW: { default: 25, min: 0.1, max: 500, step: 0.5, unit: 'W', label: 'Electrical power', section: 'Source' },
        radiatedFraction: { default: 0.9, min: 0.01, max: 1, step: 0.01, label: 'Radiated share', section: 'Source', description: 'Share of the electrical power radiated (all wavelengths); the rest is conducted away.' },
        ledFacing: { default: 0, options: ['Down', 'Up', 'Sideways (+X)'], label: 'LED faces', section: 'LED' },
        ledDiameterMm: { default: 2, min: 0.2, max: 30, step: 0.1, unit: 'mm', label: 'Die Ø', section: 'LED' },
        ledCct: { default: 2700, min: 2200, max: 6500, step: 100, unit: 'K', label: 'CCT', section: 'LED' },
        ledLumens: { default: 800, min: 1, max: 20000, step: 10, unit: 'lm', label: 'Luminous flux', section: 'LED', description: 'For a grid, the whole grid\'s; for a glowing scene, its whole surface\'s.' },
        ledGridCount: { default: 3, min: 1, max: 4, step: 1, label: 'Grid dies per side', section: 'LED' },
        ledPitchMm: { default: 6, min: 0.5, max: 100, step: 0.5, unit: 'mm', label: 'Grid pitch', section: 'LED' },

        receiverSide: { default: 0, options: ['Below', 'Above', 'Beside (+X)'], label: 'Receiver', section: 'Receiver' },
        receiverDistanceMm: { default: 150, min: 5, max: 3000, step: 1, unit: 'mm', label: 'Distance', section: 'Receiver', description: 'From the source to the receiver plane.' },
        receiverSizeMm: { default: 400, min: 10, max: 6000, step: 10, unit: 'mm', label: 'Size', section: 'Receiver' },
        receiverBins: { default: 128, min: 16, max: 512, step: 16, label: 'Bins', section: 'Receiver', description: 'Bins per side. More bins: finer map, more noise per bin.' },

        section: { default: 0, options: ['None', 'Vertical (X–Y)', 'Vertical (Z–Y)', 'Horizontal'], label: 'Section', section: 'Section', description: 'A slice through the source: the fluence rate of the light crossing it, around and inside the scene. Photons cross it and go on to the other sensors.' },
        sectionSizeMm: { default: 300, min: 10, max: 3000, step: 10, unit: 'mm', label: 'Size', section: 'Section' },
        sectionBins: { default: 128, min: 16, max: 512, step: 16, label: 'Bins', section: 'Section' },

        hazePerM: { default: 0, min: 0, max: 5, step: 0.01, unit: '/m', label: 'Haze', section: 'Air', description: 'Scattering in the air, per metre (forward, g = 0.6): beams show to the camera. 0 is clear air; a smoky room is around 0.1.' },

        maxBounces: { default: 8, min: 1, max: 64, step: 1, label: 'Max bounces', section: 'Trace', description: 'Glass and frost bounce a lot: raise it for them.' },
        photonBudgetM: { default: 100, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 1, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
        lipschitz: { default: 1, min: 1, max: 8, step: 0.1, label: 'Lipschitz bound', section: 'Trace', description: 'Raises the bound computed or measured for the scene, to check a result does not depend on it; steps shrink by the same factor.' },
    },

    // Compare in the panel: the body's materials side by side, and the
    // filament temperature stepped.
    variants: {
        Absorber: { material: 0 },
        Diffuse: { material: 1 },
        Mirror: { material: 2 },
        Glossy: { material: 3 },
        Glass: { material: 4, maxBounces: 32 },
        Translucent: { material: 5, maxBounces: 32 },
    },
    sweeps: {
        temperature: { param: 'temperatureK', values: [2000, 2400, 2700, 3000, 3300], with: { photonBudgetM: 20 } },
    },

    build({ params, scene }) {
        const source: Vec3 = [
            scene.centerMm[0] + params.sourceX,
            scene.centerMm[1] + params.sourceY,
            scene.centerMm[2] + params.sourceZ,
        ];
        const power = { electricalW: params.electricalW, radiatedFraction: params.radiatedFraction };

        const half = params.filamentLengthMm / 2;
        const axis: Vec3 = params.filamentAxis === 1 ? [1, 0, 0] : [0, 1, 0];
        const facing: Vec3 = params.ledFacing === 1 ? [0, 1, 0] : params.ledFacing === 2 ? [1, 0, 0] : [0, -1, 0];
        const from: Vec3 = [source[0] - axis[0] * half, source[1] - axis[1] * half, source[2] - axis[2] * half];
        const to: Vec3 = [source[0] + axis[0] * half, source[1] + axis[1] * half, source[2] + axis[2] * half];
        const bend: Vec3 = params.filamentAxis === 1 ? [0, -params.filamentBendMm, 0] : [params.filamentBendMm, 0, 0];
        const ledPower = { luminousLm: params.ledLumens };
        const wire = { wireDiameterMm: params.wireDiameterMm, temperatureK: params.temperatureK, power };
        const sourceEmitters = (): EmitterSpec[] => {
            switch (params.sourceKind) {
                case 1:
                    return [sphereSource({ center: source, radiusMm: params.sphereRadiusMm, spectrum: planck(params.temperatureK), power })];
                case 2:
                    return [led.die({ center: source, normal: facing, diameterMm: params.ledDiameterMm, cct: params.ledCct, power: ledPower })];
                case 3:
                    return [filament.helix({ from, to, coilDiameterMm: params.coilDiameterMm, pitchMm: params.coilPitchMm, ...wire })];
                case 4:
                    return [filament.arc({ from, through: [source[0] + bend[0], source[1] + bend[1], source[2] + bend[2]], to, ...wire })];
                case 6:
                    return [emissiveBody({ body: 'scene', spectrum: whiteLed(params.ledCct), power: ledPower })];
                case 5:
                    return led.grid({ center: source, normal: facing, count: [params.ledGridCount, params.ledGridCount], pitchMm: params.ledPitchMm, diameterMm: params.ledDiameterMm, cct: params.ledCct, power: ledPower });
                default:
                    return [filament.straight({ from, to, ...wire })];
            }
        };

        const d = params.receiverDistanceMm;
        const [center, normal]: [Vec3, Vec3] = params.receiverSide === 1
            ? [[source[0], source[1] + d, source[2]], [0, -1, 0]]
            : params.receiverSide === 2
                ? [[source[0] + d, source[1], source[2]], [-1, 0, 0]]
                : [[source[0], source[1] - d, source[2]], [0, 1, 0]];

        const material = params.material === 1
            ? lambert({ reflectance: params.reflectance })
            : params.material === 2
                ? mirror({ reflectance: params.reflectance })
                : params.material === 3
                    ? glossy({ reflectance: params.reflectance, spreadDeg: params.glossSpreadDeg })
                    : params.material === 4
                        ? dielectric({
                            ior: params.glassIor,
                            abbe: params.glassAbbe,
                            interior: params.frostPerMm > 0 ? medium({ scatteringPerMm: params.frostPerMm, anisotropy: 0.7 }) : undefined,
                        })
                        : params.material === 5
                            ? thinSheet({ reflectance: params.wallReflectance, transmittance: params.wallTransmittance, diffusion: params.wallDiffusion })
                            : absorber();

        const sectionNormal: Vec3 = params.section === 1 ? [0, 0, 1] : params.section === 2 ? [1, 0, 0] : [0, 1, 0];
        const section: SensorSpec[] = params.section === 0 ? [] : [slice({
            id: 'section',
            center: source,
            normal: sectionNormal,
            sizeMm: [params.sectionSizeMm, params.sectionSizeMm],
            bins: [params.sectionBins, params.sectionBins],
        })];

        return {
            bodies: params.bodyForm === 2
                ? []
                : [followedScene({ form: params.bodyForm === 1 ? 'solid' : 'printed', material, lipschitz: params.lipschitz })],
            emitters: sourceEmitters(),
            sensors: [
                plane({
                    center,
                    normal,
                    sizeMm: [params.receiverSizeMm, params.receiverSizeMm],
                    bins: [params.receiverBins, params.receiverBins],
                }),
                ...section,
                farField(),
            ],
            air: params.hazePerM > 0 ? medium({ scatteringPerMm: params.hazePerM / 1000, anisotropy: 0.6 }) : undefined,
            trace: {
                maxBounces: params.maxBounces,
                photonBudget: params.photonBudgetM * 1e6,
                seed: params.seed,
            },
        };
    },
});
