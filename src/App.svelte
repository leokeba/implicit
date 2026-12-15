<script lang="ts">
    import { onDestroy, onMount, tick } from 'svelte';

    import type { AnimationParams, RaymarchParams, ViewportParams } from './core/renderer';
    import {
        mergeWithBundledScenes,
        overlayBundledScene,
        SCENE_GLSL_FILE,
        sceneOverrideFiles,
        type SceneBundle,
    } from './core/shader-pipeline';
    import type { VaseSlicerSettings } from './core/slicer';
    import {
        listPostprocessScripts,
        mergeWithBundledPostprocessScripts,
        setPostprocessScripts,
        upsertPostprocessScript,
        type PostprocessScriptDocument,
    } from './core/postprocess-registry';
    import { mergeWithBundledPrinterModels } from './core/printer-models';
    import { mergeWithBundledFilamentProfiles } from './core/filament-profiles';
    import { mergeWithBundledStudies, StudyLibrary } from './core/study-library';
    import DocumentEditorPanel from './components/DocumentEditorPanel.svelte';
    import NameDialog from './components/NameDialog.svelte';
    import InspectorPanel from './components/InspectorPanel.svelte';
    import StatusStrip from './components/StatusStrip.svelte';
    import TopBar from './components/TopBar.svelte';
    import ViewportPanel from './components/ViewportPanel.svelte';
    import type { LightSession } from './optics/light-session';
    import { type StudioController } from './studio-controller';
    import {
        type SceneConfigView,
        type SceneOverrides,
        type SceneRegistrySyncResult,
        type SlicerSettingsUpdateResult,
        type ToolpathPreviewView,
    } from './studio/types';
    import {
        type BooleanSlicerKey,
        type ControlTabId,
        type InspectorSchemaHandlers,
        type InspectorSchemaState,
        type NumericSlicerKey,
    } from './ui/inspector-schema';
    import { createPostprocessDocument } from './ui/postprocess-documents';
    import { createPostprocessDocumentSet, createSceneDocumentSet, hasUnsavedSceneEdits, isSceneBundleEqual } from './ui/documents';
    import { planCommitToSource, planCurveEdit, planLiteralEdit, planShapeCurveEdit, planShapeEdit, type CommitToSourcePlan, type CommitToSourceScope } from './app/commit-to-source';
    import type { ShapeMenuAction } from './core/shape/edit-menu';
    import type { ShapeHandle } from './core/shape/handles';
    import type { SceneSilhouette } from './core/shape/silhouette';
    import { suggestStepName, type ShapeEdit } from './core/shape/structure-edit';
    import type { ShapePanelHandlers, ShapePanelState } from './ui/shape-panel';
    import type { CurvePoint } from './core/curves';
    import {
        bundledWorkspaceBackend,
        type WorkspaceBackend,
        type WorkspaceContents,
    } from './ui/workspace-backend';
    import { probeDevServerBackend } from './ui/dev-server-backend';
    import {
        isLocalFolderSupported,
        pickLocalFolderBackend,
        restoreLocalFolderBackend,
        type StoredLocalFolder,
    } from './ui/local-folder-backend';
    import {
        buildSceneGlslTemplate,
        buildSceneManifestTemplate,
        buildShapeManifestTemplate,
        formatEta,
        toSceneId,
    } from './app/helpers';
    import { createStatusModel } from './ui/status-model';
    import { createWorkspaceStore } from './ui/workspace-store';
    import { downloadTextFile, uploadGcodeToMoonraker } from './ui/file-export';
    import {
        applyPrinterModelConnectionDefaults as resolvePrinterConnectionDefaults,
        checkPrinterAvailability,
        isPrinterConfigured,
        persistPrinterTarget,
        readPrinterTarget,
        type PrinterTarget,
    } from './app/printer-connection';
    import type { PrinterConnectionKind } from './core/bambu/connection-kind';
    import {
        describeHandoffPathProblem,
        isBambuHandoffSupported,
        pickBambuHandoffFolder as openBambuHandoffFolderPicker,
        reconnectBambuHandoffFolder,
        restoreBambuHandoffFolder,
        type BambuHandoffFolder,
        type BambuHandoffFolderStatus,
    } from './ui/bambu-handoff';
    import { sendPlateToBambuConnect } from './app/bambu-send';
    import { SliceEtaEstimator } from './app/slice-eta';
    import { createLayoutResizeController } from './app/layout-resize';
    import { readLayoutMode, type LayoutMode } from './app/layout-mode';
    import {
        persistRuntimeSnapshot,
        readRuntimeSnapshot,
        type AppRuntimeSnapshot,
    } from './app/runtime-session';

    const props: { studio: StudioController } = $props();
    // The controller is a singleton constructed once in main.ts and never
    // swapped; capturing it at init is intentional.
    // svelte-ignore state_referenced_locally
    const studio = props.studio;

    // Single source of truth: the controller publishes its state after every
    // mutation; these locals are pure derivations of it. Nothing in this
    // component writes them or pulls fresh snapshots by hand.
    const studioState = studio.state;
    const sceneOptions = $derived($studioState.sceneOptions);
    const printerModels = $derived($studioState.printerModels);
    const filamentProfiles = $derived($studioState.filamentProfiles);
    const sceneId = $derived($studioState.sceneId);
    const viewMode = $derived($studioState.viewMode);
    const raymarchParams = $derived($studioState.raymarchParams);
    const viewportParams = $derived($studioState.viewportParams);
    const animationParams = $derived($studioState.animationParams);
    const config = $derived($studioState.config);

    // Editable documents: working + persisted copies with dirty tracking live
    // in the document sets; the locals below are derivations of them.
    const sceneDocs = createSceneDocumentSet(studio.getSceneBundles());
    const postprocessDocs = createPostprocessDocumentSet(listPostprocessScripts());
    const sceneBundles = $derived($sceneDocs.documents);
    const persistedSceneBundles = $derived($sceneDocs.persisted);
    const sceneEditorSavePending = $derived($sceneDocs.savePending);
    const postprocessDocuments = $derived($postprocessDocs.documents);
    const persistedPostprocessDocuments = $derived($postprocessDocs.persisted);
    const postprocessSavePending = $derived($postprocessDocs.savePending);

    let workspaceBackend: WorkspaceBackend = $state(bundledWorkspaceBackend);
    /** The workspace's own scene folders as last listed, before the bundled overlay. */
    let workspaceScenes: SceneBundle[] = $state([]);
    /** Workspace scenes that replace a bundled one, by id, with the files that differ. */
    const sceneOverrides = $derived(new Map(workspaceBackend.overlaysBundled
        ? workspaceScenes.flatMap((bundle) => {
            const files = sceneOverrideFiles(bundle);
            return files === null ? [] : [[bundle.id, files] as const];
        })
        : []));
    let pendingLocalFolder: StoredLocalFolder | null = $state(null);
    let sceneEditorStatus = $state('Scene editor ready.');
    let activeSceneFileName: string = $state(SCENE_GLSL_FILE);
    let postprocessStatus = $state('Postprocess scripts ready.');
    let activePostprocessScriptId = $state(postprocessDocs.current().documents[0]?.id ?? '');
    let editorDocumentMode: 'scene' | 'postprocess' = $state('scene');
    /** Feature-list selection and hover (shape programs), by step name. */
    let shapeSelected: string[] = $state([]);
    let shapeHovered: string | null = $state(null);
    /** A span for the code editor to select and scroll to; the nonce makes a repeat reveal count. */
    let editorReveal: { fileName: string; start: number; end: number; nonce: number } | null = $state(null);
    let postprocessAutoUpdate = $state(false);

    // Session overrides per scene, persisted in the runtime snapshot.
    let sceneOverridesBySceneId: Record<string, Partial<SceneOverrides>> = $state({});

    const initialStudioState = studio.getState();
    const workspace = createWorkspaceStore({
        activeSceneLabel: studio.getSceneLabel(initialStudioState.sceneId),
        activeViewModeLabel: studio.getViewModeLabel(initialStudioState.viewMode),
    });
    const status = createStatusModel();
    interface GeneratedGcodeArtifact {
        filename: string;
        gcode: string;
        bytes: number;
        points: number;
        sliceSignature: string;
        postprocessSignature: string;
    }

    let workspacePollHandle: number | null = null;
    let printerAvailabilityPollHandle: number | null = null;
    let sliceDebugSnapshot = $state(studio.getLastSliceDebugSnapshot());
    let layoutMode: LayoutMode = $state(typeof window === 'undefined' ? 'wide' : readLayoutMode(window.innerWidth, window.innerHeight));
    let runtimeSnapshotHydrated = $state(false);
    let printerTarget: PrinterTarget = $state({
        kind: 'moonraker',
        baseUrl: '',
        apiKey: '',
        uploadPath: '',
        autoStartPrint: true,
        handoffFolderPath: '',
    });
    let bambuHandoffFolder: BambuHandoffFolder | null = $state(null);
    let bambuHandoffStatus: BambuHandoffFolderStatus = $state('none');
    let generatedGcodeArtifact: GeneratedGcodeArtifact | null = $state(null);
    let printerAvailable = $state(false);
    let postprocessAutoUpdateTimer: number | null = null;
    let postprocessAutoUpdatePending = $state(false);
    let viewerFullscreen = $state(false);
    // The light workbench is lazy-loaded and owns a tracer session only
    // while it is open; the scene inspector stays reachable beside it.
    let workbench: 'slice' | 'light' = $state('slice');
    let lightPane: 'light' | 'scene' = $state('light');
    let lightMode: typeof import('./components/optics/light-mode') | null = $state(null);
    let lightSession: LightSession | null = $state(null);
    // Light studies (studies/<id>/study.ts), kept in sync with the workspace
    // even while Light is closed so opening it needs no extra fetch.
    const studyLibrary = new StudyLibrary();
    let toolpathPreview: ToolpathPreviewView | null = $state(null);
    const hasToolpath = $derived(toolpathPreview !== null);
    let nameDialog: {
        title: string;
        label: string;
        initial: string;
        hint?: string;
        confirmLabel?: string;
        choices?: Array<{ value: string; label: string; hint: string }>;
        resolve: (value: string | null, choice: string) => void;
    } | null = $state(null);

    type NameRequest = { title: string; label: string; initial: string; hint?: string; confirmLabel?: string };

    function requestName(options: NameRequest): Promise<string | null> {
        return new Promise((resolve) => {
            nameDialog = { ...options, resolve: (value) => resolve(value) };
        });
    }

    /** A name and one of `choices` (the dialog's radio group). */
    function requestNameAndChoice(
        options: NameRequest & { choices: Array<{ value: string; label: string; hint: string }> },
    ): Promise<{ value: string; choice: string } | null> {
        return new Promise((resolve) => {
            nameDialog = { ...options, resolve: (value, choice) => resolve(value === null ? null : { value, choice }) };
        });
    }

    function settleNameDialog(value: string | null, choice = ''): void {
        nameDialog?.resolve(value, choice);
        nameDialog = null;
    }

    // Dependencies are passed as arguments so the reactive statement below
    // re-runs when they change; a zero-argument call would never invalidate.
    function buildSliceSignature(id: string, bundle: SceneBundle | null, view: SceneConfigView): string {
        return JSON.stringify({
            sceneId: id,
            // Every file: a shape program's structure lives in scene.ts.
            sceneFiles: bundle?.files ?? {},
            uniformValues: view.uniformValues,
            settings: view.settings,
        });
    }

    function buildPostprocessSignature(view: SceneConfigView): string {
        return JSON.stringify(view.pipeline.map((step) => ({
            name: step.name,
            scriptId: step.scriptId,
            enabled: step.enabled,
            params: step.params,
            error: step.error,
        })));
    }

    function persistCurrentPrinterTarget(): void {
        persistPrinterTarget(printerTarget);
    }

    async function refreshPrinterAvailability(): Promise<void> {
        printerAvailable = await checkPrinterAvailability(printerTarget);
    }

    async function applyPrinterModelConnectionDefaults(printerModelId: string): Promise<void> {
        const model = printerModels.find((candidate) => candidate.id === printerModelId);
        const next = resolvePrinterConnectionDefaults(model, printerTarget);
        if (!next) {
            return;
        }

        printerTarget = next;
        persistCurrentPrinterTarget();
        await refreshPrinterAvailability();
    }

    function captureRuntimeSnapshot(): AppRuntimeSnapshot {
        const state = $studioState;
        return {
            sceneId: state.sceneId,
            viewMode: state.viewMode,
            raymarchParams: state.raymarchParams,
            viewportParams: state.viewportParams,
            animationParams: state.animationParams,
            activePostprocessScriptId,
            postprocessAutoUpdate,
            editorDocumentMode,
            activeSceneFileName,
            viewerFullscreen,
            sceneOverrides: {
                ...sceneOverridesBySceneId,
                [state.sceneId]: studio.exportOverrides(),
            },
        };
    }

    function restoreRuntimeSnapshot(runtimeSnapshot: AppRuntimeSnapshot): void {
        if (runtimeSnapshot.sceneOverrides && typeof runtimeSnapshot.sceneOverrides === 'object') {
            sceneOverridesBySceneId = runtimeSnapshot.sceneOverrides;
        }

        if (typeof runtimeSnapshot.sceneId === 'string' && sceneOptions.some((option) => option.id === runtimeSnapshot.sceneId)) {
            void commitScene(runtimeSnapshot.sceneId);
        }

        const restoredOverrides = sceneOverridesBySceneId[$studioState.sceneId];
        if (restoredOverrides) {
            studio.restoreOverrides(restoredOverrides);
        }

        if (typeof runtimeSnapshot.viewMode === 'number') {
            studio.setViewMode(runtimeSnapshot.viewMode);
        }

        if (runtimeSnapshot.raymarchParams && typeof runtimeSnapshot.raymarchParams === 'object') {
            studio.updateRaymarchParams(runtimeSnapshot.raymarchParams);
        }

        if (runtimeSnapshot.viewportParams && typeof runtimeSnapshot.viewportParams === 'object') {
            studio.updateViewportParams(runtimeSnapshot.viewportParams);
        }

        if (runtimeSnapshot.animationParams && typeof runtimeSnapshot.animationParams === 'object') {
            studio.updateAnimationParams(runtimeSnapshot.animationParams);
        }

        if (typeof runtimeSnapshot.activePostprocessScriptId === 'string'
            && postprocessDocuments.some((document) => document.id === runtimeSnapshot.activePostprocessScriptId)) {
            activePostprocessScriptId = runtimeSnapshot.activePostprocessScriptId;
        }

        if (typeof runtimeSnapshot.postprocessAutoUpdate === 'boolean') {
            postprocessAutoUpdate = runtimeSnapshot.postprocessAutoUpdate;
        }

        if (runtimeSnapshot.editorDocumentMode === 'scene' || runtimeSnapshot.editorDocumentMode === 'postprocess') {
            editorDocumentMode = runtimeSnapshot.editorDocumentMode;
        }

        if (typeof runtimeSnapshot.activeSceneFileName === 'string') {
            activeSceneFileName = runtimeSnapshot.activeSceneFileName;
        }

        if (typeof runtimeSnapshot.viewerFullscreen === 'boolean' && runtimeSnapshot.viewerFullscreen !== viewerFullscreen) {
            viewerFullscreen = runtimeSnapshot.viewerFullscreen;
            void resizeViewportAfterLayout();
        }
    }

    $effect(() => {
        workspace.setActiveLabels(studio.getSceneLabel(sceneId), studio.getViewModeLabel(viewMode));
    });
    $effect(() => {
        studio.setToolpathOverlayVisible($workspace.overlayVisible);
    });
    const activeSceneBundle = $derived(sceneBundles.find((bundle) => bundle.id === sceneId) ?? null);
    const persistedActiveSceneBundle = $derived(persistedSceneBundles.find((bundle) => bundle.id === sceneId) ?? null);
    const sceneFileNames = $derived(activeSceneBundle ? sortSceneFileNames(Object.keys(activeSceneBundle.files)) : []);
    $effect(() => {
        if (activeSceneBundle && !(activeSceneFileName in activeSceneBundle.files)) {
            activeSceneFileName = SCENE_GLSL_FILE in activeSceneBundle.files ? SCENE_GLSL_FILE : (sceneFileNames[0] ?? SCENE_GLSL_FILE);
        }
    });
    const activeSceneSource = $derived(activeSceneBundle?.files[activeSceneFileName] ?? null);
    const sceneEditorDirty = $derived(Boolean(
        activeSceneBundle && activeSceneSource !== null &&
            activeSceneSource !== (persistedActiveSceneBundle?.files[activeSceneFileName] ?? null)
    ));
    // Any scene file with unsaved edits, not only the one in the editor: a
    // workspace refresh replaces every working copy.
    const sceneDocumentsDirty = $derived(hasUnsavedSceneEdits(sceneBundles, persistedSceneBundles));
    const sceneEditorModeLabel = $derived(workspaceBackend.kind === 'dev-server'
        ? 'Folder Sync'
        : workspaceBackend.kind === 'local-folder'
            ? 'Local Folder'
            : 'Bundled (read-only save)');
    const workspaceFolderActionLabel = $derived.by(() => (workspaceBackend.kind !== 'bundled' || !isLocalFolderSupported()
        ? null
        : pendingLocalFolder
            ? `Reconnect '${pendingLocalFolder.name}'`
            : 'Connect Project Folder…'));
    const sceneEditorLanguage = $derived(activeSceneFileName.endsWith('.glsl')
        ? 'glsl' as const
        : activeSceneFileName.endsWith('.js')
            ? 'javascript' as const
            : 'typescript' as const);
    $effect(() => {
        if (!postprocessDocuments.some((document) => document.id === activePostprocessScriptId)) {
            activePostprocessScriptId = postprocessDocuments[0]?.id ?? '';
        }
    });
    const activePostprocessDocument = $derived(postprocessDocuments.find((document) => document.id === activePostprocessScriptId) ?? null);
    const persistedActivePostprocessDocument = $derived(persistedPostprocessDocuments.find((document) => document.id === activePostprocessScriptId) ?? null);
    const postprocessDirty = $derived(Boolean(
        activePostprocessDocument &&
            (!persistedActivePostprocessDocument || activePostprocessDocument.source !== persistedActivePostprocessDocument.source)
    ));
    const postprocessModeLabel = $derived(sceneEditorModeLabel);
    const printerConfigured = $derived(isPrinterConfigured(printerTarget));
    const bambuHandoff = $derived.by((): { folderName: string | null; problem: string | null } => {
        const folder = bambuHandoffFolder;
        const folderName = folder?.name ?? null;

        if (printerTarget.kind !== 'bambu-connect') {
            return { folderName, problem: null };
        }
        if (!isBambuHandoffSupported()) {
            return { folderName, problem: 'This browser has no File System Access API; Bambu handoff needs Chrome or Edge.' };
        }
        if (!folder) {
            return { folderName, problem: 'Choose a handoff folder, then enter its absolute path.' };
        }

        return { folderName, problem: describeHandoffPathProblem(printerTarget.handoffFolderPath, folder.name) };
    });
    // Bambu Connect has nothing to probe: readiness is the handoff folder plus
    // a path that agrees with it. A revoked permission is recoverable from the
    // send click itself, so it does not gate the button.
    const printerReady = $derived(printerTarget.kind === 'bambu-connect'
        ? bambuHandoff.problem === null
        : printerAvailable);
    const currentSliceSignature = $derived(buildSliceSignature(sceneId, activeSceneBundle, config));
    const currentPostprocessSignature = $derived(buildPostprocessSignature(config));
    const hasGeneratedArtifactForCurrentSlice = $derived.by(() => Boolean(
        generatedGcodeArtifact && generatedGcodeArtifact.sliceSignature === currentSliceSignature
    ));
    const hasGeneratedArtifactForCurrentState = $derived.by(() => Boolean(
        generatedGcodeArtifact &&
            generatedGcodeArtifact.sliceSignature === currentSliceSignature &&
            generatedGcodeArtifact.postprocessSignature === currentPostprocessSignature
    ));
    const generateActionLabel = $derived(hasGeneratedArtifactForCurrentSlice && !hasGeneratedArtifactForCurrentState
        ? 'Update'
        : 'Generate');
    const showDownloadButton = $derived(hasGeneratedArtifactForCurrentState);
    const printActionLabel = $derived(printerTarget.kind === 'bambu-connect' ? 'Send to Bambu Connect' : 'Print');
    const inspectorState = $derived({
        sceneOptions,
        uniformControls: config.uniformControls,
        uniformValues: config.uniformValues,
        paramControls: config.paramControls,
        paramValues: config.paramValues,
        pipeline: config.pipeline,
        overriddenSlicerKeys: config.overriddenSlicerKeys,
        overriddenUniformKeys: config.overriddenUniformKeys,
        overriddenParamKeys: config.overriddenParamKeys,
        overrideCount: config.overrideCount,
        printerOverridden: config.printerOverridden,
        filamentOverridden: config.filamentOverridden,
        manifestError: config.manifestError,
        curves: config.curves,
        preprocessError: config.preprocessError,
        printerModels,
        filamentProfiles,
        postprocessDocuments,
        sceneId,
        viewMode,
        raymarchParams,
        viewportParams,
        animationParams,
        slicerSettings: config.settings,
        activePostprocessScriptId,
        postprocessStatus,
        postprocessDirty,
        postprocessStorageLabel: postprocessModeLabel,
        postprocessSavePending,
        postprocessAutoUpdate,
        benchmarkIterations: $status.benchmarkIterations,
        benchmarkWarmups: $status.benchmarkWarmups,
        actionPending: $status.actionPending,
        outputStatus: $status.outputStatus,
        sliceDebugSnapshot,
        printerConnection: {
            kind: printerTarget.kind,
            baseUrl: printerTarget.baseUrl,
            apiKey: printerTarget.apiKey,
            uploadPath: printerTarget.uploadPath,
            autoStartPrint: printerTarget.autoStartPrint,
            handoffFolderPath: printerTarget.handoffFolderPath,
        },
        bambuHandoffFolderName: bambuHandoff.folderName,
        bambuHandoffStatus,
        bambuHandoffProblem: bambuHandoff.problem,
        exportActionLabel: generateActionLabel,
        hasGeneratedGcode: hasGeneratedArtifactForCurrentState,
    } satisfies InspectorSchemaState);
    $effect(() => {
        if (postprocessAutoUpdatePending && !$status.actionPending) {
            postprocessAutoUpdatePending = false;
            queuePostprocessAutoUpdate();
        }
    });
    $effect(() => {
        if (runtimeSnapshotHydrated) {
            persistRuntimeSnapshot(captureRuntimeSnapshot());
        }
    });

    if (import.meta.hot) {
        import.meta.hot.dispose(() => {
            persistRuntimeSnapshot(captureRuntimeSnapshot());
        });
    }

    function sortSceneFileNames(fileNames: string[]): string[] {
        const priority = (name: string): number => {
            if (name === SCENE_GLSL_FILE) {
                return 0;
            }
            if (name === 'scene.ts' || name === 'scene.js') {
                return 1;
            }
            return 2;
        };

        return fileNames.slice().sort((left, right) => priority(left) - priority(right) || left.localeCompare(right));
    }

    async function resizeViewportAfterLayout(): Promise<void> {
        await tick();
        studio.resizeViewport();
    }

    /** Shows the code editor wherever the current layout keeps it. */
    function revealEditor(): void {
        if (layoutMode === 'wide') {
            workspace.setEditorVisible(true);
        } else {
            workspace.showDockPane('editor');
        }
    }

    async function selectTab(tabId: ControlTabId): Promise<void> {
        if (tabId === 'scene' || tabId === 'shape') {
            editorDocumentMode = 'scene';
        } else if (tabId === 'postprocess') {
            editorDocumentMode = 'postprocess';
        }

        workspace.selectTab(tabId);
        await resizeViewportAfterLayout();
    }

    async function toggleInspector(): Promise<void> {
        workspace.toggleInspector();
        await resizeViewportAfterLayout();
    }

    async function toggleEditor(): Promise<void> {
        if (!$workspace.editorVisible) {
            editorDocumentMode = $workspace.activeTab === 'postprocess' ? 'postprocess' : 'scene';
        }

        if (layoutMode === 'wide') {
            workspace.toggleEditor();
        } else if ($workspace.dockPane === 'editor' && !$workspace.inspectorCollapsed) {
            workspace.setInspectorCollapsed(true);
        } else {
            workspace.showDockPane('editor');
        }
        await resizeViewportAfterLayout();
    }

    async function toggleViewerFullscreen(): Promise<void> {
        viewerFullscreen = !viewerFullscreen;
        await resizeViewportAfterLayout();
    }

    async function switchEditorDocument(): Promise<void> {
        editorDocumentMode = editorDocumentMode === 'postprocess' ? 'scene' : 'postprocess';
        workspace.selectTab(editorDocumentMode === 'postprocess' ? 'postprocess' : 'scene');

        revealEditor();
        await resizeViewportAfterLayout();
    }

    function commitViewMode(nextViewMode: number): void {
        status.setWorkspaceStatus(studio.setViewMode(nextViewMode));
    }

    async function commitScene(nextSceneId: string): Promise<void> {
        if (nextSceneId !== sceneId) {
            sceneOverridesBySceneId = {
                ...sceneOverridesBySceneId,
                [sceneId]: studio.exportOverrides(),
            };
        }

        status.setShaderStatus('compiling', 'Compiling...');
        const result = await studio.changeScene(nextSceneId, sceneOverridesBySceneId[nextSceneId] ?? null);
        if (result.superseded) {
            return;
        }
        status.applySceneChange(result);
        refreshToolpathPreview();
    }

    function applySceneRegistryResult(result: SceneRegistrySyncResult): void {
        if (result.superseded) {
            return;
        }
        status.setShaderStatus(result.ok ? 'ok' : 'error', result.shaderMessage);
    }

    async function updateSceneFileSource(value: string): Promise<void> {
        if (!activeSceneBundle) {
            return;
        }

        const targetSceneId = activeSceneBundle.id;
        const targetFileName = activeSceneFileName;
        sceneDocs.upsertWorking({
            ...activeSceneBundle,
            files: { ...activeSceneBundle.files, [targetFileName]: value },
        });

        status.setShaderStatus('compiling', 'Compiling...');
        const result = await studio.updateSceneFile(targetSceneId, targetFileName, value);
        if (result.superseded) {
            return;
        }
        applySceneRegistryResult(result);
        sceneEditorStatus = result.ok ? 'Live preview updated.' : 'Compile failed. Fix the scene and save again.';
    }

    function selectSceneFile(fileName: string): void {
        activeSceneFileName = fileName;
    }

    function updateUniformValue(key: string, value: number): void {
        studio.updateUniformValue(key, value);
    }

    function updateParamValue(key: string, value: number): void {
        studio.updateParamValue(key, value);
    }

    function updateStepParam(stepIndex: number, key: string, value: number): void {
        studio.updateStepParam(stepIndex, key, value);
        schedulePostprocessAutoUpdate();
    }

    function setStepEnabled(stepIndex: number, enabled: boolean): void {
        studio.setStepEnabled(stepIndex, enabled);
        schedulePostprocessAutoUpdate();
    }

    function resetFieldOverride(scope: 'slicer' | 'uniform' | 'param', key: string): void {
        studio.resetOverride(scope, key);
    }

    function resetStepParamOverride(stepIndex: number, key: string): void {
        studio.resetStepParamOverride(stepIndex, key);
        schedulePostprocessAutoUpdate();
    }

    function resetAllOverrides(): void {
        status.setWorkspaceStatus(studio.resetAllOverrides());
    }

    function updateRaymarchField(key: keyof RaymarchParams, value: number): void {
        studio.updateRaymarchParams({ [key]: value });
    }

    function updateViewportField(key: keyof ViewportParams, value: number): void {
        studio.updateViewportParams({ [key]: value });
    }

    function updateAnimationField(key: keyof AnimationParams, value: number): void {
        studio.updateAnimationParams({ [key]: value });
    }

    function resetView(): void {
        status.setWorkspaceStatus(studio.resetView());
    }

    function commitPrinterModel(printerModelId: string): void {
        const result = studio.changePrinterModel(printerModelId);
        status.applyPresetChange(result);
        void applyPrinterModelConnectionDefaults(printerModelId);
    }

    function updatePrinterConnectionString(
        key: 'baseUrl' | 'apiKey' | 'uploadPath' | 'handoffFolderPath',
        value: string,
    ): void {
        printerTarget = {
            ...printerTarget,
            [key]: value.trim(),
        };
        persistCurrentPrinterTarget();
        if (key === 'baseUrl' || key === 'apiKey') {
            void refreshPrinterAvailability();
        }
    }

    function updatePrinterConnectionKind(kind: PrinterConnectionKind): void {
        printerTarget = { ...printerTarget, kind };
        persistCurrentPrinterTarget();
        void refreshPrinterAvailability();
    }

    async function pickBambuHandoffFolder(): Promise<void> {
        if (!isBambuHandoffSupported()) {
            status.setWorkspaceStatus('This browser has no File System Access API; Bambu handoff needs Chrome or Edge.');
            return;
        }

        try {
            bambuHandoffFolder = await openBambuHandoffFolderPicker();
            bambuHandoffStatus = 'connected';
            status.setWorkspaceStatus(
                `Handoff folder set to "${bambuHandoffFolder.name}". Enter its absolute path so Bambu Connect can find the file.`,
            );
        } catch (error) {
            // An aborted picker is a normal cancel, not a failure.
            if (error instanceof DOMException && error.name === 'AbortError') {
                return;
            }
            status.setWorkspaceStatus(error instanceof Error ? error.message : 'Could not open the folder picker.');
        }
    }

    function updatePrinterConnectionAutoStart(value: boolean): void {
        printerTarget = {
            ...printerTarget,
            autoStartPrint: value,
        };
        persistCurrentPrinterTarget();
    }

    function commitFilamentProfile(filamentProfileId: string): void {
        const result = studio.changeFilamentProfile(filamentProfileId);
        status.applyPresetChange(result);
    }

    function updateSlicerNumber(key: NumericSlicerKey, value: number): void {
        applySlicerSettingsUpdate(studio.updateSlicerParams({ [key]: value } as Partial<VaseSlicerSettings>));
    }

    function updateSlicerBoolean(key: BooleanSlicerKey, value: boolean): void {
        applySlicerSettingsUpdate(studio.updateSlicerParams({ [key]: value } as Partial<VaseSlicerSettings>));
    }

    function updateSlicerString(key: keyof Pick<VaseSlicerSettings, 'startGcode' | 'endGcode'>, value: string): void {
        applySlicerSettingsUpdate(studio.updateSlicerParams({ [key]: value }));
    }

    function updateSlicerMode(value: string): void {
        const nextMode = value as VaseSlicerSettings['slicerMode'];
        applySlicerSettingsUpdate(studio.updateSlicerParams({ slicerMode: nextMode }));
    }

    function applySlicerSettingsUpdate(result: SlicerSettingsUpdateResult): void {
        if (result.validationMessage) {
            status.setWorkspaceStatus(result.validationMessage);
        }
    }

    function selectPostprocessScript(scriptId: string): void {
        activePostprocessScriptId = scriptId;
        const nextDocument = postprocessDocuments.find((document) => document.id === scriptId);
        postprocessStatus = nextDocument
            ? `Editing postprocess script: ${nextDocument.name}.`
            : 'No postprocess script selected.';
        status.setWorkspaceStatus(postprocessStatus);
    }

    function updatePostprocessAutoUpdate(value: boolean): void {
        postprocessAutoUpdate = value;
        if (value) {
            queuePostprocessAutoUpdate();
            return;
        }

        if (postprocessAutoUpdateTimer !== null) {
            window.clearTimeout(postprocessAutoUpdateTimer);
            postprocessAutoUpdateTimer = null;
        }
        postprocessAutoUpdatePending = false;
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
        schedulePostprocessAutoUpdate();
    }

    function schedulePostprocessAutoUpdate(): void {
        // Wait for reactive signatures to update before checking auto-update guards.
        void tick().then(() => {
            queuePostprocessAutoUpdate();
        });
    }

    function queuePostprocessAutoUpdate(): void {
        if (!postprocessAutoUpdate || !hasGeneratedArtifactForCurrentSlice || hasGeneratedArtifactForCurrentState) {
            return;
        }

        if ($status.actionPending) {
            postprocessAutoUpdatePending = true;
            return;
        }

        if (postprocessAutoUpdateTimer !== null) {
            window.clearTimeout(postprocessAutoUpdateTimer);
        }

        postprocessAutoUpdateTimer = window.setTimeout(() => {
            postprocessAutoUpdateTimer = null;
            if (!postprocessAutoUpdate || !hasGeneratedArtifactForCurrentSlice || hasGeneratedArtifactForCurrentState || $status.actionPending) {
                return;
            }

            void generateVaseGcode();
        }, 300);
    }

    function setGeneratedArtifactForCurrentState(artifact: { filename: string; gcode: string; bytes: number; points: number }): void {
        generatedGcodeArtifact = {
            ...artifact,
            sliceSignature: currentSliceSignature,
            postprocessSignature: currentPostprocessSignature,
        };
        refreshToolpathPreview();
    }

    function refreshToolpathPreview(): void {
        toolpathPreview = studio.getToolpathPreviewView();
    }

    function selectToolpathChannel(key: string): void {
        if (studio.setToolpathColorChannel(key)) {
            refreshToolpathPreview();
        }
    }

    // The scrubber and the auto-scale toggle both move the ramp domain, so
    // the legend has to be re-read after either.
    function setToolpathLayerRange(minLayer: number, maxLayer: number): void {
        studio.setToolpathLayerRange(minLayer, maxLayer);
        refreshToolpathPreview();
    }

    function setToolpathAutoScale(autoScale: boolean): void {
        studio.setToolpathAutoScaleDomain(autoScale);
        refreshToolpathPreview();
    }

    async function buildFullArtifactWithProgress(
        reportProgress: (update: { percent: number; phaseLabel: string; detail: string }) => void,
    ): Promise<{ filename: string; gcode: string; bytes: number; points: number; warnings: string[] }> {
        const eta = new SliceEtaEstimator();

        return studio.buildVaseGcodeArtifact(currentSliceSignature, (update) => {
            const etaSeconds = eta.observe(update);
            reportProgress({
                percent: Math.max(0, Math.min(1, update.overall)) * 100,
                phaseLabel: update.phaseLabel,
                detail: etaSeconds !== null
                    ? `${update.detail} ETA ${formatEta(etaSeconds)}`
                    : update.detail,
            });
        });
    }

    async function buildUpdatedArtifactFromCachedBase(
        reportProgress: (update: { percent: number; phaseLabel: string; detail: string }) => void,
    ): Promise<{ filename: string; gcode: string; bytes: number; points: number; warnings: string[] }> {
        reportProgress({
            percent: 12,
            phaseLabel: 'Postprocess',
            detail: 'Applying updated postprocess pipeline...',
        });
        await tick();

        const artifact = await studio.buildVaseGcodeArtifactFromCachedBase(currentSliceSignature);

        reportProgress({
            percent: 100,
            phaseLabel: 'Finalizing',
            detail: 'Updated G-code artifact is ready.',
        });
        return artifact;
    }

    async function generateVaseGcode(): Promise<void> {
        const shouldUpdateFromCachedSlice = hasGeneratedArtifactForCurrentSlice && !hasGeneratedArtifactForCurrentState;

        await status.runCommand(shouldUpdateFromCachedSlice ? 'Updating G-code...' : 'Generating G-code...', async (reportProgress) => {
            try {
                const artifact = shouldUpdateFromCachedSlice
                    ? await buildUpdatedArtifactFromCachedBase(reportProgress)
                    : await buildFullArtifactWithProgress(reportProgress);

                setGeneratedArtifactForCurrentState(artifact);
                const actionVerb = shouldUpdateFromCachedSlice ? 'Updated' : 'Generated';
                const warningSuffix = artifact.warnings.length > 0
                    ? ` Warning${artifact.warnings.length === 1 ? '' : 's'}: ${artifact.warnings.join(' ')}`
                    : '';
                return `${actionVerb} ${artifact.filename} (${(artifact.bytes / 1024).toFixed(1)} KB, ${artifact.points} points). Use Download to save locally.${warningSuffix}`;
            } finally {
                sliceDebugSnapshot = studio.getLastSliceDebugSnapshot();
                if (sliceDebugSnapshot) {
                    workspace.selectTab('output');
                }
            }
        });
    }

    async function downloadGeneratedGcode(): Promise<void> {
        if (!generatedGcodeArtifact || !hasGeneratedArtifactForCurrentState) {
            status.setWorkspaceStatus('Generate or Update first, then download.');
            return;
        }

        const artifact = generatedGcodeArtifact;

        await status.runCommand('Downloading G-code...', async () => {
            downloadTextFile(artifact.filename, artifact.gcode);
            return `Downloaded ${artifact.filename} (${(artifact.bytes / 1024).toFixed(1)} KB).`;
        });
    }

    async function sendVaseGcodeToPrinter(): Promise<void> {
        if (printerTarget.kind === 'bambu-connect') {
            await sendVaseGcodeToBambuConnect();
            return;
        }

        if (!printerConfigured) {
            status.setWorkspaceStatus('Set Moonraker URL in Machine > Printer Connection to enable Print.');
            return;
        }

        if (!printerAvailable) {
            await refreshPrinterAvailability();
        }

        if (!printerAvailable) {
            status.setWorkspaceStatus(`Printer is not reachable at ${printerTarget.baseUrl}.`);
            return;
        }

        await executeSendVaseGcodeToPrinter(printerTarget);
    }

    /**
     * Runs inside the click handler on purpose: a folder whose permission
     * lapsed between sessions can only be re-granted from a user gesture.
     */
    async function sendVaseGcodeToBambuConnect(): Promise<void> {
        if (!bambuHandoffFolder) {
            status.setWorkspaceStatus('Choose a handoff folder in Machine > Printer Connection first.');
            return;
        }

        if (bambuHandoffStatus !== 'connected') {
            if (!(await reconnectBambuHandoffFolder(bambuHandoffFolder))) {
                status.setWorkspaceStatus('Write permission for the handoff folder was denied.');
                return;
            }
            bambuHandoffStatus = 'connected';
        }

        const pathProblem = describeHandoffPathProblem(printerTarget.handoffFolderPath, bambuHandoffFolder.name);
        if (pathProblem) {
            status.setWorkspaceStatus(pathProblem);
            return;
        }

        await executeSendVaseGcodeToPrinter(printerTarget);
    }

    async function executeSendVaseGcodeToPrinter(configuredTarget: PrinterTarget): Promise<void> {
        const canSendCached = Boolean(generatedGcodeArtifact && hasGeneratedArtifactForCurrentState);

        await status.runCommand(canSendCached ? 'Sending to printer...' : 'Preparing and sending...', async (reportProgress) => {
            try {
                const artifact = canSendCached && generatedGcodeArtifact
                    ? generatedGcodeArtifact
                    : hasGeneratedArtifactForCurrentSlice && !hasGeneratedArtifactForCurrentState
                        ? await buildUpdatedArtifactFromCachedBase((next) => reportProgress({
                            ...next,
                            percent: Math.min(92, Math.max(0, next.percent * 0.92)),
                        }))
                        : await buildFullArtifactWithProgress((next) => reportProgress({
                            ...next,
                            percent: Math.min(92, Math.max(0, next.percent * 0.92)),
                        }));

                if (!canSendCached) {
                    setGeneratedArtifactForCurrentState(artifact);
                }

                if (configuredTarget.kind === 'bambu-connect') {
                    if (!bambuHandoffFolder) {
                        throw new Error('No handoff folder is connected.');
                    }

                    reportProgress({
                        percent: 96,
                        phaseLabel: 'Package',
                        detail: `Packing ${artifact.filename} into a Bambu plate...`,
                    });

                    const sendResult = await sendPlateToBambuConnect({
                        filename: artifact.filename,
                        gcode: artifact.gcode,
                        settings: config.settings,
                        printerModel: printerModels.find((model) => model.id === config.settings.printerModelId),
                        filamentProfile: filamentProfiles.find((profile) => profile.id === config.settings.filamentProfileId),
                        folder: bambuHandoffFolder,
                        handoffFolderPath: configuredTarget.handoffFolderPath,
                    });

                    return `Wrote ${sendResult.packageFilename} (${sendResult.summary}) and opened Bambu Connect. Press Print there to start the job.`;
                }

                reportProgress({
                    percent: 96,
                    phaseLabel: 'Upload',
                    detail: `Uploading ${artifact.filename} to ${configuredTarget.baseUrl}...`,
                });

                const uploadResult = await uploadGcodeToMoonraker(artifact.filename, artifact.gcode, {
                    baseUrl: configuredTarget.baseUrl,
                    apiKey: configuredTarget.apiKey,
                    print: configuredTarget.autoStartPrint,
                    path: configuredTarget.uploadPath,
                });

                const actionSuffix = uploadResult.printStarted
                    ? 'Print started.'
                    : uploadResult.printQueued
                        ? 'Print queued.'
                        : 'Upload complete.';

                return `Sent ${artifact.filename} to ${uploadResult.root}/${uploadResult.path}. ${actionSuffix}`;
            } finally {
                sliceDebugSnapshot = studio.getLastSliceDebugSnapshot();
                if (sliceDebugSnapshot) {
                    workspace.selectTab('output');
                }
            }
        });
    }

    async function benchmarkVaseGcode(): Promise<void> {
        const iterations = Math.max(1, $status.benchmarkIterations || 1);
        const warmups = Math.max(0, $status.benchmarkWarmups || 0);
        const measuredLabel = `${iterations} measured run${iterations === 1 ? '' : 's'}`;
        const warmupLabel = `${warmups} warmup run${warmups === 1 ? '' : 's'}`;
        await status.runCommand(`Benchmarking ${measuredLabel} after ${warmupLabel}...`, async () => {
            const summary = await studio.benchmarkVaseGcode(iterations, warmups);
            sliceDebugSnapshot = studio.getLastSliceDebugSnapshot();
            refreshToolpathPreview();
            return `Benchmark settled on ${summary.measuredRuns} measured run${summary.measuredRuns === 1 ? '' : 's'} after ${summary.warmupRuns} warmup run${summary.warmupRuns === 1 ? '' : 's'}: avg ${summary.averageMs.toFixed(1)} ms, median ${summary.medianMs.toFixed(1)} ms, min ${summary.minMs.toFixed(1)} ms, max ${summary.maxMs.toFixed(1)} ms, spread ${summary.spreadMs.toFixed(1)} ms. Phase avg: sample ${summary.averageContourSamplingMs.toFixed(1)} ms, toolpath ${summary.averageToolpathBuildMs.toFixed(1)} ms, gcode ${summary.averageGcodeBuildMs.toFixed(1)} ms. Last output: ${(summary.bytes / 1024).toFixed(1)} KB, ${summary.points} points, ${summary.layers} layers.`;
        });
    }

    async function saveActiveSceneFile(): Promise<void> {
        if (!activeSceneBundle || !sceneEditorDirty || sceneEditorSavePending) {
            return;
        }

        if (!workspaceBackend.writable) {
            sceneEditorStatus = 'Connect a project folder or run the dev server to save scene files to disk.';
            status.setWorkspaceStatus(sceneEditorStatus);
            return;
        }

        sceneEditorStatus = `Saving ${activeSceneFileName} to ${workspaceBackend.label}/scenes/${activeSceneBundle.id}...`;
        try {
            sceneEditorStatus = await persistSceneFile(activeSceneBundle.id, activeSceneFileName);
        } catch (error) {
            sceneEditorStatus = error instanceof Error ? error.message : 'Scene save failed.';
        }
        status.setWorkspaceStatus(sceneEditorStatus);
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
            const savedBundle = await workspaceBackend.saveSceneFile(targetSceneId, fileName, bundle?.files[fileName] ?? '');
            sceneDocs.applySaved(overlayBundledScene(savedBundle));
            applySceneRegistryResult(await studio.syncSceneBundles(sceneDocs.current().documents));
            return `Saved ${fileName} to ${workspaceBackend.label}/scenes/${savedBundle.id}.`;
        } finally {
            sceneDocs.setSavePending(false);
        }
    }

    /**
     * Writes an overridden uniform's or param's session value into the scene
     * manifest as its default, then drops the override.
     */
    async function commitFieldToSource(scope: CommitToSourceScope, key: string): Promise<void> {
        const planned = planCommitToSource(activeSceneBundle, config, scope, key);
        if (!planned.ok) {
            status.setWorkspaceStatus(planned.reason);
            return;
        }
        await applyManifestEdit(planned.plan, () => studio.resetOverride(scope, key));
    }

    function previewCurve(key: string, points: CurvePoint[]): void {
        studio.previewCurve(key, points);
    }

    function cancelCurveDraft(key: string): void {
        studio.clearCurveDraft(key);
    }

    /** Writes a finished curve edit into the manifest; the drag's draft is dropped once the file holds it. */
    async function commitCurve(key: string, points: CurvePoint[]): Promise<void> {
        const planned = planCurveEdit(activeSceneBundle, config, key, points);
        if (!planned.ok) {
            studio.clearCurveDraft(key);
            status.setWorkspaceStatus(planned.reason);
            return;
        }
        await applyManifestEdit(planned.plan, () => studio.clearCurveDraft(key));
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
        if (!workspaceBackend.writable) {
            message = `${plan.summary} written into ${plan.fileName} in memory; connect a project folder or run the dev server to save it.`;
        } else if (!bundleWasClean || documents.savePending) {
            message = `${plan.summary} written into ${plan.fileName}, next to unsaved edits; save the scene to keep it.`;
        } else {
            try {
                await persistSceneFile(plan.sceneId, plan.fileName);
                message = `${plan.summary} committed to ${workspaceBackend.label}/scenes/${plan.sceneId}/${plan.fileName}.`;
            } catch (error) {
                message = error instanceof Error ? error.message : 'Scene save failed.';
            }
        }
        sceneEditorStatus = message;
        status.setWorkspaceStatus(message);
    }

    function revertActiveSceneFile(): void {
        if (!activeSceneBundle || !persistedActiveSceneBundle) {
            return;
        }

        const persistedSource = persistedActiveSceneBundle.files[activeSceneFileName];
        if (typeof persistedSource !== 'string') {
            return;
        }

        void updateSceneFileSource(persistedSource);
        sceneEditorStatus = `Reverted ${activeSceneFileName} to the last saved version.`;
        status.setWorkspaceStatus(sceneEditorStatus);
    }

    async function saveActivePostprocessDocument(): Promise<void> {
        if (!activePostprocessDocument || !postprocessDirty || postprocessSavePending) {
            return;
        }

        if (!workspaceBackend.writable) {
            postprocessStatus = 'Connect a project folder or run the dev server to save postprocess scripts to disk.';
            status.setWorkspaceStatus(postprocessStatus);
            return;
        }

        postprocessDocs.setSavePending(true);
        postprocessStatus = 'Saving postprocess script to folder...';

        try {
            const savedDocument = await workspaceBackend.savePostprocessDocument(activePostprocessDocument);
            postprocessDocs.applySaved(savedDocument);
            upsertPostprocessScript(savedDocument);
            studio.refreshConfiguration();
            postprocessStatus = `Saved ${savedDocument.fileName} to ${workspaceBackend.label}/postprocess-scripts.`;
            status.setWorkspaceStatus(postprocessStatus);
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Postprocess save failed.';
            postprocessStatus = message;
            status.setWorkspaceStatus(message);
        } finally {
            postprocessDocs.setSavePending(false);
        }
    }

    function revertActivePostprocessDocument(): void {
        if (!activePostprocessDocument || !persistedActivePostprocessDocument) {
            return;
        }

        updatePostprocessSource(persistedActivePostprocessDocument.source);
        postprocessStatus = `Reverted ${persistedActivePostprocessDocument.fileName} to the last saved version.`;
        status.setWorkspaceStatus(postprocessStatus);
    }

    async function createAndActivatePostprocessScript(): Promise<void> {
        if (typeof window === 'undefined') {
            return;
        }

        const requestedName = await requestName({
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
        editorDocumentMode = 'postprocess';
        workspace.selectTab('postprocess');
        revealEditor();
        postprocessStatus = `Created ${nextDocument.fileName}. Reference it from a scene manifest with usePostprocess('${nextDocument.id}').`;
        status.setWorkspaceStatus(postprocessStatus);

        if (workspaceBackend.writable) {
            await saveActivePostprocessDocument();
        }
    }

    async function createAndActivateScene(): Promise<void> {
        if (typeof window === 'undefined') {
            return;
        }

        const request = await requestNameAndChoice({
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

        if (workspaceBackend.writable) {
            try {
                if (!isShape) {
                    await workspaceBackend.saveSceneFile(nextSceneId, SCENE_GLSL_FILE, files[SCENE_GLSL_FILE]);
                }
                const savedBundle = await workspaceBackend.saveSceneFile(nextSceneId, 'scene.ts', manifestSource);
                sceneDocs.applySaved(overlayBundledScene(savedBundle));
            } catch (error) {
                const message = error instanceof Error ? error.message : 'Scene creation failed.';
                sceneEditorStatus = message;
                status.setWorkspaceStatus(message);
                return;
            }
        } else {
            sceneDocs.upsertWorking({
                id: nextSceneId,
                name: requestedName.trim() || nextSceneId,
                files,
            });
        }

        applySceneRegistryResult(await studio.syncSceneBundles(sceneDocs.current().documents));
        editorDocumentMode = 'scene';
        workspace.selectTab(isShape ? 'shape' : 'scene');
        if (isShape) {
            workspace.showDockPane('inspector');
        } else {
            revealEditor();
        }
        await commitScene(nextSceneId);
        activeSceneFileName = isShape ? 'scene.ts' : SCENE_GLSL_FILE;
        sceneEditorStatus = workspaceBackend.writable
            ? `Created ${workspaceBackend.label}/scenes/${nextSceneId}/ with ${Object.keys(files).join(' and ')}.`
            : `Created scene '${nextSceneId}' in memory. Connect a project folder or run the dev server to persist it.`;
        status.setWorkspaceStatus(sceneEditorStatus);
        await resizeViewportAfterLayout();
    }

    async function createSceneFile(): Promise<void> {
        if (typeof window === 'undefined' || !activeSceneBundle) {
            return;
        }

        const suggestion = 'scene.ts' in activeSceneBundle.files ? 'helper.ts' : 'scene.ts';
        const requestedFileName = await requestName({
            title: 'New Scene File',
            label: 'File name',
            initial: suggestion,
            hint: 'Use a .glsl, .ts, or .js extension.',
        });
        if (requestedFileName === null) {
            return;
        }

        const fileName = requestedFileName.trim();
        if (!/^[a-z0-9][a-z0-9 _.()-]*\.(glsl|ts|js)$/i.test(fileName)) {
            sceneEditorStatus = `Invalid scene file name: ${fileName}`;
            status.setWorkspaceStatus(sceneEditorStatus);
            return;
        }

        if (fileName in activeSceneBundle.files) {
            activeSceneFileName = fileName;
            return;
        }

        const initialSource = fileName === 'scene.ts'
            ? buildSceneManifestTemplate(activeSceneBundle.name)
            : `// ${fileName}\n`;

        const targetSceneId = activeSceneBundle.id;
        sceneDocs.upsertWorking({
            ...activeSceneBundle,
            files: { ...activeSceneBundle.files, [fileName]: initialSource },
        });
        applySceneRegistryResult(await studio.updateSceneFile(targetSceneId, fileName, initialSource));
        activeSceneFileName = fileName;

        if (workspaceBackend.writable) {
            try {
                const savedBundle = await workspaceBackend.saveSceneFile(targetSceneId, fileName, initialSource);
                sceneDocs.applySaved(overlayBundledScene(savedBundle));
                sceneEditorStatus = `Created ${workspaceBackend.label}/scenes/${targetSceneId}/${fileName}.`;
            } catch (error) {
                sceneEditorStatus = error instanceof Error ? error.message : 'Scene file creation failed.';
            }
        } else {
            sceneEditorStatus = `Created ${fileName} in memory. Connect a project folder or run the dev server to persist it.`;
        }
        status.setWorkspaceStatus(sceneEditorStatus);
    }

    const layoutResize = createLayoutResizeController({
        workspace,
        canResizeDock: () => layoutMode !== 'narrow',
        resizeViewport: () => studio.resizeViewport(),
        resizeViewportAfterLayout: () => {
            void resizeViewportAfterLayout();
        },
    });
    const {
        startInspectorResize,
        startEditorResize,
        handleDockKeydown,
        handleEditorResizeKeydown,
        resetInspectorWidth,
    } = layoutResize;

    function handleWindowKeydown(event: KeyboardEvent): void {
        if (event.key === 'Escape' && viewerFullscreen) {
            event.preventDefault();
            void toggleViewerFullscreen();
            return;
        }

        // Save the active document from anywhere; without this, Cmd+S outside
        // the editor opens the browser's save-page dialog with edits pending.
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's' && !event.shiftKey && !event.altKey) {
            if (event.defaultPrevented) {
                return; // the editor panel already handled this save
            }
            event.preventDefault();
            if (editorDocumentMode === 'postprocess') {
                if (postprocessDirty) {
                    void saveActivePostprocessDocument();
                }
            } else if (sceneEditorDirty) {
                void saveActiveSceneFile();
            }
        }
    }

    /**
     * Shows a step's declaration in the code editor: always when `open`,
     * otherwise only when the editor is already showing.
     */
    async function revealShapeStep(name: string, open: boolean): Promise<void> {
        const features = config.shapeFeatures;
        const feature = features?.features.find((candidate) => candidate.name === name);
        if (!features || !feature) {
            return;
        }
        const editorShowing = showEditorColumn
            || (layoutMode !== 'wide' && showSidePanel && $workspace.dockPane === 'editor');
        if (!editorShowing && !open) {
            return;
        }
        if (open) {
            revealEditor();
        }
        editorDocumentMode = 'scene';
        activeSceneFileName = features.fileName;
        await tick();
        editorReveal = { fileName: features.fileName, start: feature.span.start, end: feature.span.end, nonce: (editorReveal?.nonce ?? 0) + 1 };
    }

    async function commitShapeLiteral(...[target, value, step]: Parameters<ShapePanelHandlers['commitLiteral']>): Promise<void> {
        const planned = planLiteralEdit(activeSceneBundle, config.shapeFeatures, target, value, step);
        if (!planned.ok) {
            studio.clearSlotDrafts();
            status.setWorkspaceStatus(planned.reason);
            return;
        }
        await applyManifestEdit(planned.plan, () => studio.clearSlotDrafts());
    }

    /**
     * Runs a Shape-tab menu action: asks for the name or text it needs, then
     * writes the edit into scene.ts. A refused name asks again, with the reason.
     */
    async function runShapeAction(action: ShapeMenuAction): Promise<void> {
        const features = config.shapeFeatures;
        if (!features) {
            return;
        }
        let hint: string | undefined;
        let initial = action.kind === 'name'
            ? action.initial ?? suggestStepName(features.source, features.fileName, action.base ?? 'step')
            : action.kind === 'text' ? action.initial : '';
        for (;;) {
            let edit: ShapeEdit;
            if (action.kind === 'edit') {
                edit = action.edit;
            } else {
                const value = await requestName({
                    title: action.title,
                    label: action.kind === 'name' ? 'Name' : action.label,
                    initial,
                    hint,
                    confirmLabel: 'Apply',
                });
                if (value === null) {
                    return;
                }
                initial = value;
                edit = action.make(value);
            }
            const planned = planShapeEdit(activeSceneBundle, config.shapeFeatures, edit);
            if (!planned.ok) {
                if (action.kind === 'edit') {
                    status.setWorkspaceStatus(planned.reason);
                    return;
                }
                hint = planned.reason;
                continue;
            }
            await applyManifestEdit(planned.plan, () => {});
            if (planned.select) {
                shapeSelected = planned.select;
            }
            return;
        }
    }

    const shapeHandlers: ShapePanelHandlers = {
        select: (name, options) => {
            if (name === null) {
                shapeSelected = [];
                return;
            }
            if (options?.extend) {
                shapeSelected = shapeSelected.includes(name)
                    ? shapeSelected.filter((candidate) => candidate !== name)
                    : [...shapeSelected, name];
            } else {
                shapeSelected = [name];
            }
            if (options?.reveal) {
                void revealShapeStep(name, false);
            }
        },
        hover: (name) => {
            shapeHovered = name;
        },
        previewLiteral: (slots, value) => {
            if (slots.length > 0) {
                studio.previewSlots(Object.fromEntries(slots.map((slot) => [slot, value])));
            }
        },
        commitLiteral: commitShapeLiteral,
        cancelPreview: () => studio.clearSlotDrafts(),
        previewCurve: (curve, points) => {
            if (points.length !== curve.slots.length) {
                return;
            }
            const values: Record<number, number> = {};
            points.forEach(([t, value], index) => {
                const [tSlot, valueSlot] = curve.slots[index];
                if (tSlot !== null) {
                    values[tSlot] = t;
                }
                if (valueSlot !== null) {
                    values[valueSlot] = value;
                }
            });
            studio.previewSlots(values);
        },
        commitCurve: async (curve, points) => {
            const planned = planShapeCurveEdit(activeSceneBundle, config.shapeFeatures, curve, points);
            if (!planned.ok) {
                studio.clearSlotDrafts();
                status.setWorkspaceStatus(planned.reason);
                return;
            }
            await applyManifestEdit(planned.plan, () => studio.clearSlotDrafts());
        },
        run: runShapeAction,
        showCode: (name) => revealShapeStep(name, true),
        resetUniform: (key) => resetFieldOverride('uniform', key),
        commitUniform: (key) => commitFieldToSource('uniform', key),
    };

    /** A click on the model while the Shape tab is open selects the step that owns the surface there. */
    function handleShapePick(step: string | null, hit: boolean): void {
        if (!shapePanelOpen) {
            return;
        }
        shapeSelected = step ? [step] : [];
        if (step) {
            void revealShapeStep(step, false);
        } else if (hit) {
            status.setWorkspaceStatus('That surface comes from code outside any named shape step.');
        }
    }

    const inspectorHandlers: InspectorSchemaHandlers = {
        commitViewMode,
        commitScene,
        updateUniformValue,
        updateParamValue,
        updateStepParam,
        setStepEnabled,
        resetFieldOverride,
        resetStepParamOverride,
        resetAllOverrides,
        commitFieldToSource,
        previewCurve,
        commitCurve,
        cancelCurveDraft,
        updateViewportField,
        resetView,
        updateRaymarchField,
        updateAnimationField,
        updateSlicerMode,
        updateSlicerNumber,
        updateSlicerBoolean,
        commitPrinterModel,
        updateSlicerString,
        commitFilamentProfile,
        selectPostprocessScript,
        updatePostprocessAutoUpdate,
        createPostprocessScript: createAndActivatePostprocessScript,
        savePostprocessScript: saveActivePostprocessDocument,
        revertPostprocessScript: revertActivePostprocessDocument,
        setBenchmarkIterations: (value) => status.setBenchmarkIterations(value),
        setBenchmarkWarmups: (value) => status.setBenchmarkWarmups(value),
        updatePrinterConnectionString,
        updatePrinterConnectionAutoStart,
        updatePrinterConnectionKind,
        pickBambuHandoffFolder,
        generateVaseGcode,
        downloadGeneratedGcode,
        benchmarkVaseGcode,
    };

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

    /**
     * Lays the workspace over the bundled defaults and applies whatever
     * changed. Scenes and scripts are left alone while their editor holds
     * unsaved edits, since a refresh would replace the working copy.
     */
    function applyWorkspaceContents(contents: WorkspaceContents): void {
        workspaceScenes = contents.scenes;
        studyLibrary.sync(mergeWithBundledStudies(contents.studies));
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
            sceneEditorStatus = 'Save or revert the unsaved scene edits before removing an override.';
            status.setWorkspaceStatus(sceneEditorStatus);
            return;
        }
        const folder = `${workspaceBackend.label}/scenes/${sceneId}`;
        const fileNames = Object.keys(bundle.files).sort().join(', ');
        if (!window.confirm(`Delete ${fileNames} from ${folder}? The bundled ${sceneId} takes its place.`)) {
            return;
        }
        try {
            await workspaceBackend.removeScene(sceneId);
            const contents = await workspaceBackend.listContents();
            if (contents) {
                applyWorkspaceContents(contents);
            }
            sceneEditorStatus = `Removed ${folder}: the bundled ${sceneId} is back.`;
        } catch (error) {
            sceneEditorStatus = `Removing ${folder} failed: ${error instanceof Error ? error.message : String(error)}`;
        }
        status.setWorkspaceStatus(sceneEditorStatus);
    }

    async function activateWorkspaceBackend(backend: WorkspaceBackend): Promise<void> {
        workspaceBackend = backend;

        const contents = await backend.listContents();
        if (contents) {
            applyWorkspaceContents(contents);
        }

        const statuses = describeWorkspaceStatuses(backend);
        sceneEditorStatus = statuses.scene;
        postprocessStatus = statuses.postprocess;
        status.setWorkspaceStatus(sceneEditorStatus);
    }

    async function connectWorkspaceFolder(): Promise<void> {
        if (!isLocalFolderSupported()) {
            return;
        }

        try {
            const backend = pendingLocalFolder
                ? await pendingLocalFolder.reconnect()
                : await pickLocalFolderBackend();
            pendingLocalFolder = null;

            if (backend) {
                await activateWorkspaceBackend(backend);
            } else {
                sceneEditorStatus = 'Folder access was not granted; staying on the bundled snapshot.';
                status.setWorkspaceStatus(sceneEditorStatus);
            }
        } catch (error) {
            if (error instanceof DOMException && error.name === 'AbortError') {
                return;
            }
            sceneEditorStatus = error instanceof Error ? error.message : 'Folder connection failed.';
            status.setWorkspaceStatus(sceneEditorStatus);
        }
    }

    onMount(() => {
        const handleWindowResize = () => {
            layoutMode = readLayoutMode(window.innerWidth, window.innerHeight);
        };

        const handlePersistRuntimeSnapshot = () => {
            if (!runtimeSnapshotHydrated) {
                return;
            }

            persistRuntimeSnapshot(captureRuntimeSnapshot());
        };

        window.addEventListener('resize', handleWindowResize);
        window.addEventListener('beforeunload', handlePersistRuntimeSnapshot);
        window.addEventListener('pagehide', handlePersistRuntimeSnapshot);

        let disposed = false;

        let workspaceRefreshInFlight = false;
        const refreshWorkspace = async (): Promise<void> => {
            if (!workspaceBackend.writable || workspaceRefreshInFlight) {
                return;
            }

            workspaceRefreshInFlight = true;
            try {
                const contents = await workspaceBackend.listContents();
                if (contents && !disposed) {
                    applyWorkspaceContents(contents);
                }
            } finally {
                workspaceRefreshInFlight = false;
            }
        };

        void (async () => {
            try {
                let initialBackend = await probeDevServerBackend();
                if (!initialBackend && isLocalFolderSupported()) {
                    const restored = await restoreLocalFolderBackend();
                    if (restored.status === 'connected') {
                        initialBackend = restored.backend;
                    } else if (restored.status === 'needs-permission') {
                        pendingLocalFolder = restored.folder;
                    }
                }
                if (disposed) {
                    return;
                }

                await activateWorkspaceBackend(initialBackend ?? bundledWorkspaceBackend);
                if (disposed) {
                    return;
                }

                studio.init();
                studio.setShapePickHandler(handleShapePick);
                printerTarget = readPrinterTarget();
                if (!isPrinterConfigured(printerTarget)) {
                    await applyPrinterModelConnectionDefaults($studioState.config.settings.printerModelId);
                }
                const restoredHandoff = await restoreBambuHandoffFolder();
                bambuHandoffFolder = restoredHandoff.folder;
                bambuHandoffStatus = restoredHandoff.status;
                await refreshPrinterAvailability();
                if (disposed) {
                    return;
                }
                status.setShaderStatus('ready', 'Ready');

                const runtimeSnapshot = readRuntimeSnapshot();
                if (runtimeSnapshot) {
                    restoreRuntimeSnapshot(runtimeSnapshot);
                }
                runtimeSnapshotHydrated = true;
                persistRuntimeSnapshot(captureRuntimeSnapshot());

                // Polling is cheap and self-guarding (the refresher no-ops on
                // read-only backends), so it always runs: a folder connected
                // later starts syncing without extra wiring. The disposed
                // guards above keep a mid-init unmount from leaking it.
                workspacePollHandle = window.setInterval(() => {
                    void refreshWorkspace();
                }, 1200);
                printerAvailabilityPollHandle = window.setInterval(() => {
                    void refreshPrinterAvailability();
                }, 12000);
            } catch (error) {
                const message = error instanceof Error ? error.message : 'Failed to initialize renderer';
                status.setShaderStatus('error', message);
                status.setWorkspaceStatus('Renderer initialization failed.');
                console.error('[Startup] Renderer initialization failed.', error);
            }
        })();

        return () => {
            disposed = true;
            window.removeEventListener('resize', handleWindowResize);
            window.removeEventListener('beforeunload', handlePersistRuntimeSnapshot);
            window.removeEventListener('pagehide', handlePersistRuntimeSnapshot);
            if (workspacePollHandle !== null) {
                window.clearInterval(workspacePollHandle);
                workspacePollHandle = null;
            }
            if (printerAvailabilityPollHandle !== null) {
                window.clearInterval(printerAvailabilityPollHandle);
                printerAvailabilityPollHandle = null;
            }
        };
    });

    async function selectWorkbench(next: 'slice' | 'light'): Promise<void> {
        if (next === workbench) {
            return;
        }
        workbench = next;
        if (next === 'slice') {
            lightSession?.dispose();
            lightSession = null;
            return;
        }
        try {
            lightMode ??= await import('./components/optics/light-mode');
        } catch (error) {
            status.setWorkspaceStatus(`Light workbench failed to load: ${error instanceof Error ? error.message : String(error)}`);
            workbench = 'slice';
            return;
        }
        if (workbench !== 'light' || lightSession) {
            return;
        }
        // Wait for the side panel to show the light pane before starting.
        lightPane = 'light';
        await tick();
        const session = new lightMode.LightSession({
            studies: studyLibrary,
            geometryFeed: (form) => studio.getSceneGeometryFeed(form),
            geometryLibrary: studio.getSceneGeometryLibrary(),
            camera: () => studio.getCameraState(),
            viewportElement: () => document.getElementById('preview'),
        });
        lightSession = session;
        session.start();
    }

    onDestroy(() => {
        lightSession?.dispose();
        layoutResize.cleanup();
        if (postprocessAutoUpdateTimer !== null) {
            window.clearTimeout(postprocessAutoUpdateTimer);
            postprocessAutoUpdateTimer = null;
        }
        studio.dispose();
    });


    // One reactive prop bag for the editor panel so the side-dock and
    // bottom-dock placements cannot drift apart.
    const documentEditorProps = $derived.by(() => ({
        panelLabel: editorDocumentMode === 'postprocess' ? 'Script Editor' : 'Scene Editor',
        storageLabel: editorDocumentMode === 'postprocess' ? postprocessModeLabel : sceneEditorModeLabel,
        dirty: editorDocumentMode === 'postprocess' ? postprocessDirty : sceneEditorDirty,
        dirtyLabel: editorDocumentMode === 'postprocess' ? 'Unsaved Script' : 'Unsaved Scene',
        savePending: editorDocumentMode === 'postprocess' ? postprocessSavePending : sceneEditorSavePending,
        statusText: editorDocumentMode === 'postprocess' ? postprocessStatus : sceneEditorStatus,
        documentName: editorDocumentMode === 'postprocess' ? activePostprocessDocument?.name ?? null : activeSceneBundle?.name ?? null,
        documentFileName: editorDocumentMode === 'postprocess' ? activePostprocessDocument?.fileName ?? null : activeSceneFileName,
        source: editorDocumentMode === 'postprocess' ? activePostprocessDocument?.source ?? null : activeSceneSource,
        createLabel: editorDocumentMode === 'postprocess' ? 'New Script' : 'New Scene',
        saveLabel: editorDocumentMode === 'postprocess' ? 'Save Script' : 'Save File',
        documentMode: editorDocumentMode,
        language: editorDocumentMode === 'postprocess' ? (activePostprocessDocument?.language ?? 'typescript') : sceneEditorLanguage,
        fileOptions: editorDocumentMode === 'scene'
            ? sceneFileNames.map((fileName) => ({ value: fileName, label: fileName }))
            : postprocessDocuments.map((document) => ({ value: document.id, label: document.fileName })),
        activeFileOption: editorDocumentMode === 'scene' ? activeSceneFileName : activePostprocessScriptId,
        onSelectFileOption: editorDocumentMode === 'scene' ? selectSceneFile : selectPostprocessScript,
        addFileLabel: editorDocumentMode === 'scene' ? 'Add File' : null,
        onAddFile: createSceneFile,
        onChangeSource: editorDocumentMode === 'postprocess' ? updatePostprocessSource : updateSceneFileSource,
        onCreate: editorDocumentMode === 'postprocess' ? createAndActivatePostprocessScript : createAndActivateScene,
        onSave: editorDocumentMode === 'postprocess' ? saveActivePostprocessDocument : saveActiveSceneFile,
        onRevert: editorDocumentMode === 'postprocess' ? revertActivePostprocessDocument : revertActiveSceneFile,
        onSwitchDocument: switchEditorDocument,
        // The shared side panel closes as a whole; only the wide layout's
        // dedicated editor column has its own close button.
        onClose: layoutMode === 'wide' ? toggleEditor : null,
        reveal: editorDocumentMode === 'scene' ? editorReveal : null,
        notice: editorDocumentMode === 'scene' ? sceneOverrideNotice(activeSceneBundle?.id ?? null) : null,
    }));

    function sceneOverrideNotice(sceneId: string | null): { text: string; title: string; actionLabel: string; onAction: () => Promise<void> } | null {
        const files = sceneId ? sceneOverrides.get(sceneId) : undefined;
        if (!sceneId || !files) {
            return null;
        }
        const differs = files.length === 0
            ? 'its files match the bundled ones'
            : `${files.join(', ')} ${files.length === 1 ? 'differs' : 'differ'}`;
        return {
            text: `Overrides the bundled scene: ${differs}.`,
            title: `${workspaceBackend.label}/scenes/${sceneId} is laid over the bundled scene of the same id. Removing it deletes the folder's scene files.`,
            actionLabel: 'Remove override',
            onAction: () => removeSceneOverride(sceneId),
        };
    }
    const showEditorColumn = $derived(layoutMode === 'wide' && $workspace.editorVisible && !viewerFullscreen);
    const showSidePanel = $derived(!$workspace.inspectorCollapsed && !viewerFullscreen);

    // The viewport draws the pick variant only while the Shape tab is open. It
    // stays asked for while a GLSL scene shows the Scene tab in its place
    // (GLSL scenes have no variant), so switching back costs no extra compile.
    const shapePanelOpen = $derived.by(() => $workspace.activeTab === 'shape'
        && showSidePanel
        && (workbench === 'light' ? lightPane === 'scene' : layoutMode === 'wide' || $workspace.dockPane === 'inspector'));

    // Curve steps, read again whenever the configuration changes (values, the file).
    const shapeCurves = $derived(config.shapeFeatures ? studio.getShapeCurves() : []);
    let shapeSilhouette: SceneSilhouette | null = $state(null);
    let silhouetteTimer: ReturnType<typeof setTimeout> | null = null;
    // The silhouette behind the curve editor follows the model: re-measured a
    // moment after the values or the file stop changing, while a curve shows.
    $effect(() => {
        const wanted = shapePanelOpen && shapeCurves.length > 0;
        const key = wanted ? `${$studioState.sceneId}|${config.shapeFeatures?.source.length}|${JSON.stringify(config.uniformValues)}` : '';
        if (silhouetteTimer !== null) {
            clearTimeout(silhouetteTimer);
            silhouetteTimer = null;
        }
        if (!key) {
            return;
        }
        silhouetteTimer = setTimeout(() => {
            silhouetteTimer = null;
            void studio.measureSilhouette().then((silhouette) => {
                shapeSilhouette = silhouette;
            }).catch((error) => {
                console.error('[shape] Silhouette failed.', error);
            });
        }, 250);
    });

    // The measured distance bound: the check of the analytic one while the Shape
    // tab shows it, and the bound itself when there is no analytic one.
    let boundTimer: ReturnType<typeof setTimeout> | null = null;
    let boundKey = '';
    $effect(() => {
        const bound = config.distanceBound;
        const wanted = bound !== null && (shapePanelOpen || bound.analytic === null);
        const key = wanted ? `${$studioState.sceneId}|${config.shapeFeatures?.source.length}|${JSON.stringify(config.uniformValues)}` : '';
        // Publishing a measurement changes the config too: only new values measure again.
        if (key === boundKey) {
            return;
        }
        boundKey = key;
        if (boundTimer !== null) {
            clearTimeout(boundTimer);
            boundTimer = null;
        }
        if (!key) {
            return;
        }
        boundTimer = setTimeout(() => {
            boundTimer = null;
            void studio.measureShapeBound().catch((error) => {
                status.setShaderStatus('error', `Measuring the distance bound failed: ${error instanceof Error ? error.message : String(error)}`);
            });
        }, 400);
    });

    const shapeState: ShapePanelState | null = $derived(config.shapeFeatures
        ? {
            features: config.shapeFeatures,
            selected: shapeSelected,
            hovered: shapeHovered,
            uniformControls: config.uniformControls,
            uniformValues: config.uniformValues,
            overriddenUniformKeys: config.overriddenUniformKeys,
            curves: shapeCurves,
            silhouette: shapeSilhouette,
            distanceBound: config.distanceBound,
        }
        : null);

    // Viewport handles of the selected steps while the Shape tab is open.
    const shapeHandleList = $derived(shapePanelOpen && config.shapeFeatures && shapeSelected.length > 0
        ? studio.getShapeHandles([...shapeSelected])
        : []);
    const shapeHandleProps = $derived(shapeHandleList.length > 0
        ? {
            handles: shapeHandleList,
            camera: () => studio.getCameraState(),
            onPreview: previewShapeHandle,
            onCommit: commitShapeHandle,
            onCancel: (handle: ShapeHandle) => {
                if (handle.driver.kind === 'literal') {
                    studio.clearSlotDrafts();
                }
            },
        }
        : null);

    function previewShapeHandle(handle: ShapeHandle, value: number): void {
        const driver = handle.driver;
        if (driver.kind === 'literal') {
            studio.previewSlots(Object.fromEntries(driver.slots.map((slot) => [slot, value])));
        } else {
            updateUniformValue(driver.key, value);
        }
    }

    async function commitShapeHandle(handle: ShapeHandle, value: number, step: number): Promise<void> {
        const driver = handle.driver;
        if (driver.kind === 'literal') {
            await commitShapeLiteral({ label: handle.label, span: driver.span, text: driver.text }, value, step);
            return;
        }
        // A uniform moves like its slider: a session value, committed from its row when wanted.
        updateUniformValue(driver.key, value);
        status.setWorkspaceStatus(`${driver.key} = ${Number(value.toPrecision(6))} (session value; commit it from the uniform's row).`);
    }
    $effect(() => {
        const open = shapePanelOpen;
        void studio.setShapePicking(open).then((result) => {
            if (!result.ok && !result.superseded) {
                status.setShaderStatus('error', `Pick shader: ${result.message}`);
            }
        });
    });

    $effect(() => {
        studio.setShapeMarks([...shapeSelected], shapeHovered);
    });

    // A selection the program no longer has (renamed, deleted, another scene) is dropped.
    $effect(() => {
        const features = config.shapeFeatures?.features ?? [];
        if (shapeSelected.some((name) => !features.some((feature) => feature.name === name))) {
            shapeSelected = shapeSelected.filter((name) => features.some((feature) => feature.name === name));
        }
        if (shapeHovered !== null && !features.some((feature) => feature.name === shapeHovered)) {
            shapeHovered = null;
        }
    });
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<div
    class="app-root"
    data-layout={layoutMode}
    class:is-dock-resizing={$workspace.isInspectorResizing}
    class:is-editor-resizing={$workspace.isEditorResizing}
    class:viewer-fullscreen={viewerFullscreen}
    style={`--editor-width: ${$workspace.editorWidth}px; --inspector-width: ${$workspace.inspectorWidth}px;`}
>
    <TopBar
        {sceneOptions}
        {sceneId}
        overriddenSceneIds={sceneOverrides}
        {printerModels}
        {filamentProfiles}
        printerModelId={config.settings.printerModelId}
        filamentProfileId={config.settings.filamentProfileId}
        actionPending={$status.actionPending}
        {generateActionLabel}
        showDownloadButton={showDownloadButton}
        showPrintButton={printerConfigured && printerReady}
        printActionLabel={printActionLabel}
        onCommitScene={commitScene}
        onCommitPrinterModel={commitPrinterModel}
        onCommitFilamentProfile={commitFilamentProfile}
        onGenerateVaseGcode={generateVaseGcode}
        onDownloadGeneratedGcode={downloadGeneratedGcode}
        onSendVaseGcodeToPrinter={sendVaseGcodeToPrinter}
        {workbench}
        onSelectWorkbench={(next) => void selectWorkbench(next)}
    />

    <div class="workspace">
        {#if showEditorColumn}
            <div class="editor-column">
                <DocumentEditorPanel {...documentEditorProps} />
            </div>
            <button
                class="column-resizer"
                type="button"
                aria-label="Resize code editor (arrow keys adjust, Home resets)"
                onpointerdown={startEditorResize}
                onkeydown={handleEditorResizeKeydown}
                ondblclick={() => { workspace.resetEditorWidth(); void resizeViewportAfterLayout(); }}
            ></button>
        {/if}

        <ViewportPanel
            {layoutMode}
            {viewMode}
            onCommitViewMode={commitViewMode}
            inspectorCollapsed={$workspace.inspectorCollapsed}
            editorVisible={$workspace.editorVisible}
            {viewerFullscreen}
            onResetView={resetView}
            onToggleInspector={toggleInspector}
            onToggleEditor={toggleEditor}
            onToggleViewerFullscreen={toggleViewerFullscreen}
            {hasToolpath}
            toolpathVisible={$workspace.overlayVisible}
            onToggleToolpath={() => workspace.toggleOverlay()}
            {toolpathPreview}
            onSelectToolpathChannel={selectToolpathChannel}
            onToolpathLayerRange={setToolpathLayerRange}
            onToggleToolpathTravels={(visible) => studio.setToolpathTravelsVisible(visible)}
            onToggleToolpathAutoScale={setToolpathAutoScale}
            shapeHandles={shapeHandleProps}
        />

        {#if showSidePanel}
            {#if layoutMode !== 'narrow'}
                <button
                    class="column-resizer"
                    type="button"
                    aria-label="Resize side panel (arrow keys adjust, Home resets)"
                    onpointerdown={startInspectorResize}
                    ondblclick={resetInspectorWidth}
                    onkeydown={handleDockKeydown}
                ></button>
            {/if}

            <div class="side-panel">
                {#if workbench === 'light'}
                    <div class="side-panel-switch">
                        <div class="segmented" role="group" aria-label="Side panel content">
                            <button type="button" aria-pressed={lightPane === 'light'} onclick={() => { lightPane = 'light'; }}>Light</button>
                            <button type="button" aria-pressed={lightPane === 'scene'} onclick={() => { lightPane = 'scene'; }}>Scene</button>
                        </div>
                    </div>
                    {#if lightPane === 'scene'}
                        <InspectorPanel activeTab={$workspace.activeTab} state={inspectorState} handlers={inspectorHandlers} onSelectTab={selectTab} {shapeState} {shapeHandlers} />
                    {:else if lightMode && lightSession}
                        {@const LightPanel = lightMode.LightPanel}
                        <LightPanel session={lightSession} />
                    {:else}
                        <p class="group-caption">Loading the light workbench…</p>
                    {/if}
                {:else}
                    {#if layoutMode !== 'wide'}
                        <div class="side-panel-switch">
                            <div class="segmented" role="group" aria-label="Side panel content">
                                <button type="button" aria-pressed={$workspace.dockPane === 'inspector'} onclick={() => workspace.showDockPane('inspector')}>Parameters</button>
                                <button type="button" aria-pressed={$workspace.dockPane === 'editor'} onclick={() => revealEditor()}>Code</button>
                            </div>
                        </div>
                    {/if}
                    {#if layoutMode === 'wide' || $workspace.dockPane === 'inspector'}
                        <InspectorPanel activeTab={$workspace.activeTab} state={inspectorState} handlers={inspectorHandlers} onSelectTab={selectTab} {shapeState} {shapeHandlers} />
                    {:else}
                        <DocumentEditorPanel {...documentEditorProps} />
                    {/if}
                {/if}
            </div>
        {/if}
    </div>

    <StatusStrip
        shaderStatusMode={$status.shaderStatusMode}
        shaderStatusText={$status.shaderStatusText}
        shaderStatusDetail={$status.shaderStatusDetail}
        workspaceStatus={$status.workspaceStatus}
        workspaceActionLabel={workspaceFolderActionLabel}
        onWorkspaceAction={connectWorkspaceFolder}
        outputStatus={$status.outputStatus}
        actionPending={$status.actionPending}
        progressVisible={$status.progressVisible}
        progressPercent={$status.progressPercent}
        progressPhaseLabel={$status.progressPhaseLabel}
        progressDetail={$status.progressDetail}
    />

    {#if nameDialog}
        <!-- Keyed: a refused name asks again in a fresh dialog. -->
        {#key nameDialog}
            <NameDialog
                title={nameDialog.title}
                label={nameDialog.label}
                initial={nameDialog.initial}
                hint={nameDialog.hint ?? ''}
                confirmLabel={nameDialog.confirmLabel ?? 'Create'}
                choices={nameDialog.choices ?? []}
                onSubmit={(value, choice) => settleNameDialog(value, choice)}
                onCancel={() => settleNameDialog(null)}
            />
        {/key}
    {/if}
</div>
