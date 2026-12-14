import { SCENE_ENTRY_FILES } from '../core/scene-manifest';
import type { SceneBundle } from '../core/shader-pipeline';
import { setManifestScalarDefault } from '../core/source-edit';
import type { SceneConfigView } from '../studio/types';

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
 * scene manifest. The edit applies to the working copy of the manifest, so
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

    const value = scope === 'uniform' ? config.uniformValues[key] : config.paramValues[key];
    const edit = setManifestScalarDefault({
        source: bundle.files[fileName] ?? '',
        fileName,
        scope: scope === 'uniform' ? 'uniforms' : 'params',
        key,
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
            summary: `${label} = ${formatSummaryValue(value)}`,
        },
    };
}

function formatSummaryValue(value: number): string {
    return String(Number(value.toPrecision(6)));
}
