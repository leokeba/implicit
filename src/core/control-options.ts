import { packShapeSlots, SHAPE_SLOT_ARRAY } from './gl/shape-slots';
import type { SceneControlDefinition, SceneControlValueMap } from './shaders/types';

export interface SceneUniformSink {
    float(name: string, value: number): void;
    vec4Array(name: string, data: Float32Array): void;
}

/**
 * Binds every scene control on a program: scalars by uniform name, a shape
 * program's slots as one packed vec4 array. Every engine binds through this.
 */
export function bindSceneControls(definitions: SceneControlDefinition[], values: SceneControlValueMap, sink: SceneUniformSink): void {
    let slotCount = 0;
    for (const definition of definitions) {
        if (definition.slot !== undefined) {
            slotCount = Math.max(slotCount, definition.slot + 1);
            continue;
        }
        sink.float(definition.uniform, values[definition.key] ?? definition.defaultValue);
    }
    if (slotCount > 0) {
        sink.vec4Array(SHAPE_SLOT_ARRAY, packShapeSlots(slotCount, values));
    }
}

export interface NumericControlOption {
    value: number;
    label: string;
}

/**
 * Resolves the effective value for every scene control: defaults for missing
 * entries, option snapping for enumerated controls, min/max clamping for
 * sliders. Shared by the renderer and the slicer's field sampler so both
 * engines bind identical uniform values.
 */
export function buildSceneControlValueMap(definitions: SceneControlDefinition[], values: SceneControlValueMap): SceneControlValueMap {
    const next: SceneControlValueMap = {};

    for (const definition of definitions) {
        const rawValue = values[definition.key] ?? definition.defaultValue;
        if (definition.hasControl === false) {
            next[definition.key] = rawValue;
            continue;
        }

        if (definition.options && definition.options.length > 0) {
            next[definition.key] = snapToNearestOptionValue(rawValue, definition.options);
            continue;
        }

        next[definition.key] = Math.max(definition.min, Math.min(definition.max, rawValue));
    }

    return next;
}

export function parseNumericControlOptions(rawOptions: unknown): NumericControlOption[] {
    if (!Array.isArray(rawOptions)) {
        return [];
    }

    const options: NumericControlOption[] = [];
    const seenValues = new Set<number>();
    let nextImplicitValue = 0;

    const allocateImplicitValue = (): number => {
        while (seenValues.has(nextImplicitValue)) {
            nextImplicitValue += 1;
        }

        const assigned = nextImplicitValue;
        seenValues.add(assigned);
        nextImplicitValue += 1;
        return assigned;
    };

    for (const candidate of rawOptions) {
        if (typeof candidate === 'number' && Number.isFinite(candidate)) {
            if (!seenValues.has(candidate)) {
                seenValues.add(candidate);
                options.push({ value: candidate, label: String(candidate) });
            }
            continue;
        }

        if (typeof candidate === 'string') {
            const label = candidate.trim();
            if (!label) {
                continue;
            }

            options.push({ value: allocateImplicitValue(), label });
            continue;
        }

        if (!candidate || typeof candidate !== 'object') {
            continue;
        }

        const rawValue = readFiniteNumber((candidate as { value?: unknown }).value);
        const rawLabel = (candidate as { label?: unknown }).label;
        const label = typeof rawLabel === 'string' ? rawLabel.trim() : '';

        if (rawValue !== null) {
            if (seenValues.has(rawValue)) {
                continue;
            }

            seenValues.add(rawValue);
            options.push({ value: rawValue, label: label || String(rawValue) });
            continue;
        }

        if (!label) {
            continue;
        }

        options.push({ value: allocateImplicitValue(), label });
    }

    return options;
}

export function inferOptionStep(options: Array<Pick<NumericControlOption, 'value'>>): number {
    if (options.length <= 1) {
        return 1;
    }

    const sortedValues = options
        .map((option) => option.value)
        .sort((left, right) => left - right);

    let smallestPositiveDelta = Number.POSITIVE_INFINITY;
    for (let index = 1; index < sortedValues.length; index++) {
        const delta = sortedValues[index] - sortedValues[index - 1];
        if (delta > 0 && delta < smallestPositiveDelta) {
            smallestPositiveDelta = delta;
        }
    }

    return Number.isFinite(smallestPositiveDelta) ? smallestPositiveDelta : 1;
}

export function snapToNearestOptionValue(value: number, options: Array<Pick<NumericControlOption, 'value'>>): number {
    if (options.length === 0) {
        return value;
    }

    let nearestValue = options[0].value;
    let nearestDistance = Math.abs(nearestValue - value);

    for (let index = 1; index < options.length; index++) {
        const candidateValue = options[index].value;
        const candidateDistance = Math.abs(candidateValue - value);
        if (candidateDistance < nearestDistance) {
            nearestValue = candidateValue;
            nearestDistance = candidateDistance;
        }
    }

    return nearestValue;
}

function readFiniteNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}