/** Reading preset files (printers, filaments): what both parsers share. */

/** The JSON inside an `import.meta.glob` module, or the value itself. */
export function extractModuleData(moduleValue: unknown): unknown {
    if (!moduleValue || typeof moduleValue !== 'object') {
        return moduleValue;
    }

    const withDefault = moduleValue as { default?: unknown };
    return withDefault.default ?? moduleValue;
}

/** The number, or 0 for anything else: presets fall back to it. */
export function toFiniteNumber(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}
