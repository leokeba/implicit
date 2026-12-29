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

import { capsule, cylinder, rotate, shell, smoothUnion, sphere, translate, union, type Shape } from '../../shape-runtime';
import type { GeometryBounds, Vec3 } from '../geometry/contract';
import {
    cameraBlock,
    farFieldBand,
    planeCentreAverage,
    type CameraBlock,
    type CameraReadout,
    type FarFieldBand,
    type FarFieldReadout,
    type GlowReadout,
    type HeatReadout,
    type PlaneReadout,
    type WorldReadout,
} from '../sensors/readout';
import { lineProfile, type LineProfile, type PlanePointMm } from '../sensors/profile';
import { spectralAt, spectralBins, srgbReflectance, type SpectralCurve, type SpectralValue } from '../spectra/materials';
import { BAND_MIN_NM, BAND_MAX_NM, BAND_BINS, cieY } from '../spectra/spectra';
import { emissionSpectrum, type EmissionSummary } from '../world/emission';
import {
    bodySurfaceMaterials,
    cauchyCoefficients,
    eventOutputsNeeded,
    glossExponent,
    isDiffuseSurface,
    MAX_BODIES,
    MAX_EMITTERS,
    MAX_MATERIALS,
    MAX_SURFACE_EMITTERS,
    MAX_PLANE_SENSORS,
    MAX_SENSOR_BINS,
    MAX_SENSORS,
    MAX_EVENT_OUTPUTS,
    MAX_SLICES,
    type BodyMaterial,
    type BodySpec,
    type BodyTransform,
    type CameraSensorSpec,
    type EmitterSpec,
    type FarFieldSensorSpec,
    type GlowSensorSpec,
    type HeatSensorSpec,
    type LightWorld,
    type MediumSpec,
    type PlaneMode,
    type PlaneSensorSpec,
    type PortalSpec,
    type PowerSpec,
    type RegionMaterials,
    type SensorSpec,
    type SpectrumSpec,
    type SurfaceMaterial,
    type TraceSettings,
} from '../world/types';
import { clampStudyParam, type StudyParamSpec } from './params';
import { createStudyMaterials, type StudyMaterials } from './printed-material';

export type { Vec3, GeometryBounds } from '../geometry/contract';
export type { CameraBlock, CameraReadout, FarFieldBand, FarFieldReadout, GlowReadout, HeatReadout, PlaneReadout, SensorReadout, WorldReadout } from '../sensors/readout';
export type { EmissionSummary } from '../world/emission';
export type { SpectralCurve, SpectralValue } from '../spectra/materials';
export { glossExponent };
export { printedSheet } from './printed-material';
export type { Estimate, PrintedMaterial, StudyMaterials, SwatchReadings } from './printed-material';
export type { LineProfile, LineProfileSample, PlanePointMm } from '../sensors/profile';
export type {
    BodyMaterial,
    BodySpec,
    BodyTransform,
    CameraSensorSpec,
    EmitterSpec,
    FarFieldSensorSpec,
    GlowSensorSpec,
    HeatSensorSpec,
    LightWorld,
    MediumSpec,
    PlaneMode,
    PlaneSensorSpec,
    PortalSpec,
    PowerSpec,
    RegionMaterials,
    SensorSpec,
    SpectrumSpec,
    SurfaceMaterial,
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

/** Scenes by id, for placing a pinnedScene() body. */
export interface StudyScenes {
    /** Where a scene sits and how big it is, resolved with these uniforms and bead (as pinnedScene() would). Throws for an unknown scene. */
    info(sceneId: string, options?: { uniforms?: Record<string, number>; beadMm?: number }): StudySceneInfo;
}

export interface StudyBuildContext {
    params: Record<string, number>;
    /** The scene open in the studio (followedScene()). */
    scene: StudySceneInfo;
    scenes: StudyScenes;
}

export interface StudyWorldInput {
    /** Up to eight bodies from followedScene(), pinnedScene(), shapeBody(), glslBody() and room(), ids distinct; omit for an empty world. */
    bodies?: BodySpec[];
    /**
     * One to sixteen sources (filament.*, led.*, lambertDisc(), sphereSource();
     * led.grid() returns several, spread with `...`). Each photon leaves one,
     * chosen in proportion to its in-band flux.
     */
    emitters: EmitterSpec[];
    /**
     * Up to six plane() and slice() sensors (at most four slices), at most
     * one farField() and at most one camera(), and a bodyHeat() and a
     * bodyGlow() for any body, eight sensors in all, with distinct ids. A
     * camera takes the room of two slices, and glow sensors together that of one.
     */
    sensors: SensorSpec[];
    /** The medium filling the world outside the bodies, from medium() (haze); omit for clear air. */
    air?: MediumSpec;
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

/** One measured figure a study reports (benchmarks): no expectation, just the value and its error. */
export interface StudyResult {
    label: string;
    value: number;
    /** Standard error of `value`, when the study can state one. */
    sigma?: number;
    unit: string;
}

export interface StudyCheckContext {
    params: Record<string, number>;
    world: LightWorld;
    readout: WorldReadout;
    emission: EmissionSummary;
}

/** One param stepped through values, each value a run. */
export interface StudySweepInput<K extends string = string> {
    param: K;
    values: number[];
    /** Shown in the panel's comparison picker; defaults to the param's label. */
    label?: string;
    /** Params every run of the sweep sets as well (a lower photon budget, say). */
    with?: Partial<Record<K, number>>;
}

export interface StudyInput<K extends string = string> {
    title: string;
    description?: string;
    params?: Record<K, StudyParamInput>;
    build(context: StudyBuildContext): StudyWorldInput;
    checks?(context: StudyCheckContext): StudyCheck[];
    /** Figures to report at every fold, from the same context as checks(). */
    results?(context: StudyCheckContext): StudyResult[];
    /**
     * Named param sets the panel runs in turn and compares side by side,
     * each on top of the session's params.
     */
    variants?: Record<string, Partial<Record<NoInfer<K>, number>>>;
    /** Params stepped through values, run in turn and plotted figure against value. */
    sweeps?: Record<string, StudySweepInput<NoInfer<K>>>;
}

/** One run of a comparison: the params it sets on top of the session's. */
export interface StudyComparisonRun {
    label: string;
    params: Record<string, number>;
    /** The swept param's value; null for variants. */
    x: number | null;
}

/** The study's variants, or one of its sweeps, ready to run as a batch. */
export interface StudyComparison {
    /** 'variants', or 'sweep:<name>'. */
    id: string;
    label: string;
    kind: 'variants' | 'sweep';
    /** The swept param's key; null for variants. */
    param: string | null;
    runs: StudyComparisonRun[];
}

export interface StudyDefinition {
    readonly kind: 'implicit-study';
    title: string;
    description: string;
    params: StudyParamSpec[];
    build(context: StudyBuildContext): StudyWorldInput;
    checks: ((context: StudyCheckContext) => StudyCheck[]) | null;
    results: ((context: StudyCheckContext) => StudyResult[]) | null;
    comparisons: StudyComparison[];
}

/** At most this many runs in one comparison. */
export const MAX_COMPARISON_RUNS = 32;

export function defineStudy<K extends string>(input: StudyInput<K>): StudyDefinition {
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
    if (input.results !== undefined && typeof input.results !== 'function') {
        throw new Error('defineStudy(): results must be a function when given.');
    }
    const params = Object.entries<StudyParamInput>(input.params ?? ({} as Record<K, StudyParamInput>)).map(([key, spec]) => normalizeParam(key, spec));
    return {
        kind: 'implicit-study',
        title: input.title.trim(),
        description: typeof input.description === 'string' ? input.description.trim() : '',
        params,
        build: input.build,
        checks: input.checks ?? null,
        results: input.results ?? null,
        comparisons: normalizeComparisons(input.variants, input.sweeps, params),
    };
}

function normalizeComparisons(
    variants: Record<string, Partial<Record<string, number>>> | undefined,
    sweeps: Record<string, StudySweepInput> | undefined,
    params: StudyParamSpec[],
): StudyComparison[] {
    const specs = new Map(params.map((spec) => [spec.key, spec]));
    const paramSet = (value: unknown, where: string): Record<string, number> => {
        if (!value || typeof value !== 'object') {
            throw new Error(`defineStudy(): ${where} must be an object of param values.`);
        }
        const out: Record<string, number> = {};
        for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
            if (!specs.has(key)) {
                throw new Error(`defineStudy(): ${where} sets '${key}', which is not a param.`);
            }
            if (typeof entry !== 'number' || !Number.isFinite(entry)) {
                throw new Error(`defineStudy(): ${where}.${key} must be a finite number.`);
            }
            out[key] = clampStudyParam(specs.get(key)!, entry);
        }
        return out;
    };
    const comparisons: StudyComparison[] = [];
    if (variants !== undefined) {
        const entries = Object.entries(variants ?? {});
        if (entries.length < 2 || entries.length > MAX_COMPARISON_RUNS) {
            throw new Error(`defineStudy(): variants must name 2 to ${MAX_COMPARISON_RUNS} param sets.`);
        }
        comparisons.push({
            id: 'variants',
            label: 'Variants',
            kind: 'variants',
            param: null,
            runs: entries.map(([label, set]) => ({ label, params: paramSet(set, `variants['${label}']`), x: null })),
        });
    }
    for (const [name, sweep] of Object.entries(sweeps ?? {})) {
        const where = `sweeps.${name}`;
        const spec = sweep && typeof sweep === 'object' ? specs.get(sweep.param) : undefined;
        if (!spec) {
            throw new Error(`defineStudy(): ${where}.param must name a param.`);
        }
        if (!Array.isArray(sweep.values) || sweep.values.length < 2 || sweep.values.length > MAX_COMPARISON_RUNS) {
            throw new Error(`defineStudy(): ${where}.values must hold 2 to ${MAX_COMPARISON_RUNS} numbers.`);
        }
        const common = sweep.with === undefined ? {} : paramSet(sweep.with, `${where}.with`);
        if (spec.key in common) {
            throw new Error(`defineStudy(): ${where}.with must not set the swept param.`);
        }
        comparisons.push({
            id: `sweep:${name}`,
            label: typeof sweep.label === 'string' && sweep.label ? sweep.label : `${spec.label} sweep`,
            kind: 'sweep',
            param: spec.key,
            runs: sweep.values.map((raw, index) => {
                const value = paramSet({ [spec.key]: raw }, `${where}.values[${index}]`)[spec.key];
                const label = spec.options ? spec.options[value] : `${Number(value.toPrecision(6))}${spec.unit ? ` ${spec.unit}` : ''}`;
                return { label, params: { ...common, [spec.key]: value }, x: value };
            }),
        });
    }
    return comparisons;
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

export interface TransformInput {
    translateMm?: Vec3;
    /** Degrees about X, then Y, then Z. */
    rotateDeg?: Vec3;
}

function toTransform(input: TransformInput | undefined): BodyTransform {
    return { translateMm: input?.translateMm ?? [0, 0, 0], rotateDeg: input?.rotateDeg ?? [0, 0, 0] };
}

/**
 * The scene open in the workbench, as printed (the vase-mode wall) or as a
 * solid. Its distance bound is the shape program's analytic one, or is
 * measured when there is none (GLSL scenes, `glsl.field` steps); `lipschitz`
 * raises it.
 */
export function followedScene(options: {
    id?: string;
    form?: 'printed' | 'solid';
    material?: BodyMaterial;
    transform?: TransformInput;
    lipschitz?: number;
} = {}): BodySpec {
    return {
        id: options.id ?? 'scene',
        source: { kind: 'scene', form: options.form ?? 'printed' },
        material: options.material ?? absorber(),
        transform: toTransform(options.transform),
        lipschitz: options.lipschitz ?? 1,
    };
}

/**
 * A scene named by id (a folder under scenes/), traced whatever is open in
 * the studio: resolved from its files with the manifest's defaults and the
 * `uniforms` given here, so the study reproduces from committed files. Use
 * `scenes.info(id, { uniforms })` in build() to place things around it. Its
 * distance bound comes as followedScene()'s does.
 *
 * `beadMm` prints it with that line width instead of the scene's own: the
 * traced wall is that thick. The wall's material is the study's to match, as
 * `materials.get(id).wall(beadMm)` does.
 */
export function pinnedScene(options: {
    scene: string;
    id?: string;
    form?: 'printed' | 'solid';
    uniforms?: Record<string, number>;
    beadMm?: number;
    material?: BodyMaterial;
    transform?: TransformInput;
    lipschitz?: number;
}): BodySpec {
    return {
        id: options.id ?? options.scene,
        source: {
            kind: 'pinnedScene',
            sceneId: options.scene,
            form: options.form ?? 'printed',
            uniforms: { ...(options.uniforms ?? {}) },
            beadMm: options.beadMm ?? null,
        },
        material: options.material ?? absorber(),
        transform: toTransform(options.transform),
        lipschitz: options.lipschitz ?? 1,
    };
}

/**
 * A body from the study's own GLSL ES 3.00, in mm: global functions and
 * consts defining `float <entry>(vec3 p)` (default `field`), negative inside.
 * `uniforms` are floats the source reads by name, so changing them never
 * recompiles. The material is kept inside `boundsMm` (local coordinates);
 * with `shellMm` the body is the sheet of that thickness around d = 0
 * instead of the solid d < 0. Globals are prefixed per body when composed,
 * so two bodies may reuse names.
 */
export function glslBody(options: {
    id: string;
    glsl: string;
    entry?: string;
    uniforms?: Record<string, number>;
    boundsMm: GeometryBounds;
    shellMm?: number;
    material?: BodyMaterial;
    transform?: TransformInput;
    lipschitz?: number;
}): BodySpec {
    return {
        id: options.id,
        source: {
            kind: 'glsl',
            glsl: options.glsl,
            entry: options.entry ?? 'field',
            uniforms: { ...(options.uniforms ?? {}) },
            boundsMm: options.boundsMm,
            shellMm: options.shellMm ?? null,
        },
        material: options.material ?? absorber(),
        transform: toTransform(options.transform),
        lipschitz: options.lipschitz ?? 1,
    };
}

/**
 * A body from a shape program: `shape` built with `implicit/shape` (import it
 * alongside `implicit/study`), in mm, compiled like a scene's, with its
 * numbers in uniforms so changing a param never recompiles. Its distance
 * bound is computed from the shape (raise it with `lipschitz`; a shape with
 * a `glsl.field` step has none, so it must declare one). `helpers` is GLSL
 * for those steps. The material is kept inside `boundsMm` (local
 * coordinates); with `shellMm` the body is the sheet of that thickness
 * around the surface instead of the solid.
 */
export function shapeBody(options: {
    id: string;
    shape: Shape;
    boundsMm: GeometryBounds;
    helpers?: string;
    shellMm?: number;
    material?: BodyMaterial;
    transform?: TransformInput;
    lipschitz?: number;
}): BodySpec {
    return {
        id: options.id,
        source: {
            kind: 'shape',
            shape: options.shape,
            helpers: options.helpers ?? '',
            boundsMm: options.boundsMm,
            shellMm: options.shellMm ?? null,
            lipschitz: options.lipschitz ?? null,
        },
        material: options.material ?? absorber(),
        transform: toTransform(options.transform),
        lipschitz: options.lipschitz ?? 1,
    };
}

/** A side of a room(): its floor, its ceiling, or the wall closing it towards −x, +x, −z or +z. */
export type RoomSide = 'floor' | 'ceiling' | '-x' | '+x' | '-z' | '+z';

const ROOM_SIDES: RoomSide[] = ['floor', 'ceiling', '-x', '+x', '-z', '+z'];

// A hollow box, floor centre at the origin: the inside box cut out of one
// wall thickness larger, the inside reaching past the wall on open sides.
// Both boxes are exact distances, so the field is a bound with L = 1.
const ROOM_GLSL = `
float roomBox(vec3 p, vec3 lo, vec3 hi) {
    vec3 q = abs(p - 0.5 * (lo + hi)) - 0.5 * (hi - lo);
    return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0);
}

float field(vec3 p) {
    vec3 lo = vec3(-uRoomHalfX, 0.0, -uRoomHalfZ);
    vec3 hi = vec3(uRoomHalfX, uRoomHeight, uRoomHalfZ);
    vec3 wall = vec3(uRoomWall);
    vec3 innerLo = lo - 2.0 * wall * vec3(uRoomOpenMinX, uRoomOpenFloor, uRoomOpenMinZ);
    vec3 innerHi = hi + 2.0 * wall * vec3(uRoomOpenMaxX, uRoomOpenCeiling, uRoomOpenMaxZ);
    return max(roomBox(p, lo - wall, hi + wall), -roomBox(p, innerLo, innerHi));
}
`;

// Floor (0), walls (1) and ceiling (2), by height; the edges of the walls
// on an open floor or ceiling take the walls' material.
const ROOM_REGIONS = `
int region(vec3 p) {
    if (p.y < 0.5 && uRoomOpenFloor < 0.5) {
        return 0;
    }
    if (p.y > uRoomHeight - 0.5 && uRoomOpenCeiling < 0.5) {
        return 2;
    }
    return 1;
}
`;

/**
 * A room around the study: floor, four walls and a ceiling, one body
 * (id 'room') with three of the world's materials. `sizeMm` is the inside
 * (width along x, height, depth along z) and `floorMm` the centre of the
 * floor; walls are `wallMm` thick, outside that. Defaults are the usual
 * interior reflectances (EN 12464-1): floor 0.2, walls 0.5, ceiling 0.7,
 * all Lambertian. `open` leaves sides out, for a camera looking in from
 * outside or light let out through the top.
 *
 * A closed room keeps every photon until it is absorbed, so a farField()
 * sees nothing.
 */
export function room(options: {
    sizeMm: Vec3;
    floorMm?: Vec3;
    wallMm?: number;
    floor?: SurfaceMaterial;
    walls?: SurfaceMaterial;
    ceiling?: SurfaceMaterial;
    open?: RoomSide[];
    id?: string;
}): BodySpec {
    requireVec(options.sizeMm, 'room(): sizeMm');
    const [width, height, depth] = options.sizeMm;
    if (!(width > 0 && height > 0 && depth > 0)) {
        throw new Error('room(): sizeMm must be positive in every axis.');
    }
    const wallMm = options.wallMm ?? 20;
    requireRange(wallMm, 0.1, 1000, 'room(): wallMm');
    const open = new Set(options.open ?? []);
    for (const side of open) {
        if (!ROOM_SIDES.includes(side)) {
            throw new Error(`room(): '${String(side)}' is not a side (${ROOM_SIDES.join(', ')}).`);
        }
    }
    const surfaces = {
        floor: options.floor ?? lambert({ reflectance: 0.2 }),
        walls: options.walls ?? lambert({ reflectance: 0.5 }),
        ceiling: options.ceiling ?? lambert({ reflectance: 0.7 }),
    };
    for (const [name, surface] of Object.entries(surfaces)) {
        if (!['absorber', 'lambert', 'glossy', 'mirror'].includes(surface?.kind)) {
            throw new Error(`room(): ${name} must be absorber(), lambert(), glossy() or mirror().`);
        }
    }
    const flag = (side: RoomSide) => (open.has(side) ? 1 : 0);
    const halfX = width / 2;
    const halfZ = depth / 2;
    return glslBody({
        id: options.id ?? 'room',
        glsl: ROOM_GLSL,
        uniforms: {
            uRoomHalfX: halfX,
            uRoomHalfZ: halfZ,
            uRoomHeight: height,
            uRoomWall: wallMm,
            uRoomOpenFloor: flag('floor'),
            uRoomOpenCeiling: flag('ceiling'),
            uRoomOpenMinX: flag('-x'),
            uRoomOpenMaxX: flag('+x'),
            uRoomOpenMinZ: flag('-z'),
            uRoomOpenMaxZ: flag('+z'),
        },
        boundsMm: { min: [-halfX - wallMm, -wallMm, -halfZ - wallMm], max: [halfX + wallMm, height + wallMm, halfZ + wallMm] },
        material: regions({
            glsl: ROOM_REGIONS,
            uniforms: { uRoomHeight: height, uRoomOpenFloor: flag('floor'), uRoomOpenCeiling: flag('ceiling') },
            materials: [surfaces.floor, surfaces.walls, surfaces.ceiling],
        }),
        transform: { translateMm: options.floorMm ?? [0, 0, 0] },
    });
}

/**
 * A value that depends on wavelength, for any reflectance, transmittance or
 * medium coefficient: points [nm, value] in increasing nm, straight lines
 * between them, constant beyond the ends. Measured spectra go here.
 *
 *     lambert({ reflectance: spectral([[400, 0.05], [550, 0.3], [700, 0.6]]) })
 */
export function spectral(points: Array<[number, number]>): SpectralCurve {
    return { kind: 'spectralCurve', points: points.map(([nm, value]) => [nm, value]) };
}

/**
 * The reflectance of a surface that looks '#rrggbb' in daylight (D65), as a
 * smooth curve; its lightness is the colour's, so '#ffffff' reflects
 * everything. Many spectra share a colour: this is a typical paint, not a
 * measurement. The most saturated colours give the nearest reflectance there is.
 */
export function srgb(colour: string): SpectralValue {
    return srgbReflectance(colour);
}

export function absorber(): SurfaceMaterial {
    return { kind: 'absorber' };
}

/** Diffuse reflection of the share `reflectance` of the light: a number, spectral() or srgb(). */
export function lambert(options: { reflectance: SpectralValue }): SurfaceMaterial {
    return { kind: 'lambert', reflectance: options.reflectance };
}

export function mirror(options: { reflectance: SpectralValue }): SurfaceMaterial {
    return { kind: 'mirror', reflectance: options.reflectance };
}

/**
 * Glossy reflection: a lobe about the mirror direction whose intensity
 * halves `spreadDeg` away from it (a few degrees: polished; tens: satin).
 */
export function glossy(options: { reflectance: SpectralValue; spreadDeg: number }): SurfaceMaterial {
    return { kind: 'glossy', reflectance: options.reflectance, spreadDeg: options.spreadDeg };
}

/**
 * A clear refracting body (glass, acrylic, resin): Fresnel reflection and
 * refraction at its surface, total internal reflection beyond the critical
 * angle. `ior` is the refractive index at 587.6 nm, `abbe` the Abbe number
 * (omit for no dispersion; crown glass about 60, acrylic 58,
 * polycarbonate 30), `interior` an optional medium() inside: absorption for
 * tinted glass, scattering for frosted or opal material. Photons inside a
 * body see only its surface: keep other bodies out of a dielectric one.
 * The camera sees emitters and diffuse surfaces through it and in its
 * reflections (the camera pass), but not glossy ones.
 */
export function dielectric(options: { ior: number; abbe?: number; interior?: MediumSpec }): SurfaceMaterial {
    return { kind: 'dielectric', ior: options.ior, abbe: options.abbe ?? null, interior: options.interior ?? null };
}

/**
 * A thin translucent wall, for printed walls and sheets (a followedScene or
 * pinnedScene with form 'printed', a glslBody with shellMm): each face
 * reflects diffusely (`reflectance`) or lets the light through
 * (`transmittance`, both shares of the light that hits it, at most 1
 * together; the rest is absorbed). Light through leaves the far face in its
 * own direction, or diffusely for the `diffusion` share (0 clear, 1 opal).
 * Angle-independent, as measured at normal incidence. The camera sees the
 * diffuse parts on both faces, and what lies behind the clear part. Both
 * shares take spectral() for a coloured plastic.
 */
export function thinSheet(options: { reflectance: SpectralValue; transmittance: SpectralValue; diffusion?: number }): SurfaceMaterial {
    return { kind: 'thinSheet', reflectance: options.reflectance, transmittance: options.transmittance, diffusion: options.diffusion ?? 1 };
}

/**
 * The filaments measured on swatches (`optical-materials/<id>.json`, bundled
 * and from the workspace), for printed walls:
 *
 *     material: materials.get('white-pla').wall(0.6)
 *
 * is the wall of a print with 0.6 mm wide lines. The study library fills
 * this in for each study it evaluates; read directly it is empty.
 */
export const materials: StudyMaterials = createStudyMaterials([]);

/**
 * A homogeneous medium, per millimetre: `scatteringPerMm` (Henyey-Greenstein
 * with `anisotropy` g, −1 back to 1 forward, 0 even) and `absorptionPerMm`.
 * Haze in a room is around 1e-5–1e-4 per mm; frosted solids are 0.1–10.
 * Both coefficients take spectral(): absorption for coloured glass.
 */
export function medium(options: { scatteringPerMm?: SpectralValue; absorptionPerMm?: SpectralValue; anisotropy?: number }): MediumSpec {
    return { scatteringPerMm: options.scatteringPerMm ?? 0, absorptionPerMm: options.absorptionPerMm ?? 0, anisotropy: options.anisotropy ?? 0 };
}

/**
 * Several materials on one body. `glsl` (GLSL ES 3.00, functions and consts
 * only) defines `int <entry>(vec3 p)` (default `region`), p in the body's
 * local mm: where the body is placed, before any scene scale. Each surface
 * point takes `materials[region]`; an index outside the list clamps to it.
 * `uniforms` are floats the function reads by name. For example, a shade
 * painted black below 20 mm:
 *
 *     regions({ glsl: 'int region(vec3 p) { return p.y < 20.0 ? 1 : 0; }', materials: [lambert({ reflectance: 0.8 }), absorber()] })
 */
export function regions(options: { glsl: string; entry?: string; uniforms?: Record<string, number>; materials: SurfaceMaterial[] }): RegionMaterials {
    return {
        kind: 'regions',
        glsl: options.glsl,
        entry: options.entry ?? 'region',
        uniforms: { ...(options.uniforms ?? {}) },
        materials: [...options.materials],
    };
}


/** A grey body's spectrum: Planck's shape at `temperatureK`. */
export function planck(temperatureK: number): SpectrumSpec {
    return { kind: 'planck', temperatureK };
}

/**
 * Hot tungsten's spectrum at `temperatureK` (1000–3600 K): Planck's shape
 * times tungsten's spectral emissivity, which the filament builders use.
 */
export function tungsten(temperatureK: number): SpectrumSpec {
    return { kind: 'tungsten', temperatureK };
}

/** A phosphor-converted white LED's spectrum (parametric), on the Planckian locus at `cct`. */
export function whiteLed(cct: number): SpectrumSpec {
    return { kind: 'whiteLed', cct };
}

/**
 * A measured spectrum, for a real LED: relative power per nm at increasing
 * wavelengths (nm), as a spectrometer or a datasheet's curve gives it, in any
 * unit; linear between the points, nothing beyond them. A long table reads
 * better in its own module beside study.ts:
 *
 *     measuredSpectrum([[400, 0], [450, 1], [480, 0.2], [600, 0.9], [780, 0]])
 */
export function measuredSpectrum(points: Array<[number, number]>): SpectrumSpec {
    return { kind: 'measured', points: points.map(([nm, value]) => [nm, value]) };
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
            spectrum: tungsten(options.temperatureK),
            power: toPower(options.power),
        };
    },
    /**
     * A coiled wire wound around the axis from `from` to `to`:
     * `coilDiameterMm` is the diameter of the wire's centreline, `pitchMm` the
     * advance per turn (more than the wire diameter, so turns do not touch).
     * Its turns shade each other: light the coil sends inwards is partly
     * caught by the coil itself ("Back on the source").
     */
    helix(options: { from: Vec3; to: Vec3; wireDiameterMm: number; coilDiameterMm: number; pitchMm: number; temperatureK: number; power: PowerInput }): EmitterSpec {
        return {
            kind: 'helix',
            a: [...options.from],
            b: [...options.to],
            radiusMm: options.wireDiameterMm / 2,
            coilRadiusMm: options.coilDiameterMm / 2,
            pitchMm: options.pitchMm,
            spectrum: tungsten(options.temperatureK),
            power: toPower(options.power),
        };
    },
    /**
     * A wire bent along the circular arc that starts at `from`, passes
     * `through` and ends at `to` (three points not on one line). Lambertian
     * from the wire's surface; the bend catches a little of its own light.
     */
    arc(options: { from: Vec3; through: Vec3; to: Vec3; wireDiameterMm: number; temperatureK: number; power: PowerInput }): EmitterSpec {
        const { from, through, to } = options;
        requireVec(from, 'arc from');
        requireVec(through, 'arc through');
        requireVec(to, 'arc to');
        // Circumcentre: from + (|ac|² (ab × ac) × ab + |ab|² ac × (ab × ac)) / (2 |ab × ac|²).
        const ab = sub3(through, from);
        const ac = sub3(to, from);
        const n = cross(ab, ac);
        const nn = dot3(n, n);
        if (nn <= 1e-12 * dot3(ab, ab) * dot3(ac, ac)) {
            throw new Error('filament.arc needs three points that are not on one line.');
        }
        const left = cross(n, ab);
        const right = cross(ac, n);
        const center = [0, 1, 2].map((axis) => from[axis] + (dot3(ac, ac) * left[axis] + dot3(ab, ab) * right[axis]) / (2 * nn)) as Vec3;
        const toFrom = sub3(from, center);
        const arcRadiusMm = Math.hypot(...toFrom);
        // from → through → to runs counter-clockwise about ab × ac.
        const uAxis = toFrom.map((value) => value / arcRadiusMm) as Vec3;
        const vAxis = normalize(cross(n, uAxis), 'arc plane');
        const end = sub3(to, center);
        let sweep = Math.atan2(dot3(end, vAxis), dot3(end, uAxis));
        if (sweep <= 0) {
            sweep += 2 * Math.PI;
        }
        return {
            kind: 'arc',
            center,
            uAxis,
            vAxis,
            arcRadiusMm,
            sweepDeg: (sweep * 180) / Math.PI,
            radiusMm: options.wireDiameterMm / 2,
            spectrum: tungsten(options.temperatureK),
            power: toPower(options.power),
        };
    },
};

function sub3(a: Vec3, b: Vec3): Vec3 {
    return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function dot3(a: Vec3, b: Vec3): number {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

/** An LED's light: the parametric white one at a colour temperature, or a spectrum (measuredSpectrum()). */
export type LedLight = { cct: number } | { spectrum: SpectrumSpec };

export const led = {
    /**
     * One LED die, modelled as a Lambertian disc of the same area,
     * facing `normal` (straight down by default).
     */
    die(options: { center: Vec3; normal?: Vec3; diameterMm: number; power: PowerInput } & LedLight): EmitterSpec {
        return lambertDisc({
            center: options.center,
            normal: options.normal ?? [0, -1, 0],
            radiusMm: options.diameterMm / 2,
            spectrum: 'spectrum' in options ? options.spectrum : whiteLed(options.cct),
            power: options.power,
        });
    },
    /**
     * A `count[0]` × `count[1]` grid of identical dies, `pitchMm` apart,
     * centred on `center` in the plane facing `normal` (straight down by
     * default: the grid then runs along x, then z). `power` is the whole
     * grid's, shared equally between the dies.
     */
    grid(options: { center: Vec3; normal?: Vec3; count: [number, number]; pitchMm: number | [number, number]; diameterMm: number; power: PowerInput } & LedLight): EmitterSpec[] {
        const [nu, nv] = options.count;
        if (!Number.isInteger(nu) || !Number.isInteger(nv) || nu < 1 || nv < 1 || nu * nv > MAX_EMITTERS) {
            throw new Error(`led.grid count must be two whole numbers, at least 1, with at most ${MAX_EMITTERS} dies in all.`);
        }
        const normal = normalize(options.normal ?? [0, -1, 0], 'grid normal');
        const [pu, pv] = typeof options.pitchMm === 'number' ? [options.pitchMm, options.pitchMm] : options.pitchMm;
        // In-plane axes: x first when the grid faces up or down.
        const u: Vec3 = Math.abs(normal[1]) > 0.9 ? [1, 0, 0] : normalize(cross([0, 1, 0], normal), 'grid axis');
        const v = cross(normal, u);
        const power = splitPower(options.power, nu * nv);
        const light: LedLight = 'spectrum' in options ? { spectrum: options.spectrum } : { cct: options.cct };
        const dies: EmitterSpec[] = [];
        for (let j = 0; j < nv; j++) {
            for (let i = 0; i < nu; i++) {
                const du = (i - (nu - 1) / 2) * pu;
                const dv = (j - (nv - 1) / 2) * pv;
                dies.push(led.die({
                    center: [0, 1, 2].map((axis) => options.center[axis] + u[axis] * du + v[axis] * dv) as Vec3,
                    normal,
                    diameterMm: options.diameterMm,
                    ...light,
                    power,
                }));
            }
        }
        return dies;
    },
};

function splitPower(input: PowerInput, parts: number): PowerInput {
    if (input && typeof input === 'object') {
        if ('electricalW' in input) {
            return { electricalW: input.electricalW / parts, radiatedFraction: input.radiatedFraction };
        }
        if ('luminousLm' in input) {
            return { luminousLm: input.luminousLm / parts };
        }
        if ('radiantW' in input) {
            return { radiantW: input.radiantW / parts };
        }
    }
    return input;
}

/** The bulb's metal, a dull reflector. */
const BULB_BASE_REFLECTANCE = 0.5;

/**
 * A filament bulb: a glowing wire across the middle of a glass globe, on two
 * support wires, with a screw base. Spread its parts into the world:
 * `bodies: [...lamp.bodies, shade]`, `emitters: lamp.emitters`.
 *
 * - `center` is the filament's middle (the globe's too) and `base` where the
 *   screw base points: 'down' (a table lamp) or 'up' (a pendant).
 * - `envelope` is the globe's material: clear glass by default, which
 *   refracts; a thinSheet() for a frosted or opal bulb; null for no globe.
 * - The filament is one straight wire. A real one is coiled, and a coil
 *   glows much as a solid rod of its outline does: 24 × 0.5 mm has the
 *   surface tungsten needs to radiate 36 W at 2700 K. For another power,
 *   change its size in proportion or its luminance will be off.
 */
export function bulb(options: {
    id?: string;
    center?: Vec3;
    base?: 'up' | 'down';
    diameterMm?: number;
    envelope?: SurfaceMaterial | null;
    glassMm?: number;
    filamentMm?: { length: number; diameter: number };
    temperatureK?: number;
    power: PowerInput;
}): { bodies: BodySpec[]; emitters: EmitterSpec[] } {
    const id = options.id ?? 'bulb';
    const center = options.center ?? [0, 0, 0];
    const radius = (options.diameterMm ?? 60) / 2;
    const glass = options.glassMm ?? 0.6;
    const envelope = options.envelope === undefined ? dielectric({ ior: 1.51 }) : options.envelope;
    const wire = options.filamentMm ?? { length: 24, diameter: 0.5 };
    requireVec(center, 'bulb center');
    requireRange(radius, 16, 100, `bulb '${id}' radius (half of diameterMm)`);
    requireRange(glass, 0.2, 3, `bulb '${id}' glassMm`);
    requireRange(wire.length, 1, 2 * radius - 8, `bulb '${id}' filamentMm.length`);
    requireRange(wire.diameter, 0.01, 5, `bulb '${id}' filamentMm.diameter`);
    // Everything below the globe's middle is drawn at y · side.
    const side = options.base === 'up' ? -1 : 1;
    const down = (y: number): number => -side * y;
    const span = (from: number, to: number, reach: number): GeometryBounds => ({
        min: [-reach, Math.min(down(from), down(to)), -reach],
        max: [reach, Math.max(down(from), down(to)), reach],
    });

    // An E27 base; the neck ends just above it, closed, so no body lies inside the glass.
    const neckRadius = 12;
    const neckEnd = radius + 15;
    const baseLength = 25;
    const wireRadius = 0.4;
    const foot = neckEnd - glass - 1.5;
    const tip = wire.length / 2 + wireRadius + 0.5;
    const footX = Math.min(5, tip);
    const lean = Math.atan2(tip - footX, foot);
    const support = (sign: number): Shape => translate(
        rotate(capsule({ radius: wireRadius, halfHeight: Math.hypot(tip - footX, foot) / 2 }), { z: (-sign * side * lean * 180) / Math.PI }),
        [(sign * (tip + footX)) / 2, down(foot / 2), 0],
    );
    const base = translate(cylinder({ radius: neckRadius + 1.5, halfHeight: baseLength / 2 }), [0, down(neckEnd + 1 + baseLength / 2), 0]);
    const place = { translateMm: center };
    const bodies: BodySpec[] = [shapeBody({
        id: `${id}-base`,
        shape: union(base, support(1), support(-1)),
        boundsMm: span(-2, neckEnd + 2 + baseLength, Math.max(tip + 2, neckRadius + 3)),
        material: lambert({ reflectance: BULB_BASE_REFLECTANCE }),
        transform: place,
    })];
    if (envelope) {
        const neck = translate(cylinder({ radius: neckRadius - glass / 2, halfHeight: (neckEnd - glass / 2) / 2 }), [0, down((neckEnd - glass / 2) / 2), 0]);
        // The middle of the glass; half its thickness lies to each side.
        const outline = smoothUnion({ blend: 10 }, sphere({ radius: radius - glass / 2 }), neck);
        const refracts = envelope.kind === 'dielectric';
        bodies.push(shapeBody({
            id: `${id}-glass`,
            shape: refracts ? shell(outline, { thickness: glass / 2 }) : outline,
            boundsMm: span(-radius - 1, neckEnd + 0.5, radius + 1),
            ...(refracts ? {} : { shellMm: glass }),
            material: envelope,
            transform: place,
        }));
    }
    const half = wire.length / 2;
    return {
        bodies,
        emitters: [filament.straight({
            from: [center[0] - half, center[1], center[2]],
            to: [center[0] + half, center[1], center[2]],
            wireDiameterMm: wire.diameter,
            temperatureK: options.temperatureK ?? 2700,
            power: options.power,
        })],
    };
}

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
/**
 * A body's surface as a source: the body named `body` glows evenly over its
 * whole surface (both faces of a sheet or printed wall, the outside of a
 * solid), Lambertian, with the given spectrum and power. The body keeps its
 * material for light that comes back to it; with an absorber it simply
 * glows. Points are drawn area-uniform from a thin shell around the surface.
 */
export function emissiveBody(options: { body: string; spectrum: SpectrumSpec; power: PowerInput }): EmitterSpec {
    return { kind: 'surface', body: options.body, spectrum: options.spectrum, power: toPower(options.power) };
}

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

interface PlaneOptions {
    id?: string;
    center: Vec3;
    normal: Vec3;
    sizeMm: [number, number];
    bins: [number, number];
}

/**
 * An absorbing rectangle, binned u × v: the illuminance of the light reaching
 * it from either side. Axes follow from the normal: on floors and ceilings u
 * is +X and v is +Z; on walls u is horizontal and v points up.
 */
export function plane(options: PlaneOptions): PlaneSensorSpec {
    return planeSpec(options, 'absorb', options.id ?? 'receiver');
}

/**
 * A transparent rectangle, binned like plane(): photons cross it and go on,
 * so they can register on it, on other slices and on a sensor behind it.
 * `fluence` (the default) maps the fluence rate of the light crossing it
 * either way: the light through each point from all directions, per unit of
 * cross-section, the quantity a cross-section through a fixture shows.
 * `irradiance` records the illuminance of the light crossing it from its
 * front (the side `normal` faces), as a plane there would without its
 * shadow.
 */
export function slice(options: PlaneOptions & { measure?: Exclude<PlaneMode, 'absorb'> }): PlaneSensorSpec {
    return planeSpec(options, options.measure ?? 'fluence', options.id ?? 'slice');
}

function planeSpec(options: PlaneOptions, mode: PlaneMode, id: string): PlaneSensorSpec {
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
        id,
        mode,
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

/**
 * A pinhole camera at `position` looking at `target`, seeing the world lit
 * by light tracing: each pixel holds the mean luminance (cd/m²) and colour
 * over its solid angle. `fovDeg` is the vertical field of view; `up` (+Y by
 * default) only orients the picture. Emitters show in mirrors, through
 * dielectric bodies and through the clear part of thin sheets (a pass from
 * the camera), and so do diffuse surfaces, read from an irradiance grid the
 * photons fill; glossy ones stay dark there. Hazy air shows (medium()):
 * the pass adds the light scattered straight from the emitters along each
 * pixel's ray, so haze lit right around the camera stays smooth. Thin sheets
 * glow with what they let through diffusely. Sensors do not show.
 *
 * The picture's right is up × forward, as in the viewport: the world's
 * x, z, y are the printer's X, Y, Z, so this is the right-handed view of the
 * printed part (forward × up would show its mirror image).
 */
export function camera(options: { id?: string; position: Vec3; target: Vec3; up?: Vec3; fovDeg?: number; resolution?: [number, number] }): CameraSensorSpec {
    const forward = normalize([0, 1, 2].map((axis) => options.target[axis] - options.position[axis]) as Vec3, 'camera direction (target − position)');
    const right = normalize(cross(options.up ?? [0, 1, 0], forward), 'camera right (is up parallel to the view?)');
    const resolution = options.resolution ?? [320, 240];
    return {
        kind: 'camera',
        id: options.id ?? 'camera',
        position: [...options.position],
        forward,
        right,
        up: cross(forward, right),
        distanceMm: Math.hypot(...[0, 1, 2].map((axis) => options.target[axis] - options.position[axis])),
        fovDeg: options.fovDeg ?? 40,
        resolution: [Math.round(resolution[0]), Math.round(resolution[1])],
    };
}

/**
 * The power a body absorbs, in W per m² of its surface (heatReadout()):
 * around the vertical axis of its box × up its height, 24 × 24 bins by
 * default. Set `trace: { band: 'thermal' }` for a filament, whose heat is
 * mostly infrared, and give the materials' curves points beyond 830 nm (a
 * number, or a curve's last point, holds for all of the infrared). It counts
 * light and radiant heat only, not the warm air a bulb sends up.
 */
export function bodyHeat(options: { body: string; id?: string; bins?: [number, number] }): HeatSensorSpec {
    return { kind: 'heat', id: options.id ?? `${options.body}-heat`, body: options.body, bins: options.bins ?? [24, 24] };
}

/**
 * How bright a body's surface looks: the mean luminance (cd/m²) of the light
 * leaving its outer face diffusely, or its inner one (glowReadout()), around
 * the vertical axis of its box × up its height, 48 × 48 bins by default.
 * What a camera sees of the face from one side, all around at once. For
 * thin sheets, Lambert surfaces and emissive bodies; light going straight
 * through a wall is what lies behind it, not its glow.
 */
export function bodyGlow(options: { body: string; id?: string; side?: 'outside' | 'inside'; bins?: [number, number] }): GlowSensorSpec {
    return { kind: 'glow', id: options.id ?? `${options.body}-glow`, body: options.body, side: options.side ?? 'outside', bins: options.bins ?? [48, 48] };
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

export function cameraSensor(world: LightWorld, id = 'camera'): CameraSensorSpec {
    const sensor = world.sensors.find((candidate) => candidate.id === id);
    if (!sensor || sensor.kind !== 'camera') {
        throw new Error(`The world has no camera '${id}'.`);
    }
    return sensor;
}

export function cameraReadout(readout: WorldReadout, id = 'camera'): CameraReadout {
    const sensor = readout.sensors.find((candidate) => candidate.id === id);
    if (!sensor || sensor.kind !== 'camera') {
        throw new Error(`The readout has no camera '${id}'.`);
    }
    return sensor;
}

/** What bodyHeat({ body }) measured. */
export function heatReadout(readout: WorldReadout, body: string): HeatReadout {
    const sensor = readout.sensors.find((candidate): candidate is HeatReadout => candidate.kind === 'heat' && candidate.body === body);
    if (!sensor) {
        throw new Error(`The readout has no heat sensor on body '${body}'.`);
    }
    return sensor;
}

/** What bodyGlow({ body }) measured. */
export function glowReadout(readout: WorldReadout, body: string): GlowReadout {
    const sensor = readout.sensors.find((candidate): candidate is GlowReadout => candidate.kind === 'glow' && candidate.body === body);
    if (!sensor) {
        throw new Error(`The readout has no glow sensor on body '${body}'.`);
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

/** Ring averages of a plane's illuminance around its centre. */
export interface RadialProfile {
    /** Ring centres, mm. */
    radiusMm: number[];
    lux: number[];
    luxSigma: number[];
}

/** Where a profile falls from `high` to `low` of its centre value. */
export interface EdgeWidth {
    /** Centre illuminance the fractions refer to (mean of the innermost rings). */
    centreLux: number;
    innerMm: number;
    outerMm: number;
    widthMm: number;
}

export const measure = {
    /** Mean luminance (cd/m²) over the `size` × `size` pixels whose lower left is pixel (u, v), with its standard error. */
    cameraBlock(readout: CameraReadout, u: number, v: number, size: number): CameraBlock {
        return cameraBlock(readout, u, v, size);
    },
    /**
     * Mean intensity (cd) and flux over the γ rows wholly inside
     * [gamma0Deg, gamma1Deg], all C, with standard errors. The returned band
     * says which rows were used, for the matching analytic value.
     */
    farFieldBand(readout: FarFieldReadout, gamma0Deg: number, gamma1Deg: number): FarFieldBand {
        return farFieldBand(readout, gamma0Deg, gamma1Deg);
    },
    /**
     * Illuminance along the line from `fromMm` to `toMm` ([u, v] in mm from
     * the plane's centre), two samples per bin crossed, with standard errors.
     */
    lineProfile(readout: PlaneReadout, sensor: PlaneSensorSpec, fromMm: PlanePointMm, toMm: PlanePointMm): LineProfile {
        return lineProfile(readout, sensor, fromMm, toMm);
    },
    /**
     * Illuminance averaged over rings `ringMm` wide around the plane's
     * centre, out to the largest circle inside it, with standard errors
     * (bins are independent).
     */
    radialProfile(readout: PlaneReadout, sensor: PlaneSensorSpec, ringMm: number): RadialProfile {
        if (!(ringMm > 0)) {
            throw new Error('radialProfile() needs a ring width above 0 mm.');
        }
        const binU = sensor.sizeMm[0] / readout.binsU;
        const binV = sensor.sizeMm[1] / readout.binsV;
        const rings = Math.max(1, Math.floor(Math.min(sensor.sizeMm[0], sensor.sizeMm[1]) / 2 / ringMm));
        const sum = new Float64Array(rings);
        const variance = new Float64Array(rings);
        const count = new Float64Array(rings);
        for (let v = 0; v < readout.binsV; v++) {
            for (let u = 0; u < readout.binsU; u++) {
                const radius = Math.hypot((u + 0.5) * binU - sensor.sizeMm[0] / 2, (v + 0.5) * binV - sensor.sizeMm[1] / 2);
                const ring = Math.floor(radius / ringMm);
                if (ring >= rings) {
                    continue;
                }
                const bin = v * readout.binsU + u;
                const lux = readout.lux[bin];
                const error = Number.isFinite(readout.relativeError[bin]) ? readout.relativeError[bin] * lux : 0;
                sum[ring] += lux;
                variance[ring] += error * error;
                count[ring]++;
            }
        }
        const profile: RadialProfile = { radiusMm: [], lux: [], luxSigma: [] };
        for (let ring = 0; ring < rings; ring++) {
            if (count[ring] === 0) {
                continue;
            }
            profile.radiusMm.push((ring + 0.5) * ringMm);
            profile.lux.push(sum[ring] / count[ring]);
            profile.luxSigma.push(Math.sqrt(variance[ring]) / count[ring]);
        }
        return profile;
    },
    /**
     * The edge of a lit spot: the radii where the profile first falls below
     * `high` and then below `low` of its centre value (linear between
     * rings), and their difference, the penumbra width. The centre value is
     * the mean of the innermost `centreRings` rings. NaN when the profile
     * never falls that far.
     */
    edgeWidth(profile: RadialProfile, options: { high?: number; low?: number; centreRings?: number } = {}): EdgeWidth {
        const high = options.high ?? 0.9;
        const low = options.low ?? 0.1;
        const centreRings = Math.max(1, Math.min(options.centreRings ?? 3, profile.lux.length));
        const centreLux = profile.lux.slice(0, centreRings).reduce((total, value) => total + value, 0) / centreRings;
        const crossing = (fraction: number): number => {
            const level = fraction * centreLux;
            for (let ring = 1; ring < profile.lux.length; ring++) {
                if (profile.lux[ring] < level) {
                    const a = profile.lux[ring - 1];
                    const b = profile.lux[ring];
                    const f = a === b ? 0 : (a - level) / (a - b);
                    return profile.radiusMm[ring - 1] + f * (profile.radiusMm[ring] - profile.radiusMm[ring - 1]);
                }
            }
            return Number.NaN;
        };
        const innerMm = crossing(high);
        const outerMm = crossing(low);
        return { centreLux, innerMm, outerMm, widthMm: outerMm - innerMm };
    },
};

// --- Reference formulas for checks -------------------------------------------------

export const analytic = {
    /**
     * The mean of `valueAt(nm)` over the light a spectrum puts out, weighted
     * by luminous flux (spectral power × ȳ): what a figure in lumens or lux
     * averages over when it depends on wavelength.
     */
    luminousAverage(spectrum: SpectrumSpec, valueAt: (nm: number) => number): number {
        const { cdf } = emissionSpectrum(spectrum, 'visible');
        let total = 0;
        let weighted = 0;
        for (let bin = 0; bin < BAND_BINS; bin++) {
            const nm = BAND_MIN_NM + bin + 0.5;
            const weight = (cdf[bin + 1] - cdf[bin]) * cieY(nm);
            total += weight;
            weighted += weight * valueAt(nm);
        }
        return total > 0 ? weighted / total : 0;
    },
    /** A material value at `nm`: the number itself, or its curve there. */
    spectralAt(value: SpectralValue, nm: number): number {
        return spectralAt(value, nm);
    },
    /** A dielectric()'s refractive index at `nm`: Cauchy's A + B / λ², through its ior and Abbe number. */
    refractiveIndex(material: { ior: number; abbe: number | null }, nm: number): number {
        const { a, b } = cauchyCoefficients(material.ior, material.abbe);
        return a + b / (nm * 1e-3) ** 2;
    },
    /** Unpolarized Fresnel reflectance from index n1 into n2 at incidence cos θ (1 beyond the critical angle). */
    fresnel(cosIncidence: number, n1: number, n2: number): number {
        const sin2 = (n1 / n2) ** 2 * (1 - cosIncidence * cosIncidence);
        if (sin2 >= 1) {
            return 1;
        }
        const cosT = Math.sqrt(1 - sin2);
        const rs = (n1 * cosIncidence - n2 * cosT) / (n1 * cosIncidence + n2 * cosT);
        const rp = (n2 * cosIncidence - n1 * cosT) / (n2 * cosIncidence + n1 * cosT);
        return (rs * rs + rp * rp) / 2;
    },
    /**
     * Where a point falls in a camera's picture, in pixels from its lower
     * left corner (fractional), or null behind the camera.
     */
    cameraPixel(sensor: CameraSensorSpec, point: Vec3): [number, number] | null {
        const q = [0, 1, 2].map((axis) => point[axis] - sensor.position[axis]) as Vec3;
        const z = dot3(q, sensor.forward);
        if (z <= 0) {
            return null;
        }
        const [width, height] = sensor.resolution;
        const tanV = Math.tan((sensor.fovDeg * Math.PI) / 360);
        const tanU = (tanV * width) / height;
        return [((dot3(q, sensor.right) / (z * tanU)) * 0.5 + 0.5) * width, ((dot3(q, sensor.up) / (z * tanV)) * 0.5 + 0.5) * height];
    },
    /** The unit direction from a camera through the point (u, v) of its picture, in pixels from the lower left. */
    cameraRay(sensor: CameraSensorSpec, u: number, v: number): Vec3 {
        const [width, height] = sensor.resolution;
        const tanV = Math.tan((sensor.fovDeg * Math.PI) / 360);
        const tanU = (tanV * width) / height;
        const x = ((2 * u) / width - 1) * tanU;
        const y = ((2 * v) / height - 1) * tanV;
        return normalize([0, 1, 2].map((axis) => sensor.forward[axis] + sensor.right[axis] * x + sensor.up[axis] * y) as Vec3, 'camera ray');
    },
    /**
     * The average over the readout's centre bins of a quantity depending on
     * the distance r (mm) from the plane's centre, each bin sampled 4 × 4:
     * the analytic counterpart of `centreLux` for any E(r).
     */
    centreAverage(sensor: PlaneSensorSpec, valueAt: (rMm: number) => number): number {
        return planeCentreAverage(sensor, valueAt);
    },
    /**
     * Mean fluence rate over the readout's centre bins of a slice whose centre
     * lies `distanceMm` from a small isotropic source, along its normal:
     * φ(r) = Φv / (4π (d² + r²)), the flux a small sphere there intercepts per
     * unit of its cross-section.
     */
    isotropicCentreFluence(luminousLm: number, sensor: PlaneSensorSpec, distanceMm: number): number {
        return planeCentreAverage(sensor, (rMm) => luminousLm / (4 * Math.PI * (distanceMm ** 2 + rMm ** 2) * 1e-6));
    },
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
     * Share of an isotropic source's flux passing a coaxial circular
     * aperture of radius a at distance d (validation V3):
     * (1 − d / √(d² + a²)) / 2. Exact for a uniform sphere source too, as
     * long as the sphere lies wholly on one side of the aperture plane.
     */
    apertureFraction(radiusMm: number, distanceMm: number): number {
        return (1 - distanceMm / Math.hypot(distanceMm, radiusMm)) / 2;
    },
    /**
     * Share of the flux of a source inside an integrating sphere that leaves
     * through its port (validation V4): f / (1 − ρ (1 − f)), with f the
     * port's share of the sphere's area (for an isotropic source at the
     * centre, also the share leaving directly) and ρ the Lambertian wall
     * reflectance. Follows from the sphere spreading reflected light evenly.
     */
    integratingSphereEscape(portFraction: number, reflectance: number): number {
        return portFraction / (1 - reflectance * (1 - portFraction));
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
    band: 'visible',
    portal: null,
};

/**
 * Portal importance sampling, for `trace.portal`: a share of the photons
 * (half by default) leave aimed at the sphere around `center`, the rest by
 * the emitter's own law, each weighted so every figure stays unbiased. Put
 * it over the opening light escapes an enclosure by: far more photons get
 * out, and the figures beyond it converge that much faster.
 */
export function portal(options: { center: Vec3; radiusMm: number; share?: number }): PortalSpec {
    return { center: [...options.center], radiusMm: options.radiusMm, share: options.share ?? 0.5 };
}

/** Checks a build() result and fills defaults; throws with a readable message. */
export function normalizeStudyWorld(input: unknown): LightWorld {
    if (!input || typeof input !== 'object') {
        throw new Error('build() must return { emitters, sensors, bodies?, trace? }.');
    }
    const world = input as Partial<StudyWorldInput>;
    const unknown = Object.keys(world).filter((key) => !['bodies', 'emitters', 'sensors', 'air', 'trace'].includes(key));
    if (unknown.length > 0) {
        throw new Error(`build() returned unknown keys: ${unknown.join(', ')} (expected bodies, emitters, sensors, air, trace).`);
    }
    const bodies = normalizeBodies(world.bodies);
    const emitters = normalizeEmitters(world.emitters);
    const surfaces = emitters.filter((emitter): emitter is Extract<EmitterSpec, { kind: 'surface' }> => emitter.kind === 'surface');
    if (surfaces.length > MAX_SURFACE_EMITTERS) {
        throw new Error(`A world holds at most ${MAX_SURFACE_EMITTERS} emissive bodies (got ${surfaces.length}).`);
    }
    for (const surface of surfaces) {
        if (!bodies.some((body) => body.id === surface.body)) {
            throw new Error(`emissiveBody(): there is no body '${surface.body}'${bodies.length > 0 ? ` (bodies: ${bodies.map((body) => body.id).join(', ')})` : ''}.`);
        }
    }
    const sensors = normalizeSensors(world.sensors, bodies);
    for (const sensor of sensors) {
        const body = sensor.kind === 'glow' ? bodies.find((candidate) => candidate.id === sensor.body) : null;
        if (body && !surfaces.some((surface) => surface.body === body.id) && !bodySurfaceMaterials(body.material).some(isDiffuseSurface)) {
            throw new Error(`bodyGlow(): body '${body.id}' has nothing to glow with: it needs a lambert() or thinSheet() surface that scatters light, or an emissiveBody().`);
        }
    }
    if (eventOutputsNeeded({ bodies, sensors, liveView: false }) > MAX_EVENT_OUTPUTS) {
        throw new Error(`A camera that sees diffuse surfaces through mirrors, glass or clear sheets also needs room for its irradiance grid: with it, a world holds at most ${MAX_SLICES - 3} slices, or a glow sensor in place of one.`);
    }
    return {
        bodies,
        emitters,
        sensors,
        air: world.air === undefined ? null : normalizeMedium(world.air, 'air'),
        trace: normalizeTrace(world.trace),
        liveView: false,
    };
}

function normalizeUniforms(input: Record<string, number> | undefined, label: string): Record<string, number> {
    const uniforms: Record<string, number> = {};
    for (const [name, value] of Object.entries(input ?? {})) {
        if (!/^[A-Za-z_]\w*$/.test(name)) {
            throw new Error(`${label}: '${name}' is not a GLSL uniform name.`);
        }
        if (typeof value !== 'number' || !Number.isFinite(value)) {
            throw new Error(`${label}: uniform ${name} must be a finite number.`);
        }
        uniforms[name] = value;
    }
    return uniforms;
}

function normalizeBodies(bodies: BodySpec[] | undefined): BodySpec[] {
    if (bodies === undefined) {
        return [];
    }
    if (!Array.isArray(bodies)) {
        throw new Error('bodies must be an array of followedScene(), pinnedScene(), shapeBody() and glslBody().');
    }
    if (bodies.length > MAX_BODIES) {
        throw new Error(`A world holds at most ${MAX_BODIES} bodies (got ${bodies.length}).`);
    }
    const ids = new Set<string>();
    let scenes = 0;
    let materials = 0;
    const normalized = bodies.map((body, index): BodySpec => {
        if (!body || typeof body !== 'object' || !body.source) {
            throw new Error(`bodies[${index}] must come from followedScene(), pinnedScene(), shapeBody() or glslBody().`);
        }
        const label = `body '${String(body.id)}'`;
        if (typeof body.id !== 'string' || !body.id.trim()) {
            throw new Error(`bodies[${index}] needs an id.`);
        }
        if (ids.has(body.id)) {
            throw new Error(`Two bodies share the id '${body.id}'.`);
        }
        ids.add(body.id);
        const material = normalizeBodyMaterial(body.material, label);
        materials += material.kind === 'regions' ? material.materials.length : 1;
        const surfaces = bodySurfaceMaterials(material);
        if (surfaces.some((surface) => surface.kind === 'thinSheet')) {
            const sheet = body.source?.kind === 'glsl' || body.source?.kind === 'shape' ? body.source.shellMm !== null : body.source?.form === 'printed';
            if (!sheet) {
                throw new Error(`${label}: thinSheet() is for walls: a scene read as 'printed', or a shapeBody or glslBody with shellMm.`);
            }
            if (surfaces.some((surface) => surface.kind === 'dielectric')) {
                throw new Error(`${label}: a body is either a dielectric or a thin sheet, not both.`);
            }
        }
        requireVec(body.transform?.translateMm, `${label}: transform.translateMm`);
        requireVec(body.transform?.rotateDeg, `${label}: transform.rotateDeg`);
        requireRange(body.lipschitz, 1, 64, `${label}: lipschitz`);
        const common = {
            id: body.id,
            material,
            transform: { translateMm: [...body.transform.translateMm] as Vec3, rotateDeg: [...body.transform.rotateDeg] as Vec3 },
            lipschitz: body.lipschitz,
        };
        const { source } = body;
        if (source.kind === 'scene') {
            scenes++;
            if (scenes > 1) {
                throw new Error('Only one body can follow the scene.');
            }
            if (source.form !== 'printed' && source.form !== 'solid') {
                throw new Error(`${label}: form must be 'printed' or 'solid', not '${String(source.form)}'.`);
            }
            return { ...common, source: { kind: 'scene', form: source.form } };
        }
        if (source.kind === 'pinnedScene') {
            if (typeof source.sceneId !== 'string' || !source.sceneId.trim()) {
                throw new Error(`${label}: scene must be a scene id.`);
            }
            if (source.form !== 'printed' && source.form !== 'solid') {
                throw new Error(`${label}: form must be 'printed' or 'solid', not '${String(source.form)}'.`);
            }
            if (source.beadMm !== null) {
                requireRange(source.beadMm, 0.01, 100, `${label}: beadMm`);
            }
            return {
                ...common,
                source: {
                    kind: 'pinnedScene',
                    sceneId: source.sceneId,
                    form: source.form,
                    uniforms: normalizeUniforms(source.uniforms, label),
                    beadMm: source.beadMm,
                },
            };
        }
        if (source.kind === 'shape') {
            if (!source.shape || typeof source.shape !== 'object') {
                throw new Error(`${label}: shape must come from implicit/shape.`);
            }
            if (typeof source.helpers !== 'string' || /^\s*(#version|uniform\b|void\s+main\b)/m.test(source.helpers)) {
                throw new Error(`${label}: helpers holds GLSL functions and consts only (no #version, uniform or main).`);
            }
            const boundsMm = normalizeBoundsMm(source.boundsMm, label);
            if (source.shellMm !== null) {
                requireRange(source.shellMm, 0.005, 100, `${label}: shellMm`);
            }
            if (source.lipschitz !== null) {
                requireRange(source.lipschitz, 1, 64, `${label}: lipschitz`);
            }
            return { ...common, source: { kind: 'shape', shape: source.shape, helpers: source.helpers, boundsMm, shellMm: source.shellMm, lipschitz: source.lipschitz } };
        }
        if (source.kind !== 'glsl') {
            throw new Error(`bodies[${index}] must come from followedScene(), pinnedScene(), shapeBody() or glslBody().`);
        }
        if (typeof source.glsl !== 'string' || !source.glsl.trim()) {
            throw new Error(`${label}: glsl must be GLSL source.`);
        }
        if (/^\s*(#version|uniform\b|void\s+main\b)/m.test(source.glsl)) {
            throw new Error(`${label}: glsl holds functions and consts only (no #version, uniform or main); pass values as uniforms.`);
        }
        if (typeof source.entry !== 'string' || !/^[A-Za-z_]\w*$/.test(source.entry)) {
            throw new Error(`${label}: entry must be the name of a GLSL function.`);
        }
        const uniforms = normalizeUniforms(source.uniforms, label);
        const boundsMm = normalizeBoundsMm(source.boundsMm, label);
        if (source.shellMm !== null) {
            requireRange(source.shellMm, 0.005, 100, `${label}: shellMm`);
        }
        return {
            ...common,
            source: {
                kind: 'glsl',
                glsl: source.glsl,
                entry: source.entry,
                uniforms,
                boundsMm,
                shellMm: source.shellMm,
            },
        };
    });
    if (materials > MAX_MATERIALS) {
        throw new Error(`A world holds at most ${MAX_MATERIALS} surface materials over all bodies and regions (got ${materials}).`);
    }
    return normalized;
}

function normalizeBoundsMm(bounds: GeometryBounds | undefined, label: string): GeometryBounds {
    requireVec(bounds?.min, `${label}: boundsMm.min`);
    requireVec(bounds?.max, `${label}: boundsMm.max`);
    const { min, max } = bounds as GeometryBounds;
    if (![0, 1, 2].every((axis) => min[axis] < max[axis])) {
        throw new Error(`${label}: boundsMm.min must be below boundsMm.max on every axis.`);
    }
    return { min: [...min] as Vec3, max: [...max] as Vec3 };
}

/** A number in range, or a spectral() curve whose points all are. */
function normalizeSpectral(value: SpectralValue | undefined, min: number, max: number, label: string): SpectralValue {
    if (value && typeof value === 'object') {
        const points: unknown = value.points;
        if (value.kind !== 'spectralCurve' || !Array.isArray(points) || points.length < 1) {
            throw new Error(`${label} must be a number, spectral([[nm, value], ...]) or srgb('#rrggbb').`);
        }
        const normalized = points.map((point: unknown, index): [number, number] => {
            const [nm, sample] = Array.isArray(point) ? point as unknown[] : [];
            requireRange(nm, 100, 100_000, `${label}: point ${index + 1}'s wavelength (nm)`);
            requireRange(sample, min, max, `${label} at ${String(nm)} nm`);
            return [nm as number, sample as number];
        });
        if (normalized.some(([nm], index) => index > 0 && nm <= normalized[index - 1][0])) {
            throw new Error(`${label}: the wavelengths must increase from point to point.`);
        }
        return { kind: 'spectralCurve', points: normalized };
    }
    requireRange(value, min, max, label);
    return value as number;
}

function normalizeMedium(input: MediumSpec | undefined, label: string): MediumSpec {
    if (!input || typeof input !== 'object') {
        throw new Error(`${label} must come from medium().`);
    }
    requireRange(input.anisotropy, -0.99, 0.99, `${label}.anisotropy`);
    return {
        scatteringPerMm: normalizeSpectral(input.scatteringPerMm, 0, 1e3, `${label}.scatteringPerMm`),
        absorptionPerMm: normalizeSpectral(input.absorptionPerMm, 0, 1e3, `${label}.absorptionPerMm`),
        anisotropy: input.anisotropy,
    };
}

function normalizeSurfaceMaterial(material: SurfaceMaterial | undefined, label: string): SurfaceMaterial {
    if (!material || !['absorber', 'lambert', 'mirror', 'glossy', 'dielectric', 'thinSheet'].includes(material.kind)) {
        throw new Error(`${label} must come from absorber(), lambert(), mirror(), glossy(), dielectric() or thinSheet().`);
    }
    if (material.kind === 'thinSheet') {
        const reflectance = normalizeSpectral(material.reflectance, 0, 1, `${label}.reflectance`);
        const transmittance = normalizeSpectral(material.transmittance, 0, 1, `${label}.transmittance`);
        requireRange(material.diffusion, 0, 1, `${label}.diffusion`);
        const most = (['visible', 'thermal'] as const).reduce((highest, band) => {
            const through = spectralBins(transmittance, band);
            return spectralBins(reflectance, band).reduce((peak, value, bin) => Math.max(peak, value + through[bin]), highest);
        }, 0);
        if (most > 1 + 1e-6) {
            throw new Error(`${label}: reflectance and transmittance add up to ${most.toPrecision(4)}; together they are at most 1 at every wavelength.`);
        }
        return { kind: 'thinSheet', reflectance, transmittance, diffusion: material.diffusion };
    }
    if (material.kind === 'dielectric') {
        requireRange(material.ior, 1.0001, 4, `${label}.ior`);
        if (material.abbe !== null) {
            requireRange(material.abbe, 5, 120, `${label}.abbe`);
        }
        return {
            kind: 'dielectric',
            ior: material.ior,
            abbe: material.abbe,
            interior: material.interior === null ? null : normalizeMedium(material.interior, `${label}.interior`),
        };
    }
    if (material.kind === 'absorber') {
        return { kind: 'absorber' };
    }
    if (material.kind === 'glossy') {
        requireRange(material.spreadDeg, 0.1, 80, `${label}.spreadDeg`);
    }
    return { ...material, reflectance: normalizeSpectral(material.reflectance, 0, 1, `${label}.reflectance`) };
}

function normalizeBodyMaterial(material: BodyMaterial | undefined, label: string): BodyMaterial {
    if (material?.kind !== 'regions') {
        return normalizeSurfaceMaterial(material, `${label}: material`);
    }
    if (typeof material.glsl !== 'string' || !material.glsl.trim()) {
        throw new Error(`${label}: regions() needs glsl source.`);
    }
    if (/^\s*(#version|uniform\b|void\s+main\b)/m.test(material.glsl)) {
        throw new Error(`${label}: regions() glsl holds functions and consts only (no #version, uniform or main); pass values as uniforms.`);
    }
    if (typeof material.entry !== 'string' || !/^[A-Za-z_]\w*$/.test(material.entry)) {
        throw new Error(`${label}: regions() entry must be the name of a GLSL function.`);
    }
    if (!Array.isArray(material.materials) || material.materials.length < 1) {
        throw new Error(`${label}: regions() needs at least one material.`);
    }
    return {
        kind: 'regions',
        glsl: material.glsl,
        entry: material.entry,
        uniforms: normalizeUniforms(material.uniforms, `${label}: regions()`),
        materials: material.materials.map((surface, index) => normalizeSurfaceMaterial(surface, `${label}: regions() materials[${index}]`)),
    };
}

function normalizeEmitters(emitters: EmitterSpec[] | undefined): EmitterSpec[] {
    if (!Array.isArray(emitters) || emitters.length < 1 || emitters.length > MAX_EMITTERS) {
        throw new Error(`build() must return emitters: one to ${MAX_EMITTERS} of filament.straight(), filament.helix(), filament.arc(), led.die(), led.grid() (spread it), lambertDisc(), sphereSource() or emissiveBody().`);
    }
    return emitters.map((emitter, index) => {
        try {
            return normalizeEmitter(emitter);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new Error(emitters.length > 1 ? `emitters[${index}]: ${message}` : message);
        }
    });
}

function normalizeEmitter(emitter: EmitterSpec | undefined): EmitterSpec {
    if (!emitter || typeof emitter !== 'object') {
        throw new Error('Each emitter must come from filament.straight(), filament.helix(), filament.arc(), led.die(), lambertDisc(), sphereSource() or emissiveBody().');
    }
    const spectrum = normalizeSpectrum(emitter.spectrum);
    const power = normalizePower(emitter.power);
    if (emitter.kind === 'surface') {
        if (typeof emitter.body !== 'string' || !emitter.body.trim()) {
            throw new Error('emissiveBody() needs the id of a body.');
        }
        return { kind: 'surface', body: emitter.body, spectrum, power };
    }
    requireRange(emitter.radiusMm, 1e-4, 1e4, 'emitter radius');
    if (emitter.kind === 'tube') {
        requireVec(emitter.a, 'filament from');
        requireVec(emitter.b, 'filament to');
        if (Math.hypot(emitter.b[0] - emitter.a[0], emitter.b[1] - emitter.a[1], emitter.b[2] - emitter.a[2]) <= 0) {
            throw new Error('A filament needs distinct from and to points.');
        }
        return { ...emitter, spectrum, power, a: [...emitter.a], b: [...emitter.b] };
    }
    if (emitter.kind === 'helix') {
        requireVec(emitter.a, 'filament from');
        requireVec(emitter.b, 'filament to');
        const length = Math.hypot(emitter.b[0] - emitter.a[0], emitter.b[1] - emitter.a[1], emitter.b[2] - emitter.a[2]);
        if (length <= 0) {
            throw new Error('A filament needs distinct from and to points.');
        }
        requireRange(emitter.coilRadiusMm, emitter.radiusMm * 1.5, 1e3, 'coil radius (half the coil diameter, at least 1.5 wire radii)');
        requireRange(emitter.pitchMm, emitter.radiusMm * 2.2, 1e3, 'coil pitch (more than the wire diameter)');
        if (length / emitter.pitchMm > 2000) {
            throw new Error(`A coil of ${Math.round(length / emitter.pitchMm)} turns is more than the 2000 the tracer handles.`);
        }
        return { ...emitter, spectrum, power, a: [...emitter.a], b: [...emitter.b] };
    }
    if (emitter.kind === 'arc') {
        requireVec(emitter.center, 'arc centre');
        const uAxis = normalize(emitter.uAxis, 'arc start direction');
        const v = normalize(emitter.vAxis, 'arc sweep direction');
        // Re-orthogonalize, so the shader's frame is orthonormal.
        const along = uAxis[0] * v[0] + uAxis[1] * v[1] + uAxis[2] * v[2];
        const vAxis = normalize([v[0] - along * uAxis[0], v[1] - along * uAxis[1], v[2] - along * uAxis[2]], 'arc sweep direction (parallel to the start direction)');
        requireRange(emitter.arcRadiusMm, emitter.radiusMm * 1.5, 1e4, 'arc radius (at least 1.5 wire radii)');
        requireRange(emitter.sweepDeg, 1e-3, 359.9, 'arc sweep (degrees)');
        return { ...emitter, spectrum, power, center: [...emitter.center], uAxis, vAxis };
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
    if (spectrum?.kind === 'tungsten') {
        requireRange(spectrum.temperatureK, 1000, 3600, 'tungsten temperature (K)');
        return { kind: 'tungsten', temperatureK: spectrum.temperatureK };
    }
    if (spectrum?.kind === 'whiteLed') {
        requireRange(spectrum.cct, 2200, 8000, 'white LED CCT (K)');
        return { kind: 'whiteLed', cct: spectrum.cct };
    }
    if (spectrum?.kind === 'measured') {
        const curve = normalizeSpectral({ kind: 'spectralCurve', points: spectrum.points }, 0, 1e12, 'measuredSpectrum()');
        const points = typeof curve === 'number' ? [] : curve.points;
        if (points.length < 2 || !points.some(([nm, value], index) => value > 0
            && (points[index + 1]?.[0] ?? nm) > BAND_MIN_NM && (points[index - 1]?.[0] ?? nm) < BAND_MAX_NM)) {
            throw new Error(`measuredSpectrum() needs at least two points and some power inside ${BAND_MIN_NM}–${BAND_MAX_NM} nm.`);
        }
        return { kind: 'measured', points };
    }
    throw new Error('The emitter needs a spectrum: planck(temperatureK), tungsten(temperatureK), whiteLed(cct) or measuredSpectrum(points).');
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

function normalizeSensors(sensors: SensorSpec[] | undefined, bodies: BodySpec[]): SensorSpec[] {
    if (!Array.isArray(sensors)) {
        throw new Error('build() must return sensors: [plane(...), farField()], possibly empty.');
    }
    if (sensors.length > MAX_SENSORS) {
        throw new Error(`A world holds at most ${MAX_SENSORS} sensors (got ${sensors.length}).`);
    }
    const ids = new Set<string>();
    const watched = new Set<string>();
    let planes = 0;
    let slices = 0;
    let farFields = 0;
    let cameras = 0;
    const normalized = sensors.map((sensor): SensorSpec => {
        if (!sensor || typeof sensor !== 'object' || typeof sensor.id !== 'string' || !sensor.id) {
            throw new Error('Each sensor needs an id; build them with plane() or farField().');
        }
        if (ids.has(sensor.id)) {
            throw new Error(`Two sensors share the id '${sensor.id}'.`);
        }
        ids.add(sensor.id);
        if (sensor.kind === 'plane') {
            planes += 1;
            slices += sensor.mode === 'absorb' ? 0 : 1;
            return normalizePlane(sensor);
        }
        if (sensor.kind === 'farField') {
            farFields += 1;
            requireRange(sensor.gammaBins, 1, 360, `far field '${sensor.id}' gammaBins`);
            requireRange(sensor.cBins, 1, 720, `far field '${sensor.id}' cBins`);
            return { ...sensor, gammaBins: Math.round(sensor.gammaBins), cBins: Math.round(sensor.cBins) };
        }
        if (sensor.kind === 'camera') {
            cameras += 1;
            return normalizeCamera(sensor);
        }
        if (sensor.kind === 'heat' || sensor.kind === 'glow') {
            if (!bodies.some((body) => body.id === sensor.body)) {
                throw new Error(`${sensor.kind === 'heat' ? 'bodyHeat' : 'bodyGlow'}(): there is no body '${sensor.body}'.`);
            }
            const key = `${sensor.kind} ${sensor.body}`;
            if (watched.has(key)) {
                throw new Error(`Body '${sensor.body}' has two ${sensor.kind} sensors; it can have one.`);
            }
            watched.add(key);
            if (sensor.kind === 'glow' && sensor.side !== 'outside' && sensor.side !== 'inside') {
                throw new Error(`bodyGlow(): side must be 'outside' or 'inside', got '${String(sensor.side)}'.`);
            }
            requireRange(sensor.bins?.[0], 1, MAX_SENSOR_BINS, `${sensor.kind} sensor '${sensor.id}' bins (around)`);
            requireRange(sensor.bins?.[1], 1, MAX_SENSOR_BINS, `${sensor.kind} sensor '${sensor.id}' bins (up)`);
            return { ...sensor, bins: [Math.round(sensor.bins[0]), Math.round(sensor.bins[1])] };
        }
        throw new Error(`Unknown sensor kind '${String((sensor as { kind?: unknown }).kind)}'.`);
    });
    if (planes > MAX_PLANE_SENSORS) {
        throw new Error(`A world holds at most ${MAX_PLANE_SENSORS} plane and slice sensors (got ${planes}).`);
    }
    if (slices > MAX_SLICES) {
        throw new Error(`A world holds at most ${MAX_SLICES} slices (got ${slices}).`);
    }
    if (farFields > 1) {
        throw new Error('A world holds at most one far-field sensor.');
    }
    if (cameras > 1) {
        throw new Error('A world holds at most one camera.');
    }
    if (eventOutputsNeeded({ bodies: [], sensors: normalized, liveView: false }) > MAX_EVENT_OUTPUTS) {
        throw new Error(`A camera takes the room of two slices: with one, a world holds at most ${MAX_SLICES - 2} slices, or a glow sensor in place of one. Without a camera, glow sensors take the room of one slice.`);
    }
    return normalized;
}

function normalizeCamera(sensor: CameraSensorSpec): CameraSensorSpec {
    const label = `camera '${sensor.id}'`;
    requireVec(sensor.position, `${label} position`);
    const forward = normalize(sensor.forward, `${label} forward`);
    const right = normalize(sensor.right, `${label} right`);
    const up = normalize(sensor.up, `${label} up`);
    if (Math.abs(dot3(forward, right)) > 1e-3 || Math.abs(dot3(forward, up)) > 1e-3 || Math.abs(dot3(right, up)) > 1e-3) {
        throw new Error(`${label} axes must be orthogonal; build it with camera().`);
    }
    requireRange(sensor.fovDeg, 1, 170, `${label} fovDeg`);
    requireRange(sensor.distanceMm, 1e-6, 1e9, `${label} distance to its target`);
    requireRange(sensor.resolution?.[0], 8, MAX_SENSOR_BINS, `${label} resolution (width)`);
    requireRange(sensor.resolution?.[1], 8, MAX_SENSOR_BINS, `${label} resolution (height)`);
    return {
        ...sensor,
        forward,
        right,
        up,
        resolution: [Math.round(sensor.resolution[0]), Math.round(sensor.resolution[1])],
    };
}

function normalizePlane(sensor: PlaneSensorSpec): PlaneSensorSpec {
    const label = `plane '${sensor.id}'`;
    if (!['absorb', 'irradiance', 'fluence'].includes(sensor.mode)) {
        throw new Error(`${label} mode must be 'absorb', 'irradiance' or 'fluence'; build it with plane() or slice().`);
    }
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
    if (merged.band !== 'visible' && merged.band !== 'thermal') {
        throw new Error(`trace.band must be 'visible' or 'thermal' (got '${String(merged.band)}').`);
    }
    return {
        maxBounces: Math.round(merged.maxBounces),
        photonBudget: merged.photonBudget,
        seed: Math.round(merged.seed),
        band: merged.band,
        portal: normalizePortal(merged.portal),
    };
}

function normalizePortal(portal: PortalSpec | null | undefined): PortalSpec | null {
    if (portal === null || portal === undefined) {
        return null;
    }
    if (typeof portal !== 'object') {
        throw new Error('trace.portal must come from portal({ center, radiusMm, share }).');
    }
    requireVec(portal.center, 'portal centre');
    requireRange(portal.radiusMm, 1e-4, 1e5, 'portal radius');
    // Below 1, so the cosine law keeps covering every direction (weights stay ≤ 1 / (1 − share)).
    requireRange(portal.share, 0.01, 0.95, 'portal share');
    return { center: [...portal.center], radiusMm: portal.radiusMm, share: portal.share };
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
