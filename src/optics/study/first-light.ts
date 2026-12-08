/**
 * The first light study: the active scene, one grey-body source and one
 * receiver plane. It is the brief's light-trap benchmark with the scene
 * workbench supplying the enclosure, and with an empty world and a small
 * sphere it is validation case V1 (inverse square).
 *
 * Parameters are session-only for now. Studies as committed files
 * (`studies/<id>/study.ts`, OPTICS-PLAN.md section 4.10) replace this
 * module; the parameter list and build() are already in that shape.
 */

import type { GeometryBounds, Vec3 } from '../geometry/contract';
import type { BodyMaterial, EmitterPower, EmitterSpec, LightWorld } from '../world/types';
import type { StudyParamSpec, StudyParamValues } from './params';

export const FIRST_LIGHT_TITLE = 'First light';

export const FIRST_LIGHT_PARAMS: StudyParamSpec[] = [
    { key: 'bodyForm', label: 'Scene as', section: 'Body', defaultValue: 0, min: 0, max: 2, step: 1, options: ['Printed wall', 'Solid', 'Nothing'], description: 'Printed wall: the vase-mode bead around the surface, clipped to the print height, plus solid bottom layers if any.' },
    { key: 'material', label: 'Material', section: 'Body', defaultValue: 0, min: 0, max: 2, step: 1, options: ['Absorber', 'Diffuse (Lambert)', 'Mirror'] },
    { key: 'reflectance', label: 'Reflectance', section: 'Body', defaultValue: 0.8, min: 0, max: 1, step: 0.01, description: 'Used by the diffuse and mirror materials.' },

    { key: 'sourceKind', label: 'Source', section: 'Source', defaultValue: 0, min: 0, max: 1, step: 1, options: ['Straight filament', 'Small sphere'] },
    { key: 'sourceX', label: 'Offset X', section: 'Source', defaultValue: 0, min: -500, max: 500, step: 0.5, unit: 'mm', description: 'From the centre of the scene bounds.' },
    { key: 'sourceY', label: 'Offset Y', section: 'Source', defaultValue: 0, min: -500, max: 500, step: 0.5, unit: 'mm' },
    { key: 'sourceZ', label: 'Offset Z', section: 'Source', defaultValue: 0, min: -500, max: 500, step: 0.5, unit: 'mm' },
    { key: 'filamentAxis', label: 'Filament axis', section: 'Source', defaultValue: 0, min: 0, max: 1, step: 1, options: ['Vertical', 'Horizontal'] },
    { key: 'filamentLengthMm', label: 'Filament length', section: 'Source', defaultValue: 12, min: 0.5, max: 100, step: 0.5, unit: 'mm' },
    { key: 'wireDiameterMm', label: 'Wire Ø', section: 'Source', defaultValue: 0.08, min: 0.01, max: 3, step: 0.01, unit: 'mm' },
    { key: 'sphereRadiusMm', label: 'Sphere radius', section: 'Source', defaultValue: 1, min: 0.05, max: 50, step: 0.05, unit: 'mm' },
    { key: 'temperatureK', label: 'Temperature', section: 'Source', defaultValue: 2700, min: 1500, max: 3600, step: 50, unit: 'K' },
    { key: 'electricalW', label: 'Electrical power', section: 'Source', defaultValue: 25, min: 0.1, max: 500, step: 0.5, unit: 'W' },
    { key: 'radiatedFraction', label: 'Radiated share', section: 'Source', defaultValue: 0.9, min: 0.01, max: 1, step: 0.01, description: 'Share of the electrical power radiated (all wavelengths); the rest is conducted away.' },

    { key: 'receiverSide', label: 'Receiver', section: 'Receiver', defaultValue: 0, min: 0, max: 2, step: 1, options: ['Below', 'Above', 'Beside (+X)'] },
    { key: 'receiverDistanceMm', label: 'Distance', section: 'Receiver', defaultValue: 150, min: 5, max: 3000, step: 1, unit: 'mm', description: 'From the source to the receiver plane.' },
    { key: 'receiverSizeMm', label: 'Size', section: 'Receiver', defaultValue: 400, min: 10, max: 6000, step: 10, unit: 'mm' },
    { key: 'receiverBins', label: 'Bins', section: 'Receiver', defaultValue: 128, min: 16, max: 512, step: 16, description: 'Bins per side. More bins: finer map, more noise per bin.' },

    { key: 'maxBounces', label: 'Max bounces', section: 'Trace', defaultValue: 8, min: 1, max: 64, step: 1 },
    { key: 'photonBudgetM', label: 'Photon budget', section: 'Trace', defaultValue: 100, min: 1, max: 5000, step: 1, unit: 'M' },
    { key: 'seed', label: 'Seed', section: 'Trace', defaultValue: 1, min: 0, max: 100000, step: 1 },
    { key: 'lipschitz', label: 'Lipschitz bound', section: 'Trace', defaultValue: 1, min: 1, max: 8, step: 0.1, description: 'Raise for scenes whose field overestimates distance (warps, smooth unions, noise); steps shrink by the same factor.' },
];

export function firstLightBodyForm(params: StudyParamValues): 'printed' | 'solid' | null {
    switch (params.bodyForm) {
        case 0:
            return 'printed';
        case 1:
            return 'solid';
        default:
            return null;
    }
}

/**
 * Builds the world. `bodyBoundsMm` is the followed scene's bounds in mm, or
 * null when there is no body; the source is placed relative to its centre.
 */
export function buildFirstLightWorld(params: StudyParamValues, bodyBoundsMm: GeometryBounds | null): LightWorld {
    const anchor: Vec3 = bodyBoundsMm
        ? [
            (bodyBoundsMm.min[0] + bodyBoundsMm.max[0]) / 2,
            (bodyBoundsMm.min[1] + bodyBoundsMm.max[1]) / 2,
            (bodyBoundsMm.min[2] + bodyBoundsMm.max[2]) / 2,
        ]
        : [0, 0, 0];
    const source: Vec3 = [anchor[0] + params.sourceX, anchor[1] + params.sourceY, anchor[2] + params.sourceZ];

    const power: EmitterPower = {
        temperatureK: params.temperatureK,
        electricalW: params.electricalW,
        radiatedFraction: params.radiatedFraction,
    };
    let emitter: EmitterSpec;
    if (params.sourceKind === 1) {
        emitter = { kind: 'sphere', center: source, radiusMm: params.sphereRadiusMm, ...power };
    } else {
        const half = params.filamentLengthMm / 2;
        const axis: Vec3 = params.filamentAxis === 1 ? [1, 0, 0] : [0, 1, 0];
        emitter = {
            kind: 'tube',
            a: [source[0] - axis[0] * half, source[1] - axis[1] * half, source[2] - axis[2] * half],
            b: [source[0] + axis[0] * half, source[1] + axis[1] * half, source[2] + axis[2] * half],
            radiusMm: params.wireDiameterMm / 2,
            ...power,
        };
    }

    const distance = params.receiverDistanceMm;
    const size = params.receiverSizeMm;
    const bins = Math.round(params.receiverBins);
    let sensorCenter: Vec3;
    let normal: Vec3;
    let uAxis: Vec3;
    let vAxis: Vec3;
    if (params.receiverSide === 1) {
        sensorCenter = [source[0], source[1] + distance, source[2]];
        normal = [0, -1, 0];
        uAxis = [1, 0, 0];
        vAxis = [0, 0, 1];
    } else if (params.receiverSide === 2) {
        sensorCenter = [source[0] + distance, source[1], source[2]];
        normal = [-1, 0, 0];
        uAxis = [0, 0, 1];
        vAxis = [0, 1, 0];
    } else {
        sensorCenter = [source[0], source[1] - distance, source[2]];
        normal = [0, 1, 0];
        uAxis = [1, 0, 0];
        vAxis = [0, 0, 1];
    }

    const bodyForm = firstLightBodyForm(params);
    return {
        body: bodyForm && bodyBoundsMm ? { form: bodyForm, material: firstLightMaterial(params) } : null,
        emitter,
        sensor: { id: 'receiver', center: sensorCenter, normal, uAxis, vAxis, sizeMm: [size, size], bins: [bins, bins] },
        trace: {
            maxBounces: Math.round(params.maxBounces),
            photonBudget: params.photonBudgetM * 1e6,
            seed: Math.round(params.seed),
            lipschitz: params.lipschitz,
        },
    };
}

function firstLightMaterial(params: StudyParamValues): BodyMaterial {
    switch (params.material) {
        case 1:
            return { kind: 'lambert', reflectance: params.reflectance };
        case 2:
            return { kind: 'mirror', reflectance: params.reflectance };
        default:
            return { kind: 'absorber' };
    }
}
