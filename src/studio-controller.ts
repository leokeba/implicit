import { get, writable, type Readable, type Writable } from 'svelte/store';
import { bundledFilamentProfiles, type FilamentProfile } from './core/filament-profiles';
import { bundledPrinterModels, type PrinterModel } from './core/printer-models';
import {
    resolvePipelineSteps,
    type ResolvedPipelineStep,
} from './core/postprocess-registry';
import Renderer from './core/renderer';
import type { AnimationParams, RaymarchParams, ViewportParams } from './core/renderer';
import { hashString } from './core/script-host';
import { SHAPE_SLOT_ARRAY } from './core/gl/shape-slots';
import { measureDistanceBound, measureSceneBound, measureSceneParity, type MeasuredBound, type ParityOptions, type ParityReport, type SceneBoundCheck } from './core/shape/parity';
import type { ShapeBound } from './core/shape/bounds';
import { buildShapeFeatureList, type ShapeFeatureList } from './core/shape/features';
import { reportShapeGraph, type ShapeGraphReport } from './core/shape/graph';
import { buildShapeHandles, describeCurveStep, type ShapeCurveStep, type ShapeHandle } from './core/shape/handles';
import { measureSilhouette, type SceneSilhouette } from './core/shape/silhouette';
import { getShapeProgramRecord } from './core/scene-manifest';
import type { ShaderReloadResult } from './core/renderer';
import type { CurvePoint } from './core/curves';
import { NO_SCENE_OVERRIDES, resolveSceneConfiguration } from './core/scene-configuration';
import type { SceneVariant } from './scene-runtime';
import { SceneBoundMeter } from './core/scene-bound';
import { SceneGeometryFeed, SceneGeometryLibrary, type SceneGeometryForm } from './core/scene-geometry';
import type { GeometryFeed, GeometryLibrary } from './optics/geometry/contract';
import type { CameraHome } from './core/renderer/camera-controller';
import type { CameraState } from './core/renderer/types';
import {
    getActiveSceneFiles,
    getActiveSceneId,
    getActiveSceneManifest,
    getActiveSceneManifestError,
    getAvailableScenes,
    getSceneBundles,
    getActiveSceneGeneratedGlsl,
    getSceneManifestById,
    getActiveScenePickSteps,
    getSceneControlDefinitions,
    getSceneFieldDefinitions,
    getSceneRegistryVersion,
    getSceneUniformContractWarnings,
    replaceSceneBundles,
    setActiveSceneById,
    upsertSceneFile,
    type SceneBundle,
    type SceneControlDefinition,
    type SceneOption,
} from './core/shader-pipeline';
import {
    Slicer,
    type VaseBaseToolpath,
    type VaseToolpath,
    type SliceDebugSnapshot,
    type SliceProgressUpdate,
    type VaseSlicerSettings,
} from './core/slicer';
import type {
    PresetChangeResult,
    SceneChangeResult,
    SceneConfigView,
    SceneDistanceBound,
    SceneOverrides,
    SceneRegistrySyncResult,
    SlicerBenchmarkSummary,
    SlicerSettingsUpdateResult,
    SourceRevision,
    StudioSnapshot,
    PipelineStepView,
} from './studio/types';
import { Preview } from './core/preview';
import { summarizeBenchmarkRuns } from './studio/benchmark-summary';
import { buildSlicerFilename } from './studio/filename';
import { attachRenderLifecycleHandlers, shouldRenderPreview } from './studio/render-lifecycle';
import { buildPreviewToolpathPoints } from './core/slicer/preview-points';
import { buildToolpathPreviewData } from './core/toolpath-preview/build';
import { summarizeChannel } from './core/toolpath-preview/types';
import type { ToolpathRendererStyle } from './core/toolpath-preview/renderer';
import type { ToolpathPreviewView } from './studio/types';

function emptyOverrides(): SceneOverrides {
    return {
        variant: null,
        slicer: {},
        uniforms: {},
        params: {},
        stepParams: {},
        disabledSteps: [],
        printerId: null,
        filamentId: null,
    };
}

export class StudioController {
    private renderer: Renderer;
    private slicer: Slicer;
    private preview: Preview;
    private printerModels: PrinterModel[];
    private filamentProfiles: FilamentProfile[];
    private sceneOptions: SceneOption[];
    private isSlicing: boolean;
    private renderFrameHandle: number | null;
    private initialized: boolean;
    private renderLifecycleCleanup: (() => void) | null;
    private cachedBaseToolpath: { cacheKey: string; baseToolpath: VaseBaseToolpath } | null;
    private toolpathAutoScaleDomain = true;
    /** The active scene as optics geometry (src/core/scene-geometry.ts). */
    private readonly sceneBounds = new SceneBoundMeter();
    private readonly sceneGeometry = new SceneGeometryFeed(this.sceneBounds);
    private readonly sceneLibrary = new SceneGeometryLibrary(() => ({
        printerModels: this.printerModels,
        filamentProfiles: this.filamentProfiles,
    }), this.sceneBounds);
    /** What pinned scene resolutions depend on, as of the last notification. */
    private sceneLibraryKey = '';

    /**
     * Single published source of truth for everything the UI mirrors:
     * resolved config, scene/view selection, and renderer params. Set after
     * every mutation, so components derive from it instead of pulling
     * snapshots and keeping local copies in sync by hand.
     */
    private stateStore: Writable<StudioSnapshot> | null;

    /** Session overrides for the active scene, keyed per scene by the App snapshot. */
    private overrides: SceneOverrides;

    // Resolved (file-derived + overrides) state for the active scene.
    private resolvedSettings: VaseSlicerSettings;
    private resolvedUniformValues: Record<string, number>;
    private resolvedParamValues: Record<string, number>;
    private resolvedVariant: SceneVariant | null = null;
    private resolvedPipeline: ResolvedPipelineStep[];
    private preprocessError: string | null;
    private preprocessUniformKeys: string[];
    private resolvedCurvePoints: Record<string, CurvePoint[]>;
    /** Curve points being dragged, ahead of the manifest until the edit is written. */
    private curveDrafts: Record<string, CurvePoint[]>;
    /** Shape-program slot values being dragged in the feature list, ahead of scene.ts. */
    private slotDrafts: Record<number, number> = {};
    /** Whether the viewport draws the pick variant (the Shape tab is open). */
    private shapePicking = false;
    /** The sources' git commits, as last read; empty when they could not be. */
    private sourceRevisions: SourceRevision[] = [];
    /** The active shape program's analytic bound at the resolved values. */
    private resolvedShapeBound: ShapeBound | null = null;
    /** The last measured bound, by scene and program structure; `values` says at which values. */
    private measuredBound: { program: string; values: string; bound: MeasuredBound } | null = null;
    /** Feature-list selection and hover, by step name, tinted in the viewport while picking. */
    private shapeMarks: { selected: string[]; hovered: string | null } = { selected: [], hovered: null };

    constructor() {
        this.renderer = new Renderer();
        this.slicer = new Slicer();
        this.preview = new Preview();
        this.printerModels = [...bundledPrinterModels];
        this.filamentProfiles = [...bundledFilamentProfiles];
        this.sceneOptions = getAvailableScenes();
        this.isSlicing = false;
        this.renderFrameHandle = null;
        this.initialized = false;
        this.renderLifecycleCleanup = null;
        this.cachedBaseToolpath = null;
        this.stateStore = null;
        this.overrides = emptyOverrides();
        this.resolvedSettings = this.slicer.getDefaultVaseSettings();
        this.resolvedUniformValues = {};
        this.resolvedParamValues = {};
        this.resolvedPipeline = [];
        this.preprocessError = null;
        this.preprocessUniformKeys = [];
        this.resolvedCurvePoints = {};
        this.curveDrafts = {};

        this.resolveConfiguration();
        this.stateStore = writable(this.getSnapshot());
    }

    /** Reactive studio state; see stateStore. */
    public get state(): Readable<StudioSnapshot> {
        if (!this.stateStore) {
            throw new Error('Studio state store is not initialized.');
        }
        return this.stateStore;
    }

    /** Current studio state without subscribing. */
    public getState(): StudioSnapshot {
        return get(this.state);
    }

    private publishState(): void {
        // Null during construction: resolveConfiguration runs once before the
        // store exists; the store is then seeded with that resolved snapshot.
        this.stateStore?.set(this.getSnapshot());
    }

    public init(): void {
        if (this.initialized) {
            return;
        }

        this.preview.init();
        this.renderer.init(this.preview.getCanvas());
        this.resolveConfiguration();
        this.renderLifecycleCleanup = attachRenderLifecycleHandlers(() => this.updatePreviewRenderState());
        this.updatePreviewRenderState();
        this.initialized = true;
    }

    public getSnapshot(): StudioSnapshot {
        return {
            viewMode: this.renderer.getViewMode(),
            sceneId: getActiveSceneId(),
            sceneOptions: [...this.sceneOptions],
            raymarchParams: this.renderer.getRaymarchParams(),
            viewportParams: this.renderer.getViewportParams(),
            animationParams: this.renderer.getAnimationParams(),
            printerModels: [...this.printerModels],
            filamentProfiles: [...this.filamentProfiles],
            config: this.getConfigView(),
        };
    }

    public getConfigView(): SceneConfigView {
        return {
            settings: { ...this.resolvedSettings },
            variantNames: getActiveSceneManifest().variants.map((variant) => variant.name),
            variant: this.resolvedVariant,
            uniformControls: getSceneControlDefinitions(),
            uniformValues: { ...this.resolvedUniformValues },
            paramControls: getActiveSceneManifest().params.map((spec) => ({ ...spec })),
            paramValues: { ...this.resolvedParamValues },
            pipeline: this.resolvedPipeline.map((step) => ({
                index: step.index,
                name: step.name,
                scriptId: step.scriptId,
                enabled: step.enabled,
                controls: step.controls.map((control) => ({ ...control })),
                params: { ...step.params },
                overriddenParamKeys: [...step.overriddenParamKeys],
                error: step.error,
            })),
            overriddenSlicerKeys: Object.keys(this.overrides.slicer),
            overriddenUniformKeys: Object.keys(this.overrides.uniforms),
            overriddenParamKeys: Object.keys(this.overrides.params),
            overrideCount: this.countOverrides(),
            printerOverridden: this.overrides.printerId !== null,
            filamentOverridden: this.overrides.filamentId !== null,
            site: getActiveSceneManifest().site,
            manifestError: getActiveSceneManifestError(),
            preprocessError: this.preprocessError,
            preprocessUniformKeys: [...this.preprocessUniformKeys],
            curves: getActiveSceneManifest().curves.map((curve) => ({
                key: curve.key,
                label: curve.label,
                section: curve.section,
                description: curve.description,
                interpolation: curve.interpolation,
                min: curve.min,
                max: curve.max,
                points: (this.resolvedCurvePoints[curve.key] ?? curve.points).map(([t, value]): CurvePoint => [t, value]),
            })),
            shapeFeatures: this.getShapeFeatures(),
            distanceBound: this.getDistanceBound(),
        };
    }

    /** Where the viewport camera starts and resets to while another workbench is open; null for the model's own. */
    public setCameraHome(home: CameraHome | null): void {
        this.renderer.setCameraHome(home);
    }

    /** The active scene, followed live, as geometry for the light and sun workbenches. */
    public getSceneGeometryFeed(form: SceneGeometryForm): GeometryFeed {
        return this.sceneGeometry.forForm(form);
    }

    /** Every scene by id, for light studies that pin one. */
    public getSceneGeometryLibrary(): GeometryLibrary {
        return this.sceneLibrary;
    }

    /** The viewport camera, for overlays drawn by other engines. */
    public getCameraState(): CameraState | null {
        return this.renderer.getCameraState();
    }

    public getSceneLabel(sceneId: string): string {
        return this.sceneOptions.find((scene) => scene.id === sceneId)?.name ?? sceneId;
    }

    public getSceneBundles(): SceneBundle[] {
        return getSceneBundles();
    }

    public getViewModeLabel(viewMode: number): string {
        if (viewMode === 1) {
            return 'RGB Normals';
        }

        if (viewMode === 2) {
            return 'Glass';
        }

        if (viewMode === 3) {
            return 'Modifier Values';
        }

        return 'Shaded';
    }

    public setViewMode(viewMode: number): string {
        this.renderer.setViewMode(viewMode);
        this.publishState();
        return `Viewport mode: ${this.getViewModeLabel(viewMode)}.`;
    }

    /** Exports the active scene's session overrides for snapshot persistence. */
    public exportOverrides(): SceneOverrides {
        return {
            variant: this.overrides.variant,
            slicer: { ...this.overrides.slicer },
            uniforms: { ...this.overrides.uniforms },
            params: { ...this.overrides.params },
            stepParams: Object.fromEntries(
                Object.entries(this.overrides.stepParams).map(([index, values]) => [index, { ...values }])
            ),
            disabledSteps: [...this.overrides.disabledSteps],
            printerId: this.overrides.printerId,
            filamentId: this.overrides.filamentId,
        };
    }

    public restoreOverrides(overrides: Partial<SceneOverrides> | null | undefined): void {
        const base = emptyOverrides();
        this.overrides = {
            variant: overrides?.variant ?? null,
            slicer: { ...base.slicer, ...(overrides?.slicer ?? {}) },
            uniforms: { ...base.uniforms, ...(overrides?.uniforms ?? {}) },
            params: { ...base.params, ...(overrides?.params ?? {}) },
            stepParams: { ...(overrides?.stepParams ?? {}) },
            disabledSteps: Array.isArray(overrides?.disabledSteps) ? [...overrides.disabledSteps] : [],
            printerId: overrides?.printerId ?? null,
            filamentId: overrides?.filamentId ?? null,
        };
        this.resolveConfiguration();
    }

    /**
     * Switches scenes. Configuration switches at once; the shader compiles in
     * the background while the previous scene keeps drawing. If the new
     * scene fails to compile, the previous scene and its overrides come back
     * (the renderer never swapped programs, so nothing needs recompiling).
     */
    public async changeScene(sceneId: string, overrides?: Partial<SceneOverrides> | null): Promise<SceneChangeResult> {
        const previousSceneId = getActiveSceneId();
        if (sceneId === previousSceneId) {
            return {
                ok: true,
                sceneId,
                config: this.getConfigView(),
                shaderMessage: 'Ready',
                workspaceStatus: `Scene already loaded: ${this.getSceneLabel(sceneId)}.`,
            };
        }

        if (!setActiveSceneById(sceneId)) {
            return {
                ok: false,
                sceneId: previousSceneId,
                config: this.getConfigView(),
                shaderMessage: `Scene '${sceneId}' was not found.`,
                workspaceStatus: `Scene load failed: ${sceneId}.`,
            };
        }

        const previousOverrides = this.overrides;
        this.overrides = { ...emptyOverrides(), ...(overrides ?? {}) } as SceneOverrides;
        this.curveDrafts = {};
        this.slotDrafts = {};
        this.shapeMarks = { selected: [], hovered: null };
        this.cachedBaseToolpath = null;
        this.preview.setToolpathData(null);
        this.resolveConfiguration();

        const result = await this.renderer.hotReloadShaders({});
        if (result.superseded) {
            return {
                ok: true,
                sceneId: getActiveSceneId(),
                config: this.getConfigView(),
                shaderMessage: result.message,
                workspaceStatus: '',
                superseded: true,
            };
        }
        if (!result.ok && !result.notReady) {
            setActiveSceneById(previousSceneId);
            this.overrides = previousOverrides;
            this.resolveConfiguration();
            return {
                ok: false,
                sceneId: previousSceneId,
                config: this.getConfigView(),
                shaderMessage: result.message,
                workspaceStatus: `Scene load failed: ${this.getSceneLabel(sceneId)}.`,
            };
        }

        this.renderer.requestRender();
        return {
            ok: true,
            sceneId,
            config: this.getConfigView(),
            shaderMessage: `Loaded ${this.getSceneLabel(sceneId)}`,
            workspaceStatus: `Scene loaded: ${this.getSceneLabel(sceneId)}.`,
        };
    }

    public async syncSceneBundles(bundles: SceneBundle[]): Promise<SceneRegistrySyncResult> {
        replaceSceneBundles(bundles);
        this.sceneOptions = getAvailableScenes();
        this.resolveConfiguration();

        const result = await this.reloadRendererShaders();
        return {
            ok: result.ok,
            sceneId: getActiveSceneId(),
            sceneOptions: [...this.sceneOptions],
            config: this.getConfigView(),
            shaderMessage: result.message,
            superseded: result.superseded,
        };
    }

    public async updateSceneFile(
        sceneId: string,
        fileName: string,
        source: string,
    ): Promise<SceneRegistrySyncResult & { bundle: SceneBundle }> {
        const bundle = upsertSceneFile(sceneId, fileName, source);
        this.sceneOptions = getAvailableScenes();

        let result: { ok: boolean; message: string; superseded?: boolean } = { ok: true, message: 'Scene file updated.' };
        if (bundle.id === getActiveSceneId()) {
            this.resolveConfiguration();
            result = await this.reloadRendererShaders();
        } else {
            // A study may pin this scene.
            this.refreshSceneLibrary();
            this.publishState();
        }

        return {
            ok: result.ok,
            sceneId: getActiveSceneId(),
            sceneOptions: [...this.sceneOptions],
            config: this.getConfigView(),
            shaderMessage: result.message,
            superseded: result.superseded,
            bundle,
        };
    }

    public updateRaymarchParams(next: Partial<RaymarchParams>): void {
        this.renderer.updateRaymarchParams(next);
        this.publishState();
    }

    public updateViewportParams(next: Partial<ViewportParams>): void {
        this.renderer.updateViewportParams(next);
        this.publishState();
    }

    public updateAnimationParams(next: Partial<AnimationParams>): void {
        this.renderer.updateAnimationParams(next);
        this.publishState();
    }

    public updateSlicerParams(next: Partial<VaseSlicerSettings>): SlicerSettingsUpdateResult {
        this.overrides.slicer = { ...this.overrides.slicer, ...next };
        const requestedSettings = { ...this.resolvedSettings, ...next };
        this.resolveConfiguration();
        return {
            settings: { ...this.resolvedSettings },
            validationMessage: buildSlicerSettingsValidationMessage(requestedSettings, this.resolvedSettings),
        };
    }

    public updateUniformValue(key: string, value: number): void {
        this.overrides.uniforms = { ...this.overrides.uniforms, [key]: value };
        this.resolveConfiguration();
    }

    public updateParamValue(key: string, value: number): void {
        this.overrides.params = { ...this.overrides.params, [key]: value };
        this.resolveConfiguration();
    }

    public updateStepParam(stepIndex: number, key: string, value: number): void {
        this.overrides.stepParams = {
            ...this.overrides.stepParams,
            [stepIndex]: { ...(this.overrides.stepParams[stepIndex] ?? {}), [key]: value },
        };
        this.resolveConfiguration();
    }

    public setStepEnabled(stepIndex: number, enabled: boolean): void {
        const disabled = new Set(this.overrides.disabledSteps);
        if (enabled) {
            disabled.delete(stepIndex);
        } else {
            disabled.add(stepIndex);
        }
        this.overrides.disabledSteps = [...disabled];
        this.resolveConfiguration();
    }

    public changePrinterModel(printerModelId: string): PresetChangeResult {
        const nextModel = this.printerModels.find((model) => model.id === printerModelId);
        if (!nextModel) {
            return {
                config: this.getConfigView(),
                workspaceStatus: `Printer preset not found: ${printerModelId}.`,
            };
        }

        this.overrides.printerId = printerModelId;
        this.resolveConfiguration();
        return {
            config: this.getConfigView(),
            workspaceStatus: `Printer preset loaded: ${nextModel.name}.`,
        };
    }

    public changeFilamentProfile(filamentProfileId: string): PresetChangeResult {
        const nextProfile = this.filamentProfiles.find((profile) => profile.id === filamentProfileId);
        if (!nextProfile) {
            return {
                config: this.getConfigView(),
                workspaceStatus: `Material preset not found: ${filamentProfileId}.`,
            };
        }

        this.overrides.filamentId = filamentProfileId;
        this.resolveConfiguration();
        return {
            config: this.getConfigView(),
            workspaceStatus: `Material preset loaded: ${nextProfile.name}.`,
        };
    }

    public resetOverride(scope: 'slicer' | 'uniform' | 'param', key: string): void {
        if (scope === 'slicer') {
            const { [key as keyof VaseSlicerSettings]: _removed, ...rest } = this.overrides.slicer;
            this.overrides.slicer = rest;
        } else if (scope === 'uniform') {
            const { [key]: _removed, ...rest } = this.overrides.uniforms;
            this.overrides.uniforms = rest;
        } else {
            const { [key]: _removed, ...rest } = this.overrides.params;
            this.overrides.params = rest;
        }
        this.resolveConfiguration();
    }

    /** Shows dragged curve points live (uniforms only) until the edit is written to the manifest. */
    public previewCurve(key: string, points: CurvePoint[]): void {
        this.curveDrafts = { ...this.curveDrafts, [key]: points.map(([t, value]): CurvePoint => [t, value]) };
        this.resolveConfiguration();
    }

    public clearCurveDraft(key: string): void {
        if (!(key in this.curveDrafts)) {
            return;
        }
        const { [key]: _removed, ...rest } = this.curveDrafts;
        this.curveDrafts = rest;
        this.resolveConfiguration();
    }

    /** Shows dragged shape-program numbers live (slots only) until the edit is written to scene.ts. */
    public previewSlots(values: Record<number, number>): void {
        this.slotDrafts = { ...this.slotDrafts, ...values };
        this.resolveConfiguration();
    }

    public clearSlotDrafts(): void {
        if (Object.keys(this.slotDrafts).length === 0) {
            return;
        }
        this.slotDrafts = {};
        this.resolveConfiguration();
    }

    /** The active scene's feature list, or null for a GLSL scene. */
    public getShapeFeatures(): ShapeFeatureList | null {
        const record = getShapeProgramRecord(getActiveSceneManifest());
        return record ? buildShapeFeatureList(record) : null;
    }

    /** Viewport handles of the selected shape steps, at the current uniform values. */
    public getShapeHandles(selected: string[]): ShapeHandle[] {
        const record = getShapeProgramRecord(getActiveSceneManifest());
        if (!record || selected.length === 0) {
            return [];
        }
        try {
            return buildShapeHandles(record, selected, this.resolvedUniformValues);
        } catch (error) {
            console.error('[shape] Handles failed.', error);
            return [];
        }
    }

    /** The active shape program's `curve.y` steps, for the curve editor. */
    public getShapeCurves(): ShapeCurveStep[] {
        const record = getShapeProgramRecord(getActiveSceneManifest());
        const features = record ? buildShapeFeatureList(record) : null;
        if (!record || !features) {
            return [];
        }
        return features.features
            .filter((feature) => feature.op === 'curve.y')
            .map((feature) => describeCurveStep(record, feature.name, this.resolvedUniformValues))
            .filter((curve): curve is ShapeCurveStep => curve !== null);
    }

    /** The active scene's outer radius by height, at its current values (the curve editor's backdrop). */
    public async measureSilhouette(): Promise<SceneSilhouette | null> {
        const sceneId = getActiveSceneId();
        if (!sceneId || getActiveSceneManifestError()) {
            return null;
        }
        return measureSilhouette(sceneId, this.resolvedSettings, this.resolvedUniformValues);
    }

    /**
     * Measures the active shape program's distance bound at the current
     * values on the slicer's GPU grid: the fallback when it has no analytic
     * bound, and the check of the analytic one.
     */
    public async measureShapeBound(): Promise<void> {
        const sceneId = getActiveSceneId();
        const program = this.shapeProgramKey();
        if (!sceneId || !program || getActiveSceneManifestError()) {
            return;
        }
        const values = this.shapeValuesKey();
        const bound = await measureDistanceBound(sceneId, this.resolvedSettings, this.resolvedUniformValues);
        if (this.shapeProgramKey() !== program) {
            return;
        }
        this.measuredBound = { program, values, bound };
        this.pushSceneStateToEngines();
        this.publishState();
    }

    /** The active shape program's distance bound, as the panel shows it and the engines use it. */
    private getDistanceBound(): SceneDistanceBound | null {
        const program = this.shapeProgramKey();
        if (!program || !this.resolvedShapeBound) {
            return null;
        }
        const measured = this.measuredBound?.program === program
            ? { ...this.measuredBound.bound, current: this.measuredBound.values === this.shapeValuesKey() }
            : null;
        const analytic = this.resolvedShapeBound.lipschitz;
        const used = analytic ?? measured?.robust ?? null;
        return {
            analytic,
            unknown: this.resolvedShapeBound.unknown,
            measured,
            used,
            bands: analytic !== null ? this.resolvedShapeBound.bands : null,
            source: analytic !== null ? 'analytic' : measured ? 'measured' : null,
            stepScale: used === null ? this.renderer.getRaymarchParams().stepScale : Math.min(1, Math.max(0.01, 0.9 / used)),
        };
    }

    private shapeProgramKey(): string | null {
        const program = getShapeProgramRecord(getActiveSceneManifest())?.program;
        return program ? `${getActiveSceneId()}|${program.structureHash}` : null;
    }

    private shapeValuesKey(): string {
        const { minY, maxY, maxRadius } = this.resolvedSettings;
        return JSON.stringify([minY, maxY, maxRadius, this.resolvedUniformValues]);
    }

    /**
     * Switches the viewport to the pick variant of a shape program (or back).
     * The variant compiles on the first switch, not with every edit.
     */
    public async setShapePicking(enabled: boolean): Promise<ShaderReloadResult> {
        this.shapePicking = enabled;
        const result = await this.renderer.setPickEnabled(enabled);
        this.pushShapeMarks();
        return result;
    }

    public setShapeMarks(selected: string[], hovered: string | null): void {
        this.shapeMarks = { selected, hovered };
        this.pushShapeMarks();
    }

    /**
     * Calls `onPick` with the step under a viewport click: its name, or null
     * when the surface there belongs to no named shape step (or nothing was hit).
     */
    public setShapePickHandler(onPick: ((step: string | null, hit: boolean) => void) | null): void {
        this.renderer.setClickHandler(onPick
            ? (x, y) => {
                const result = this.shapePicking ? this.renderer.pickAt(x, y) : null;
                if (!result) {
                    return;
                }
                const steps = getActiveScenePickSteps()?.steps ?? [];
                onPick(result.step >= 0 ? steps[result.step] ?? null : null, result.hit);
            }
            : null);
    }

    /** Marks per pick index: a marked step and every named shape step below it. */
    private pushShapeMarks(): void {
        if (!this.shapePicking) {
            return;
        }
        let pick: ReturnType<typeof getActiveScenePickSteps>;
        try {
            pick = getActiveScenePickSteps();
        } catch (error) {
            console.error('[shape] The pick variant failed to compile.', error);
            return;
        }
        if (!pick) {
            return;
        }
        const marks = pick.steps.map(() => 0);
        const mark = (name: string | null, bit: number): void => {
            const index = name ? pick.steps.indexOf(name) : -1;
            for (const below of index >= 0 ? pick.descendants[index] : []) {
                marks[below] |= bit;
            }
        };
        mark(this.shapeMarks.hovered, 1);
        for (const name of this.shapeMarks.selected) {
            mark(name, 2);
        }
        this.renderer.setPickMarks(marks);
    }

    public resetStepParamOverride(stepIndex: number, key: string): void {
        const stepOverrides = { ...(this.overrides.stepParams[stepIndex] ?? {}) };
        delete stepOverrides[key];
        this.overrides.stepParams = { ...this.overrides.stepParams, [stepIndex]: stepOverrides };
        this.resolveConfiguration();
    }

    public resetAllOverrides(): string {
        this.overrides = { ...emptyOverrides(), variant: this.overrides.variant };
        this.resolveConfiguration();
        return 'All session overrides reset to scene-defined values.';
    }

    /**
     * Picks one of the manifest's variants, or none. Session overrides of
     * values that the old or the new variant sets are dropped: they would
     * hide what was just picked. The others stay.
     */
    public selectVariant(name: string | null): string {
        const variants = getActiveSceneManifest().variants;
        for (const variant of [this.resolvedVariant, variants.find((candidate) => candidate.name === name)]) {
            if (variant) {
                this.dropOverridesOf(variant);
            }
        }
        this.overrides.variant = name;
        this.resolveConfiguration();
        return this.resolvedVariant ? `Variant: ${this.resolvedVariant.name}.` : 'Scene defaults, no variant.';
    }

    /**
     * The active variant with the session's overrides folded in, as a new
     * variant. `kept` names the overrides it cannot hold: those of values
     * that preprocess() computes, which outrank a variant's, and those of
     * postprocess steps.
     */
    public draftVariant(name: string): { variant: SceneVariant; kept: string[] } {
        const manifest = getActiveSceneManifest();
        const { overrides } = this;
        const base = this.resolvedVariant;
        const draft: SceneVariant = {
            name,
            uniforms: { ...base?.uniforms, ...overrides.uniforms },
            // Resolved, so within range: the manifest refuses a variant that is not.
            params: { ...base?.params, ...Object.fromEntries(Object.keys(overrides.params).map((key) => [key, this.resolvedParamValues[key]])) },
            slicer: { ...base?.slicer, ...overrides.slicer },
            printer: overrides.printerId ?? base?.printer ?? null,
            filament: overrides.filamentId ?? base?.filament ?? null,
        };
        const resolved = resolveSceneConfiguration({
            manifest: { ...manifest, variants: [draft] },
            printerModels: this.printerModels,
            filamentProfiles: this.filamentProfiles,
            overrides: { ...NO_SCENE_OVERRIDES, variant: name },
        });
        const kept: string[] = [];
        for (const key of Object.keys(overrides.slicer) as Array<keyof VaseSlicerSettings>) {
            if (resolved.settings[key] !== this.resolvedSettings[key]) {
                delete draft.slicer[key];
                kept.push(key);
            }
        }
        for (const key of Object.keys(overrides.uniforms)) {
            if (resolved.uniformValues[key] !== this.resolvedUniformValues[key]) {
                delete draft.uniforms[key];
                kept.push(key);
            }
        }
        for (const [index, values] of Object.entries(overrides.stepParams)) {
            kept.push(...Object.keys(values).map((key) => `step[${index}].${key}`));
        }
        kept.push(...overrides.disabledSteps.map((index) => `step[${index}] disabled`));
        return { variant: draft, kept };
    }

    /** Switches to a variant just written into the manifest; the overrides it now holds are dropped. */
    public adoptVariant(variant: SceneVariant): void {
        this.dropOverridesOf(variant);
        this.overrides.variant = variant.name;
        this.resolveConfiguration();
    }

    private dropOverridesOf(variant: SceneVariant): void {
        const without = <T extends object>(values: T, held: object): T => (
            Object.fromEntries(Object.entries(values).filter(([key]) => !(key in held))) as T
        );
        this.overrides = {
            ...this.overrides,
            slicer: without(this.overrides.slicer, variant.slicer),
            uniforms: without(this.overrides.uniforms, variant.uniforms),
            params: without(this.overrides.params, variant.params),
            printerId: variant.printer ? null : this.overrides.printerId,
            filamentId: variant.filament ? null : this.overrides.filamentId,
        };
    }

    /** Forgets the sliced toolpath, for when the preview no longer shows the current configuration. */
    public clearToolpath(): void {
        this.cachedBaseToolpath = null;
        this.preview.setToolpathData(null);
        this.renderer.requestRender();
    }

    public resetView(): string {
        this.renderer.resetCameraView();
        return 'Viewport reset to default orbit.';
    }

    /** Re-runs the resolution ladder, e.g. after the postprocess registry changed. */
    public refreshConfiguration(): void {
        this.resolveConfiguration();
    }

    /**
     * Replaces the preset lists (bundled + workspace, already merged) and
     * re-resolves when they differ from what is loaded, so a preset edited on
     * disk reaches the settings ladder without a reload.
     */
    public syncPresets(printerModels: PrinterModel[], filamentProfiles: FilamentProfile[]): void {
        if (
            JSON.stringify(printerModels) === JSON.stringify(this.printerModels)
            && JSON.stringify(filamentProfiles) === JSON.stringify(this.filamentProfiles)
        ) {
            return;
        }

        this.printerModels = [...printerModels];
        this.filamentProfiles = [...filamentProfiles];
        this.resolveConfiguration();
    }

    public setToolpathOverlayVisible(visible: boolean): void {
        this.preview.setOverlayVisible(visible);
        this.renderer.requestRender();
    }

    public hasToolpathOverlay(): boolean {
        return this.preview.hasToolpath();
    }

    /** Everything the viewport controls need about the current slice, or null. */
    public getToolpathPreviewView(): ToolpathPreviewView | null {
        const data = this.preview.getToolpathData();
        if (!data) {
            return null;
        }

        const activeChannel = this.preview.getActiveToolpathChannel();
        const domain = this.preview.getToolpathDomain();
        return {
            channels: data.channels.map(summarizeChannel),
            activeChannelKey: activeChannel?.key ?? null,
            domainMin: domain?.min ?? activeChannel?.min ?? 0,
            domainMax: domain?.max ?? activeChannel?.max ?? 1,
            autoScaleDomain: this.toolpathAutoScaleDomain,
            layerCount: data.layerCount,
            segmentCount: data.segmentCount,
            travelSegmentCount: data.travelSegmentCount,
            error: this.preview.getOverlayError(),
        };
    }

    public setToolpathColorChannel(key: string): boolean {
        const changed = this.preview.setToolpathChannel(key);
        if (changed) {
            this.renderer.requestRender();
        }
        return changed;
    }

    public setToolpathLayerRange(minLayer: number, maxLayer: number): void {
        this.preview.setToolpathLayerRange(minLayer, maxLayer);
        this.renderer.requestRender();
    }

    public setToolpathAutoScaleDomain(autoScale: boolean): void {
        this.toolpathAutoScaleDomain = autoScale;
        this.preview.setToolpathAutoScale(autoScale);
        this.renderer.requestRender();
    }

    public setToolpathTravelsVisible(visible: boolean): void {
        this.preview.setToolpathTravelsVisible(visible);
        this.renderer.requestRender();
    }

    public setToolpathStyle(style: Partial<ToolpathRendererStyle>): void {
        this.preview.setToolpathStyle(style);
        this.renderer.requestRender();
    }

    /**
     * Rebuilds the preview buffers from a finished toolpath. Scene field
     * definitions come along so any field a postprocess script sampled becomes
     * a colour mode.
     */
    private publishToolpathPreview(toolpath: VaseToolpath, settings: VaseSlicerSettings): void {
        // The brim and solid-bottom fill live only in the G-code builder, so
        // the preview stream is rebuilt to include them.
        const points = buildPreviewToolpathPoints(toolpath, settings);
        this.preview.setToolpathData(buildToolpathPreviewData(points, settings, getSceneFieldDefinitions()));
        this.renderer.requestRender();
    }

    public getLastSliceDebugSnapshot(): SliceDebugSnapshot | null {
        return this.slicer.getLastSliceDebugSnapshot();
    }

    public async buildVaseGcodeArtifact(
        cacheKey: string,
        onProgress?: (update: SliceProgressUpdate) => void
    ): Promise<{ filename: string; gcode: string; bytes: number; points: number; warnings: string[] }> {
        return this.runWhilePreviewPausedAsync(async () => {
            const baseResult = await this.slicer.generateVaseBaseToolpathWithProgress(this.resolvedSettings, onProgress);
            this.cachedBaseToolpath = {
                cacheKey,
                baseToolpath: {
                    ...baseResult.baseToolpath,
                    points: baseResult.baseToolpath.points.map((point) => ({ ...point })),
                },
            };
            return this.finishArtifactFromBase(baseResult.baseToolpath);
        });
    }

    public async buildVaseGcodeArtifactFromCachedBase(
        cacheKey: string,
    ): Promise<{ filename: string; gcode: string; bytes: number; points: number; warnings: string[] }> {
        return this.runWhilePreviewPausedAsync(async () => {
            if (!this.cachedBaseToolpath || this.cachedBaseToolpath.cacheKey !== cacheKey) {
                throw new Error('No cached slice is available. Generate toolpath first.');
            }

            const baseToolpath = {
                ...this.cachedBaseToolpath.baseToolpath,
                points: this.cachedBaseToolpath.baseToolpath.points.map((point) => ({ ...point })),
            };
            return this.finishArtifactFromBase(baseToolpath);
        });
    }

    public benchmarkVaseGcode(iterations: number, warmupRuns: number): Promise<SlicerBenchmarkSummary> {
        return this.runWhilePreviewPausedAsync(async () => {
            const benchmark = await this.slicer.benchmarkVaseGcode(
                this.resolvedSettings,
                iterations,
                warmupRuns,
                this.getEnabledPipelineSteps(),
            );
            this.publishToolpathPreview(benchmark.lastResult.toolpath, benchmark.settings);
            this.renderer.requestRender();
            return summarizeBenchmarkRuns(benchmark.runs, benchmark.warmupRuns, benchmark.measuredRuns);
        });
    }

    public resizeViewport(): void {
        this.renderer.resize();
    }

    /**
     * Resolution ladder, lowest to highest precedence:
     * slicer defaults -> printer/filament presets -> manifest slicer block ->
     * manifest preprocess() -> session overrides.
     */
    private resolveConfiguration(): void {
        const manifest = getActiveSceneManifest();
        const configuration = resolveSceneConfiguration({
            manifest,
            printerModels: this.printerModels,
            filamentProfiles: this.filamentProfiles,
            overrides: { ...this.overrides, curves: this.curveDrafts, slots: this.slotDrafts },
        });
        this.preprocessError = configuration.preprocessError;
        this.resolvedShapeBound = configuration.shapeBound;
        this.resolvedCurvePoints = configuration.curvePoints;
        this.preprocessUniformKeys = configuration.preprocessUniformKeys;
        this.resolvedSettings = configuration.settings;
        this.resolvedUniformValues = configuration.uniformValues;
        this.resolvedParamValues = configuration.paramValues;
        this.resolvedVariant = configuration.variant;

        this.resolvedPipeline = resolvePipelineSteps({
            manifest,
            sceneId: getActiveSceneId(),
            sceneFiles: getActiveSceneFiles(),
            sceneParams: { ...configuration.paramValues },
            stepParamOverrides: this.overrides.stepParams,
            disabledSteps: new Set(this.overrides.disabledSteps),
        });

        this.pushSceneStateToEngines();
        this.publishState();
    }

    /** Tells studies that pin scenes when scene sources or presets changed. */
    private refreshSceneLibrary(): void {
        const libraryKey = [
            getSceneRegistryVersion(),
            ...this.printerModels.map((model) => hashString(JSON.stringify(model))),
            ...this.filamentProfiles.map((profile) => hashString(JSON.stringify(profile))),
        ].join(':');
        if (libraryKey !== this.sceneLibraryKey) {
            this.sceneLibraryKey = libraryKey;
            this.sceneLibrary.changed();
        }
    }

    private pushSceneStateToEngines(): void {
        this.refreshSceneLibrary();
        const bound = this.getDistanceBound();
        this.renderer.setSceneLipschitz(bound?.used ?? null, bound?.bands ?? null);
        this.sceneGeometry.publish({
            settings: this.resolvedSettings,
            uniformValues: this.resolvedUniformValues,
            manifestError: getActiveSceneManifestError(),
            lipschitz: bound?.analytic ?? null,
            lipschitzBands: bound?.bands ?? null,
        });
        const controlDefinitions = getSceneControlDefinitions();
        this.renderer.setSceneControlState(controlDefinitions, this.resolvedUniformValues);
        this.pushShapeMarks();
        this.slicer.setSceneControlState(controlDefinitions, this.resolvedUniformValues);
        this.renderer.setSceneSlicerUniformState({
            minY: this.resolvedSettings.minY,
            maxY: this.resolvedSettings.maxY,
            modelScale: this.resolvedSettings.modelScale,
            maxRadius: this.resolvedSettings.maxRadius,
            nozzleDiameter: this.resolvedSettings.nozzleDiameter,
            flowRate: this.resolvedSettings.flowRate,
            layerHeight: this.resolvedSettings.layerHeight,
            lineWidth: this.resolvedSettings.lineWidth,
            firstLayerLineWidth: this.resolvedSettings.firstLayerLineWidth,
        });
    }

    private getEnabledPipelineSteps(): ResolvedPipelineStep[] {
        return this.resolvedPipeline.filter((step) => step.enabled && !step.error);
    }

    private finishArtifactFromBase(baseToolpath: VaseBaseToolpath): { filename: string; gcode: string; bytes: number; points: number; warnings: string[] } {
        const result = this.slicer.generateVaseGcodeFromBaseToolpath(
            baseToolpath,
            this.resolvedSettings,
            this.getEnabledPipelineSteps(),
            this.buildReproducibilityHeader(),
        );
        this.publishToolpathPreview(result.toolpath, this.resolvedSettings);
        const filename = buildSlicerFilename(
            this.resolvedSettings,
            getActiveSceneManifest(),
            this.resolvedVariant?.name ?? null,
            { ...this.resolvedParamValues, ...this.resolvedUniformValues },
            this.getEnabledPipelineSteps().map((step) => step.scriptId ?? step.name),
        );
        return {
            filename,
            gcode: result.gcode,
            bytes: result.gcode.length,
            points: result.toolpath.points.length,
            warnings: result.warnings,
        };
    }

    /** Dev tool: the parity report of two scenes on the slicer's grid (SHAPE-AUTHORING-PLAN.md Phase S2). */
    public measureSceneParity(sceneA: string, sceneB: string, options?: ParityOptions): Promise<ParityReport> {
        return measureSceneParity(sceneA, sceneB, { printerModels: this.printerModels, filamentProfiles: this.filamentProfiles }, options);
    }

    /** Dev tool: a scene's measured distance bound on its slicing bounds. */
    public measureSceneBound(sceneId: string, options?: ParityOptions): Promise<SceneBoundCheck> {
        return measureSceneBound(sceneId, { printerModels: this.printerModels, filamentProfiles: this.filamentProfiles }, options);
    }

    /**
     * Dev tool: the node canvas's layout of a shape program, with chips and
     * with value nodes, and any nodes that overlap. Without an id, every
     * shape-program scene (bundled and workspace), without the layouts.
     */
    public reportShapeGraphs(sceneId?: string): Array<{ sceneId: string; graphs: ShapeGraphReport[] }> {
        const ids = sceneId ? [sceneId] : getAvailableScenes().map((scene) => scene.id);
        const reports: Array<{ sceneId: string; graphs: ShapeGraphReport[] }> = [];
        for (const id of ids) {
            const entry = getSceneManifestById(id);
            const record = entry ? getShapeProgramRecord(entry.manifest) : null;
            if (!record) {
                continue;
            }
            const features = buildShapeFeatureList(record);
            const graphs = [false, true].map((showValues) => reportShapeGraph(features, { showValues }));
            reports.push({ sceneId: id, graphs: sceneId ? graphs : graphs.map((graph) => ({ ...graph, layout: [] })) });
        }
        return reports;
    }

    /** Header lines that make the exported file traceable back to its sources. */
    private buildReproducibilityHeader(): string[] {
        const sceneId = getActiveSceneId();
        const files = getActiveSceneFiles();
        const lines: string[] = [
            'IMPLICIT_BLOCK_START',
            `implicit_scene = ${sceneId}`,
        ];

        if (this.resolvedVariant) {
            lines.push(`implicit_variant = ${this.resolvedVariant.name}`);
        }
        if (this.sourceRevisions.length === 0) {
            lines.push('implicit_commit = unknown');
        }
        for (const revision of this.sourceRevisions) {
            lines.push(`implicit_commit = ${revision.source} ${revision.commit}${revision.modified ? ' modified' : ''}`);
        }

        for (const fileName of Object.keys(files).sort()) {
            lines.push(`implicit_file = ${sceneId}/${fileName} fnv1a:${hashString(files[fileName] ?? '')}`);
        }
        // A shape program's GLSL also depends on the compiler, so it is hashed too.
        const generated = getActiveSceneGeneratedGlsl();
        if (generated) {
            lines.push(`implicit_generated = ${sceneId}/mapScene fnv1a:${generated.hash}`);
        }

        for (const step of this.getEnabledPipelineSteps()) {
            const paramText = Object.entries(step.params)
                .map(([key, value]) => `${key}=${formatHeaderNumber(value)}`)
                .join(' ');
            lines.push(`implicit_postprocess = ${step.scriptId ?? step.name}${paramText ? ` ${paramText}` : ''}`);
        }

        const overrideLines = this.describeOverrides();
        if (overrideLines.length === 0) {
            lines.push('implicit_overrides = none');
        } else {
            for (const overrideLine of overrideLines) {
                lines.push(`implicit_override = ${overrideLine}`);
            }
        }

        lines.push(`implicit_settings = ${JSON.stringify(this.resolvedSettings)}`);
        // Shape-program slots are scene.ts's own numbers, covered by its hash.
        const uniforms = Object.fromEntries(Object.entries(this.resolvedUniformValues).filter(([key]) => !key.startsWith(`${SHAPE_SLOT_ARRAY}.`)));
        lines.push(`implicit_uniforms = ${JSON.stringify(uniforms)}`);
        lines.push(`implicit_params = ${JSON.stringify(this.resolvedParamValues)}`);
        lines.push('IMPLICIT_BLOCK_END');
        return lines;
    }

    /** The commits the app and the workspace are at, for the next export's header. */
    public setSourceRevisions(revisions: SourceRevision[]): void {
        this.sourceRevisions = revisions;
    }

    private describeOverrides(): string[] {
        const entries: string[] = [];
        for (const [key, value] of Object.entries(this.overrides.slicer)) {
            entries.push(`slicer.${key} = ${String(value)}`);
        }
        for (const [key, value] of Object.entries(this.overrides.uniforms)) {
            entries.push(`uniform.${key} = ${formatHeaderNumber(value)}`);
        }
        for (const [key, value] of Object.entries(this.overrides.params)) {
            entries.push(`param.${key} = ${formatHeaderNumber(value)}`);
        }
        for (const [stepIndex, values] of Object.entries(this.overrides.stepParams)) {
            for (const [key, value] of Object.entries(values)) {
                entries.push(`step[${stepIndex}].${key} = ${formatHeaderNumber(value)}`);
            }
        }
        for (const stepIndex of this.overrides.disabledSteps) {
            entries.push(`step[${stepIndex}] disabled`);
        }
        if (this.overrides.printerId) {
            entries.push(`printer = ${this.overrides.printerId}`);
        }
        if (this.overrides.filamentId) {
            entries.push(`filament = ${this.overrides.filamentId}`);
        }

        return entries;
    }

    private countOverrides(): number {
        return this.describeOverrides().length;
    }

    private startRenderingLoop(): void {
        if (this.renderFrameHandle !== null) {
            return;
        }

        const render = (nowMs: number) => {
            if (!shouldRenderPreview(this.isSlicing)) {
                this.renderFrameHandle = null;
                return;
            }

            this.renderFrameHandle = requestAnimationFrame(render);
            if (this.renderer.render(nowMs)) {
                this.preview.renderOverlayInScene(this.renderer.getCameraState());
            }
        };
        this.renderFrameHandle = requestAnimationFrame(render);
    }

    /** Stops the render loop and releases engines and lifecycle listeners. */
    public dispose(): void {
        this.stopRenderingLoop();
        this.renderLifecycleCleanup?.();
        this.renderLifecycleCleanup = null;
        this.preview.dispose();
        this.renderer.dispose();
        this.initialized = false;
    }

    private stopRenderingLoop(): void {
        if (this.renderFrameHandle === null) {
            return;
        }

        cancelAnimationFrame(this.renderFrameHandle);
        this.renderFrameHandle = null;
    }

    private updatePreviewRenderState(): void {
        const shouldRender = shouldRenderPreview(this.isSlicing);
        this.renderer.setPaused(!shouldRender);
        this.preview.setRenderingActive(shouldRender);
        if (shouldRender) {
            this.startRenderingLoop();
            return;
        }

        this.stopRenderingLoop();
    }

    private async runWhilePreviewPausedAsync<T>(action: () => Promise<T>): Promise<T> {
        this.isSlicing = true;
        this.updatePreviewRenderState();
        try {
            return await action();
        } finally {
            this.isSlicing = false;
            this.updatePreviewRenderState();
        }
    }

    private async reloadRendererShaders(): Promise<{ ok: boolean; message: string; superseded?: boolean }> {
        const result = await this.renderer.hotReloadShaders({});
        if (result.superseded || (!result.ok && !result.notReady)) {
            return result;
        }

        const contractWarnings = getSceneUniformContractWarnings();
        const baseMessage = result.ok ? result.message : 'Ready';
        return {
            ok: true,
            message: contractWarnings.length > 0
                ? `${baseMessage} - ${contractWarnings.join(' ')}`
                : baseMessage,
        };
    }
}

function buildSlicerSettingsValidationMessage(
    requested: Partial<VaseSlicerSettings>,
    actual: VaseSlicerSettings,
): string | null {
    const requestedMaxRadius = requested.maxRadius;
    if (typeof requestedMaxRadius !== 'number' || !Number.isFinite(requestedMaxRadius)) {
        return null;
    }

    if (Math.abs(requestedMaxRadius - actual.maxRadius) <= 1e-9) {
        return null;
    }

    if (requestedMaxRadius > actual.maxRadius) {
        return `Slice half-extent is limited to ${actual.maxRadius.toFixed(1)} SDF units in the current slicer. Requested ${requestedMaxRadius.toFixed(2)}; using ${actual.maxRadius.toFixed(2)}.`;
    }

    return `Slice half-extent must be at least ${actual.maxRadius.toFixed(1)} SDF units. Requested ${requestedMaxRadius.toFixed(2)}; using ${actual.maxRadius.toFixed(2)}.`;
}

function formatHeaderNumber(value: number): string {
    return Number.isInteger(value) ? String(value) : value.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
}
