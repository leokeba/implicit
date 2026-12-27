/**
 * The page side of `npm run slice` (scripts/slice.mjs): the app's own
 * controller without its UI, over the same bundled and workspace files, so
 * the G-code is what the app exports for a scene without session overrides.
 */

import { mergeWithBundledFilamentProfiles } from '../core/filament-profiles';
import { mergeWithBundledPostprocessScripts, setPostprocessScripts } from '../core/postprocess-registry';
import { mergeWithBundledPrinterModels } from '../core/printer-models';
import { mergeWithBundledScenes } from '../core/shader-pipeline';
import { StudioController } from '../studio-controller';
import { probeDevServerBackend } from '../ui/dev-server-backend';

export interface SlicedFile {
    filename: string;
    /** Of the G-code, read in pieces through readGcode. */
    length: number;
    points: number;
    warnings: string[];
}

export interface CliScene {
    id: string;
    variants: string[];
}

/** The progress lines scripts/slice.mjs picks out of the page's console. */
export const PROGRESS_PREFIX = 'implicit-progress ';

/** The last sliceScene call's G-code, by its index in the returned files. */
let sliced: string[] = [];

/** A DevTools message holds only so much, and a print can be tens of megabytes. */
export function readGcode(index: number, from: number, to: number): string {
    return sliced[index].slice(from, to);
}

async function openWorkspace(): Promise<StudioController> {
    const backend = await probeDevServerBackend();
    const contents = await backend?.listContents();
    if (!backend || !contents) {
        throw new Error('The dev server did not list the workspace.');
    }
    const studio = new StudioController();
    studio.syncPresets(mergeWithBundledPrinterModels(contents.printerModels), mergeWithBundledFilamentProfiles(contents.filamentProfiles));
    setPostprocessScripts(mergeWithBundledPostprocessScripts(contents.postprocessScripts));
    await studio.syncSceneBundles(mergeWithBundledScenes(contents.scenes));
    studio.setSourceRevisions(await backend.readRevisions().catch(() => []));
    return studio;
}

async function openScene(studio: StudioController, sceneId: string): Promise<void> {
    const changed = await studio.changeScene(sceneId);
    if (!changed.ok) {
        throw new Error(changed.shaderMessage);
    }
}

export async function listScenes(): Promise<CliScene[]> {
    const studio = await openWorkspace();
    const scenes: CliScene[] = [];
    for (const option of studio.getSnapshot().sceneOptions) {
        await openScene(studio, option.id);
        scenes.push({ id: option.id, variants: studio.getConfigView().variantNames });
    }
    return scenes;
}

/** Slices a scene once per entry of `variants`: a variant's name, or null for the scene's defaults; 'all' for every variant. */
export async function sliceScene(sceneId: string, variants: Array<string | null> | 'all'): Promise<SlicedFile[]> {
    const studio = await openWorkspace();
    await openScene(studio, sceneId);
    const known = studio.getConfigView().variantNames;
    if (variants === 'all' && known.length === 0) {
        throw new Error(`'${sceneId}' has no variants.`);
    }

    sliced = [];
    const files: SlicedFile[] = [];
    for (const variant of variants === 'all' ? known : variants) {
        if (variant !== null && !known.includes(variant)) {
            throw new Error(`'${sceneId}' has no variant '${variant}'${known.length > 0 ? ` (it has ${known.join(', ')})` : ''}.`);
        }
        studio.selectVariant(variant);

        // The app shows these beside a working preview; here they would only
        // turn into a wrong file.
        const config = studio.getConfigView();
        const problem = config.manifestError ?? config.preprocessError ?? config.pipeline.find((step) => step.error)?.error;
        if (problem) {
            throw new Error(problem);
        }

        const name = variant === null ? sceneId : `${sceneId} (${variant})`;
        const built = await studio.buildVaseGcodeArtifact(`cli:${name}`, (update) => {
            console.log(`${PROGRESS_PREFIX}${JSON.stringify({ name, overall: update.overall, detail: update.detail })}`);
        });
        sliced.push(built.gcode);
        files.push({ filename: built.filename, length: built.gcode.length, points: built.points, warnings: built.warnings });
    }
    return files;
}
