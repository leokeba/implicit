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
import {
    farFieldBand,
    planeCentreAverage,
    type FarFieldBand,
    type FarFieldReadout,
    type PlaneReadout,
    type WorldReadout,
} from '../sensors/readout';
import type { EmissionSummary } from '../world/emission';
import {
    MAX_PLANE_SENSORS,
    MAX_SENSOR_BINS,
    type BodyMaterial,
    type BodyPlacement,
    type EmitterSpec,
    type FarFieldSensorSpec,
    type LightWorld,
    type PlaneSensorSpec,
    type PowerSpec,
    type SensorSpec,
    type SpectrumSpec,
    type TraceSettings,
} from '../world/types';
import type { StudyParamSpec } from './params';

export type { Vec3, GeometryBounds } from '../geometry/contract';
export type { FarFieldBand, FarFieldReadout, PlaneReadout, SensorReadout, WorldReadout } from '../sensors/readout';
export type { EmissionSummary } from '../world/emission';
export type {
    BodyMaterial,
    BodyPlacement,
    EmitterSpec,
    FarFieldSensorSpec,
    LightWorld,
    PlaneSensorSpec,
    PowerSpec,
    SensorSpec,
    SpectrumSpec,
    TraceSettings,
} from '../world/types';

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
    /** Up to four plane() sensors and at most one farField(), with distinct ids. */
    sensors: SensorSpec[];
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
    readout: WorldReadout;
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

/** A grey body's spectrum: Planck's shape at `temperatureK`. */
export function planck(temperatureK: number): SpectrumSpec {
    return { kind: 'planck', temperatureK };
}

/** A phosphor-converted white LED's spectrum (parametric), on the Planckian locus at `cct`. */
export function whiteLed(cct: number): SpectrumSpec {
    return { kind: 'whiteLed', cct };
}

/**
 * How much the source puts out: electrical input and its radiated share
 * (all wavelengths; the in-band part follows from the spectrum), luminous
 * flux, or radiant flux inside 360–830 nm.
 */
export type PowerInput =
    | { electricalW: number; radiatedFraction: number }
    | { luminousLm: number }
    | { radiantW: number };

function toPower(input: PowerInput): PowerSpec {
    if (input && typeof input === 'object') {
        if ('electricalW' in input) {
            return { kind: 'electrical', electricalW: input.electricalW, radiatedFraction: input.radiatedFraction };
        }
        if ('luminousLm' in input) {
            return { kind: 'luminous', lumens: input.luminousLm };
        }
        if ('radiantW' in input) {
            return { kind: 'radiant', inBandW: input.radiantW };
        }
    }
    throw new Error('power must be { electricalW, radiatedFraction }, { luminousLm } or { radiantW }.');
}

export const filament = {
    /** A straight wire from `from` to `to` at `temperatureK`, Lambertian from its side. */
    straight(options: { from: Vec3; to: Vec3; wireDiameterMm: number; temperatureK: number; power: PowerInput }): EmitterSpec {
        return {
            kind: 'tube',
            a: [...options.from],
            b: [...options.to],
            radiusMm: options.wireDiameterMm / 2,
            spectrum: planck(options.temperatureK),
            power: toPower(options.power),
        };
    },
};

export const led = {
    /**
     * One white LED die, modelled as a Lambertian disc of the same area,
     * facing `normal` (straight down by default).
     */
    die(options: { center: Vec3; normal?: Vec3; diameterMm: number; cct: number; power: PowerInput }): EmitterSpec {
        return lambertDisc({
            center: options.center,
            normal: options.normal ?? [0, -1, 0],
            radiusMm: options.diameterMm / 2,
            spectrum: whiteLed(options.cct),
            power: options.power,
        });
    },
};

/** A small Lambertian sphere: isotropic overall. */
export function sphereSource(options: { center: Vec3; radiusMm: number; spectrum: SpectrumSpec; power: PowerInput }): EmitterSpec {
    return {
        kind: 'sphere',
        center: [...options.center],
        radiusMm: options.radiusMm,
        spectrum: options.spectrum,
        power: toPower(options.power),
    };
}

/** A flat disc emitting from its front face only, Lambertian: I(θ) = I₀ cos θ about `normal`. */
export function lambertDisc(options: { center: Vec3; normal: Vec3; radiusMm: number; spectrum: SpectrumSpec; power: PowerInput }): EmitterSpec {
    return {
        kind: 'disc',
        center: [...options.center],
        normal: normalize(options.normal, 'disc normal'),
        radiusMm: options.radiusMm,
        spectrum: options.spectrum,
        power: toPower(options.power),
    };
}

/**
 * An absorbing rectangle, binned u × v. Axes follow from the normal: on
 * floors and ceilings u is +X and v is +Z; on walls u is horizontal and v
 * points up.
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
        kind: 'plane',
        id: options.id ?? 'receiver',
        center: [...options.center],
        normal,
        uAxis,
        vAxis,
        sizeMm: [options.sizeMm[0], options.sizeMm[1]],
        bins: [Math.round(options.bins[0]), Math.round(options.bins[1])],
    };
}

/**
 * Every photon leaving the world, binned by direction in C-γ: γ from 0°
 * (straight down) to 180° in `gammaBins` equal steps, C around the vertical
 * from +X (C0) towards +Z (C90) in `cBins` steps. Intensities are only
 * meaningful at photometric distance: the world is the luminaire.
 */
export function farField(options: { id?: string; gammaBins?: number; cBins?: number } = {}): FarFieldSensorSpec {
    return {
        kind: 'farField',
        id: options.id ?? 'far-field',
        gammaBins: Math.round(options.gammaBins ?? 90),
        cBins: Math.round(options.cBins ?? 24),
    };
}

// --- Reading results in checks() -----------------------------------------------------

export function planeSensor(world: LightWorld, id: string): PlaneSensorSpec {
    const sensor = world.sensors.find((candidate) => candidate.id === id);
    if (!sensor || sensor.kind !== 'plane') {
        throw new Error(`The world has no plane sensor '${id}'.`);
    }
    return sensor;
}

export function planeReadout(readout: WorldReadout, id: string): PlaneReadout {
    const sensor = readout.sensors.find((candidate) => candidate.id === id);
    if (!sensor || sensor.kind !== 'plane') {
        throw new Error(`The readout has no plane sensor '${id}'.`);
    }
    return sensor;
}

export function farFieldReadout(readout: WorldReadout, id = 'far-field'): FarFieldReadout {
    const sensor = readout.sensors.find((candidate) => candidate.id === id);
    if (!sensor || sensor.kind !== 'farField') {
        throw new Error(`The readout has no far-field sensor '${id}'.`);
    }
    return sensor;
}

export const measure = {
    /**
     * Mean intensity (cd) and flux over the γ rows wholly inside
     * [gamma0Deg, gamma1Deg], all C, with standard errors. The returned band
     * says which rows were used, for the matching analytic value.
     */
    farFieldBand(readout: FarFieldReadout, gamma0Deg: number, gamma1Deg: number): FarFieldBand {
        return farFieldBand(readout, gamma0Deg, gamma1Deg);
    },
};

// --- Reference formulas for checks -------------------------------------------------

export const analytic = {
    /**
     * Mean illuminance over the readout's centre bins of a plane facing a
     * small isotropic source at `distanceMm`: E(r) = Φv d / (4π (d² + r²)^{3/2}).
     */
    isotropicCentreLux(luminousLm: number, sensor: PlaneSensorSpec, distanceMm: number): number {
        const d = distanceMm * 1e-3;
        return planeCentreAverage(sensor, (rMm) => {
            const r = rMm * 1e-3;
            return (luminousLm * d) / (4 * Math.PI * (d * d + r * r) ** 1.5);
        });
    },
    /** Share of an isotropic source's flux falling on a centred 2a × 2b rectangle at distance d. */
    isotropicRectangleFraction(widthMm: number, heightMm: number, distanceMm: number): number {
        const a = widthMm / 2;
        const b = heightMm / 2;
        const d = distanceMm;
        const solidAngle = 4 * Math.asin((a * b) / Math.sqrt((a * a + d * d) * (b * b + d * d)));
        return solidAngle / (4 * Math.PI);
    },
    /**
     * Mean illuminance over the readout's centre bins of a plane parallel to
     * a Lambertian disc of radius a, coaxial, at distance h (validation V2):
     * E(r) = (M/2) [1 − (h² + r² − a²) / √((h² + r² + a²)² − 4a²r²)], M = Φv / (πa²).
     */
    lambertDiscCentreLux(luminousLm: number, radiusMm: number, sensor: PlaneSensorSpec, distanceMm: number): number {
        const a = radiusMm * 1e-3;
        const h = distanceMm * 1e-3;
        const exitance = luminousLm / (Math.PI * a * a);
        return planeCentreAverage(sensor, (rMm) => {
            const r = rMm * 1e-3;
            const s = h * h + r * r;
            return (exitance / 2) * (1 - (s - a * a) / Math.sqrt((s + a * a) ** 2 - 4 * a * a * r * r));
        });
    },
    /**
     * Mean intensity of a Lambertian emitter facing straight down
     * (I = (Φv/π) cos γ) over the band γ0–γ1: the flux in the band,
     * Φv (sin²γ1 − sin²γ0), over its solid angle (validation V6).
     */
    lambertianBandCandela(luminousLm: number, gamma0Deg: number, gamma1Deg: number): number {
        const g0 = Math.min(90, gamma0Deg) * (Math.PI / 180);
        const g1 = Math.min(90, gamma1Deg) * (Math.PI / 180);
        const flux = luminousLm * (Math.sin(g1) ** 2 - Math.sin(g0) ** 2);
        const solidAngle = 2 * Math.PI * (Math.cos(gamma0Deg * (Math.PI / 180)) - Math.cos(gamma1Deg * (Math.PI / 180)));
        return flux / solidAngle;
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
        throw new Error('build() must return { emitter, sensors, body?, trace? }.');
    }
    const world = input as Partial<StudyWorldInput>;
    return {
        body: world.body ? normalizeBody(world.body) : null,
        emitter: normalizeEmitter(world.emitter),
        sensors: normalizeSensors(world.sensors),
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
        throw new Error('build() must return an emitter (filament.straight(), led.die(), lambertDisc() or sphereSource()).');
    }
    const spectrum = normalizeSpectrum(emitter.spectrum);
    const power = normalizePower(emitter.power);
    requireRange(emitter.radiusMm, 1e-4, 1e4, 'emitter radius');
    if (emitter.kind === 'tube') {
        requireVec(emitter.a, 'filament from');
        requireVec(emitter.b, 'filament to');
        if (Math.hypot(emitter.b[0] - emitter.a[0], emitter.b[1] - emitter.a[1], emitter.b[2] - emitter.a[2]) <= 0) {
            throw new Error('A filament needs distinct from and to points.');
        }
        return { ...emitter, spectrum, power, a: [...emitter.a], b: [...emitter.b] };
    }
    if (emitter.kind === 'sphere') {
        requireVec(emitter.center, 'sphere centre');
        return { ...emitter, spectrum, power, center: [...emitter.center] };
    }
    if (emitter.kind === 'disc') {
        requireVec(emitter.center, 'disc centre');
        return { ...emitter, spectrum, power, center: [...emitter.center], normal: normalize(emitter.normal, 'disc normal') };
    }
    throw new Error(`Unknown emitter kind '${String((emitter as { kind?: unknown }).kind)}'.`);
}

function normalizeSpectrum(spectrum: SpectrumSpec | undefined): SpectrumSpec {
    if (spectrum?.kind === 'planck') {
        requireRange(spectrum.temperatureK, 500, 10000, 'spectrum temperature (K)');
        return { kind: 'planck', temperatureK: spectrum.temperatureK };
    }
    if (spectrum?.kind === 'whiteLed') {
        requireRange(spectrum.cct, 2200, 8000, 'white LED CCT (K)');
        return { kind: 'whiteLed', cct: spectrum.cct };
    }
    throw new Error('The emitter needs a spectrum: planck(temperatureK) or whiteLed(cct).');
}

function normalizePower(power: PowerSpec | undefined): PowerSpec {
    switch (power?.kind) {
        case 'electrical':
            requireRange(power.electricalW, 0, 1e6, 'power.electricalW');
            requireRange(power.radiatedFraction, 0, 1, 'power.radiatedFraction');
            return { ...power };
        case 'luminous':
            requireRange(power.lumens, 0, 1e8, 'power.luminousLm');
            return { ...power };
        case 'radiant':
            requireRange(power.inBandW, 0, 1e6, 'power.radiantW');
            return { ...power };
        default:
            throw new Error('The emitter needs a power: { electricalW, radiatedFraction }, { luminousLm } or { radiantW }.');
    }
}

function normalizeSensors(sensors: SensorSpec[] | undefined): SensorSpec[] {
    if (!Array.isArray(sensors)) {
        throw new Error('build() must return sensors: [plane(...), farField()], possibly empty.');
    }
    const ids = new Set<string>();
    let planes = 0;
    let farFields = 0;
    const normalized = sensors.map((sensor) => {
        if (!sensor || typeof sensor !== 'object' || typeof sensor.id !== 'string' || !sensor.id) {
            throw new Error('Each sensor needs an id; build them with plane() or farField().');
        }
        if (ids.has(sensor.id)) {
            throw new Error(`Two sensors share the id '${sensor.id}'.`);
        }
        ids.add(sensor.id);
        if (sensor.kind === 'plane') {
            planes += 1;
            return normalizePlane(sensor);
        }
        if (sensor.kind === 'farField') {
            farFields += 1;
            requireRange(sensor.gammaBins, 1, 360, `far field '${sensor.id}' gammaBins`);
            requireRange(sensor.cBins, 1, 720, `far field '${sensor.id}' cBins`);
            return { ...sensor, gammaBins: Math.round(sensor.gammaBins), cBins: Math.round(sensor.cBins) };
        }
        throw new Error(`Unknown sensor kind '${String((sensor as { kind?: unknown }).kind)}'.`);
    });
    if (planes > MAX_PLANE_SENSORS) {
        throw new Error(`A world holds at most ${MAX_PLANE_SENSORS} plane sensors (got ${planes}).`);
    }
    if (farFields > 1) {
        throw new Error('A world holds at most one far-field sensor.');
    }
    return normalized;
}

function normalizePlane(sensor: PlaneSensorSpec): PlaneSensorSpec {
    const label = `plane '${sensor.id}'`;
    requireVec(sensor.center, `${label} centre`);
    requireVec(sensor.normal, `${label} normal`);
    requireVec(sensor.uAxis, `${label} u axis`);
    requireVec(sensor.vAxis, `${label} v axis`);
    requireRange(sensor.sizeMm?.[0], 1e-3, 1e6, `${label} width`);
    requireRange(sensor.sizeMm?.[1], 1e-3, 1e6, `${label} height`);
    requireRange(sensor.bins?.[0], 1, MAX_SENSOR_BINS, `${label} bins (u)`);
    requireRange(sensor.bins?.[1], 1, MAX_SENSOR_BINS, `${label} bins (v)`);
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
