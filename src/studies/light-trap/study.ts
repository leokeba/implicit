import { absorber, defineStudy, farField, farFieldReadout, filament, lambert, led, measure, pinnedScene, plane, planeReadout, planeSensor, portal, type Vec3 } from 'implicit/study';

// The light-trap benchmark (OPTICS-PLAN.md, Phase 1d): a source inside the
// Light Trap scene, light leaving through the neck onto a receiver above,
// and the far field. Compares a straight filament, a coiled one and an LED
// die: how much light gets out (aperture efficiency), how sharp the spot is
// (penumbra width) and how much a coil keeps to itself.
//
// The trap is pinned: scenes/light_trap with this study's dimensions, traced
// whatever scene is open in the studio, so the study reproduces from its
// files. The dimensions are uniforms of that scene, so sweeping them updates
// the light without a recompile.

export default defineStudy({
    title: 'Light trap: source comparison',
    description: 'A source inside the Light Trap scene (scenes/light_trap, pinned), light leaving through the neck onto a receiver above. Reports aperture efficiency, penumbra width and what a coil keeps to itself.',

    params: {
        apertureMm: { default: 8, min: 1, max: 60, step: 0.5, unit: 'mm', label: 'Aperture Ø', section: 'Trap' },
        bodyDiameterMm: { default: 70, min: 20, max: 200, step: 1, unit: 'mm', label: 'Body Ø', section: 'Trap' },
        heightMm: { default: 110, min: 30, max: 240, step: 1, unit: 'mm', label: 'Height', section: 'Trap' },
        neckMm: { default: 6, min: 0.5, max: 40, step: 0.5, unit: 'mm', label: 'Neck length', section: 'Trap' },
        source: { default: 1, options: ['Straight filament', 'Coiled filament', 'LED die'], label: 'Source', section: 'Source' },
        sourceHeightMm: { default: 40, min: 2, max: 200, step: 1, unit: 'mm', label: 'Height above the floor', section: 'Source', description: 'Centre of the source, on the trap\'s axis.' },
        filamentAxis: { default: 0, options: ['Vertical', 'Horizontal'], label: 'Filament axis', section: 'Source' },
        filamentLengthMm: { default: 12, min: 1, max: 40, step: 0.5, unit: 'mm', label: 'Filament length', section: 'Source', description: 'Straight wire, or the coil along its axis.' },
        temperatureK: { default: 2700, min: 1800, max: 3200, step: 50, unit: 'K', label: 'Filament temperature', section: 'Source' },
        electricalW: { default: 25, min: 1, max: 200, step: 1, unit: 'W', label: 'Electrical power', section: 'Source', description: 'Filaments; 90 % of it radiated.' },
        ledLumens: { default: 250, min: 10, max: 5000, step: 10, unit: 'lm', label: 'LED flux', section: 'Source' },

        wall: { default: 0, options: ['Black (absorber)', 'White (diffuse)'], label: 'Trap inside', section: 'Trap' },
        wallReflectance: { default: 0.85, min: 0, max: 0.98, step: 0.01, label: 'White reflectance', section: 'Trap' },

        receiverDistanceMm: { default: 300, min: 20, max: 2000, step: 10, unit: 'mm', label: 'Receiver above the neck', section: 'Receiver' },
        receiverSizeMm: { default: 400, min: 20, max: 4000, step: 10, unit: 'mm', label: 'Receiver size', section: 'Receiver' },
        receiverBins: { default: 128, min: 32, max: 512, step: 16, label: 'Bins', section: 'Receiver' },

        neckPortal: { default: 0, options: ['Off', 'On'], label: 'Aim at the neck', section: 'Trace', description: 'Portal sampling: half the photons leave aimed at the neck\'s opening, weighted so every figure stays unbiased. The figures beyond the neck converge many times faster.' },
        photonBudgetM: { default: 300, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 1, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    // Compare in the panel: the three sources in the same trap, and the
    // aperture stepped (aimed at the neck, so each step converges quickly).
    variants: {
        'Straight filament': { source: 0 },
        'Coiled filament': { source: 1 },
        'LED die': { source: 2 },
    },
    sweeps: {
        aperture: { param: 'apertureMm', values: [4, 6, 8, 12, 16, 24], with: { neckPortal: 1, photonBudgetM: 100 } },
    },

    build({ params, scenes }) {
        const uniforms = {
            uTrapApertureMm: params.apertureMm,
            uTrapBodyDiameterMm: params.bodyDiameterMm,
            uTrapHeightMm: params.heightMm,
            uTrapNeckMm: params.neckMm,
        };
        const trap = scenes.info('light_trap', { uniforms });
        const floor = trap.boundsMm.min[1];
        const top = trap.boundsMm.max[1];
        const center: Vec3 = [0, floor + params.sourceHeightMm, 0];
        const half = params.filamentLengthMm / 2;
        const axis: Vec3 = params.filamentAxis === 1 ? [1, 0, 0] : [0, 1, 0];
        const from: Vec3 = [center[0] - axis[0] * half, center[1] - axis[1] * half, center[2] - axis[2] * half];
        const to: Vec3 = [center[0] + axis[0] * half, center[1] + axis[1] * half, center[2] + axis[2] * half];
        const power = { electricalW: params.electricalW, radiatedFraction: 0.9 };

        const emitter = params.source === 2
            ? led.die({ center, normal: [0, 1, 0], diameterMm: 3, cct: 2700, power: { luminousLm: params.ledLumens } })
            : params.source === 1
                // A typical incandescent coil: thin wire, tight winding.
                ? filament.helix({ from, to, wireDiameterMm: 0.03, coilDiameterMm: 0.25, pitchMm: 0.06, temperatureK: params.temperatureK, power })
                : filament.straight({ from, to, wireDiameterMm: 0.08, temperatureK: params.temperatureK, power });

        const white = params.wall === 1;
        return {
            bodies: [
                pinnedScene({
                    scene: 'light_trap',
                    id: 'trap',
                    uniforms,
                    form: 'printed',
                    material: white ? lambert({ reflectance: params.wallReflectance }) : absorber(),
                }),
            ],
            emitters: [emitter],
            sensors: [
                plane({
                    center: [0, top + params.receiverDistanceMm, 0],
                    normal: [0, -1, 0],
                    sizeMm: [params.receiverSizeMm, params.receiverSizeMm],
                    bins: [params.receiverBins, params.receiverBins],
                }),
                farField(),
            ],
            trace: {
                maxBounces: white ? 32 : 1,
                photonBudget: params.photonBudgetM * 1e6,
                seed: params.seed,
                portal: params.neckPortal === 1 ? portal({ center: [0, top, 0], radiusMm: params.apertureMm / 2 + 0.5 }) : null,
            },
        };
    },

    results({ params, world, readout, emission }) {
        const receiver = planeReadout(readout, 'receiver');
        const far = farFieldReadout(readout);
        const emitted = emission.luminousLm;
        const share = (key: string) => readout.events.find((event) => event.key === key);
        const caught = share('emitter');
        const profile = measure.radialProfile(receiver, planeSensor(world, 'receiver'), (2 * params.receiverSizeMm) / params.receiverBins);
        const edge = measure.edgeWidth(profile);
        const half = measure.edgeWidth(profile, { high: 0.5, low: 0.5 });
        return [
            { label: 'Aperture efficiency (on the receiver)', value: (100 * receiver.lumens) / emitted, sigma: (100 * receiver.lumensSigma) / emitted, unit: '%' },
            { label: 'Out of the trap (receiver + far field)', value: (100 * (receiver.lumens + far.lumens)) / emitted, sigma: (100 * Math.hypot(receiver.lumensSigma, far.lumensSigma)) / emitted, unit: '%' },
            { label: 'Caught by the source itself', value: 100 * (caught?.fraction ?? 0), unit: '%' },
            { label: 'Centre illuminance', value: receiver.centreLux, sigma: receiver.centreLuxSigma, unit: 'lx' },
            { label: 'Spot radius (50 % of centre)', value: half.innerMm, unit: 'mm' },
            { label: 'Penumbra width (90 → 10 %)', value: edge.widthMm, unit: 'mm' },
        ];
    },
});
