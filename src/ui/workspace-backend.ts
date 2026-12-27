import type { FilamentProfile } from '../core/filament-profiles';
import type { PostprocessScriptDocument } from '../core/postprocess-registry';
import type { PrinterModel } from '../core/printer-models';
import type { SceneBundle } from '../core/shader-pipeline';
import type { StudyBundle } from '../core/study-library';
import type { OpticalMaterialFile } from '../optics/study/printed-material';
import type { SourceRevision } from '../studio/types';

export type WorkspaceBackendKind = 'dev-server' | 'local-folder' | 'bundled';

/**
 * Everything a workspace folder contributes. A workspace has the same layout
 * as this repo's src/: scenes/<id>/, postprocess-scripts/, printers/,
 * filaments/, studies/<id>/ and optical-materials/. Its contents are laid over the bundled defaults (the public
 * repo's own src/), so a private folder only needs to hold what is not
 * already shipped.
 */
export interface WorkspaceContents {
    scenes: SceneBundle[];
    postprocessScripts: PostprocessScriptDocument[];
    printerModels: PrinterModel[];
    filamentProfiles: FilamentProfile[];
    /** Light studies, written outside the app and picked up by polling; the app only saves a camera into them. */
    studies: StudyBundle[];
    /** Measured filaments for the studies, unparsed: a study that uses a broken one reports it. */
    opticalMaterials: OpticalMaterialFile[];
}

/** The commit a static build was made from. */
export function readBuildRevisions(): SourceRevision[] {
    return __IMPLICIT_BUILD_REVISION__ ? [__IMPLICIT_BUILD_REVISION__] : [];
}

/**
 * One storage backend for the workspace folder. 'dev-server' talks to the
 * vite file API (IMPLICIT_WORKSPACE on the server side), 'local-folder'
 * reads and writes a user-picked folder through the File System Access API,
 * and 'bundled' keeps the build-time snapshots (in-memory editing only).
 */
export interface WorkspaceBackend {
    readonly kind: WorkspaceBackendKind;
    /** False when saves cannot reach disk (bundled snapshots). */
    readonly writable: boolean;
    /** Workspace root name for status messages, e.g. 'implicit-designs'. */
    readonly label: string;
    /**
     * True when the folder is laid over the bundled defaults, so a scene of a
     * bundled id is an override that can be removed. False when the folder is
     * the bundled sources themselves (the dev server without IMPLICIT_WORKSPACE).
     */
    readonly overlaysBundled: boolean;
    /** Null means "keep whatever is currently loaded" (bundled snapshots). */
    listContents(): Promise<WorkspaceContents | null>;
    /** The commits the sources are at now, as far as the backend can tell. */
    readRevisions(): Promise<SourceRevision[]>;
    saveSceneFile(sceneId: string, fileName: string, source: string): Promise<SceneBundle>;
    saveStudyFile(studyId: string, fileName: string, source: string): Promise<void>;
    /** Deletes a scene folder's scene files (and the folder, once empty). */
    removeScene(sceneId: string): Promise<void>;
    savePostprocessDocument(document: PostprocessScriptDocument): Promise<PostprocessScriptDocument>;
}

// Mirrors the dev server file API's safety patterns (vite.config.ts).
export const SCENE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/i;
export const SCENE_FILE_PATTERN = /^[a-z0-9][a-z0-9 _.()-]*\.(glsl|ts|js)$/i;
export const POSTPROCESS_FILE_PATTERN = /^[a-z0-9][a-z0-9 _.()-]*\.(js|ts)$/i;
export const PRESET_FILE_PATTERN = /^[a-z0-9][a-z0-9 _.()-]*\.json$/i;

export const SCENES_DIR_NAME = 'scenes';
export const POSTPROCESS_DIR_NAME = 'postprocess-scripts';
export const PRINTERS_DIR_NAME = 'printers';
export const FILAMENTS_DIR_NAME = 'filaments';
export const STUDIES_DIR_NAME = 'studies';
export const OPTICAL_MATERIALS_DIR_NAME = 'optical-materials';
/** Study sources, plus the committed reference run (`result.json`). */
export const STUDY_FILE_PATTERN = /^(?:[a-z0-9][a-z0-9 _.()-]*\.(ts|js)|result\.json)$/i;

export const bundledWorkspaceBackend: WorkspaceBackend = {
    kind: 'bundled',
    writable: false,
    label: 'the bundled snapshot',
    overlaysBundled: false,
    listContents: async () => null,
    readRevisions: async () => readBuildRevisions(),
    saveSceneFile: async () => {
        throw new Error('Bundled scenes are read-only.');
    },
    saveStudyFile: async () => {
        throw new Error('Bundled studies are read-only.');
    },
    removeScene: async () => {
        throw new Error('Bundled scenes are read-only.');
    },
    savePostprocessDocument: async () => {
        throw new Error('Bundled postprocess scripts are read-only.');
    },
};
