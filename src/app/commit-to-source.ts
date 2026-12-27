import { SCENE_ENTRY_FILES } from '../core/scene-manifest';
import { SCENE_GLSL_FILE, type SceneBundle } from '../core/shader-pipeline';
import type { CurvePoint } from '../core/curves';
import { setManifestBlock, setManifestCurvePoints, setManifestScalarDefault, setManifestVariant, setNumberLiteral, setPointsArray } from '../core/source-edit';
import type { ShapeCurveStep } from '../core/shape/handles';
import type { ShapeFeatureList } from '../core/shape/features';
import { applyShapeEdit, type ShapeEdit } from '../core/shape/structure-edit';
import type { SourceSpan } from '../core/shape/steps';
import type { SceneConfigView } from '../studio/types';
import type { SceneVariant, SunSite } from '../scene-runtime';

export type CommitToSourceScope = 'uniform' | 'param';

export interface CommitToSourcePlan {
    sceneId: string;
    fileName: string;
    /** The manifest's new text. */
    source: string;
    /** For status messages, e.g. 'Pitch = 0.25'. */
    summary: string;
}

/**
 * Plans "commit to source" (SHAPE-AUTHORING-PLAN.md Phase S1): the session
 * value of an overridden uniform or param, written as its default in the
 * scene manifest, or into the active variant when that sets it. The edit applies to the working copy of the manifest, so
 * unsaved editor changes are kept. Returns a readable reason when the value
 * cannot be committed.
 */
export function planCommitToSource(
    bundle: SceneBundle | null,
    config: SceneConfigView,
    scope: CommitToSourceScope,
    key: string,
): { ok: true; plan: CommitToSourcePlan } | { ok: false; reason: string } {
    if (!bundle) {
        return { ok: false, reason: 'No scene is active.' };
    }

    const control = scope === 'uniform'
        ? config.uniformControls.find((candidate) => candidate.key === key)
        : config.paramControls.find((candidate) => candidate.key === key);
    const label = control?.label ?? key;
    const overridden = scope === 'uniform' ? config.overriddenUniformKeys : config.overriddenParamKeys;
    if (!control || !overridden.includes(key)) {
        return { ok: false, reason: `${label} has no session value to commit.` };
    }
    if (scope === 'uniform' && config.preprocessUniformKeys.includes(key)) {
        return {
            ok: false,
            reason: `${label} is computed by preprocess() in the manifest, so its default never shows. Change preprocess() instead.`,
        };
    }

    const fileName = SCENE_ENTRY_FILES.find((name) => typeof bundle.files[name] === 'string');
    if (!fileName) {
        return { ok: false, reason: `${bundle.id} has no scene.ts to write ${label} into.` };
    }

    const heldByVariant = config.variant !== null && key in (scope === 'uniform' ? config.variant.uniforms : config.variant.params);
    const value = scope === 'uniform' ? config.uniformValues[key] : config.paramValues[key];
    const edit = setManifestScalarDefault({
        source: bundle.files[fileName] ?? '',
        fileName,
        scope: scope === 'uniform' ? 'uniforms' : 'params',
        key,
        variant: heldByVariant ? config.variant?.name : undefined,
        value,
        // An option's value is written as is; a slider's is rounded to its step.
        step: control.options && control.options.length > 0 ? undefined : control.step,
    });
    if (!edit.ok) {
        return { ok: false, reason: edit.reason };
    }

    return {
        ok: true,
        plan: {
            sceneId: bundle.id,
            fileName,
            source: edit.source,
            summary: `${label} = ${formatSummaryValue(value)}${heldByVariant ? ` in variant '${config.variant?.name}'` : ''}`,
        },
    };
}

/** Plans writing a variant into the manifest's `variants` block, replacing one of the same name. */
export function planVariantEdit(
    bundle: SceneBundle | null,
    variant: SceneVariant,
): { ok: true; plan: CommitToSourcePlan } | { ok: false; reason: string } {
    if (!bundle) {
        return { ok: false, reason: 'No scene is active.' };
    }
    const fileName = SCENE_ENTRY_FILES.find((name) => typeof bundle.files[name] === 'string');
    if (!fileName) {
        return { ok: false, reason: `${bundle.id} has no scene.ts to write a variant into.` };
    }
    const edit = setManifestVariant({
        source: bundle.files[fileName] ?? '',
        fileName,
        name: variant.name,
        blocks: {
            uniforms: variant.uniforms,
            params: variant.params,
            slicer: {
                ...(variant.printer ? { printer: variant.printer } : {}),
                ...(variant.filament ? { filament: variant.filament } : {}),
                ...variant.slicer,
            },
        },
    });
    return edit.ok
        ? { ok: true, plan: { sceneId: bundle.id, fileName, source: edit.source, summary: `Variant '${variant.name}'` } }
        : edit;
}

/** Plans writing the Sun workbench's settings into the manifest's `site` block. */
export function planSiteEdit(bundle: SceneBundle | null, site: SunSite): { ok: true; plan: CommitToSourcePlan } | { ok: false; reason: string } {
    if (!bundle) {
        return { ok: false, reason: 'No scene is active.' };
    }
    const fileName = SCENE_ENTRY_FILES.find((name) => typeof bundle.files[name] === 'string');
    if (!fileName) {
        return { ok: false, reason: `${bundle.id} has no scene.ts to write its site into.` };
    }
    const edit = setManifestBlock({ source: bundle.files[fileName] ?? '', fileName, name: 'site', values: { ...site } });
    return edit.ok ? { ok: true, plan: { sceneId: bundle.id, fileName, source: edit.source, summary: 'The site' } } : edit;
}

/**
 * Plans writing a curve's points into the scene manifest, rounded to about
 * a thousandth of the curve's extent.
 */
export function planCurveEdit(
    bundle: SceneBundle | null,
    config: SceneConfigView,
    key: string,
    points: CurvePoint[],
): { ok: true; plan: CommitToSourcePlan } | { ok: false; reason: string } {
    if (!bundle) {
        return { ok: false, reason: 'No scene is active.' };
    }
    const curve = config.curves.find((candidate) => candidate.key === key);
    if (!curve) {
        return { ok: false, reason: `The active scene has no curve '${key}'.` };
    }
    const fileName = SCENE_ENTRY_FILES.find((name) => typeof bundle.files[name] === 'string');
    if (!fileName) {
        return { ok: false, reason: `${bundle.id} has no scene.ts to write curve '${key}' into.` };
    }

    const ts = points.map(([t]) => t);
    const values = points.map(([, value]) => value);
    const valueSpan = curve.min !== null && curve.max !== null
        ? curve.max - curve.min
        : Math.max(Math.max(...values) - Math.min(...values), Math.abs(Math.max(...values)));
    const edit = setManifestCurvePoints({
        source: bundle.files[fileName] ?? '',
        fileName,
        key,
        points,
        tStep: resolutionOf(Math.max(...ts) - Math.min(...ts)),
        valueStep: resolutionOf(valueSpan),
    });
    if (!edit.ok) {
        return { ok: false, reason: edit.reason };
    }

    return {
        ok: true,
        plan: {
            sceneId: bundle.id,
            fileName,
            source: edit.source,
            summary: `Curve ${curve.label} (${points.length} points)`,
        },
    };
}

/** About a thousandth of `span`, as a power of ten (the curve editor rounds to the same). */
function resolutionOf(span: number): number {
    return Math.pow(10, Math.floor(Math.log10(Math.max(span, 1e-9))) - 3);
}

function formatSummaryValue(value: number): string {
    return String(Number(value.toPrecision(6)));
}

/** One number literal of a shape program, as the feature list holds it. */
export interface LiteralEditTarget {
    /** For the status message: 'nose · halfHeight'. */
    label: string;
    span: SourceSpan;
    text: string;
}

/**
 * Plans writing one number literal of a shape program (the feature list's
 * edits). The edit applies to the scene's working copy, which must still
 * hold the text the feature list was built from.
 */
export function planLiteralEdit(
    bundle: SceneBundle | null,
    features: ShapeFeatureList | null,
    target: LiteralEditTarget,
    value: number,
    step?: number,
): { ok: true; plan: CommitToSourcePlan } | { ok: false; reason: string } {
    if (!bundle || !features) {
        return { ok: false, reason: 'The active scene is not a shape program.' };
    }
    const source = bundle.files[features.fileName];
    if (typeof source !== 'string' || source !== features.source) {
        return { ok: false, reason: `${features.fileName} changed since the feature list was built; try again.` };
    }
    const edit = setNumberLiteral({ source, fileName: features.fileName, span: target.span, expected: target.text, value, step });
    if (!edit.ok) {
        return { ok: false, reason: edit.reason };
    }
    return {
        ok: true,
        plan: {
            sceneId: bundle.id,
            fileName: features.fileName,
            source: edit.source,
            summary: `${target.label} = ${formatSummaryValue(value)}`,
        },
    };
}

/**
 * Plans a structural edit of a shape program (the Shape tab's menus): the
 * edit applies to the scene's working copy, which must still hold the text
 * the feature list was built from. `select` names the steps to select after.
 */
export function planShapeEdit(
    bundle: SceneBundle | null,
    features: ShapeFeatureList | null,
    edit: ShapeEdit,
): { ok: true; plan: CommitToSourcePlan; select: string[] | null } | { ok: false; reason: string } {
    if (!bundle || !features) {
        return { ok: false, reason: 'The active scene is not a shape program.' };
    }
    const source = bundle.files[features.fileName];
    if (typeof source !== 'string' || source !== features.source) {
        return { ok: false, reason: `${features.fileName} changed since the feature list was built; try again.` };
    }
    const result = applyShapeEdit({ source, fileName: features.fileName, glsl: bundle.files[SCENE_GLSL_FILE] ?? '' }, edit);
    if (!result.ok) {
        return { ok: false, reason: result.reason };
    }
    return {
        ok: true,
        plan: { sceneId: bundle.id, fileName: features.fileName, source: result.source, summary: result.summary },
        select: result.select,
    };
}

/**
 * Plans writing a `curve.y` step's points (the Shape tab's curve editor),
 * rounded like the manifest curves: about a thousandth of each extent.
 */
export function planShapeCurveEdit(
    bundle: SceneBundle | null,
    features: ShapeFeatureList | null,
    curve: ShapeCurveStep,
    points: CurvePoint[],
): { ok: true; plan: CommitToSourcePlan } | { ok: false; reason: string } {
    if (!bundle || !features) {
        return { ok: false, reason: 'The active scene is not a shape program.' };
    }
    if (!curve.array) {
        return { ok: false, reason: `The points of ${curve.name} are not written as literals, so they can only be edited in the code.` };
    }
    const source = bundle.files[features.fileName];
    if (typeof source !== 'string' || source !== features.source) {
        return { ok: false, reason: `${features.fileName} changed since the feature list was built; try again.` };
    }
    const ts = points.map(([t]) => t);
    const values = points.map(([, value]) => value);
    const edit = setPointsArray({
        source,
        fileName: features.fileName,
        span: curve.array.span,
        expected: curve.array.text,
        points,
        tStep: resolutionOf(Math.max(...ts) - Math.min(...ts)),
        valueStep: resolutionOf(Math.max(Math.max(...values) - Math.min(...values), Math.abs(Math.max(...values)))),
    });
    if (!edit.ok) {
        return { ok: false, reason: edit.reason };
    }
    return {
        ok: true,
        plan: { sceneId: bundle.id, fileName: features.fileName, source: edit.source, summary: `Curve ${curve.name} (${points.length} points)` },
    };
}
