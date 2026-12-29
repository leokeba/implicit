<script lang="ts">
    import { onDestroy, onMount, tick } from 'svelte';

    import type { AnimationParams, RaymarchParams, ViewportParams } from './core/renderer';
    import type { VaseSlicerSettings } from './core/slicer';
    import { StudyLibrary } from './core/study-library';
    import type { CurvePoint } from './core/curves';
    import DocumentEditorPanel from './components/DocumentEditorPanel.svelte';
    import NameDialog from './components/NameDialog.svelte';
    import InspectorPanel from './components/InspectorPanel.svelte';
    import StatusStrip from './components/StatusStrip.svelte';
    import TopBar from './components/TopBar.svelte';
    import ViewportPanel from './components/ViewportPanel.svelte';
    import ShapeGraph from './components/shape-graph/ShapeGraph.svelte';
    import type { LightSession } from './optics/light-session';
    import type { SunSession } from './sun/sun-session';
    import { type StudioController } from './studio-controller';
    import type { SceneOverrides, SlicerSettingsUpdateResult } from './studio/types';
    import {
        type BooleanSlicerKey,
        type ControlTabId,
        type InspectorSchemaHandlers,
        type InspectorSchemaState,
        type NumericSlicerKey,
    } from './ui/inspector-schema';
    import { planCommitToSource, planCurveEdit, planSiteEdit, planVariantEdit, type CommitToSourceScope } from './app/commit-to-source';
    import { createEditorSession } from './app/editor-session.svelte';
    import { createNameDialog } from './app/name-dialog.svelte';
    import { createPrintSession } from './app/print-session.svelte';
    import { createShapeSession } from './app/shape-session.svelte';
    import { createStatusModel } from './ui/status-model';
    import { createWorkspaceStore } from './ui/workspace-store';
    import { createLayoutResizeController } from './app/layout-resize';
    import { readLayoutMode, type LayoutMode, type Workbench } from './app/layout-mode';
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

    // Session overrides per scene, persisted in the runtime snapshot.
    let sceneOverridesBySceneId = $state<Record<string, Partial<SceneOverrides>>>({});

    const initialStudioState = studio.getState();
    const workspace = createWorkspaceStore({
        activeSceneLabel: studio.getSceneLabel(initialStudioState.sceneId),
        activeViewModeLabel: studio.getViewModeLabel(initialStudioState.viewMode),
    });
    const status = createStatusModel();
    const dialog = createNameDialog();

    let layoutMode = $state<LayoutMode>(typeof window === 'undefined' ? 'wide' : readLayoutMode(window.innerWidth, window.innerHeight));
    let runtimeSnapshotHydrated = $state(false);
    let viewerFullscreen = $state(false);
    // The light workbench is lazy-loaded and owns a tracer session only
    // while it is open; the scene inspector stays reachable beside it.
    let workbench = $state<Workbench>('slice');
    /** What the side panel shows in Light and Sun: their own panel, or the scene's inspector. */
    let workbenchPane = $state<'own' | 'scene'>('own');
    let lightMode = $state<typeof import('./components/optics/light-mode') | null>(null);
    let lightSession = $state<LightSession | null>(null);
    let sunMode = $state<typeof import('./components/sun/sun-mode') | null>(null);
    let sunSession = $state<SunSession | null>(null);
    // Light studies (studies/<id>/study.ts), kept in sync with the workspace
    // even while Light is closed so opening it needs no extra fetch.
    const studyLibrary = new StudyLibrary();

    const editor = createEditorSession({
        studio,
        status,
        workspace,
        dialog,
        studyLibrary,
        sceneId: () => sceneId,
        commitScene,
        revealEditor,
        resizeViewportAfterLayout,
        postprocessChanged: () => print.schedulePostprocessAutoUpdate(),
    });
    const print = createPrintSession({
        studio,
        status,
        workspace,
        sceneId: () => sceneId,
        activeSceneBundle: () => editor.activeSceneBundle,
        config: () => config,
        printerModels: () => printerModels,
        filamentProfiles: () => filamentProfiles,
        actionPending: () => $status.actionPending,
        readSourceRevisions: () => editor.readSourceRevisions(),
    });
    const shape = createShapeSession({
        studio,
        status,
        dialog,
        editor,
        config: () => config,
        sceneId: () => sceneId,
        panelOpen: () => shapePanelOpen,
        editorShowing: () => (showEditorColumn && editorColumnView === 'code') || (layoutMode !== 'wide' && showSidePanel && dockPane === 'editor'),
        revealEditor,
        updateUniformValue,
        resetUniform: (key) => resetFieldOverride('uniform', key),
        commitUniform: (key) => commitFieldToSource('uniform', key),
    });

    const showEditorColumn = $derived(layoutMode === 'wide' && $workspace.editorVisible && !viewerFullscreen);
    const showSidePanel = $derived(!$workspace.inspectorCollapsed && !viewerFullscreen);
    // A shape program can also be shown as a node graph: in the wide layout in
    // place of the code, below it as a third pane of the side panel.
    const graphAvailable = $derived(shape.panelState !== null);
    const editorColumnView = $derived(graphAvailable && $workspace.editorView === 'graph' ? 'graph' : 'code');
    const dockPane = $derived($workspace.dockPane === 'graph' && !graphAvailable ? 'editor' : $workspace.dockPane);
    const graphShowing = $derived(graphAvailable && (layoutMode === 'wide'
        ? showEditorColumn && editorColumnView === 'graph'
        : showSidePanel && workbench === 'slice' && dockPane === 'graph'));
    // The viewport draws the pick variant only while the Shape tab or the graph
    // is open. It stays asked for while a GLSL scene shows the Scene tab in its
    // place (GLSL scenes have no variant), so switching back costs no extra compile.
    const shapePanelOpen = $derived(graphShowing || ($workspace.activeTab === 'shape'
        && showSidePanel
        && (workbench !== 'slice' ? workbenchPane === 'scene' : layoutMode === 'wide' || dockPane === 'inspector')));

    // One reactive prop bag for the editor panel so the side-dock and
    // bottom-dock placements cannot drift apart. The shared side panel closes
    // as a whole; only the wide layout's dedicated editor column has its own
    // close button.
    const documentEditorProps = $derived(editor.editorProps({
        onSwitchDocument: switchEditorDocument,
        onClose: layoutMode === 'wide' ? toggleEditor : null,
    }));

    function captureRuntimeSnapshot(): AppRuntimeSnapshot {
        const state = $studioState;
        return {
            sceneId: state.sceneId,
            viewMode: state.viewMode,
            fixedLight: state.fixedLight,
            raymarchParams: state.raymarchParams,
            viewportParams: state.viewportParams,
            animationParams: state.animationParams,
            activePostprocessScriptId: editor.activePostprocessScriptId,
            postprocessAutoUpdate: print.autoUpdate,
            editorDocumentMode: editor.mode,
            activeSceneFileName: editor.activeSceneFileName,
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
        const light = runtimeSnapshot.fixedLight;
        if (light && [light.x, light.y, light.z].every(Number.isFinite)) {
            studio.restoreFixedLight(light);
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
            && editor.postprocessDocuments.some((document) => document.id === runtimeSnapshot.activePostprocessScriptId)) {
            editor.activePostprocessScriptId = runtimeSnapshot.activePostprocessScriptId;
        }
        if (typeof runtimeSnapshot.postprocessAutoUpdate === 'boolean') {
            print.setAutoUpdate(runtimeSnapshot.postprocessAutoUpdate);
        }
        if (runtimeSnapshot.editorDocumentMode === 'scene' || runtimeSnapshot.editorDocumentMode === 'postprocess') {
            editor.mode = runtimeSnapshot.editorDocumentMode;
        }
        if (typeof runtimeSnapshot.activeSceneFileName === 'string') {
            editor.activeSceneFileName = runtimeSnapshot.activeSceneFileName;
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
        variantCount: config.variantNames.length,
        printerOverridden: config.printerOverridden,
        filamentOverridden: config.filamentOverridden,
        manifestError: config.manifestError,
        curves: config.curves,
        preprocessError: config.preprocessError,
        printerModels,
        filamentProfiles,
        postprocessDocuments: editor.postprocessDocuments,
        sceneId,
        viewMode,
        raymarchParams,
        viewportParams,
        animationParams,
        slicerSettings: config.settings,
        activePostprocessScriptId: editor.activePostprocessScriptId,
        postprocessStatus: editor.postprocessStatus,
        postprocessDirty: editor.postprocessDirty,
        postprocessStorageLabel: editor.storageLabel,
        postprocessSavePending: editor.postprocessSavePending,
        postprocessAutoUpdate: print.autoUpdate,
        benchmarkIterations: $status.benchmarkIterations,
        benchmarkWarmups: $status.benchmarkWarmups,
        actionPending: $status.actionPending,
        outputStatus: $status.outputStatus,
        sliceDebugSnapshot: print.sliceDebugSnapshot,
        printerConnection: { ...print.printerTarget },
        bambuHandoffFolderName: print.bambuHandoff.folderName,
        bambuHandoffStatus: print.bambuHandoffStatus,
        bambuHandoffProblem: print.bambuHandoff.problem,
        exportActionLabel: print.generateActionLabel,
        hasGeneratedGcode: print.hasArtifactForState,
    } satisfies InspectorSchemaState);

    // --- Layout ----------------------------------------------------------------------

    async function resizeViewportAfterLayout(): Promise<void> {
        await tick();
        studio.resizeViewport();
    }

    /** Shows the code editor wherever the current layout keeps it. */
    function revealEditor(): void {
        if (layoutMode === 'wide') {
            workspace.setEditorVisible(true);
            workspace.setEditorView('code');
        } else {
            workspace.showDockPane('editor');
        }
    }

    async function selectTab(tabId: ControlTabId): Promise<void> {
        if (tabId === 'scene' || tabId === 'shape') {
            editor.mode = 'scene';
        } else if (tabId === 'postprocess') {
            editor.mode = 'postprocess';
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
            editor.mode = $workspace.activeTab === 'postprocess' ? 'postprocess' : 'scene';
        }
        if (layoutMode === 'wide') {
            workspace.toggleEditor();
        } else if (dockPane !== 'inspector' && !$workspace.inspectorCollapsed) {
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
        editor.mode = editor.mode === 'postprocess' ? 'scene' : 'postprocess';
        workspace.selectTab(editor.mode === 'postprocess' ? 'postprocess' : 'scene');
        revealEditor();
        await resizeViewportAfterLayout();
    }

    const layoutResize = createLayoutResizeController({
        workspace,
        resizeViewport: () => studio.resizeViewport(),
        resizeViewportAfterLayout: () => {
            void resizeViewportAfterLayout();
        },
    });

    function handleWindowKeydown(event: KeyboardEvent): void {
        if (event.key === 'Escape' && viewerFullscreen) {
            event.preventDefault();
            void toggleViewerFullscreen();
            return;
        }

        // Save the active document from anywhere, the editor included; without this, Cmd+S outside
        // the editor opens the browser's save-page dialog with edits pending.
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's' && !event.shiftKey && !event.altKey) {
            event.preventDefault();
            if (editor.mode === 'postprocess') {
                void editor.savePostprocessScript();
            } else {
                void editor.saveSceneFile();
            }
        }
    }

    // --- Scene, values, presets ----------------------------------------------------

    function commitViewMode(nextViewMode: number): void {
        status.setWorkspaceStatus(studio.setViewMode(nextViewMode));
    }

    async function commitScene(nextSceneId: string): Promise<void> {
        const switched = nextSceneId !== sceneId;
        if (switched) {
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
        if (switched) {
            // The last slice's message and debug view are about the scene just left.
            status.clearOutput();
            print.clearSliceDebugSnapshot();
        }
        print.refreshToolpathPreview();
    }

    function updateUniformValue(key: string, value: number): void {
        studio.updateUniformValue(key, value);
    }

    function resetFieldOverride(scope: 'slicer' | 'uniform' | 'param', key: string): void {
        studio.resetOverride(scope, key);
    }

    /**
     * Writes an overridden uniform's or param's session value into the scene
     * manifest as its default, then drops the override.
     */
    async function commitFieldToSource(scope: CommitToSourceScope, key: string): Promise<void> {
        const planned = planCommitToSource(editor.activeSceneBundle, config, scope, key);
        if (!planned.ok) {
            status.setWorkspaceStatus(planned.reason);
            return;
        }
        await editor.applyManifestEdit(planned.plan, () => studio.resetOverride(scope, key));
    }

    /** Writes a finished curve edit into the manifest; the drag's draft is dropped once the file holds it. */
    async function commitCurve(key: string, points: CurvePoint[]): Promise<void> {
        const planned = planCurveEdit(editor.activeSceneBundle, config, key, points);
        if (!planned.ok) {
            studio.clearCurveDraft(key);
            status.setWorkspaceStatus(planned.reason);
            return;
        }
        await editor.applyManifestEdit(planned.plan, () => studio.clearCurveDraft(key));
    }

    function selectVariant(name: string | null): void {
        status.setWorkspaceStatus(studio.selectVariant(name));
        print.schedulePostprocessAutoUpdate();
    }

    /** Writes the session's overrides, over the active variant, into scene.ts as a named variant. */
    async function saveVariant(): Promise<void> {
        const name = await dialog.requestName({
            title: 'Save as variant',
            label: 'Name',
            initial: config.variant?.name ?? '',
            hint: config.variantNames.length > 0
                ? `Written into scene.ts. An existing name is replaced: ${config.variantNames.join(', ')}.`
                : 'Written into scene.ts, and picked beside the scene from then on.',
            confirmLabel: 'Save',
        });
        if (!name) {
            return;
        }
        const { variant, kept } = studio.draftVariant(name);
        const planned = planVariantEdit(editor.activeSceneBundle, variant);
        if (!planned.ok) {
            status.setWorkspaceStatus(planned.reason);
            return;
        }
        await editor.applyManifestEdit(planned.plan, () => studio.adoptVariant(variant));
        if (kept.length > 0) {
            status.setWorkspaceStatus(`Variant '${name}' saved without ${kept.join(', ')}: a variant cannot set what preprocess() computes, nor postprocess steps. ${kept.length === 1 ? 'It stays a session override' : 'They stay session overrides'}.`);
        }
    }

    function commitPrinterModel(printerModelId: string): void {
        status.applyPresetChange(studio.changePrinterModel(printerModelId));
        void print.applyPrinterModelConnectionDefaults(printerModelId);
    }

    function commitFilamentProfile(filamentProfileId: string): void {
        status.applyPresetChange(studio.changeFilamentProfile(filamentProfileId));
    }

    function applySlicerSettingsUpdate(result: SlicerSettingsUpdateResult): void {
        if (result.validationMessage) {
            status.setWorkspaceStatus(result.validationMessage);
        }
    }

    const inspectorHandlers: InspectorSchemaHandlers = {
        commitViewMode,
        commitScene,
        updateUniformValue,
        updateParamValue: (key, value) => studio.updateParamValue(key, value),
        updateStepParam: (stepIndex, key, value) => {
            studio.updateStepParam(stepIndex, key, value);
            print.schedulePostprocessAutoUpdate();
        },
        setStepEnabled: (stepIndex, enabled) => {
            studio.setStepEnabled(stepIndex, enabled);
            print.schedulePostprocessAutoUpdate();
        },
        resetFieldOverride,
        resetStepParamOverride: (stepIndex, key) => {
            studio.resetStepParamOverride(stepIndex, key);
            print.schedulePostprocessAutoUpdate();
        },
        resetAllOverrides: () => status.setWorkspaceStatus(studio.resetAllOverrides()),
        commitFieldToSource,
        saveVariant,
        previewCurve: (key, points) => studio.previewCurve(key, points),
        commitCurve,
        cancelCurveDraft: (key) => studio.clearCurveDraft(key),
        updateViewportField: (key: keyof ViewportParams, value) => studio.updateViewportParams({ [key]: value }),
        resetView: () => status.setWorkspaceStatus(studio.resetView()),
        updateRaymarchField: (key: keyof RaymarchParams, value) => studio.updateRaymarchParams({ [key]: value }),
        updateAnimationField: (key: keyof AnimationParams, value) => studio.updateAnimationParams({ [key]: value }),
        updateSlicerMode: (value) => applySlicerSettingsUpdate(studio.updateSlicerParams({ slicerMode: value as VaseSlicerSettings['slicerMode'] })),
        updateSlicerNumber: (key: NumericSlicerKey, value) => applySlicerSettingsUpdate(studio.updateSlicerParams({ [key]: value } as Partial<VaseSlicerSettings>)),
        updateSlicerBoolean: (key: BooleanSlicerKey, value) => applySlicerSettingsUpdate(studio.updateSlicerParams({ [key]: value } as Partial<VaseSlicerSettings>)),
        commitPrinterModel,
        updateSlicerString: (key, value) => applySlicerSettingsUpdate(studio.updateSlicerParams({ [key]: value })),
        commitFilamentProfile,
        selectPostprocessScript: editor.selectPostprocessScript,
        updatePostprocessAutoUpdate: print.setAutoUpdate,
        createPostprocessScript: editor.createPostprocessScript,
        savePostprocessScript: editor.savePostprocessScript,
        revertPostprocessScript: editor.revertPostprocessScript,
        setBenchmarkIterations: (value) => status.setBenchmarkIterations(value),
        setBenchmarkWarmups: (value) => status.setBenchmarkWarmups(value),
        updatePrinterConnectionString: print.updateConnectionString,
        updatePrinterConnectionAutoStart: print.updateConnectionAutoStart,
        updatePrinterConnectionKind: print.updateConnectionKind,
        pickBambuHandoffFolder: print.pickBambuHandoffFolder,
        generateVaseGcode: print.generate,
        downloadGeneratedGcode: print.download,
        downloadVariants: print.downloadVariants,
        benchmarkVaseGcode: () => print.benchmark($status.benchmarkIterations, $status.benchmarkWarmups),
    };

    // --- Lifecycle -------------------------------------------------------------------

    onMount(() => {
        const handleWindowResize = () => {
            layoutMode = readLayoutMode(window.innerWidth, window.innerHeight);
        };
        const handlePersistRuntimeSnapshot = () => {
            if (runtimeSnapshotHydrated) {
                persistRuntimeSnapshot(captureRuntimeSnapshot());
            }
        };
        window.addEventListener('resize', handleWindowResize);
        window.addEventListener('beforeunload', handlePersistRuntimeSnapshot);
        window.addEventListener('pagehide', handlePersistRuntimeSnapshot);

        let disposed = false;
        void (async () => {
            try {
                await editor.start();
                if (disposed) {
                    return;
                }
                studio.init();
                studio.setShapePickHandler(shape.pick);
                await print.start($studioState.config.settings.printerModelId);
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

                // The disposed guards above keep a mid-init unmount from leaking the polls.
                editor.startPolling();
                print.startAvailabilityPolling();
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
        };
    });

    async function selectWorkbench(next: Workbench): Promise<void> {
        if (next === workbench) {
            return;
        }
        lightSession?.dispose();
        lightSession = null;
        sunSession?.dispose();
        sunSession = null;
        workbench = next;
        if (next === 'slice') {
            return;
        }
        try {
            if (next === 'light') {
                lightMode ??= await import('./components/optics/light-mode');
            } else {
                sunMode ??= await import('./components/sun/sun-mode');
            }
        } catch (error) {
            status.setWorkspaceStatus(`The ${next === 'light' ? 'Light' : 'Sun'} workbench failed to load: ${error instanceof Error ? error.message : String(error)}`);
            workbench = 'slice';
            return;
        }
        // Wait for the side panel to show the workbench's pane before starting.
        workbenchPane = 'own';
        await tick();
        if (workbench !== next || lightSession || sunSession) {
            return;
        }
        if (next === 'light' && lightMode) {
            lightSession = new lightMode.LightSession({
                studies: studyLibrary,
                geometryFeed: (form) => studio.getSceneGeometryFeed(form),
                geometryLibrary: studio.getSceneGeometryLibrary(),
                camera: () => studio.getCameraState(),
                viewportElement: () => document.getElementById('preview'),
            });
            lightSession.start();
        } else if (sunMode) {
            sunSession = new sunMode.SunSession({
                geometryFeed: (form) => studio.getSceneGeometryFeed(form),
                camera: () => studio.getCameraState(),
                setCameraHome: (home) => studio.setCameraHome(home),
                viewportElement: () => document.getElementById('preview'),
            });
            sunSession.setSceneSite(sceneId, config.site);
            sunSession.start();
        }
    }

    $effect(() => {
        sunSession?.setSceneSite(sceneId, config.site);
    });

    /** Writes the Sun workbench's place, size and moment into scene.ts. */
    async function saveSite(): Promise<void> {
        if (!sunSession) {
            return;
        }
        const planned = planSiteEdit(editor.activeSceneBundle, sunSession.currentSite());
        if (!planned.ok) {
            status.setWorkspaceStatus(planned.reason);
            return;
        }
        await editor.applyManifestEdit(planned.plan, () => {});
    }

    onDestroy(() => {
        lightSession?.dispose();
        sunSession?.dispose();
        layoutResize.cleanup();
        editor.dispose();
        print.dispose();
        shape.dispose();
        studio.dispose();
    });
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<div
    class="app-root"
    data-layout={layoutMode}
    class:is-dock-resizing={$workspace.isInspectorResizing}
    class:is-editor-resizing={$workspace.isEditorResizing}
    class:viewer-fullscreen={viewerFullscreen}
    style={`--editor-width: ${$workspace.editorWidth}px; --inspector-width: ${$workspace.inspectorWidth}px; --stack-height: ${$workspace.stackPercent}%;`}
>
    <TopBar
        {sceneOptions}
        {sceneId}
        overriddenSceneIds={editor.sceneOverrides}
        variantNames={config.variantNames}
        variantName={config.variant?.name ?? null}
        onSelectVariant={selectVariant}
        {printerModels}
        {filamentProfiles}
        printerModelId={config.settings.printerModelId}
        filamentProfileId={config.settings.filamentProfileId}
        actionPending={$status.actionPending}
        generateActionLabel={print.generateActionLabel}
        showDownloadButton={print.hasArtifactForState}
        showPrintButton={print.printerConfigured && print.printerReady}
        printActionLabel={print.printActionLabel}
        onCommitScene={commitScene}
        onCommitPrinterModel={commitPrinterModel}
        onCommitFilamentProfile={commitFilamentProfile}
        onGenerateVaseGcode={print.generate}
        onDownloadGeneratedGcode={print.download}
        onSendVaseGcodeToPrinter={print.sendToPrinter}
        {workbench}
        onSelectWorkbench={(next) => void selectWorkbench(next)}
    />

    <div class="workspace">
        {#if showEditorColumn}
            <div class="editor-column">
                {#if editorColumnView === 'graph' && shape.panelState}
                    <ShapeGraph
                        panel={shape.panelState}
                        handlers={shape.handlers}
                        {sceneId}
                        onShowCode={() => workspace.setEditorView('code')}
                        onClose={toggleEditor}
                    />
                {:else}
                    <DocumentEditorPanel {...documentEditorProps} onShowGraph={graphAvailable ? () => workspace.setEditorView('graph') : null} />
                {/if}
            </div>
            <button
                class="column-resizer"
                type="button"
                aria-label="Resize code editor (arrow keys adjust, Home resets)"
                onpointerdown={layoutResize.editor.start}
                onkeydown={layoutResize.editor.keydown}
                ondblclick={layoutResize.editor.reset}
            ></button>
        {/if}

        <ViewportPanel
            {layoutMode}
            {viewMode}
            showViewModes={workbench !== 'sun'}
            onCommitViewMode={commitViewMode}
            lightFixed={$studioState.fixedLight !== null}
            onToggleLight={() => status.setWorkspaceStatus(studio.toggleFixedLight())}
            inspectorCollapsed={$workspace.inspectorCollapsed}
            editorVisible={$workspace.editorVisible}
            {viewerFullscreen}
            onResetView={inspectorHandlers.resetView}
            onToggleInspector={toggleInspector}
            onToggleEditor={toggleEditor}
            onToggleViewerFullscreen={toggleViewerFullscreen}
            hasToolpath={print.toolpathPreview !== null}
            toolpathVisible={$workspace.overlayVisible}
            onToggleToolpath={() => workspace.toggleOverlay()}
            toolpathPreview={print.toolpathPreview}
            onSelectToolpathChannel={print.selectToolpathChannel}
            onToolpathLayerRange={print.setToolpathLayerRange}
            onToggleToolpathTravels={(visible) => studio.setToolpathTravelsVisible(visible)}
            onToggleToolpathAutoScale={print.setToolpathAutoScale}
            shapeHandles={sunSession || (lightSession && $lightSession?.pictureOpen) ? null : shape.handleProps}
        >
            {#if workbench === 'light' && lightMode && lightSession}
                {@const PictureView = lightMode.PictureView}
                <PictureView session={lightSession} saveCamera={editor.writable ? editor.savePictureCamera : null} />
            {:else if workbench === 'sun' && sunMode && sunSession}
                {@const SunTimeline = sunMode.SunTimeline}
                <SunTimeline session={sunSession} />
            {/if}
        </ViewportPanel>

        {#if showSidePanel}
            {@const handle = layoutMode === 'narrow' ? layoutResize.stack : layoutResize.dock}
            <button
                class="column-resizer"
                class:row-resizer={layoutMode === 'narrow'}
                type="button"
                aria-label="Resize side panel (arrow keys adjust, Home resets)"
                onpointerdown={handle.start}
                onkeydown={handle.keydown}
                ondblclick={handle.reset}
            ></button>

            <div class="side-panel">
                {#if workbench !== 'slice'}
                    <div class="side-panel-switch">
                        <div class="segmented" role="group" aria-label="Side panel content">
                            <button type="button" aria-pressed={workbenchPane === 'own'} onclick={() => { workbenchPane = 'own'; }}>{workbench === 'light' ? 'Light' : 'Sun'}</button>
                            <button type="button" aria-pressed={workbenchPane === 'scene'} onclick={() => { workbenchPane = 'scene'; }}>Scene</button>
                        </div>
                    </div>
                    {#if workbenchPane === 'scene'}
                        <InspectorPanel activeTab={$workspace.activeTab} state={inspectorState} handlers={inspectorHandlers} onSelectTab={selectTab} shapeState={shape.panelState} shapeHandlers={shape.handlers} />
                    {:else if lightMode && lightSession}
                        {@const LightPanel = lightMode.LightPanel}
                        <LightPanel session={lightSession} />
                    {:else if sunMode && sunSession}
                        {@const SunPanel = sunMode.SunPanel}
                        <SunPanel session={sunSession} {saveSite} />
                    {:else}
                        <p class="group-caption">Loading the workbench…</p>
                    {/if}
                {:else}
                    {#if layoutMode !== 'wide'}
                        <div class="side-panel-switch">
                            <div class="segmented" role="group" aria-label="Side panel content">
                                <button type="button" aria-pressed={dockPane === 'inspector'} onclick={() => workspace.showDockPane('inspector')}>Parameters</button>
                                <button type="button" aria-pressed={dockPane === 'editor'} onclick={() => revealEditor()}>Code</button>
                                {#if graphAvailable}
                                    <button type="button" aria-pressed={dockPane === 'graph'} onclick={() => workspace.showDockPane('graph')}>Graph</button>
                                {/if}
                            </div>
                        </div>
                    {/if}
                    {#if layoutMode === 'wide' || dockPane === 'inspector'}
                        <InspectorPanel activeTab={$workspace.activeTab} state={inspectorState} handlers={inspectorHandlers} onSelectTab={selectTab} shapeState={shape.panelState} shapeHandlers={shape.handlers} />
                    {:else if dockPane === 'graph' && shape.panelState}
                        <ShapeGraph panel={shape.panelState} handlers={shape.handlers} {sceneId} />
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
        workspaceActionLabel={editor.folderActionLabel}
        onWorkspaceAction={editor.connectFolder}
        outputStatus={$status.outputStatus}
        sliceWarnings={print.sliceWarnings}
        actionPending={$status.actionPending}
        progressVisible={$status.progressVisible}
        progressPercent={$status.progressPercent}
        progressPhaseLabel={$status.progressPhaseLabel}
        progressDetail={$status.progressDetail}
    />

    {#if dialog.current}
        {@const request = dialog.current}
        <!-- Keyed: a refused name asks again in a fresh dialog. -->
        {#key request}
            <NameDialog
                title={request.title}
                label={request.label}
                initial={request.initial}
                hint={request.hint ?? ''}
                confirmLabel={request.confirmLabel ?? 'Create'}
                choices={request.choices ?? []}
                onSubmit={(value, choice) => dialog.settle(value, choice)}
                onCancel={() => dialog.settle(null)}
            />
        {/key}
    {/if}
</div>
