/** A luminance, for labels. */
export function formatNits(value: number): string {
    if (!Number.isFinite(value)) {
        return '–';
    }
    return value >= 1000 ? `${(value / 1000).toPrecision(3)} kcd/m²` : `${value.toPrecision(3)} cd/m²`;
}
