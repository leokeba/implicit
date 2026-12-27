import type { NumericControlOption } from '../core/control-options';
import type { CurveInterpolation, CurvePoint } from '../core/curves';
import type { SceneFieldDefinition, SceneFieldType } from '../core/shaders/types';
import type { VaseSlicerSettings } from '../core/slicer';
import type { Field, Shape } from '../shape-runtime';
import type { SunSite, SunSiteInput } from '../sun/site';
import type {
    ToolpathPostprocessContext,
    ToolpathPostprocessMutablePoint,
    ToolpathPostprocessResult,
} from '../core/toolpath-postprocess';

/** [default, min, max, step?] */
export type ScalarSpecTuple = [number, number, number] | [number, number, number, number];

export interface ScalarSpecObject {
    default: number;
    min?: number;
    max?: number;
    step?: number;
    label?: string;
    section?: string;
    description?: string;
    options?: Array<number | string | NumericControlOption>;
}

/**
 * A bare number declares a fixed value with no inspector control.
 * A tuple or object with min/max gets a slider.
 */
export type ScalarSpecInput = number | ScalarSpecTuple | ScalarSpecObject;

export interface FieldSpecObject {
    /** A GLSL function name (`float fn(vec3 p)`), or a field step of a shape program. */
    fn: string | Field;
    type?: SceneFieldType;
    min?: number;
    max?: number;
    label?: string;
    description?: string;
}

/** A bare string or field is shorthand for `{ fn }`. */
export type FieldSpecInput = string | Field | FieldSpecObject;

/**
 * A profile curve, edited by dragging its points in the inspector. The key
 * names a GLSL function `float <key>(float t)` that scene.glsl can call; the
 * curve holds its end values outside its points.
 */
export interface CurveSpecInput {
    /** [t, value] pairs, t strictly increasing; 2 to 24 points. */
    points: CurvePoint[];
    /** 'smooth' (default): monotone cubic, never overshoots its points. 'linear': straight segments. */
    interpolation?: CurveInterpolation;
    /** Range the editor keeps values in, e.g. min: 0 for a radius. */
    min?: number;
    max?: number;
    label?: string;
    section?: string;
    description?: string;
}

export interface SceneSlicerConfigInput extends Partial<VaseSlicerSettings> {
    /** Printer model preset id, e.g. 'prusa-mk4s'. */
    printer?: string;
    /** Filament profile preset id, e.g. 'petg-generic'. */
    filament?: string;
}

/**
 * One named configuration of the scene: a part of a set, a size, a material.
 * Its values stand in for the manifest's own, below preprocess() and the
 * session's overrides, exactly as if the defaults had been written so.
 */
export interface SceneVariantInput {
    uniforms?: Record<string, number>;
    params?: Record<string, number>;
    /** Laid over the manifest's slicer block, key by key. */
    slicer?: SceneSlicerConfigInput;
}

export interface PreprocessInput {
    params: Record<string, number>;
    uniforms: Record<string, number>;
    /** Settings resolved so far: defaults -> presets -> static slicer block. */
    slicer: VaseSlicerSettings;
}

export interface PreprocessOutput {
    slicer?: Partial<VaseSlicerSettings>;
    uniforms?: Record<string, number>;
}

export type PreprocessFn = (input: PreprocessInput) => PreprocessOutput | void;

export type PostprocessTransform = (
    context: ToolpathPostprocessContext,
) => void | ToolpathPostprocessMutablePoint[] | ToolpathPostprocessResult;

/** Reference to a generic script (by id) or scene-local module (by relative path). */
export interface PostprocessRef {
    kind: 'postprocess-ref';
    script: string;
    params: Record<string, number>;
}

export interface InlinePostprocessStepInput {
    name?: string;
    transform: PostprocessTransform;
}

export type PostprocessStepInput = PostprocessRef | InlinePostprocessStepInput | PostprocessTransform;

export type NormalizedPostprocessStep =
    | PostprocessRef
    | { kind: 'inline'; name: string; transform: PostprocessTransform };

export interface SceneExportConfig {
    /**
     * Extra filename segment, templated with scene params:
     * '{paramKey}' inserts the value, plus {part}/{part1}/{count} helpers
     * driven by partIndex/partCount params when present.
     */
    filenameSuffix?: string;
}

export interface SceneManifestInput {
    title?: string;
    /**
     * A shape program (`implicit/shape`): the compiler provides mapScene, and
     * scene.glsl, if any, holds helpers for glsl.* steps. Such a scene
     * declares uniforms with uniform() steps, not the `uniforms` block.
     */
    shape?: Shape;
    uniforms?: Record<string, ScalarSpecInput>;
    fields?: Record<string, FieldSpecInput>;
    curves?: Record<string, CurveSpecInput>;
    params?: Record<string, ScalarSpecInput>;
    slicer?: SceneSlicerConfigInput;
    /** Named configurations, picked beside the scene in the top bar; the key is the name shown. */
    variants?: Record<string, SceneVariantInput>;
    /** Where the scene stands as a real structure, and when: what the Sun workbench opens with. */
    site?: SunSiteInput;
    preprocess?: PreprocessFn;
    postprocess?: PostprocessStepInput[];
    export?: SceneExportConfig;
}

/** Normalized scalar input (uniform or param) with derived UI metadata. */
export interface ScalarControlSpec {
    key: string;
    label: string;
    defaultValue: number;
    min: number;
    max: number;
    step: number;
    section: string;
    description?: string;
    options?: NumericControlOption[];
    /** False when the author gave a bare number: fixed value, no slider. */
    hasControl: boolean;
}

export interface CurveSpec {
    /** Also the GLSL function name. */
    key: string;
    label: string;
    section: string;
    description?: string;
    points: CurvePoint[];
    interpolation: CurveInterpolation;
    min: number | null;
    max: number | null;
}

export interface SceneVariant {
    name: string;
    uniforms: Record<string, number>;
    params: Record<string, number>;
    slicer: Partial<VaseSlicerSettings>;
    printer: string | null;
    filament: string | null;
}

export interface SceneManifest {
    /** Brand marker so evaluators can recognize a defineScene result. */
    readonly __implicitSceneManifest: true;
    title: string | null;
    /** The shape program's root, or null for a GLSL scene. */
    shape: Shape | null;
    /** Fields backed by field steps; their `fn` in `fields` is filled in by the compiler. */
    fieldSteps: Array<{ key: string; field: Field }>;
    /** Ordered uniform specs; key is the exact GLSL uniform identifier. */
    uniforms: ScalarControlSpec[];
    /** Ordered script-side parameter specs. */
    params: ScalarControlSpec[];
    fields: SceneFieldDefinition[];
    curves: CurveSpec[];
    slicer: Partial<VaseSlicerSettings>;
    printer: string | null;
    filament: string | null;
    variants: SceneVariant[];
    site: SunSite | null;
    preprocess: PreprocessFn | null;
    postprocess: NormalizedPostprocessStep[];
    export: SceneExportConfig;
}
