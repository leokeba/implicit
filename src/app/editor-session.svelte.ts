/**
 * The editable documents and where they live: scene folders and postprocess
 * scripts (working and saved copies), the file the code editor shows, saving,
 * reverting and creating them, edits of the scene manifest made from the UI,
 * and the workspace backend they are read from and saved to (bundled, dev
 * server, or a connected folder), with its polling and scene overrides.
 */

import { tick } from 'svelte';

import type { CommitToSourcePlan } from './commit-to-source';
import { buildSceneGlslTemplate, buildSceneManifestTemplate, buildShapeManifestTemplate, toSceneId } from './helpers';
import type { NameDialogController } from './name-dialog.svelte';
import { mergeWithBundledFilamentProfiles } from '../core/filament-profiles';
import {
    listPostprocessScripts,
    mergeWithBundledPostprocessScripts,
    setPostprocessScripts,
    upsertPostprocessScript,
} from '../core/postprocess-registry';
import { mergeWithBundledPrinterModels } from '../core/printer-models';
import {
    mergeWithBundledScenes,
    overlayBundledScene,
    SCENE_GLSL_FILE,
    sceneOverrideFiles,
    type SceneBundle,
} from '../core/shader-pipeline';
import { mergeWithBundledMaterials, mergeWithBundledStudies, type StudyLibrary } from '../core/study-library';
import { saveStudyCamera, type StudyCameraView } from '../core/study-camera-edit';
import type { StudioController } from '../studio-controller';
import type { SceneRegistrySyncResult } from '../studio/types';
import { createPostprocessDocumentSet, createSceneDocumentSet, hasUnsavedSceneEdits, isSceneBundleEqual } from '../ui/documents';
import { probeDevServerBackend } from '../ui/dev-server-backend';
import {
    isLocalFolderSupported,
    pickLocalFolderBackend,
    restoreLocalFolderBackend,
    type StoredLocalFolder,
} from '../ui/local-folder-backend';
import { createPostprocessDocument } from '../ui/postprocess-documents';
import type { createStatusModel } from '../ui/status-model';
import { bundledWorkspaceBackend, type WorkspaceBackend, type WorkspaceContents } from '../ui/workspace-backend';
import type { createWorkspaceStore } from '../ui/workspace-store';

type StatusModel = ReturnType<typeof createStatusModel>;
type WorkspaceStore = ReturnType<typeof createWorkspaceStore>;

export type EditorDocumentMode = 'scene' | 'postprocess';

export interface EditorSessionDeps {
    studio: StudioController;
    status: StatusModel;
    workspace: WorkspaceStore;
    dialog: NameDialogController;
    studyLibrary: StudyLibrary;
    sceneId: () => string;
    commitScene: (sceneId: string) => Promise<void>;
    revealEditor: () => void;
    resizeViewportAfterLayout: () => Promise<void>;
    /** A postprocess script changed: regenerate if auto-update wants to. */
    postprocessChanged: () => void;
}

/** How saving the picture's camera went; `code` is the camera to paste by hand when the source could not be edited. */
export interface StudyCameraSave {
    ok: boolean;
    message: string;
    code: string | null;
}

/** scene.glsl first, then the manifest, then the rest by name. */
function sortSceneFileNames(fileNames: string[]): string[] {
    const priority = (name: string): number => (name === SCENE_GLSL_FILE ? 0 : name === 'scene.ts' || name === 'scene.js' ? 1 : 2);
    return fileNames.slice().sort((left, right) => priority(left) - priority(right) || left.localeCompare(right));
}

function describeWorkspaceStatuses(backend: WorkspaceBackend): { scene: string; postprocess: string } {
    if (backend.kind === 'bundled') {
        const hint = isLocalFolderSupported()
            ? 'connect a project folder or run the dev server to save changes'
            : 'run the dev server to save changes';
        return {
            scene: `Editing bundled scenes in memory; ${hint}.`,
            postprocess: `Editing bundled postprocess scripts in memory; ${hint}.`,
        };
    }
    return {
        scene: `Editing scene folders directly from ${backend.label}/scenes (over the bundled defaults).`,
        postprocess: `Editing postprocess files directly from ${backend.label}/postprocess-scripts (over the bundled defaults).`,
    };
}

export function createEditorSession(deps: EditorSessionDeps) {
    const { studio, status, workspace, dialog } = deps;

    // Working and persisted copies with dirty tracking live in the document sets.
    const sceneDocs = createSceneDocumentSet(studio.getSceneBundles());
    const postprocessDocs = createPostprocessDocumentSet(listPostprocessScripts());
    let sceneDocsState = $state(sceneDocs.current());
    let postprocessDocsState = $state(postprocessDocs.current());
    const unsubscribers = [
        sceneDocs.subscribe((value) => {
            sceneDocsState = value;
        }),
        postprocessDocs.subscribe((value) => {
            postprocessDocsState = value;
        }),
    ];

    let backend = $state<WorkspaceBackend>(bundledWorkspaceBackend);
    /** The workspace's own scene folders as last listed, before the bundled overlay. */
    let workspaceScenes = $state<SceneBundle[]>([]);
    let pendingLocalFolder = $state<StoredLocalFolder | null>(null);
    let sceneStatus = $state('Scene editor ready.');
    let postprocessStatus = $state('Postprocess scripts ready.');
    let activeSceneFileName = $state<string>(SCENE_GLSL_FILE);
    let activePostprocessScriptId = $state(postprocessDocs.current().documents[0]?.id ?? '');
    let mode = $state<EditorDocumentMode>('scene');
    /** A span for the code editor to select and scroll to; the nonce makes a repeat reveal count. */
    let reveal: { fileName: string; start: number; end: number; nonce: number } | null = $state(null);
    let workspacePoll: number | null = null;
    let disposed = false;

    /** Workspace scenes that replace a bundled one, by id, with the files that differ. */
    const sceneOverrides = $derived(new Map(backend.overlaysBundled
        ? workspaceScenes.flatMap((bundle) => {
            const files = sceneOverrideFiles(bundle);
            return files === null ? [] : [[bundle.id, files] as const];
        })
        : []));
    const activeSceneBundle = $derived(sceneDocsState.documents.find((bundle) => bundle.id === deps.sceneId()) ?? null);
    const persistedActiveSceneBundle = $derived(sceneDocsState.persisted.find((bundle) => bundle.id === deps.sceneId()) ?? null);
    const sceneFileNames = $derived(activeSceneBundle ? sortSceneFileNames(Object.keys(activeSceneBundle.files)) : []);
    const activeSceneSource = $derived(activeSceneBundle?.files[activeSceneFileName] ?? null);
    const sceneDirty = $derived(Boolean(
        activeSceneBundle && activeSceneSource !== null
            && activeSceneSource !== (persistedActiveSceneBundle?.files[activeSceneFileName] ?? null),
    ));
    // Any scene file with unsaved edits, not only the one in the editor: a
    // workspace refresh replaces every working copy.
    const sceneDocumentsDirty = $derived(hasUnsavedSceneEdits(sceneDocsState.documents, sceneDocsState.persisted));
    const storageLabel = $derived(backend.kind === 'dev-server'
        ? 'Folder Sync'
        : backend.kind === 'local-folder'
            ? 'Local Folder'
            : 'Bundled (read-only save)');
    const folderActionLabel = $derived(backend.kind !== 'bundled' || !isLocalFolderSupported()
        ? null
        : pendingLocalFolder
            ? `Reconnect '${pendingLocalFolder.name}'`
            : 'Connect Project Folder…');
    const sceneLanguage = $derived(activeSceneFileName.endsWith('.glsl')
        ? 'glsl' as const
        : activeSceneFileName.endsWith('.js')
            ? 'javascript' as const
            : 'typescript' as const);
    const activePostprocessDocument = $derived(postprocessDocsState.documents.find((document) => document.id === activePostprocessScriptId) ?? null);
    const persistedActivePostprocessDocument = $derived(postprocessDocsState.persisted.find((document) => document.id === activePostprocessScriptId) ?? null);
    const postprocessDirty = $derived(Boolean(
        activePostprocessDocument
            && (!persistedActivePostprocessDocument || activePostprocessDocument.source !== persistedActivePostprocessDocument.source),
    ));

    $effect(() => {
        if (activeSceneBundle && !(activeSceneFileName in activeSceneBundle.files)) {
            activeSceneFileName = SCENE_GLSL_FILE in activeSceneBundle.files ? SCENE_GLSL_FILE : (sceneFileNames[0] ?? SCENE_GLSL_FILE);
        }
    });
    $effect(() => {
        if (!postprocessDocsState.documents.some((document) => document.id === activePostprocessScriptId)) {
            activePostprocessScriptId = postprocessDocsState.documents[0]?.id ?? '';
        }
    });

    function setSceneStatus(message: string): void {
        sceneStatus = message;
        status.setWorkspaceStatus(message);
    }

    function setPostprocessStatus(message: string): void {
        postprocessStatus = message;
        status.setWorkspaceStatus(message);
    }

    function applySceneRegistryResult(result: SceneRegistrySyncResult): void {
        if (result.superseded) {
            return;
        }
        status.setShaderStatus(result.ok ? 'ok' : 'error', result.shaderMessage);
    }

    // --- Scene files -----------------------------------------------------------

    async function updateSceneFileSource(value: string): Promise<void> {
        if (!activeSceneBundle) {
            return;
        }
        const targetSceneId = activeSceneBundle.id;
        const targetFileName = activeSceneFileName;
        sceneDocs.upsertWorking({ ...activeSceneBundle, files: { ...activeSceneBundle.files, [targetFileName]: value } });

        status.setShaderStatus('compiling', 'Compiling...');
        const result = await studio.updateSceneFile(targetSceneId, targetFileName, value);
        if (result.superseded) {
            return;
        }
        applySceneRegistryResult(result);
        sceneStatus = result.ok ? 'Live preview updated.' : 'Compile failed. Fix the scene and save again.';
    }

    /**
     * Saves one file of a scene's working copy and returns a status message.
     * The saved bundle replaces the scene's whole working copy, so callers
     * must not save while another file of the scene holds unsaved edits they
     * mean to keep.
     */
    async function persistSceneFile(targetSceneId: string, fileName: string): Promise<string> {
        const bundle = sceneDocs.current().documents.find((candidate) => candidate.id === targetSceneId);
        sceneDocs.setSavePending(true);
        try {
            const savedBundle = await backend.saveSceneFile(targetSceneId, fileName, bundle?.files[fileName] ?? '');
            sceneDocs.applySaved(overlayBundledScene(savedBundle));
            applySceneRegistryResult(await studio.syncSceneBundles(sceneDocs.current().documents));
            return `Saved ${fileName} to ${backend.label}/scenes/${savedBundle.id}.`;
        } finally {
            sceneDocs.setSavePending(false);
        }
    }

    async function saveSceneFile(): Promise<void> {
        if (!activeSceneBundle || !sceneDirty || sceneDocsState.savePending) {
            return;
        }
        if (!backend.writable) {
            setSceneStatus('Connect a project folder or run the dev server to save scene files to disk.');
            return;
        }
        sceneStatus = `Saving ${activeSceneFileName} to ${backend.label}/scenes/${activeSceneBundle.id}...`;
        let message: string;
        try {
            message = await persistSceneFile(activeSceneBundle.id, activeSceneFileName);
        } catch (error) {
            message = error instanceof Error ? error.message : 'Scene save failed.';
        }
        setSceneStatus(message);
    }

    function revertSceneFile(): void {
        if (!activeSceneBundle || !persistedActiveSceneBundle) {
            return;
        }
        const persistedSource = persistedActiveSceneBundle.files[activeSceneFileName];
        if (typeof persistedSource !== 'string') {
            return;
        }
        void updateSceneFileSource(persistedSource);
        setSceneStatus(`Reverted ${activeSceneFileName} to the last saved version.`);
    }

    /**
     * Applies an edit of the scene manifest to its working copy, then runs
     * `afterManifestUpdate` (dropping the session state the edit replaces).
     * The file is saved when the scene has no other unsaved edits; otherwise
     * the change waits in the working copy with them.
     */
    async function applyManifestEdit(plan: CommitToSourcePlan, afterManifestUpdate: () => void): Promise<void> {
        const documents = sceneDocs.current();
        const bundle = documents.documents.find((candidate) => candidate.id === plan.sceneId);
        const saved = documents.persisted.find((candidate) => candidate.id === plan.sceneId);
        if (!bundle) {
            return;
        }
        const bundleWasClean = Boolean(saved) && isSceneBundleEqual(bundle, saved!);

        sceneDocs.upsertWorking({ ...bundle, files: { ...bundle.files, [plan.fileName]: plan.source } });
        const result = await studio.updateSceneFile(plan.sceneId, plan.fileName, plan.source);
        afterManifestUpdate();
        applySceneRegistryResult(result);

        let message: string;
        if (!backend.writable) {
            message = `${plan.summary} written into ${plan.fileName} in memory; connect a project folder or run the dev server to save it.`;
        } else if (!bundleWasClean || documents.savePending) {
            message = `${plan.summary} written into ${plan.fileName}, next to unsaved edits; save the scene to keep it.`;
        } else {
            try {
                await persistSceneFile(plan.sceneId, plan.fileName);
                message = `${plan.summary} committed to ${backend.label}/scenes/${plan.sceneId}/${plan.fileName}.`;
            } catch (error) {
                message = error instanceof Error ? error.message : 'Scene save failed.';
            }
        }
        setSceneStatus(message);
    }

    async function createScene(): Promise<void> {
        const request = await dialog.requestNameAndChoice({
            title: 'New Scene',
            label: 'Scene name',
            initial: 'New Scene',
            choices: [
                { value: 'shape', label: 'Shape program', hint: 'scene.ts only, built in the Shape tab' },
                { value: 'glsl', label: 'GLSL', hint: 'mapScene() in scene.glsl' },
            ],
        });
        if (request === null) {
            return;
        }
        const requestedName = request.value;
        const isShape = request.choice === 'shape';

        const existingIds = new Set(sceneDocs.current().documents.map((bundle) => bundle.id));
        let nextSceneId = toSceneId(requestedName);
        let suffix = 2;
        while (existingIds.has(nextSceneId)) {
            nextSceneId = `${toSceneId(requestedName)}_${suffix}`;
            suffix += 1;
        }

        const manifestSource = isShape ? buildShapeManifestTemplate(requestedName) : buildSceneManifestTemplate(requestedName);
        const files: Record<string, string> = isShape
            ? { 'scene.ts': manifestSource }
            : { [SCENE_GLSL_FILE]: buildSceneGlslTemplate(requestedName), 'scene.ts': manifestSource };

        if (backend.writable) {
            try {
                if (!isShape) {
                    await backend.saveSceneFile(nextSceneId, SCENE_GLSL_FILE, files[SCENE_GLSL_FILE]);
                }
                const savedBundle = await backend.saveSceneFile(nextSceneId, 'scene.ts', manifestSource);
                sceneDocs.applySaved(overlayBundledScene(savedBundle));
            } catch (error) {
                setSceneStatus(error instanceof Error ? error.message : 'Scene creation failed.');
                return;
            }
        } else {
            sceneDocs.upsertWorking({ id: nextSceneId, name: requestedName.trim() || nextSceneId, files });
        }

        applySceneRegistryResult(await studio.syncSceneBundles(sceneDocs.current().documents));
        mode = 'scene';
        workspace.selectTab(isShape ? 'shape' : 'scene');
        if (isShape) {
            workspace.showDockPane('inspector');
        } else {
            deps.revealEditor();
        }
        await deps.commitScene(nextSceneId);
        activeSceneFileName = isShape ? 'scene.ts' : SCENE_GLSL_FILE;
        setSceneStatus(backend.writable
            ? `Created ${backend.label}/scenes/${nextSceneId}/ with ${Object.keys(files).join(' and ')}.`
            : `Created scene '${nextSceneId}' in memory. Connect a project folder or run the dev server to persist it.`);
        await deps.resizeViewportAfterLayout();
    }

    async function createSceneFile(): Promise<void> {
        if (!activeSceneBundle) {
            return;
        }
        const suggestion = 'scene.ts' in activeSceneBundle.files ? 'helper.ts' : 'scene.ts';
        const requestedFileName = await dialog.requestName({
            title: 'New Scene File',
            label: 'File name',
            initial: suggestion,
            hint: 'Use a .glsl, .ts, or .js extension.',
        });
        if (requestedFileName === null || !activeSceneBundle) {
            return;
        }

        const fileName = requestedFileName.trim();
        if (!/^[a-z0-9][a-z0-9 _.()-]*\.(glsl|ts|js)$/i.test(fileName)) {
            setSceneStatus(`Invalid scene file name: ${fileName}`);
            return;
        }
        if (fileName in activeSceneBundle.files) {
            activeSceneFileName = fileName;
            return;
        }

        const initialSource = fileName === 'scene.ts' ? buildSceneManifestTemplate(activeSceneBundle.name) : `// ${fileName}\n`;
        const targetSceneId = activeSceneBundle.id;
        sceneDocs.upsertWorking({ ...activeSceneBundle, files: { ...activeSceneBundle.files, [fileName]: initialSource } });
        applySceneRegistryResult(await studio.updateSceneFile(targetSceneId, fileName, initialSource));
        activeSceneFileName = fileName;

        let message: string;
        if (backend.writable) {
            try {
                const savedBundle = await backend.saveSceneFile(targetSceneId, fileName, initialSource);
                sceneDocs.applySaved(overlayBundledScene(savedBundle));
                message = `Created ${backend.label}/scenes/${targetSceneId}/${fileName}.`;
            } catch (error) {
                message = error instanceof Error ? error.message : 'Scene file creation failed.';
            }
        } else {
            message = `Created ${fileName} in memory. Connect a project folder or run the dev server to persist it.`;
        }
        setSceneStatus(message);
    }

    // --- Postprocess scripts -----------------------------------------------------

    function selectPostprocessScript(scriptId: string): void {
        activePostprocessScriptId = scriptId;
        const nextDocument = postprocessDocsState.documents.find((document) => document.id === scriptId);
        setPostprocessStatus(nextDocument ? `Editing postprocess script: ${nextDocument.name}.` : 'No postprocess script selected.');
    }

    function updatePostprocessSource(value: string): void {
        if (!activePostprocessDocument) {
            return;
        }
        const nextDocument = { ...activePostprocessDocument, source: value };
        postprocessDocs.upsertWorking(nextDocument);
        upsertPostprocessScript(nextDocument);
        studio.refreshConfiguration();
        postprocessStatus = 'Postprocess script updated locally. Save to persist changes.';
        deps.postprocessChanged();
    }

    async function savePostprocessScript(): Promise<void> {
        if (!activePostprocessDocument || !postprocessDirty || postprocessDocsState.savePending) {
            return;
        }
        if (!backend.writable) {
            setPostprocessStatus('Connect a project folder or run the dev server to save postprocess scripts to disk.');
            return;
        }
        postprocessDocs.setSavePending(true);
        postprocessStatus = 'Saving postprocess script to folder...';
        try {
            const savedDocument = await backend.savePostprocessDocument(activePostprocessDocument);
            postprocessDocs.applySaved(savedDocument);
            upsertPostprocessScript(savedDocument);
            studio.refreshConfiguration();
            setPostprocessStatus(`Saved ${savedDocument.fileName} to ${backend.label}/postprocess-scripts.`);
        } catch (error) {
            setPostprocessStatus(error instanceof Error ? error.message : 'Postprocess save failed.');
        } finally {
            postprocessDocs.setSavePending(false);
        }
    }

    function revertPostprocessScript(): void {
        if (!activePostprocessDocument || !persistedActivePostprocessDocument) {
            return;
        }
        updatePostprocessSource(persistedActivePostprocessDocument.source);
        setPostprocessStatus(`Reverted ${persistedActivePostprocessDocument.fileName} to the last saved version.`);
    }

    async function createPostprocessScript(): Promise<void> {
        const requestedName = await dialog.requestName({
            title: 'New Postprocess Script',
            label: 'Script name',
            initial: activePostprocessDocument ? `${activePostprocessDocument.name} Variant` : 'New Postprocess',
        });
        if (requestedName === null) {
            return;
        }
        const nextDocument = createPostprocessDocument(postprocessDocs.current().documents, 'typescript', requestedName);
        postprocessDocs.upsertWorking(nextDocument);
        upsertPostprocessScript(nextDocument);
        activePostprocessScriptId = nextDocument.id;
        mode = 'postprocess';
        workspace.selectTab('postprocess');
        deps.revealEditor();
        setPostprocessStatus(`Created ${nextDocument.fileName}. Reference it from a scene manifest with usePostprocess('${nextDocument.id}').`);
        if (backend.writable) {
            await savePostprocessScript();
        }
    }

    // --- The workspace -------------------------------------------------------------

    /**
     * Lays the workspace over the bundled defaults and applies whatever
     * changed. Scenes and scripts are left alone while their editor holds
     * unsaved edits, since a refresh would replace the working copy.
     */
    function applyWorkspaceContents(contents: WorkspaceContents): void {
        workspaceScenes = contents.scenes;
        deps.studyLibrary.sync(mergeWithBundledStudies(contents.studies), mergeWithBundledMaterials(contents.opticalMaterials));
        studio.syncPresets(
            mergeWithBundledPrinterModels(contents.printerModels),
            mergeWithBundledFilamentProfiles(contents.filamentProfiles),
        );
        if (!postprocessDirty) {
            const scripts = mergeWithBundledPostprocessScripts(contents.postprocessScripts);
            if (postprocessDocs.replaceAll(scripts)) {
                setPostprocessScripts(scripts);
                studio.refreshConfiguration();
            }
        }
        if (!sceneDocumentsDirty) {
            const scenes = mergeWithBundledScenes(contents.scenes);
            if (sceneDocs.replaceAll(scenes)) {
                void studio.syncSceneBundles(scenes).then(applySceneRegistryResult);
            }
        }
    }

    async function activateBackend(next: WorkspaceBackend): Promise<void> {
        backend = next;
        const contents = await next.listContents();
        if (contents) {
            applyWorkspaceContents(contents);
        }
        const statuses = describeWorkspaceStatuses(next);
        postprocessStatus = statuses.postprocess;
        setSceneStatus(statuses.scene);
    }

    /**
     * Deletes a workspace scene that overrides a bundled one, so the bundled
     * scene shows again. Asks first: the folder's files are gone for good
     * unless the workspace is under version control.
     */
    async function removeSceneOverride(sceneId: string): Promise<void> {
        const bundle = workspaceScenes.find((candidate) => candidate.id === sceneId);
        if (!bundle || !sceneOverrides.has(sceneId)) {
            return;
        }
        if (sceneDocumentsDirty) {
            setSceneStatus('Save or revert the unsaved scene edits before removing an override.');
            return;
        }
        const folder = `${backend.label}/scenes/${sceneId}`;
        const fileNames = Object.keys(bundle.files).sort().join(', ');
        if (!window.confirm(`Delete ${fileNames} from ${folder}? The bundled ${sceneId} takes its place.`)) {
            return;
        }
        let message: string;
        try {
            await backend.removeScene(sceneId);
            const contents = await backend.listContents();
            if (contents) {
                applyWorkspaceContents(contents);
            }
            message = `Removed ${folder}: the bundled ${sceneId} is back.`;
        } catch (error) {
            message = `Removing ${folder} failed: ${error instanceof Error ? error.message : String(error)}`;
        }
        setSceneStatus(message);
    }

    /** Writes the picture's camera into the study's source; the light session picks the change up from the study library. */
    async function savePictureCamera(studyId: string, from: StudyCameraView, to: StudyCameraView): Promise<StudyCameraSave> {
        try {
            // From the files as they are now: the study may have been edited since the last poll.
            const contents = await backend.listContents();
            if (!contents) {
                return { ok: false, message: `${backend.label} could not be read.`, code: null };
            }
            const bundle = mergeWithBundledStudies(contents.studies).find((candidate) => candidate.id === studyId);
            if (!bundle) {
                return { ok: false, message: `The study '${studyId}' is gone.`, code: null };
            }
            const edit = saveStudyCamera(bundle.files, from, to);
            if (!edit.ok) {
                return { ok: false, message: edit.reason, code: edit.code };
            }
            await backend.saveStudyFile(studyId, edit.fileName, edit.source);
            const saved = await backend.listContents();
            if (saved) {
                applyWorkspaceContents(saved);
            }
            return { ok: true, message: `Camera saved to ${backend.label}/studies/${studyId}/${edit.fileName}.`, code: null };
        } catch (error) {
            return { ok: false, message: `Saving the camera failed: ${error instanceof Error ? error.message : String(error)}`, code: null };
        }
    }

    let refreshInFlight = false;
    async function refreshWorkspace(): Promise<void> {
        if (!backend.writable || refreshInFlight) {
            return;
        }
        refreshInFlight = true;
        try {
            const contents = await backend.listContents();
            if (contents && !disposed) {
                applyWorkspaceContents(contents);
            }
        } finally {
            refreshInFlight = false;
        }
    }

    return {
        get mode() {
            return mode;
        },
        set mode(value: EditorDocumentMode) {
            mode = value;
        },
        get activeSceneFileName() {
            return activeSceneFileName;
        },
        set activeSceneFileName(value: string) {
            activeSceneFileName = value;
        },
        get activePostprocessScriptId() {
            return activePostprocessScriptId;
        },
        set activePostprocessScriptId(value: string) {
            activePostprocessScriptId = value;
        },
        get postprocessDocuments() {
            return postprocessDocsState.documents;
        },
        get activeSceneBundle() {
            return activeSceneBundle;
        },
        get sceneDirty() {
            return sceneDirty;
        },
        get postprocessDirty() {
            return postprocessDirty;
        },
        get postprocessStatus() {
            return postprocessStatus;
        },
        get postprocessSavePending() {
            return postprocessDocsState.savePending;
        },
        get storageLabel() {
            return storageLabel;
        },
        get folderActionLabel() {
            return folderActionLabel;
        },
        get sceneOverrides() {
            return sceneOverrides;
        },

        get writable() {
            return backend.writable;
        },

        /** The commits the app's and the workspace's sources are at. */
        readSourceRevisions: () => backend.readRevisions(),

        applyManifestEdit,
        savePictureCamera,
        saveSceneFile,
        savePostprocessScript,
        selectPostprocessScript,
        createPostprocessScript,
        revertPostprocessScript,
        removeSceneOverride,

        /** Selects a span of a scene file in the code editor, once the editor shows the file. */
        async reveal(fileName: string, start: number, end: number): Promise<void> {
            mode = 'scene';
            activeSceneFileName = fileName;
            await tick();
            reveal = { fileName, start, end, nonce: (reveal?.nonce ?? 0) + 1 };
        },

        /** Picks a restored project folder, or a new one. */
        async connectFolder(): Promise<void> {
            if (!isLocalFolderSupported()) {
                return;
            }
            try {
                const next = pendingLocalFolder ? await pendingLocalFolder.reconnect() : await pickLocalFolderBackend();
                pendingLocalFolder = null;
                if (next) {
                    await activateBackend(next);
                } else {
                    setSceneStatus('Folder access was not granted; staying on the bundled snapshot.');
                }
            } catch (error) {
                if (error instanceof DOMException && error.name === 'AbortError') {
                    return;
                }
                setSceneStatus(error instanceof Error ? error.message : 'Folder connection failed.');
            }
        },

        /** The dev server's file API, else a folder connected before (if still permitted), else the bundled sources. */
        async start(): Promise<void> {
            let initial = await probeDevServerBackend();
            if (!initial && isLocalFolderSupported()) {
                const restored = await restoreLocalFolderBackend();
                if (restored.status === 'connected') {
                    initial = restored.backend;
                } else if (restored.status === 'needs-permission') {
                    pendingLocalFolder = restored.folder;
                }
            }
            if (!disposed) {
                await activateBackend(initial ?? bundledWorkspaceBackend);
            }
        },

        // Polling is cheap and self-guarding (the refresher no-ops on read-only
        // backends), so it always runs: a folder connected later starts syncing
        // without extra wiring.
        startPolling(): void {
            workspacePoll ??= window.setInterval(() => {
                void refreshWorkspace();
            }, 1200);
        },

        /** The code editor panel's props for the document in `mode`. */
        editorProps(extra: { onSwitchDocument: () => Promise<void>; onClose: (() => Promise<void>) | null }) {
            const postprocess = mode === 'postprocess';
            const sceneId = activeSceneBundle?.id ?? null;
            return {
                panelLabel: postprocess ? 'Script Editor' : 'Scene Editor',
                storageLabel,
                dirty: postprocess ? postprocessDirty : sceneDirty,
                dirtyLabel: postprocess ? 'Unsaved Script' : 'Unsaved Scene',
                savePending: postprocess ? postprocessDocsState.savePending : sceneDocsState.savePending,
                statusText: postprocess ? postprocessStatus : sceneStatus,
                documentName: postprocess ? activePostprocessDocument?.name ?? null : activeSceneBundle?.name ?? null,
                documentFileName: postprocess ? activePostprocessDocument?.fileName ?? null : activeSceneFileName,
                source: postprocess ? activePostprocessDocument?.source ?? null : activeSceneSource,
                createLabel: postprocess ? 'New Script' : 'New Scene',
                saveLabel: postprocess ? 'Save Script' : 'Save File',
                documentMode: mode,
                language: postprocess ? (activePostprocessDocument?.language ?? 'typescript') : sceneLanguage,
                fileOptions: postprocess
                    ? postprocessDocsState.documents.map((document) => ({ value: document.id, label: document.fileName }))
                    : sceneFileNames.map((fileName) => ({ value: fileName, label: fileName })),
                activeFileOption: postprocess ? activePostprocessScriptId : activeSceneFileName,
                onSelectFileOption: postprocess
                    ? selectPostprocessScript
                    : (fileName: string) => {
                        activeSceneFileName = fileName;
                    },
                addFileLabel: postprocess ? null : 'Add File',
                onAddFile: createSceneFile,
                onChangeSource: postprocess ? updatePostprocessSource : updateSceneFileSource,
                onCreate: postprocess ? createPostprocessScript : createScene,
                onSave: postprocess ? savePostprocessScript : saveSceneFile,
                onRevert: postprocess ? revertPostprocessScript : revertSceneFile,
                onSwitchDocument: extra.onSwitchDocument,
                onClose: extra.onClose,
                reveal: postprocess ? null : reveal,
                notice: postprocess ? null : overrideNotice(sceneId),
            };
        },

        dispose(): void {
            disposed = true;
            unsubscribers.forEach((unsubscribe) => unsubscribe());
            if (workspacePoll !== null) {
                window.clearInterval(workspacePoll);
                workspacePoll = null;
            }
        },
    };

    function overrideNotice(sceneId: string | null): { text: string; title: string; actionLabel: string; onAction: () => Promise<void> } | null {
        const files = sceneId ? sceneOverrides.get(sceneId) : undefined;
        if (!sceneId || !files) {
            return null;
        }
        const differs = files.length === 0
            ? 'its files match the bundled ones'
            : `${files.join(', ')} ${files.length === 1 ? 'differs' : 'differ'}`;
        return {
            text: `Overrides the bundled scene: ${differs}.`,
            title: `${backend.label}/scenes/${sceneId} is laid over the bundled scene of the same id. Removing it deletes the folder's scene files.`,
            actionLabel: 'Remove override',
            onAction: () => removeSceneOverride(sceneId),
        };
    }
}

export type EditorSession = ReturnType<typeof createEditorSession>;
