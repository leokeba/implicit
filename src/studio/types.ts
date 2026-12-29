import type { MeasuredBound } from '../core/shape/parity';
import type { StepBands } from '../core/gl/step-bands';
import type { ShapeFeatureList } from '../core/shape/features';
import type { CurveInterpolation, CurvePoint } from '../core/curves';
import type { FilamentProfile } from '../core/filament-profiles';
import type { PrinterModel } from '../core/printer-models';
import type { AnimationParams, LightDirection, RaymarchParams, ViewportParams } from '../core/renderer';
import type { SceneControlDefinition, SceneOption } from '../core/shader-pipeline';
import type { VaseSlicerSettings } from '../core/slicer';
import type { ToolpathChannelSummary } from '../core/toolpath-preview/types';
import type { ScalarControlSpec, SceneVariant, SunSite } from '../scene-runtime';

/**
 * View/result contracts between the studio controller and the UI layer.
 * Kept separate from the controller so ui/ and studio/ modules can depend
 * on the types without importing the orchestrator itself.
 */

export interface SlicerBenchmarkSummary {
    totalRuns: number;
    measuredRuns: number;
    warmupRuns: number;
    averageMs: number;
    medianMs: number;
    minMs: number;
    maxMs: number;
    spreadMs: number;
    averageContourSamplingMs: number;
    averageToolpathBuildMs: number;
    averageGcodeBuildMs: number;
    points: number;
    layers: number;
    bytes: number;
}

/** The git commit a set of sources is at, recorded in exported G-code. */
export interface SourceRevision {
    /** `app`: this repository (the slicer, the bundled files). `workspace`: the folder laid over it. */
    source: 'app' | 'workspace';
    commit: string;
    /** The files differ from the commit. */
    modified: boolean;
}

export type ShaderStatusMode = 'ready' | 'compiling' | 'ok' | 'error';

/** Sparse session-only overrides applied on top of the file-derived configuration. */
export interface SceneOverrides {
    /** The manifest variant picked, by name: a choice among committed configurations, not an override. */
    variant: string | null;
    slicer: Partial<VaseSlicerSettings>;
    uniforms: Record<string, number>;
    params: Record<string, number>;
    stepParams: Record<number, Record<string, number>>;
    disabledSteps: number[];
    printerId: string | null;
    filamentId: string | null;
}

export interface PipelineStepView {
    index: number;
    name: string;
    scriptId: string | null;
    enabled: boolean;
    controls: ScalarControlSpec[];
    params: Record<string, number>;
    overriddenParamKeys: string[];
    error: string | null;
}

export interface SceneConfigView {
    settings: VaseSlicerSettings;
    /** The manifest's variants, by name. */
    variantNames: string[];
    /** The variant in effect; null for the manifest's own defaults. */
    variant: SceneVariant | null;
    uniformControls: SceneControlDefinition[];
    uniformValues: Record<string, number>;
    paramControls: ScalarControlSpec[];
    paramValues: Record<string, number>;
    pipeline: PipelineStepView[];
    overriddenSlicerKeys: string[];
    overriddenUniformKeys: string[];
    overriddenParamKeys: string[];
    overrideCount: number;
    printerOverridden: boolean;
    filamentOverridden: boolean;
    /** The manifest's place under the sun (Sun workbench); null without one. */
    site: SunSite | null;
    manifestError: string | null;
    preprocessError: string | null;
    /** Uniforms preprocess() sets: their manifest default never shows, so it cannot be committed to. */
    preprocessUniformKeys: string[];
    curves: SceneCurveView[];
    /** The shape program's feature list; null for a GLSL scene. Shared, never mutated. */
    shapeFeatures: ShapeFeatureList | null;
    /** A shape program's distance bound; null for a GLSL scene. */
    distanceBound: SceneDistanceBound | null;
}

/** How far a shape program's mapScene can overestimate distance (SHAPE-AUTHORING-PLAN.md "Distance bounds"). */
export interface SceneDistanceBound {
    /** The analytic bound at the current values, or null with `unknown` saying why. */
    analytic: number | null;
    unknown: string | null;
    /** The last measurement of this program; `current` when it was taken at the current values. */
    measured: (MeasuredBound & { current: boolean }) | null;
    /** The bound in use: the analytic one, else the measured robust value, else none. */
    used: number | null;
    /** The analytic bound per height band, which the viewport and the light tracer step by. */
    bands: StepBands | null;
    source: 'analytic' | 'measured' | null;
    /** The viewport's step scale: 0.9 / used, or the View tab's setting without a bound. */
    stepScale: number;
}

/** A manifest curve with the points in effect (a drag's draft, else the file's). */
export interface SceneCurveView {
    key: string;
    label: string;
    section: string;
    description?: string;
    interpolation: CurveInterpolation;
    min: number | null;
    max: number | null;
    points: CurvePoint[];
}

export interface StudioSnapshot {
    viewMode: number;
    /** Where the viewport's light is held; null while it turns with the camera. */
    fixedLight: LightDirection | null;
    sceneId: string;
    sceneOptions: SceneOption[];
    raymarchParams: RaymarchParams;
    viewportParams: ViewportParams;
    animationParams: AnimationParams;
    printerModels: PrinterModel[];
    filamentProfiles: FilamentProfile[];
    config: SceneConfigView;
}

export interface SceneChangeResult {
    ok: boolean;
    sceneId: string;
    config: SceneConfigView;
    shaderMessage: string;
    workspaceStatus: string;
    /** A later shader reload overtook this one; leave status to it. */
    superseded?: boolean;
}

export interface SlicerSettingsUpdateResult {
    settings: VaseSlicerSettings;
    validationMessage: string | null;
}

export interface SceneRegistrySyncResult {
    ok: boolean;
    sceneId: string;
    sceneOptions: SceneOption[];
    config: SceneConfigView;
    shaderMessage: string;
    /** A later shader reload overtook this one; leave status to it. */
    superseded?: boolean;
}

export interface PresetChangeResult {
    config: SceneConfigView;
    workspaceStatus: string;
}

/** Viewport-facing description of the toolpath currently in the preview. */
export interface ToolpathPreviewView {
    channels: ToolpathChannelSummary[];
    activeChannelKey: string | null;
    /**
     * The ramp domain actually being drawn. Follows the visible layer range
     * while auto-scaling is on, so it can differ from the active channel's
     * whole-toolpath min/max.
     */
    domainMin: number;
    domainMax: number;
    autoScaleDomain: boolean;
    layerCount: number;
    segmentCount: number;
    travelSegmentCount: number;
    /** Set when the preview's GPU layer could not start; null when healthy. */
    error: string | null;
}
