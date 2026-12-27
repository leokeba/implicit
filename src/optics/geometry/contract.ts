/**
 * The only thing optics knows about geometry (OPTICS-PLAN.md section 4.2).
 *
 * Nothing under src/optics/ imports scenes, manifests, the slicer or the
 * studio controller. A provider on the core side turns whatever it owns into
 * GeometryModules and pushes updates through a GeometryListener.
 */

import type { StepBands } from '../../core/gl/step-bands';

export type Vec3 = [number, number, number];

export interface GeometryBounds {
    min: Vec3;
    max: Vec3;
}

/**
 * How optics reads the distance field.
 *
 * - `solid`: d < 0 is material, kept inside `bounds` (a scene field may be
 *   unbounded outside its print domain).
 * - `shell`: the printed reading of a vase: a wall of `thicknessMm` centred
 *   on d = 0, kept inside `bounds`, plus an optional solid floor of
 *   `floorMm` at the bottom of the bounds.
 */
export type GeometryForm =
    | { kind: 'solid' }
    | { kind: 'shell'; thicknessMm: number; floorMm: number };

export interface GeometryModule {
    /** Stable id within its provider, e.g. 'scene:lamp_shade'. */
    id: string;
    title: string;
    /**
     * GLSL ES 3.00 source: global functions and consts only. No `main`, no
     * `#version`, no `uniform` declarations (they come from `uniforms`).
     * Defines `float <entry>(vec3 p)` with p in module units.
     */
    glsl: string;
    entry: string;
    /** Float uniforms the source reads, with the values to use. */
    uniforms: Record<string, number>;
    /**
     * vec4 array uniforms the source reads (`uniform vec4 name[length / 4]`),
     * as flat values: a shape program's packed slots.
     */
    uniformArrays: Record<string, number[]>;
    /** Multiply module units by this to get millimetres. */
    unitsToMm: number;
    /** Axis-aligned bounds of the geometry, in module units. */
    bounds: GeometryBounds;
    form: GeometryForm;
    /**
     * Lipschitz bound of `entry` (1 = exact distance); a value, so it can
     * follow a slider. Null while the provider still measures it: the
     * module comes again with it, and is not to be traced before.
     */
    lipschitz: number | null;
    /** The bound per height band of `bounds` (module units), each at most `lipschitz`, when known. */
    lipschitzBands: StepBands | null;
    /** Content hash of everything above, recorded with results. */
    hash: string;
}

/** What a value-only update carries: no recompile needed. */
export type GeometryValues = Pick<GeometryModule, 'uniforms' | 'uniformArrays' | 'unitsToMm' | 'bounds' | 'form' | 'lipschitz' | 'lipschitzBands' | 'hash'>;

export interface GeometryListener {
    /** Structure changed (source, entry, uniform set): the world shader recompiles. */
    onModule(module: GeometryModule): void;
    /** Only values changed: new uniforms, same program. */
    onValues(values: GeometryValues): void;
    /** The provider cannot produce a module right now (manifest or GLSL error). */
    onError(message: string): void;
}

export interface GeometrySubscription {
    close(): void;
}

/** A source of geometry that follows whatever the user has open. */
export interface GeometryFeed {
    subscribe(listener: GeometryListener): GeometrySubscription;
}

/**
 * A scene a study names, resolved from its committed files: the manifest's
 * defaults (through its preprocess()) with only these uniforms set, so the
 * result does not depend on what is open in the studio.
 */
export interface PinnedGeometryRequest {
    sceneId: string;
    form: 'printed' | 'solid';
    uniforms: Record<string, number>;
    /** The printed line width, in place of the one the scene is configured with. */
    beadMm: number | null;
}

/**
 * A study's shape program (`shapeBody()`): `implicit/shape` IR in mm,
 * compiled on the core side, so optics sees only its GLSL.
 */
export interface ShapeGeometryRequest {
    /** The shape's IR, as `implicit/shape` builds it; checked by the compiler. */
    shape: unknown;
    /** GLSL functions the shape's `glsl.field` steps call. */
    helpers: string;
    /** Where the material is kept, mm; the analytic bound holds inside it. */
    boundsMm: GeometryBounds;
    /** A declared bound: the larger of it and the analytic one is used, and it stands in when there is none. */
    lipschitz: number | null;
}

/** Every scene by id, and the shape compiler; the provider lives on the core side. */
export interface GeometryLibrary {
    /** Throws with a readable message when the scene is missing or broken. */
    resolve(request: PinnedGeometryRequest): GeometryModule;
    /** A solid module, in mm; throws with a readable message when the shape cannot compile or has no bound. */
    compileShape(request: ShapeGeometryRequest): GeometryModule & { lipschitz: number };
    /** Called whenever scene sources or presets change, or a bound has been measured, so resolutions may differ. */
    subscribe(listener: () => void): () => void;
}

/** Fields of a module that require recompiling when they change. */
export function geometryStructureKey(module: GeometryModule): string {
    const arrays = Object.entries(module.uniformArrays).map(([name, values]) => `${name}[${values.length}]`).sort();
    return `${module.entry}\n${Object.keys(module.uniforms).sort().join(',')}\n${arrays.join(',')}\n${module.glsl}`;
}
