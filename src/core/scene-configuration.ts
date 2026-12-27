/**
 * The configuration ladder as a pure function (OPTICS-PLAN.md Phase 0 item
 * 1), lowest to highest precedence: slicer defaults -> printer/filament
 * presets -> manifest slicer block -> variant -> manifest preprocess() ->
 * overrides. A variant's params and uniforms replace the manifest's defaults.
 *
 * The studio runs it for the active scene with the session's overrides;
 * the optics geometry library runs it for any scene by id, with only the
 * uniforms a study sets, so a pinned scene is reproducible from its files.
 */

import { snapToNearestOptionValue } from './control-options';
import { curveUniformValues, describeCurvePointsProblem, type CurvePoint } from './curves';
import { applyFilamentProfile, type FilamentProfile } from './filament-profiles';
import { shapeSlotKey } from './gl/shape-slots';
import { applyPrinterModel, type PrinterModel } from './printer-models';
import { getShapeProgramRecord } from './scene-manifest';
import { evaluateShapeBound, type ShapeBound } from './shape/bounds';
import { getDefaultVaseSettings, resolveVaseSettings, type VaseSlicerSettings } from './slicer/config';
import type { ScalarControlSpec, SceneManifest, SceneVariant } from '../scene-runtime';

export interface SceneConfigurationOverrides {
    /** The manifest variant in use, by name; null (or a name it no longer has) for none. */
    variant: string | null;
    slicer: Partial<VaseSlicerSettings>;
    uniforms: Record<string, number>;
    params: Record<string, number>;
    printerId: string | null;
    filamentId: string | null;
    /**
     * Curve points that stand in for the manifest's while a curve is being
     * dragged; ignored unless they keep the manifest's point count.
     */
    curves?: Record<string, CurvePoint[]>;
    /**
     * Shape-program slot values (by slot index) that stand in for scene.ts's
     * while a literal is being dragged in the feature list.
     */
    slots?: Record<number, number>;
}

export interface SceneConfigurationInput {
    manifest: SceneManifest;
    printerModels: PrinterModel[];
    filamentProfiles: FilamentProfile[];
    overrides: SceneConfigurationOverrides;
}

export interface SceneConfiguration {
    settings: VaseSlicerSettings;
    /** The variant in effect, or null. */
    variant: SceneVariant | null;
    uniformValues: Record<string, number>;
    paramValues: Record<string, number>;
    /** Points in effect per curve key: a draft's, else the manifest's. */
    curvePoints: Record<string, CurvePoint[]>;
    /** Uniforms whose value preprocess() computed, above their manifest default. */
    preprocessUniformKeys: string[];
    /** Set when the manifest's preprocess() threw; its output is then ignored. */
    preprocessError: string | null;
    /** A shape program's analytic distance bound at these values (null for GLSL scenes). */
    shapeBound: ShapeBound | null;
}

export const NO_SCENE_OVERRIDES: SceneConfigurationOverrides = {
    variant: null,
    slicer: {},
    uniforms: {},
    params: {},
    printerId: null,
    filamentId: null,
};

export function resolveSceneConfiguration(input: SceneConfigurationInput): SceneConfiguration {
    const { manifest, overrides } = input;
    const variant = manifest.variants.find((candidate) => candidate.name === overrides.variant) ?? null;

    // Settings base: defaults + presets + manifest static block.
    let settings = getDefaultVaseSettings();
    const printer = pickById(input.printerModels, overrides.printerId ?? variant?.printer ?? manifest.printer);
    if (printer) {
        settings = applyPrinterModel(settings, printer);
    }
    const filament = pickById(input.filamentProfiles, overrides.filamentId ?? variant?.filament ?? manifest.filament);
    if (filament) {
        settings = applyFilamentProfile(settings, filament);
    }
    settings = { ...settings, ...manifest.slicer, ...variant?.slicer };

    // Param and uniform bases from manifest defaults + overrides.
    const paramValues = resolveScalarValues(manifest.params, { ...variant?.params, ...overrides.params });
    const uniformDefaults = resolveScalarValues(manifest.uniforms, { ...variant?.uniforms, ...overrides.uniforms });

    // Preprocess: sees override-adjusted inputs, loses to explicit overrides.
    let preprocessError: string | null = null;
    let preprocessSlicer: Partial<VaseSlicerSettings> = {};
    let preprocessUniforms: Record<string, number> = {};
    if (manifest.preprocess) {
        try {
            const output = manifest.preprocess({
                params: { ...paramValues },
                uniforms: { ...uniformDefaults },
                slicer: { ...settings, ...overrides.slicer },
            }) ?? {};
            preprocessSlicer = output.slicer ?? {};
            preprocessUniforms = output.uniforms ?? {};
        } catch (error) {
            preprocessError = error instanceof Error ? error.message : String(error);
        }
    }

    const curvePoints: Record<string, CurvePoint[]> = {};
    let curveValues: Record<string, number> = {};
    for (const curve of manifest.curves) {
        const draft = overrides.curves?.[curve.key];
        const points = draft && draft.length === curve.points.length && describeCurvePointsProblem(draft) === null
            ? draft
            : curve.points;
        curvePoints[curve.key] = points.map(([t, value]): CurvePoint => [t, value]);
        curveValues = { ...curveValues, ...curveUniformValues(curve.key, points) };
    }

    // A shape program's numbers, as written in scene.ts (`uShapeSlots.<i>`).
    const shapeRecord = getShapeProgramRecord(manifest);
    const slotValues: Record<string, number> = {};
    for (const slot of shapeRecord?.program.slots ?? []) {
        const draft = overrides.slots?.[slot.index];
        slotValues[shapeSlotKey(slot.index)] = typeof draft === 'number' && Number.isFinite(draft) ? draft : slot.value;
    }

    const resolved = resolveVaseSettings({ ...settings, ...preprocessSlicer, ...overrides.slicer });
    if (resolved.maxY <= resolved.minY) {
        resolved.maxY = resolved.minY + Math.max(0.001, resolved.layerHeight);
    }

    const uniformValues = { ...uniformDefaults, ...curveValues, ...slotValues, ...preprocessUniforms, ...overrides.uniforms };

    // The distance bound follows the values; it also computes the program's derived slots.
    const shapeBound = shapeRecord
        ? evaluateShapeBound(shapeRecord.program, shapeRecord.input, uniformValues, resolved)
        : null;
    if (shapeBound) {
        Object.assign(uniformValues, shapeBound.derived);
    }

    return {
        settings: resolved,
        variant,
        uniformValues,
        paramValues,
        curvePoints,
        preprocessUniformKeys: Object.keys(preprocessUniforms),
        preprocessError,
        shapeBound,
    };
}

/** The preset with this id, else the first one. */
function pickById<T extends { id: string }>(items: T[], id: string | null | undefined): T | null {
    return (id ? items.find((item) => item.id === id) : undefined) ?? items[0] ?? null;
}

function resolveScalarValues(specs: ScalarControlSpec[], overrides: Record<string, number>): Record<string, number> {
    const values: Record<string, number> = {};
    for (const spec of specs) {
        const override = overrides[spec.key];
        values[spec.key] = typeof override === 'number' && Number.isFinite(override)
            ? clampScalarValue(override, spec)
            : spec.defaultValue;
    }
    return values;
}

export function clampScalarValue(value: number, spec: ScalarControlSpec): number {
    if (spec.options && spec.options.length > 0) {
        return snapToNearestOptionValue(value, spec.options);
    }
    if (!spec.hasControl) {
        return value;
    }
    return Math.min(spec.max, Math.max(spec.min, value));
}
