/**
 * Spectral helpers: Planck emission, CIE 1931 colour matching, and the
 * sampling table the tracer draws wavelengths from.
 *
 * The colour matching functions use the multi-lobe Gaussian fit of Wyman,
 * Sloan and Shirley (JCGT 2013), which tracks the tabulated CIE 1931 2°
 * observer to about 1 % where it matters. The tracer reads
 * the same fit from its spectrum texture, so the CPU-side efficacy and the
 * GPU-side tallies agree. Tabulated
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

/** XYZ to linear sRGB (D65, IEC 61966-2-1). */
export const XYZ_TO_SRGB: number[][] = [
    [3.2406, -1.5372, -0.4986],
    [-0.9689, 1.8758, 0.0415],
    [0.0557, -0.204, 1.057],
];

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
    /** CIE XYZ per watt of in-band radiation (Y is the efficacy over 683). */
    xyzPerWatt: [number, number, number];
    /** Chromaticity of the emitted light. */
    chromaticity: { x: number; y: number };
}

/** Builds the sampling table and summaries from a spectral density over the band. */
function tabulate(density: (nm: number) => number, inBandFraction: number): EmissionSpectrum {
    const cdf = new Float32Array(BAND_BINS + 1);
    const running = new Float64Array(BAND_BINS + 1);
    let total = 0;
    let sumX = 0;
    let sumY = 0;
    let sumZ = 0;
    for (let bin = 0; bin < BAND_BINS; bin++) {
        const nm = BAND_MIN_NM + bin + 0.5;
        const value = density(nm);
        total += value;
        sumX += value * cieX(nm);
        sumY += value * cieY(nm);
        sumZ += value * cieZ(nm);
        running[bin + 1] = total;
    }
    for (let index = 0; index <= BAND_BINS; index++) {
        cdf[index] = running[index] / total;
    }
    cdf[BAND_BINS] = 1;
    return {
        cdf,
        inBandFraction,
        inBandEfficacy: LUMENS_PER_WATT_AT_PEAK * (sumY / total),
        xyzPerWatt: [sumX / total, sumY / total, sumZ / total],
        chromaticity: chromaticity(sumX, sumY, sumZ) ?? { x: 1 / 3, y: 1 / 3 },
    };
}

/**
 * A grey body at `temperatureK`: the spectrum's shape is Planck's, whatever
 * the emissivity, so the sampling table and efficacy follow from T alone.
 */
export function greyBodySpectrum(temperatureK: number): EmissionSpectrum {
    return thermalSpectrum(temperatureK, () => 1, 1);
}

/**
 * Hot tungsten at `temperatureK`: Planck's radiance times tungsten's spectral
 * emissivity, which falls with wavelength, so the light is a little bluer
 * than a grey body's at the same temperature and more of the radiated power
 * lands in the band. The in-band share is taken against the total emissivity,
 * since the electrical power model's radiated fraction counts every
 * wavelength.
 */
export function tungstenSpectrum(temperatureK: number): EmissionSpectrum {
    return thermalSpectrum(
        temperatureK,
        (nm) => tungstenEmissivity(nm, temperatureK),
        tungstenTotalEmissivity(temperatureK),
    );
}

/**
 * Tungsten's spectral emissivity: Larrabee's (1959) fit to his normal
 * emittance measurements, 0.4–0.926 µm and 1600–2800 K; the band's ends and
 * the temperatures around that range are mild extrapolations.
 */
export function tungstenEmissivity(nm: number, temperatureK: number): number {
    const um = nm * 1e-3;
    return 0.4655 + 0.01558 * um + 0.2675e-4 * temperatureK - 0.7305e-4 * um * temperatureK;
}

/** Tungsten's total emissivity against temperature (Forsythe & Worthing 1925), K → ε. */
const TUNGSTEN_TOTAL_EMISSIVITY: ReadonlyArray<readonly [number, number]> = [
    [1000, 0.114], [1200, 0.143], [1400, 0.175], [1600, 0.207], [1800, 0.236],
    [2000, 0.260], [2200, 0.281], [2400, 0.297], [2600, 0.312], [2800, 0.322],
    [3000, 0.331], [3200, 0.337], [3400, 0.341], [3600, 0.344],
];

/** Tungsten's total emissivity at `temperatureK`, interpolated linearly (clamped to 1000–3600 K). */
export function tungstenTotalEmissivity(temperatureK: number): number {
    const table = TUNGSTEN_TOTAL_EMISSIVITY;
    if (temperatureK <= table[0][0]) {
        return table[0][1];
    }
    for (let index = 1; index < table.length; index++) {
        const [t1, e1] = table[index];
        if (temperatureK <= t1) {
            const [t0, e0] = table[index - 1];
            return e0 + ((e1 - e0) * (temperatureK - t0)) / (t1 - t0);
        }
    }
    return table[table.length - 1][1];
}

/**
 * A thermal emitter: `emissivity(λ)` times Planck's radiance. The in-band
 * share is ∫band ε B dλ against the total radiance ε_total σT⁴/π.
 */
function thermalSpectrum(temperatureK: number, emissivity: (nm: number) => number, totalEmissivity: number): EmissionSpectrum {
    const density = (nm: number): number => emissivity(nm) * planckRadiance(nm, temperatureK);
    let inBand = 0;
    for (let bin = 0; bin < BAND_BINS; bin++) {
        inBand += density(BAND_MIN_NM + bin + 0.5);
    }
    // ∫ε B dλ over the band (1 nm bins) against ε_total σT⁴/π over all wavelengths.
    const totalRadiance = (totalEmissivity * STEFAN_BOLTZMANN * temperatureK ** 4) / Math.PI;
    return tabulate(density, (inBand * 1e-9) / totalRadiance);
}

/** Pump and phosphor bands of the parametric white LED. */
const LED_PUMP_NM = 450;
const LED_PUMP_SIGMA_NM = 10;
const LED_PHOSPHOR_SIGMA_NM = 55;

function gaussian(nm: number, mu: number, sigma: number): number {
    const t = (nm - mu) / sigma;
    return Math.exp(-0.5 * t * t);
}

/**
 * A phosphor-converted white LED, parametric: a 450 nm pump plus one broad
 * phosphor band. The phosphor's peak and the pump's share are solved so the
 * light lands on the Planckian locus at the requested CCT (about 613 nm at
 * 2200 K down to 557 nm at 6500 K). A stand-in until measured SPD tables
 * exist; all of its power is inside the band.
 */
export function whiteLedSpectrum(cct: number): EmissionSpectrum {
    const target = uv(greyBodySpectrum(cct).chromaticity);
    const pumpXyz = tristimulus((nm) => gaussian(nm, LED_PUMP_NM, LED_PUMP_SIGMA_NM));
    // The mixture's tristimulus values are linear in the pump's share, so
    // the inner search costs nothing; the chromaticity moves along a line
    // and its distance to the target is unimodal in both unknowns.
    const bestPump = (phosphorXyz: Vec3Tuple): { pump: number; distance: number } => {
        const distance = (pump: number): number => {
            const mixed = uv(chromaticity(
                pump * pumpXyz[0] + phosphorXyz[0],
                pump * pumpXyz[1] + phosphorXyz[1],
                pump * pumpXyz[2] + phosphorXyz[2],
            ) ?? { x: 0, y: 0 });
            return Math.hypot(mixed.u - target.u, mixed.v - target.v);
        };
        const pump = goldenMinimum(0, 16, distance);
        return { pump, distance: distance(pump) };
    };
    const phosphorXyzAt = (peak: number) => tristimulus((nm) => gaussian(nm, peak, LED_PHOSPHOR_SIGMA_NM));
    const phosphorNm = goldenMinimum(520, 660, (peak) => bestPump(phosphorXyzAt(peak)).distance);
    const { pump } = bestPump(phosphorXyzAt(phosphorNm));
    return tabulate((nm) => pump * gaussian(nm, LED_PUMP_NM, LED_PUMP_SIGMA_NM) + gaussian(nm, phosphorNm, LED_PHOSPHOR_SIGMA_NM), 1);
}

type Vec3Tuple = [number, number, number];

function tristimulus(density: (nm: number) => number): Vec3Tuple {
    const sums: Vec3Tuple = [0, 0, 0];
    for (let bin = 0; bin < BAND_BINS; bin++) {
        const nm = BAND_MIN_NM + bin + 0.5;
        const value = density(nm);
        sums[0] += value * cieX(nm);
        sums[1] += value * cieY(nm);
        sums[2] += value * cieZ(nm);
    }
    return sums;
}

/** Golden-section search for the minimum of a unimodal function on [lo, hi]. */
function goldenMinimum(lo: number, hi: number, f: (x: number) => number): number {
    const ratio = (Math.sqrt(5) - 1) / 2;
    let a = lo;
    let b = hi;
    let c = b - ratio * (b - a);
    let d = a + ratio * (b - a);
    let fc = f(c);
    let fd = f(d);
    for (let step = 0; step < 48; step++) {
        if (fc < fd) {
            b = d;
            d = c;
            fd = fc;
            c = b - ratio * (b - a);
            fc = f(c);
        } else {
            a = c;
            c = d;
            fc = fd;
            d = a + ratio * (b - a);
            fd = f(d);
        }
    }
    return (a + b) / 2;
}

/** CIE 1960 UCS coordinates, the space CCT and Duv are defined in. */
function uv({ x, y }: { x: number; y: number }): { u: number; v: number } {
    const d = -2 * x + 12 * y + 3;
    return { u: (4 * x) / d, v: (6 * y) / d };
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
