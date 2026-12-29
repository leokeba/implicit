import { NO_SCENE_OVERRIDES, resolveSceneConfiguration } from '../core/scene-configuration';
import type { FilamentProfile } from '../core/filament-profiles';
import type { PrinterModel } from '../core/printer-models';
import type { VaseSlicerSettings } from '../core/slicer';
import type { SceneManifest, SceneVariant } from '../scene-runtime';
import type { SceneOverrides } from './types';

/** The session's overrides of a scene: sparse values on top of its files. */

export function emptyOverrides(): SceneOverrides {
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

/** A copy that shares nothing with the original; whatever a stored snapshot lacks is empty. */
export function copyOverrides(overrides: Partial<SceneOverrides> | null | undefined): SceneOverrides {
    return {
        variant: overrides?.variant ?? null,
        slicer: { ...overrides?.slicer },
        uniforms: { ...overrides?.uniforms },
        params: { ...overrides?.params },
        stepParams: Object.fromEntries(
            Object.entries(overrides?.stepParams ?? {}).map(([index, values]) => [index, { ...values }])
        ),
        disabledSteps: Array.isArray(overrides?.disabledSteps) ? [...overrides.disabledSteps] : [],
        printerId: overrides?.printerId ?? null,
        filamentId: overrides?.filamentId ?? null,
    };
}

/** The overrides without those of values the variant sets, which they would hide. */
export function withoutVariantValues(overrides: SceneOverrides, variant: SceneVariant): SceneOverrides {
    const without = <T extends object>(values: T, held: object): T => (
        Object.fromEntries(Object.entries(values).filter(([key]) => !(key in held))) as T
    );
    return {
        ...overrides,
        slicer: without(overrides.slicer, variant.slicer),
        uniforms: without(overrides.uniforms, variant.uniforms),
        params: without(overrides.params, variant.params),
        printerId: variant.printer ? null : overrides.printerId,
        filamentId: variant.filament ? null : overrides.filamentId,
    };
}

/** One `key = value` line per override, for the G-code header and the override count. */
export function describeOverrides(overrides: SceneOverrides): string[] {
    const entries: string[] = [];
    for (const [key, value] of Object.entries(overrides.slicer)) {
        entries.push(`slicer.${key} = ${String(value)}`);
    }
    for (const [key, value] of Object.entries(overrides.uniforms)) {
        entries.push(`uniform.${key} = ${formatHeaderNumber(value)}`);
    }
    for (const [key, value] of Object.entries(overrides.params)) {
        entries.push(`param.${key} = ${formatHeaderNumber(value)}`);
    }
    for (const [stepIndex, values] of Object.entries(overrides.stepParams)) {
        for (const [key, value] of Object.entries(values)) {
            entries.push(`step[${stepIndex}].${key} = ${formatHeaderNumber(value)}`);
        }
    }
    for (const stepIndex of overrides.disabledSteps) {
        entries.push(`step[${stepIndex}] disabled`);
    }
    if (overrides.printerId) {
        entries.push(`printer = ${overrides.printerId}`);
    }
    if (overrides.filamentId) {
        entries.push(`filament = ${overrides.filamentId}`);
    }
    return entries;
}

export function formatHeaderNumber(value: number): string {
    return Number.isInteger(value) ? String(value) : value.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
}

export interface VariantDraftInput {
    manifest: SceneManifest;
    printerModels: PrinterModel[];
    filamentProfiles: FilamentProfile[];
    overrides: SceneOverrides;
    /** The variant in effect, which the draft extends. */
    base: SceneVariant | null;
    /** The configuration in effect, which the draft should reproduce. */
    settings: VaseSlicerSettings;
    uniformValues: Record<string, number>;
    paramValues: Record<string, number>;
}

/**
 * The active variant with the session's overrides folded in, as a new
 * variant, and the overrides it cannot hold.
 */
export function draftVariant(name: string, input: VariantDraftInput): { variant: SceneVariant; kept: string[] } {
    const { manifest, overrides, base } = input;
    const draft: SceneVariant = {
        name,
        uniforms: { ...base?.uniforms, ...overrides.uniforms },
        // Resolved, so within range: the manifest refuses a variant that is not.
        params: { ...base?.params, ...Object.fromEntries(Object.keys(overrides.params).map((key) => [key, input.paramValues[key]])) },
        slicer: { ...base?.slicer, ...overrides.slicer },
        printer: overrides.printerId ?? base?.printer ?? null,
        filament: overrides.filamentId ?? base?.filament ?? null,
    };
    const resolved = resolveSceneConfiguration({
        manifest: { ...manifest, variants: [draft] },
        printerModels: input.printerModels,
        filamentProfiles: input.filamentProfiles,
        overrides: { ...NO_SCENE_OVERRIDES, variant: name },
    });
    const kept: string[] = [];
    for (const key of Object.keys(overrides.slicer) as Array<keyof VaseSlicerSettings>) {
        if (resolved.settings[key] !== input.settings[key]) {
            delete draft.slicer[key];
            kept.push(key);
        }
    }
    for (const key of Object.keys(overrides.uniforms)) {
        if (resolved.uniformValues[key] !== input.uniformValues[key]) {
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
