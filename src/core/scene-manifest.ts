import * as sceneRuntime from '../scene-runtime';
import { assertVariantValues, defineScene, emptySceneManifest, isSceneManifest, normalizeUniformSpec } from '../scene-runtime';
import type { SceneManifest, SceneManifestInput } from '../scene-runtime';
import * as shapeRuntime from '../shape-runtime';
import { evaluateFolderModule, resolveFolderSpecifier } from './script-host';
import {
    compileShapePickProgram,
    compileShapeProgram,
    type CompiledShapePickProgram,
    type CompiledShapeProgram,
    type ShapeProgramInput,
} from './shape/compile';
import { analyzeShapeSource, appendStepTable, readStepTable } from './shape/steps';

export interface SceneManifestEvaluation {
    manifest: SceneManifest;
    /** Null on success; on failure `manifest` falls back to the empty manifest. */
    error: string | null;
}

/** File names a scene's manifest may live in, in lookup order. */
export const SCENE_ENTRY_FILES = ['scene.ts', 'scene.js'];
const SCENE_RUNTIMES = { 'implicit/scene': sceneRuntime, 'implicit/shape': shapeRuntime };

/** A shape program as evaluated: what it compiled from, and where its source is. */
export interface ShapeProgramRecord {
    program: CompiledShapeProgram;
    input: ShapeProgramInput;
    /** The entry file (scene.ts) and its text as evaluated. */
    fileName: string;
    source: string;
    /** Compiled on first use (the viewport's picking). */
    pick: CompiledShapePickProgram | null;
}

const shapePrograms = new WeakMap<SceneManifest, ShapeProgramRecord>();

/** The compiled shape program of a manifest that has `shape`, else null. */
export function getShapeProgram(manifest: SceneManifest): CompiledShapeProgram | null {
    return shapePrograms.get(manifest)?.program ?? null;
}

/** Everything known about a manifest's shape program, else null. */
export function getShapeProgramRecord(manifest: SceneManifest): ShapeProgramRecord | null {
    return shapePrograms.get(manifest) ?? null;
}

/** The pick variant of a manifest's shape program, compiled once on first use. */
export function getShapePickProgram(manifest: SceneManifest): CompiledShapePickProgram | null {
    const record = shapePrograms.get(manifest);
    if (!record) {
        return null;
    }
    record.pick ??= compileShapePickProgram(record.input, record.program);
    return record.pick;
}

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
        // The entry module is evaluated with its step table appended, so the
        // shape compiler can name IR nodes after their consts.
        const entrySource = moduleSources[entryFileName];
        const analysis = analyzeShapeSource(entrySource, `${sceneId}/${entryFileName}`);
        const exports = evaluateFolderModule({
            folderLabel: sceneId,
            fileName: entryFileName,
            files: { ...moduleSources, [entryFileName]: appendStepTable(entrySource, analysis.stepNames) },
            runtimes: SCENE_RUNTIMES,
        });
        const exported = exports.default;
        const manifest = isSceneManifest(exported)
            ? exported
            : exported && typeof exported === 'object'
                ? defineScene(exported as SceneManifestInput)
                : null;
        if (manifest && !manifest.shape) {
            return { manifest, error: null };
        }
        if (manifest?.shape) {
            if (definesMapScene(moduleSources['scene.glsl'] ?? '')) {
                throw new Error(`'${sceneId}' has both \`shape\` in ${entryFileName} and mapScene in scene.glsl: keep one. With \`shape\`, scene.glsl holds only helpers for glsl.* steps.`);
            }
            const input: ShapeProgramInput = {
                shape: manifest.shape,
                fields: manifest.fieldSteps,
                steps: readStepTable(exports),
                analysis,
            };
            const program = compileShapeProgram(input);
            const compiled: SceneManifest = {
                ...manifest,
                uniforms: program.uniforms.map(({ key, spec }) => normalizeUniformSpec(key, spec)),
                fields: manifest.fields.map((field) => ({ ...field, fn: field.fn || program.fieldFunctions[field.key] })),
            };
            assertVariantValues(compiled.variants, 'uniforms', compiled.uniforms);
            shapePrograms.set(compiled, { program, input, fileName: entryFileName, source: entrySource, pick: null });
            return { manifest: compiled, error: null };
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

function definesMapScene(glsl: string): boolean {
    const code = glsl.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    return /\bfloat\s+mapScene\s*\(/.test(code);
}
