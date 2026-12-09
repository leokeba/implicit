/**
 * `implicit/study`: the authoring module for light studies
 * (OPTICS-PLAN.md section 4.10). A study is a folder `studies/<id>/` whose
 * `study.ts` default-exports `defineStudy({...})`: parameters, a pure
 * `build()` from parameters to a world, and optional `checks()` that state
 * what the result should be (validation studies).
 *
 * Lengths are millimetres, y up. Builders return plain data; `build()` may
 * just as well write the objects by hand.
 */

import type { GeometryBounds, Vec3 } from '../geometry/contract';
import type { EmissionSummary, SensorReadout } from '../sensors/readout';
import { isotropicCentreLux } from '../sensors/readout';
import type {
    BodyMaterial,
    BodyPlacement,
    EmitterPower,
    EmitterSpec,
    LightWorld,
    PlaneSensorSpec,
    TraceSettings,
} from '../world/types';
import type { StudyParamSpec } from './params';

export type { Vec3, GeometryBounds } from '../geometry/contract';
export type { EmissionSummary, SensorReadout } from '../sensors/readout';
export type { BodyMaterial, BodyPlacement, EmitterPower, EmitterSpec, LightWorld, PlaneSensorSpec, TraceSettings } from '../world/types';

// --- Definition ------------------------------------------------------------------

export interface StudyParamInput {
    default: number;
    min?: number;
    max?: number;
    step?: number;
    label?: string;
    section?: string;
    /** Makes the parameter a choice; its value is the option's index. */
    options?: string[];
    unit?: string;
    description?: string;
}

/** The followed scene as `build()` sees it: where it is and how big. */
export interface StudySceneInfo {
    title: string;
    boundsMm: GeometryBounds;
    centerMm: Vec3;
    sizeMm: Vec3;
}

export interface StudyBuildContext {
    params: Record<string, number>;
    scene: StudySceneInfo;
}

export interface StudyWorldInput {
    /** The followed scene and its material; omit (or null) for an empty world. */
    body?: BodyPlacement | null;
    emitter: EmitterSpec;
    sensor: PlaneSensorSpec;
    trace?: Partial<TraceSettings>;
}

/** One stated expectation, judged in units of the measurement's standard error. */
export interface StudyCheck {
    label: string;
    expected: number;
    measured: number;
    /** Standard error of `measured`. */
    sigma: number;
    unit: string;
}

export interface StudyCheckContext {
    params: Record<string, number>;
    world: LightWorld;
    readout: SensorReadout;
    emission: EmissionSummary;
}

export interface StudyInput {
    title: string;
    description?: string;
    params?: Record<string, StudyParamInput>;
    build(context: StudyBuildContext): StudyWorldInput;
    checks?(context: StudyCheckContext): StudyCheck[];
}

export interface StudyDefinition {
    readonly kind: 'implicit-study';
    title: string;
    description: string;
    params: StudyParamSpec[];
    build(context: StudyBuildContext): StudyWorldInput;
    checks: ((context: StudyCheckContext) => StudyCheck[]) | null;
}

export function defineStudy(input: StudyInput): StudyDefinition {
    if (!input || typeof input !== 'object') {
        throw new Error('defineStudy() expects an object.');
    }
    if (typeof input.title !== 'string' || !input.title.trim()) {
        throw new Error('defineStudy() needs a title.');
    }
    if (typeof input.build !== 'function') {
        throw new Error('defineStudy() needs a build({ params, scene }) function.');
    }
    if (input.checks !== undefined && typeof input.checks !== 'function') {
        throw new Error('defineStudy(): checks must be a function when given.');
    }
    return {
        kind: 'implicit-study',
        title: input.title.trim(),
        description: typeof input.description === 'string' ? input.description.trim() : '',
        params: Object.entries(input.params ?? {}).map(([key, spec]) => normalizeParam(key, spec)),
        build: input.build,
        checks: input.checks ?? null,
    };
}

export function isStudyDefinition(value: unknown): value is StudyDefinition {
    return Boolean(value && typeof value === 'object' && (value as { kind?: unknown }).kind === 'implicit-study');
}

function normalizeParam(key: string, spec: StudyParamInput): StudyParamSpec {
    if (!spec || typeof spec !== 'object' || !Number.isFinite(spec.default)) {
        throw new Error(`Study param '${key}' needs a finite default.`);
    }
    const options = Array.isArray(spec.options) && spec.options.length > 0 ? spec.options.map(String) : undefined;
    const min = options ? 0 : finiteOr(spec.min, Math.min(0, spec.default));
    const max = options ? options.length - 1 : finiteOr(spec.max, Math.max(1, spec.default));
    if (min > max) {
        throw new Error(`Study param '${key}': min is above max.`);
    }
    return {
        key,
        label: typeof spec.label === 'string' && spec.label ? spec.label : key,
        section: typeof spec.section === 'string' && spec.section ? spec.section : 'Study',
        defaultValue: spec.default,
        min,
        max,
        step: options ? 1 : finiteOr(spec.step, (max - min) / 100 || 1),
        options,
        unit: typeof spec.unit === 'string' ? spec.unit : undefined,
        description: typeof spec.description === 'string' ? spec.description : undefined,
    };
}

function finiteOr(value: number | undefined, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

// --- Builders ----------------------------------------------------------------------

/** The scene open in the workbench, as printed (vase wall) or as a solid. */
export function followedScene(options: { form?: 'printed' | 'solid'; material?: BodyMaterial } = {}): BodyPlacement {
    return { form: options.form ?? 'printed', material: options.material ?? absorber() };
}

export function absorber(): BodyMaterial {
    return { kind: 'absorber' };
}

/** Diffuse reflection; photons survive each bounce with probability `reflectance`. */
export function lambert(options: { reflectance: number }): BodyMaterial {
    return { kind: 'lambert', reflectance: options.reflectance };
}

export function mirror(options: { reflectance: number }): BodyMaterial {
    return { kind: 'mirror', reflectance: options.reflectance };
}

export const filament = {
    /** A straight wire from `from` to `to`, Lambertian from its side. */
    straight(options: { from: Vec3; to: Vec3; wireDiameterMm: number } & EmitterPower): EmitterSpec {
        return {
            kind: 'tube',
            a: [...options.from],
            b: [...options.to],
            radiusMm: options.wireDiameterMm / 2,
            temperatureK: options.temperatureK,
            electricalW: options.electricalW,
            radiatedFraction: options.radiatedFraction,
        };
    },
};

/** A small Lambertian sphere: isotropic overall. */
export function sphereSource(options: { center: Vec3; radiusMm: number } & EmitterPower): EmitterSpec {
    return {
        kind: 'sphere',
        center: [...options.center],
        radiusMm: options.radiusMm,
        temperatureK: options.temperatureK,
        electricalW: options.electricalW,
        radiatedFraction: options.radiatedFraction,
    };
}

/**
 * An absorbing receiver rectangle. Axes follow from the normal: on floors and
 * ceilings u is +X and v is +Z; on walls u is horizontal and v points up.
 */
export function plane(options: { id?: string; center: Vec3; normal: Vec3; sizeMm: [number, number]; bins: [number, number] }): PlaneSensorSpec {
    const normal = normalize(options.normal, 'plane normal');
    let uAxis: Vec3;
    let vAxis: Vec3;
    if (Math.abs(normal[1]) > 0.999) {
        uAxis = [1, 0, 0];
        vAxis = [0, 0, 1];
    } else {
        uAxis = normalize(cross([0, 1, 0], normal), 'plane u axis');
        vAxis = cross(normal, uAxis);
    }
    return {
        id: options.id ?? 'receiver',
        center: [...options.center],
        normal,
        uAxis,
        vAxis,
        sizeMm: [options.sizeMm[0], options.sizeMm[1]],
        bins: [Math.round(options.bins[0]), Math.round(options.bins[1])],
    };
}

// --- Reference formulas for checks -------------------------------------------------

export const analytic = {
    /**
     * Mean illuminance over the readout's centre bins of a plane facing a
     * small isotropic source at `distanceMm`: E(r) = Φv d / (4π (d² + r²)^{3/2}).
     */
    isotropicCentreLux(luminousLm: number, sensor: PlaneSensorSpec, distanceMm: number): number {
        return isotropicCentreLux(luminousLm, sensor, distanceMm);
    },
    /** Share of an isotropic source's flux falling on a centred 2a × 2b rectangle at distance d. */
    isotropicRectangleFraction(widthMm: number, heightMm: number, distanceMm: number): number {
        const a = widthMm / 2;
        const b = heightMm / 2;
        const d = distanceMm;
        const solidAngle = 4 * Math.asin((a * b) / Math.sqrt((a * a + d * d) * (b * b + d * d)));
        return solidAngle / (4 * Math.PI);
    },
};

// --- Normalisation of build() output -----------------------------------------------

export const DEFAULT_TRACE: TraceSettings = {
    maxBounces: 8,
    photonBudget: 100e6,
    seed: 1,
    lipschitz: 1,
};

/** Checks a build() result and fills defaults; throws with a readable message. */
export function normalizeStudyWorld(input: unknown): LightWorld {
    if (!input || typeof input !== 'object') {
        throw new Error('build() must return { emitter, sensor, body?, trace? }.');
    }
    const world = input as Partial<StudyWorldInput>;
    return {
        body: world.body ? normalizeBody(world.body) : null,
        emitter: normalizeEmitter(world.emitter),
        sensor: normalizeSensor(world.sensor),
        trace: normalizeTrace(world.trace),
    };
}

function normalizeBody(body: BodyPlacement): BodyPlacement {
    if (body.form !== 'printed' && body.form !== 'solid') {
        throw new Error(`body.form must be 'printed' or 'solid', not '${String(body.form)}'.`);
    }
    const material = body.material;
    if (!material || !['absorber', 'lambert', 'mirror'].includes(material.kind)) {
        throw new Error('body.material must come from absorber(), lambert() or mirror().');
    }
    if (material.kind !== 'absorber') {
        requireRange(material.reflectance, 0, 1, `body.material.reflectance`);
    }
    return { form: body.form, material: { ...material } };
}

function normalizeEmitter(emitter: EmitterSpec | undefined): EmitterSpec {
    if (!emitter || typeof emitter !== 'object') {
        throw new Error('build() must return an emitter (filament.straight() or sphereSource()).');
    }
    requireRange(emitter.temperatureK, 500, 10000, 'emitter.temperatureK');
    requireRange(emitter.electricalW, 0, 1e6, 'emitter.electricalW');
    requireRange(emitter.radiatedFraction, 0, 1, 'emitter.radiatedFraction');
    requireRange(emitter.radiusMm, 1e-4, 1e4, 'emitter radius');
    if (emitter.kind === 'tube') {
        requireVec(emitter.a, 'filament from');
        requireVec(emitter.b, 'filament to');
        if (Math.hypot(emitter.b[0] - emitter.a[0], emitter.b[1] - emitter.a[1], emitter.b[2] - emitter.a[2]) <= 0) {
            throw new Error('A filament needs distinct from and to points.');
        }
        return { ...emitter, a: [...emitter.a], b: [...emitter.b] };
    }
    if (emitter.kind === 'sphere') {
        requireVec(emitter.center, 'sphere centre');
        return { ...emitter, center: [...emitter.center] };
    }
    throw new Error(`Unknown emitter kind '${String((emitter as { kind?: unknown }).kind)}'.`);
}

function normalizeSensor(sensor: PlaneSensorSpec | undefined): PlaneSensorSpec {
    if (!sensor || typeof sensor !== 'object') {
        throw new Error('build() must return a sensor (plane()).');
    }
    requireVec(sensor.center, 'sensor centre');
    requireVec(sensor.normal, 'sensor normal');
    requireVec(sensor.uAxis, 'sensor u axis');
    requireVec(sensor.vAxis, 'sensor v axis');
    requireRange(sensor.sizeMm?.[0], 1e-3, 1e6, 'sensor width');
    requireRange(sensor.sizeMm?.[1], 1e-3, 1e6, 'sensor height');
    requireRange(sensor.bins?.[0], 1, 1024, 'sensor bins (u)');
    requireRange(sensor.bins?.[1], 1, 1024, 'sensor bins (v)');
    return {
        ...sensor,
        bins: [Math.round(sensor.bins[0]), Math.round(sensor.bins[1])],
    };
}

function normalizeTrace(trace: Partial<TraceSettings> | undefined): TraceSettings {
    const merged = { ...DEFAULT_TRACE, ...(trace ?? {}) };
    requireRange(merged.maxBounces, 0, 256, 'trace.maxBounces');
    requireRange(merged.photonBudget, 1, 1e12, 'trace.photonBudget');
    requireRange(merged.seed, 0, 2 ** 31 - 1, 'trace.seed');
    requireRange(merged.lipschitz, 1, 64, 'trace.lipschitz');
    return {
        maxBounces: Math.round(merged.maxBounces),
        photonBudget: merged.photonBudget,
        seed: Math.round(merged.seed),
        lipschitz: merged.lipschitz,
    };
}

function requireRange(value: unknown, min: number, max: number, label: string): void {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
        throw new Error(`${label} must be a number between ${min} and ${max} (got ${String(value)}).`);
    }
}

function requireVec(value: unknown, label: string): void {
    if (!Array.isArray(value) || value.length !== 3 || !value.every((component) => typeof component === 'number' && Number.isFinite(component))) {
        throw new Error(`${label} must be [x, y, z] in mm.`);
    }
}

function normalize(vector: Vec3, label: string): Vec3 {
    requireVec(vector, label);
    const length = Math.hypot(vector[0], vector[1], vector[2]);
    if (length <= 0) {
        throw new Error(`${label} must not be zero.`);
    }
    return [vector[0] / length, vector[1] / length, vector[2] / length];
}

function cross(a: Vec3, b: Vec3): Vec3 {
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
