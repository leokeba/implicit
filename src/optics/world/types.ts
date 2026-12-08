import type { Vec3 } from '../geometry/contract';

/** Everything the tracer needs besides the geometry module itself. All lengths in mm, y up. */
export interface LightWorld {
    /** The followed scene, or null for an empty world (validation). */
    body: BodyPlacement | null;
    emitter: EmitterSpec;
    sensor: PlaneSensorSpec;
    trace: TraceSettings;
}

export type BodyFormRequest = 'printed' | 'solid';

export type BodyMaterial =
    | { kind: 'absorber' }
    | { kind: 'lambert'; reflectance: number }
    | { kind: 'mirror'; reflectance: number };

export interface BodyPlacement {
    form: BodyFormRequest;
    material: BodyMaterial;
}

/** A grey-body emitter: Planck-shaped spectrum, power from electrical input. */
export interface EmitterPower {
    temperatureK: number;
    electricalW: number;
    /** Share of the electrical power leaving as radiation (all wavelengths). */
    radiatedFraction: number;
}

export type EmitterSpec =
    /** A straight filament: Lambertian emission from a tube's side. */
    | ({ kind: 'tube'; a: Vec3; b: Vec3; radiusMm: number } & EmitterPower)
    /** A small Lambertian sphere: isotropic overall (validation V1). */
    | ({ kind: 'sphere'; center: Vec3; radiusMm: number } & EmitterPower);

/** An absorbing rectangle, binned u × v. It absorbs from both sides. */
export interface PlaneSensorSpec {
    id: string;
    center: Vec3;
    normal: Vec3;
    uAxis: Vec3;
    vAxis: Vec3;
    sizeMm: [number, number];
    bins: [number, number];
}

export interface TraceSettings {
    maxBounces: number;
    /** Stop refining after this many photons. */
    photonBudget: number;
    seed: number;
    /** Declared Lipschitz bound of the scene field; steps are scaled by its inverse. */
    lipschitz: number;
}
