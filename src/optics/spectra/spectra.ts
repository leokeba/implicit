/**
 * Spectral helpers: Planck emission, CIE 1931 colour matching, and the
 * sampling table the tracer draws wavelengths from.
 *
 * The colour matching functions use the multi-lobe Gaussian fit of Wyman,
 * Sloan and Shirley (JCGT 2013), which tracks the tabulated CIE 1931 2°
 * observer to about 1 % where it matters. The same fit is in the splat
 * shader, so the CPU-side efficacy and the GPU-side tallies agree. Tabulated
 * CIE data replaces both once `spectra/*.json` exists.
 */

/** The in-band spectral range every radiometric quantity refers to. */
export const BAND_MIN_NM = 360;
export const BAND_MAX_NM = 830;
/** One sampling bin per nanometre. */
export const BAND_BINS = BAND_MAX_NM - BAND_MIN_NM;

/** Maximum luminous efficacy, lm/W. */
export const LUMENS_PER_WATT_AT_PEAK = 683;

const PLANCK_C2 = 1.438776877e-2; // hc/k, m·K
const STEFAN_BOLTZMANN = 5.670374419e-8; // W/(m²·K⁴)
const PLANCK_C1L = 1.191042972e-16; // 2hc², W·m²/sr

function lobe(x: number, mu: number, invLow: number, invHigh: number): number {
    const t = (x - mu) * (x < mu ? invLow : invHigh);
    return Math.exp(-0.5 * t * t);
}

export function cieX(nm: number): number {
    return 0.362 * lobe(nm, 442.0, 0.0624, 0.0374)
        + 1.056 * lobe(nm, 599.8, 0.0264, 0.0323)
        - 0.065 * lobe(nm, 501.1, 0.0490, 0.0382);
}

/** Also the photopic luminosity function V(λ). */
export function cieY(nm: number): number {
    return 0.821 * lobe(nm, 568.8, 0.0213, 0.0247)
        + 0.286 * lobe(nm, 530.9, 0.0613, 0.0322);
}

export function cieZ(nm: number): number {
    return 1.217 * lobe(nm, 437.0, 0.0845, 0.0278)
        + 0.681 * lobe(nm, 459.0, 0.0385, 0.0725);
}

/** Spectral radiance of a blackbody, W/(m²·sr·m). */
export function planckRadiance(nm: number, temperatureK: number): number {
    const lambda = nm * 1e-9;
    return PLANCK_C1L / (lambda ** 5 * Math.expm1(PLANCK_C2 / (lambda * temperatureK)));
}

export interface EmissionSpectrum {
    /** Cumulative distribution over 1 nm bins: BAND_BINS + 1 entries, 0 to 1. */
    cdf: Float32Array;
    /** Share of the total emitted power that falls inside the band. */
    inBandFraction: number;
    /** Luminous efficacy of the in-band radiation, lm per in-band W. */
    inBandEfficacy: number;
}

/**
 * A grey body at `temperatureK`: the spectrum's shape is Planck's, whatever
 * the emissivity, so the sampling table and efficacy follow from T alone.
 */
export function greyBodySpectrum(temperatureK: number): EmissionSpectrum {
    const cdf = new Float32Array(BAND_BINS + 1);
    let inBand = 0;
    let luminous = 0;
    const running = new Float64Array(BAND_BINS + 1);
    for (let bin = 0; bin < BAND_BINS; bin++) {
        const nm = BAND_MIN_NM + bin + 0.5;
        const radiance = planckRadiance(nm, temperatureK);
        inBand += radiance;
        luminous += radiance * cieY(nm);
        running[bin + 1] = inBand;
    }
    for (let index = 0; index <= BAND_BINS; index++) {
        cdf[index] = running[index] / inBand;
    }
    cdf[BAND_BINS] = 1;

    // ∫B dλ over the band (1 nm bins) against σT⁴/π over all wavelengths.
    const totalRadiance = (STEFAN_BOLTZMANN * temperatureK ** 4) / Math.PI;
    return {
        cdf,
        inBandFraction: (inBand * 1e-9) / totalRadiance,
        inBandEfficacy: LUMENS_PER_WATT_AT_PEAK * (luminous / inBand),
    };
}

/** CIE 1931 xy chromaticity from tristimulus sums. */
export function chromaticity(x: number, y: number, z: number): { x: number; y: number } | null {
    const sum = x + y + z;
    if (!(sum > 0)) {
        return null;
    }
    return { x: x / sum, y: y / sum };
}

/**
 * Correlated colour temperature from xy (McCamy's approximation), good to a
 * few kelvin between about 2000 K and 12 500 K near the Planckian locus.
 */
export function correlatedColourTemperature(x: number, y: number): number {
    const n = (x - 0.3320) / (0.1858 - y);
    return 449 * n ** 3 + 3525 * n ** 2 + 6823.3 * n + 5520.33;
}
