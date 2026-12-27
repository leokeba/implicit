import {
    inferOptionStep,
    parseNumericControlOptions,
    snapToNearestOptionValue,
} from '../core/control-options';
import {
    CURVE_INTERPOLATIONS,
    curveUniformNames,
    describeCurvePointsProblem,
    type CurveInterpolation,
    type CurvePoint,
} from '../core/curves';
import type { SceneFieldDefinition, SceneFieldType } from '../core/shaders/types';
import { isField, isShape, type Field } from '../shape-runtime';
import { normalizeSite } from '../sun/site';
import type {
    CurveSpec,
    CurveSpecInput,
    FieldSpecInput,
    NormalizedPostprocessStep,
    PostprocessRef,
    PostprocessStepInput,
    PostprocessTransform,
    ScalarControlSpec,
    ScalarSpecInput,
    SceneManifest,
    SceneManifestInput,
    SceneSlicerConfigInput,
    SceneVariant,
    SceneVariantInput,
} from './types';

export type {
    ToolpathPostprocessContext,
    ToolpathPostprocessLayerSummary,
    ToolpathPostprocessMutablePoint,
    ToolpathPostprocessPoint,
    ToolpathPostprocessPointMetrics,
    ToolpathPostprocessResult,
} from '../core/toolpath-postprocess';
export type { ToolpathSurface, ToolpathSurfaceSample } from '../core/slicer/surface';
export type { CurveInterpolation, CurvePoint } from '../core/curves';
export type { SkyKind, SunSite, SunSiteInput } from '../sun/site';
export type {
    CurveSpec,
    CurveSpecInput,
    FieldSpecInput,
    FieldSpecObject,
    InlinePostprocessStepInput,
    NormalizedPostprocessStep,
    PostprocessRef,
    PostprocessStepInput,
    PostprocessTransform,
    PreprocessFn,
    PreprocessInput,
    PreprocessOutput,
    ScalarControlSpec,
    ScalarSpecInput,
    ScalarSpecObject,
    ScalarSpecTuple,
    SceneExportConfig,
    SceneManifest,
    SceneManifestInput,
    SceneSlicerConfigInput,
    SceneVariant,
    SceneVariantInput,
} from './types';

const SCENE_FIELD_TYPES: ReadonlySet<string> = new Set(['float', 'vec2', 'vec3', 'vec4']);

/** Keys of the slicer block that are preset references, not VaseSlicerSettings values. */
const SLICER_PRESET_KEYS = new Set(['printer', 'filament']);

export function defineScene(input: SceneManifestInput): SceneManifest {
    if (!input || typeof input !== 'object') {
        throw new Error('defineScene(...) expects a configuration object.');
    }

    if (input.preprocess !== undefined && typeof input.preprocess !== 'function') {
        throw new Error('`preprocess` must be a function.');
    }

    if (input.shape !== undefined) {
        if (!isShape(input.shape)) {
            throw new Error('`shape` must be a shape from implicit/shape.');
        }
        if (input.uniforms !== undefined || input.curves !== undefined) {
            throw new Error('A scene with `shape` declares its uniforms with uniform() steps and its curves with curve.y steps, not the `uniforms` or `curves` blocks.');
        }
    }

    const uniforms = normalizeScalarSpecs(input.uniforms, 'uniform');
    const curves = normalizeCurveSpecs(input.curves);
    assertNoUniformClashes(uniforms, curves);
    const fieldSteps: Array<{ key: string; field: Field }> = [];
    const fields = normalizeFieldSpecs(input.fields, fieldSteps);
    if (fieldSteps.length > 0 && input.shape === undefined) {
        throw new Error(`Field '${fieldSteps[0].key}' references a field step, which needs a scene with \`shape\`.`);
    }

    const params = normalizeScalarSpecs(input.params, 'param');
    const variants = normalizeVariants(input.variants);
    assertVariantValues(variants, 'params', params);
    if (input.shape === undefined) {
        // A shape program's uniforms are its uniform() steps, known once it is compiled.
        assertVariantValues(variants, 'uniforms', uniforms);
    }

    return {
        __implicitSceneManifest: true,
        title: typeof input.title === 'string' && input.title.trim().length > 0 ? input.title.trim() : null,
        shape: input.shape ?? null,
        fieldSteps,
        uniforms,
        params,
        fields,
        curves,
        ...normalizeSlicerConfig(input.slicer),
        variants,
        site: input.site === undefined ? null : normalizeSite(input.site),
        preprocess: input.preprocess ?? null,
        postprocess: normalizePostprocessSteps(input.postprocess),
        export: { ...(input.export ?? {}) },
    };
}

function normalizeSlicerConfig(input: SceneSlicerConfigInput | undefined): Pick<SceneManifest, 'slicer' | 'printer' | 'filament'> {
    const slicer: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input ?? {})) {
        if (!SLICER_PRESET_KEYS.has(key) && value !== undefined) {
            slicer[key] = value;
        }
    }
    return {
        slicer: slicer as SceneManifest['slicer'],
        printer: readPresetRef(input?.printer),
        filament: readPresetRef(input?.filament),
    };
}

function normalizeVariants(input: Record<string, SceneVariantInput> | undefined): SceneVariant[] {
    return Object.entries(input ?? {}).map(([key, variant]) => {
        const name = key.trim();
        if (!name || !variant || typeof variant !== 'object') {
            throw new Error(`Variant '${key}' needs a name and an object of uniforms, params or slicer settings.`);
        }
        return {
            name,
            uniforms: { ...(variant.uniforms ?? {}) },
            params: { ...(variant.params ?? {}) },
            ...normalizeSlicerConfig(variant.slicer),
        };
    });
}

/** Every value a variant sets must be declared, and within its declared range: clamping it would print another size than the file says. */
export function assertVariantValues(variants: SceneVariant[], scope: 'uniforms' | 'params', specs: ScalarControlSpec[]): void {
    for (const variant of variants) {
        for (const [key, value] of Object.entries(variant[scope])) {
            const spec = specs.find((candidate) => candidate.key === key);
            const kind = scope === 'uniforms' ? 'uniform' : 'param';
            if (!spec) {
                throw new Error(`Variant '${variant.name}' sets ${kind} '${key}', which the scene does not declare.`);
            }
            if (!Number.isFinite(value)) {
                throw new Error(`Variant '${variant.name}': ${kind} '${key}' must be a finite number.`);
            }
            if (spec.options ? !spec.options.some((option) => option.value === value) : spec.hasControl && (value < spec.min || value > spec.max)) {
                throw new Error(`Variant '${variant.name}': ${kind} '${key}' = ${value} is not ${spec.options ? 'one of its options' : `within ${spec.min} to ${spec.max}`}.`);
            }
        }
    }
}

export function usePostprocess(script: string, params: Record<string, number> = {}): PostprocessRef {
    if (typeof script !== 'string' || script.trim().length === 0) {
        throw new Error('usePostprocess(script, params?) expects a script id or relative module path.');
    }

    return {
        kind: 'postprocess-ref',
        script: script.trim(),
        params: { ...params },
    };
}

/**
 * Normalizes a `controls` record exported by a postprocess script into
 * full control specs (same shorthands as manifest uniforms/params).
 */
export function normalizeControls(specs: Record<string, ScalarSpecInput> | undefined): ScalarControlSpec[] {
    return normalizeScalarSpecs(specs, 'param');
}

export function isSceneManifest(value: unknown): value is SceneManifest {
    return Boolean(value && typeof value === 'object' && (value as SceneManifest).__implicitSceneManifest === true);
}

/** Manifest used when a scene has no scene.ts (or an empty one). */
export function emptySceneManifest(): SceneManifest {
    return defineScene({});
}

/** One uniform spec, as the manifest's `uniforms` block normalizes it (also used for uniform() steps). */
export function normalizeUniformSpec(key: string, spec: ScalarSpecInput): ScalarControlSpec {
    return normalizeScalarSpec(key, spec, 'uniform');
}

function normalizeScalarSpecs(
    specs: Record<string, ScalarSpecInput> | undefined,
    kind: 'uniform' | 'param',
): ScalarControlSpec[] {
    if (!specs) {
        return [];
    }

    return Object.entries(specs).map(([key, spec]) => normalizeScalarSpec(key, spec, kind));
}

function normalizeScalarSpec(key: string, input: ScalarSpecInput, kind: 'uniform' | 'param'): ScalarControlSpec {
    const trimmedKey = key.trim();
    if (!trimmedKey || (kind === 'uniform' && !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(trimmedKey))) {
        throw new Error(`Invalid ${kind} name '${key}'.`);
    }

    const spec = expandScalarSpec(trimmedKey, input, kind);
    const options = parseNumericControlOptions(spec.options);
    const hasOptions = options.length > 0;

    let min = readFiniteNumber(spec.min);
    let max = readFiniteNumber(spec.max);
    let step = readFiniteNumber(spec.step);

    if (hasOptions) {
        min = Math.min(...options.map((option) => option.value));
        max = Math.max(...options.map((option) => option.value));
        step = step ?? inferOptionStep(options);
    }

    const defaultValue = readFiniteNumber(spec.default);
    if (defaultValue === null) {
        throw new Error(`${capitalize(kind)} '${trimmedKey}' is missing a finite default value.`);
    }

    const hasControl = hasOptions || (min !== null && max !== null && max > min);
    if (!hasControl) {
        return {
            key: trimmedKey,
            label: spec.label?.trim() || deriveLabel(trimmedKey),
            defaultValue,
            min: defaultValue,
            max: defaultValue,
            step: 1,
            section: spec.section?.trim() || 'Scene Parameters',
            description: spec.description?.trim() || undefined,
            hasControl: false,
        };
    }

    if (min === null || max === null || max <= min) {
        throw new Error(`${capitalize(kind)} '${trimmedKey}' has an invalid range (min ${spec.min}, max ${spec.max}).`);
    }

    const resolvedStep = step !== null && step > 0 ? step : deriveStep(min, max);
    const clampedDefault = hasOptions
        ? snapToNearestOptionValue(defaultValue, options)
        : Math.min(max, Math.max(min, defaultValue));

    return {
        key: trimmedKey,
        label: spec.label?.trim() || deriveLabel(trimmedKey),
        defaultValue: clampedDefault,
        min,
        max,
        step: resolvedStep,
        section: spec.section?.trim() || 'Scene Parameters',
        description: spec.description?.trim() || undefined,
        options: hasOptions ? options : undefined,
        hasControl: true,
    };
}

function expandScalarSpec(key: string, input: ScalarSpecInput, kind: 'uniform' | 'param'): {
    default: number;
    min?: number;
    max?: number;
    step?: number;
    label?: string;
    section?: string;
    description?: string;
    options?: unknown;
} {
    if (typeof input === 'number') {
        return { default: input };
    }

    if (Array.isArray(input)) {
        const [defaultValue, min, max, step] = input;
        if (input.length < 3) {
            throw new Error(`${capitalize(kind)} '${key}' tuple must be [default, min, max, step?].`);
        }
        return { default: defaultValue, min, max, step };
    }

    if (input && typeof input === 'object') {
        return input;
    }

    throw new Error(`${capitalize(kind)} '${key}' must be a number, a [default, min, max, step?] tuple, or a spec object.`);
}

function normalizeFieldSpecs(
    specs: Record<string, FieldSpecInput> | undefined,
    fieldSteps: Array<{ key: string; field: Field }>,
): SceneFieldDefinition[] {
    if (!specs) {
        return [];
    }

    return Object.entries(specs).map(([key, input]) => {
        const trimmedKey = key.trim();
        const spec = typeof input === 'string' || isField(input) ? { fn: input } : input;
        if (trimmedKey && spec && isField(spec.fn)) {
            fieldSteps.push({ key: trimmedKey, field: spec.fn });
        } else if (!trimmedKey || !spec || typeof spec.fn !== 'string' || spec.fn.trim().length === 0) {
            throw new Error(`Field '${key}' must name a GLSL function or a field step via 'fn'.`);
        }

        const type = spec.type ?? 'float';
        if (!SCENE_FIELD_TYPES.has(type)) {
            throw new Error(`Field '${trimmedKey}' has invalid type '${type}'.`);
        }

        const minValue = readFiniteNumber(spec.min) ?? -1;
        const maxValue = readFiniteNumber(spec.max) ?? 1;
        if (maxValue <= minValue) {
            throw new Error(`Field '${trimmedKey}' has an invalid range (min ${minValue}, max ${maxValue}).`);
        }

        return {
            key: trimmedKey,
            label: spec.label?.trim() || deriveLabel(trimmedKey),
            // A field step's function name is generated by the compiler.
            fn: typeof spec.fn === 'string' ? spec.fn.trim() : '',
            type: type as SceneFieldType,
            minValue,
            maxValue,
            description: spec.description?.trim() || undefined,
        };
    });
}

function normalizeCurveSpecs(specs: Record<string, CurveSpecInput> | undefined): CurveSpec[] {
    if (!specs) {
        return [];
    }

    return Object.entries(specs).map(([key, input]) => {
        const trimmedKey = key.trim();
        if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(trimmedKey) || trimmedKey.startsWith('gl_') || trimmedKey.includes('__') || trimmedKey.endsWith('_')) {
            // '__' is reserved in GLSL, and a trailing '_' would put one in '<key>_t0'.
            throw new Error(`Invalid curve name '${key}': it becomes a GLSL function name.`);
        }
        if (!input || typeof input !== 'object') {
            throw new Error(`Curve '${trimmedKey}' must be an object with points.`);
        }

        const problem = describeCurvePointsProblem(input.points);
        if (problem) {
            throw new Error(`Curve '${trimmedKey}' ${problem}.`);
        }

        const interpolation = input.interpolation ?? 'smooth';
        if (!CURVE_INTERPOLATIONS.includes(interpolation)) {
            throw new Error(`Curve '${trimmedKey}' has invalid interpolation '${interpolation}' (use ${CURVE_INTERPOLATIONS.map((name) => `'${name}'`).join(' or ')}).`);
        }

        const min = readFiniteNumber(input.min);
        const max = readFiniteNumber(input.max);
        if (min !== null && max !== null && max <= min) {
            throw new Error(`Curve '${trimmedKey}' has an invalid range (min ${min}, max ${max}).`);
        }

        return {
            key: trimmedKey,
            label: input.label?.trim() || deriveLabel(trimmedKey),
            section: input.section?.trim() || 'Curves',
            description: input.description?.trim() || undefined,
            points: input.points.map(([t, value]): CurvePoint => [t, value]),
            interpolation: interpolation as CurveInterpolation,
            min,
            max,
        };
    });
}

/** Curve functions and their point uniforms share the GLSL namespace with manifest uniforms. */
function assertNoUniformClashes(uniforms: ScalarControlSpec[], curves: CurveSpec[]): void {
    const taken = new Map<string, string>();
    for (const spec of uniforms) {
        taken.set(spec.key, `uniform '${spec.key}'`);
    }
    for (const curve of curves) {
        for (const name of [curve.key, ...curveUniformNames(curve.key, curve.points.length)]) {
            const owner = taken.get(name);
            if (owner) {
                throw new Error(`Curve '${curve.key}' needs the GLSL name '${name}', which ${owner} already uses.`);
            }
            taken.set(name, `curve '${curve.key}'`);
        }
    }
}

function normalizePostprocessSteps(steps: PostprocessStepInput[] | undefined): NormalizedPostprocessStep[] {
    if (!steps) {
        return [];
    }

    if (!Array.isArray(steps)) {
        throw new Error('`postprocess` must be an array of steps.');
    }

    return steps.map((step, index) => {
        if (typeof step === 'function') {
            return { kind: 'inline' as const, name: `step ${index + 1}`, transform: step };
        }

        if (step && typeof step === 'object' && (step as PostprocessRef).kind === 'postprocess-ref') {
            const ref = step as PostprocessRef;
            return { ...ref, params: { ...ref.params } };
        }

        if (step && typeof step === 'object' && typeof (step as { transform?: unknown }).transform === 'function') {
            const inline = step as { name?: string; transform: PostprocessTransform };
            return {
                kind: 'inline' as const,
                name: typeof inline.name === 'string' && inline.name.trim().length > 0 ? inline.name.trim() : `step ${index + 1}`,
                transform: inline.transform,
            };
        }

        throw new Error(`Postprocess step ${index + 1} must be usePostprocess(...), a transform function, or { name, transform }.`);
    });
}

function readPresetRef(value: unknown): string | null {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function deriveLabel(key: string): string {
    const withoutUniformPrefix = key.replace(/^u(?=[A-Z])/, '');
    const withSpaces = withoutUniformPrefix
        .replace(/([a-z\d])([A-Z])/g, '$1 $2')
        .replace(/[_-]+/g, ' ')
        .trim();
    if (!withSpaces) {
        return key;
    }

    return withSpaces
        .split(/\s+/)
        .map((token) => token.charAt(0).toUpperCase() + token.slice(1))
        .join(' ');
}

function deriveStep(min: number, max: number): number {
    const span = max - min;
    const rough = span / 100;
    const magnitude = Math.pow(10, Math.floor(Math.log10(rough)));
    const residual = rough / magnitude;
    const nice = residual >= 5 ? 5 : residual >= 2 ? 2 : 1;
    return nice * magnitude;
}

function readFiniteNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function capitalize(value: string): string {
    return value.charAt(0).toUpperCase() + value.slice(1);
}
