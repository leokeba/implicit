/** Scalar study parameters: the same shape as scene controls, kept local to optics. */

export interface StudyParamSpec {
    key: string;
    label: string;
    section: string;
    defaultValue: number;
    min: number;
    max: number;
    step: number;
    /** When set, the value is an index into these labels. */
    options?: string[];
    unit?: string;
    description?: string;
}

export type StudyParamValues = Record<string, number>;

export function clampStudyParam(spec: StudyParamSpec, value: number): number {
    if (!Number.isFinite(value)) {
        return spec.defaultValue;
    }
    if (spec.options) {
        return Math.min(spec.options.length - 1, Math.max(0, Math.round(value)));
    }
    return Math.min(spec.max, Math.max(spec.min, value));
}

/** Defaults overlaid with sparse overrides, each clamped to its spec. */
export function resolveStudyParams(specs: StudyParamSpec[], overrides: StudyParamValues): StudyParamValues {
    const values: StudyParamValues = {};
    for (const spec of specs) {
        const override = overrides[spec.key];
        values[spec.key] = override === undefined ? spec.defaultValue : clampStudyParam(spec, override);
    }
    return values;
}
