import * as sceneRuntime from '../scene-runtime';
import { defineScene, emptySceneManifest, isSceneManifest } from '../scene-runtime';
import type { SceneManifest, SceneManifestInput } from '../scene-runtime';
import { evaluateFolderModule, resolveFolderSpecifier } from './script-host';

export interface SceneManifestEvaluation {
    manifest: SceneManifest;
    /** Null on success; on failure `manifest` falls back to the empty manifest. */
    error: string | null;
}

/** File names a scene's manifest may live in, in lookup order. */
export const SCENE_ENTRY_FILES = ['scene.ts', 'scene.js'];
const SCENE_RUNTIMES = { 'implicit/scene': sceneRuntime };

/**
 * Evaluates a scene's orchestration module from its folder sources
 * (fileName -> source, e.g. { 'scene.glsl': ..., 'scene.ts': ..., 'flare.ts': ... }).
 * Non-script files are ignored. A scene without scene.ts gets the empty manifest.
 */
export function evaluateSceneManifest(sceneId: string, moduleSources: Record<string, string>): SceneManifestEvaluation {
    const entryFileName = SCENE_ENTRY_FILES.find((name) => typeof moduleSources[name] === 'string');
    if (!entryFileName) {
        return { manifest: emptySceneManifest(), error: null };
    }

    try {
        const exports = evaluateFolderModule({
            folderLabel: sceneId,
            fileName: entryFileName,
            files: moduleSources,
            runtimes: SCENE_RUNTIMES,
        });
        const manifest = exports.default;
        if (isSceneManifest(manifest)) {
            return { manifest, error: null };
        }

        if (manifest && typeof manifest === 'object') {
            return { manifest: defineScene(manifest as SceneManifestInput), error: null };
        }

        return {
            manifest: emptySceneManifest(),
            error: `'${sceneId}/${entryFileName}' must default-export defineScene({...}).`,
        };
    } catch (error) {
        return {
            manifest: emptySceneManifest(),
            error: error instanceof Error ? error.message : String(error),
        };
    }
}

/**
 * Evaluates a scene-local script module (e.g. a './flare' postprocess step)
 * with the same import shim as the manifest entry module.
 */
export function evaluateSceneScriptModule(
    sceneId: string,
    specifier: string,
    moduleSources: Record<string, string>,
): Record<string, unknown> {
    const fileName = resolveFolderSpecifier(specifier.startsWith('./') ? specifier : `./${specifier}`, moduleSources);
    if (!fileName) {
        throw new Error(`Cannot resolve scene module '${specifier}' in scene '${sceneId}'.`);
    }

    return evaluateFolderModule({
        folderLabel: sceneId,
        fileName,
        files: moduleSources,
        runtimes: SCENE_RUNTIMES,
    });
}
