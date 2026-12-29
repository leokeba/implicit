/**
 * Turns photon tallies into physical quantities (OPTICS-PLAN.md section
 * 4.8). Every photon leaves the source with weight 1 and represents
 * Φ / N watts spread over its four wavelengths, Φ being the source's
 * in-band flux and N the photons emitted so far, so a plane bin's
 * illuminance is 683 · (Φ / N) · Σȳ / A and a far-field bin's intensity is
 * 683 · (Φ / N) · Σȳ / ΔΩ, ȳ being the photon's weighted mean over them.
 */

import { chromaticity, correlatedColourTemperature, LUMENS_PER_WATT_AT_PEAK } from '../spectra/spectra';
import { CAMERA_SLOT, CROSSING_SLOT, EVENT_KINDS, type EventKindKey } from '../tracer/events';
import type { EmissionSummary } from '../world/emission';
import { MAX_SENSOR_BINS, type CameraSensorSpec, type FarFieldSensorSpec, type GlowSensorSpec, type HeatSensorSpec, type LightWorld, type PlaneMode, type PlaneSensorSpec } from '../world/types';
import type { TallyAccumulator } from './accumulator';
import type { AtlasSlot } from './atlas';

export interface EventShare {
    key: EventKindKey;
    label: string;
    photons: number;
    fraction: number;
    lumens: number;
}

export interface WorldReadout {
    photons: number;
    events: EventShare[];
    /** Launched photons not ended yet (slices only: their later events are still to come). */
    inFlight: number;
    /** True when every ended photon is accounted for by exactly one terminal event. */
    bookkeepingCloses: boolean;
    /** Slice crossings recorded, all slices together; not terminal, so outside the bookkeeping. */
    crossings: number;
    /** Points the camera saw (emission points and hits with a clear line to it); outside the bookkeeping too. */
    cameraEvents: number;
    /**
     * Luminous flux of every traced photon, whatever became of it, with its
     * standard error: the emitted flux, re-measured from the sampled
     * wavelengths (validation V5).
     */
    tracedLm: number;
    tracedLmSigma: number;
    /** One per sensor, in the world's order. */
    sensors: SensorReadout[];
}

export type SensorReadout = PlaneReadout | FarFieldReadout | CameraReadout | HeatReadout | GlowReadout;

/** A body's surface behind each bin of its sensor: for heat a wall's two faces counted as one, for glow the watched face. */
export interface SurfaceAreas {
    areaMm2: Float64Array;
    /** Relative standard error of each, from measuring them at random points. */
    relativeError: Float64Array;
}

/** What a body absorbs, on its surface and inside it, inside the traced band. */
export interface HeatReadout {
    kind: 'heat';
    id: string;
    body: string;
    /** Around the body's vertical axis (from local +X towards +Z) × up its height. */
    binsU: number;
    binsV: number;
    /** Absorbed power per area of surface, W/m²; row-major, up rows of around bins. 0 where a bin holds next to no surface. */
    wattsPerM2: Float64Array;
    /** Relative standard error of each bin (Infinity when empty). */
    relativeError: Float64Array;
    /** Absorbed power over the whole body, W, with its standard error. */
    watts: number;
    wattsSigma: number;
    areaM2: number;
    areaSigmaM2: number;
    meanWattsPerM2: number;
    maxWattsPerM2: number;
    /** The 99th percentile of the lit bins: the top of the map's colour scale. */
    scaleWattsPerM2: number;
}

/** How bright one face of a body looks: the light leaving it diffusely. */
export interface GlowReadout {
    kind: 'glow';
    id: string;
    body: string;
    side: 'outside' | 'inside';
    /** Around the body's vertical axis (from local +X towards +Z) × up its height. */
    binsU: number;
    binsV: number;
    /** Mean luminance over all directions, cd/m²; row-major, up rows of around bins. 0 where a bin holds next to no surface. */
    luminance: Float64Array;
    /**
     * Relative standard error of each bin (Infinity when empty). A photon that
     * comes back to the face adds to it again; the errors here and below take
     * those as separate photons, so where light bounces many times (a closed
     * shade reflecting well over half of it) they come out too small.
     */
    relativeError: Float64Array;
    /** Light leaving the whole face, with its standard error. */
    lumens: number;
    lumensSigma: number;
    areaM2: number;
    meanLuminance: number;
    meanLuminanceSigma: number;
    maxLuminance: number;
    /** The 99th percentile of the lit bins: the top of the map's colour scale. */
    scaleLuminance: number;
}

/** Bins with less surface than this share of the mean bin's show no density: a sliver of a wall's edge would top the map. */
const BODY_BIN_MIN_AREA = 0.1;

/** What a camera saw: each pixel's mean luminance and colour over its solid angle. */
export interface CameraReadout {
    kind: 'camera';
    id: string;
    width: number;
    height: number;
    /** Luminance per pixel, cd/m²; row-major, v rows of u pixels, row 0 at the bottom. */
    luminance: Float64Array;
    /** CIE XYZ per pixel in the same units (Y is the luminance), interleaved by 3. */
    xyz: Float64Array;
    /** Relative standard error of each pixel's luminance (Infinity when dark). */
    relativeError: Float64Array;
    /**
     * The part of `relativeError` that pixels seeing the same irradiance grid
     * cell share (the camera pass's reads of it); 0 elsewhere.
     */
    sharedError: Float64Array;
    maxLuminance: number;
    /** The 99th percentile of the lit pixels: a filament seen directly would set any exposure to its own brightness. */
    scaleLuminance: number;
}

/** What a flat map shows of a sensor: its bins' values and the top of the colour scale. */
export interface SensorMap {
    values: Float64Array;
    relativeError: Float64Array;
    binsU: number;
    binsV: number;
    scale: number;
    max: number;
}

/** A plane's illuminance, or a body's absorbed power or glow, as a map; null for the far field and cameras. */
export function sensorMap(readout: SensorReadout | null): SensorMap | null {
    if (readout?.kind === 'plane') {
        return { values: readout.lux, relativeError: readout.relativeError, binsU: readout.binsU, binsV: readout.binsV, scale: readout.scaleLux, max: readout.maxLux };
    }
    if (readout?.kind === 'heat') {
        return { values: readout.wattsPerM2, relativeError: readout.relativeError, binsU: readout.binsU, binsV: readout.binsV, scale: readout.scaleWattsPerM2, max: readout.maxWattsPerM2 };
    }
    if (readout?.kind === 'glow') {
        return { values: readout.luminance, relativeError: readout.relativeError, binsU: readout.binsU, binsV: readout.binsV, scale: readout.scaleLuminance, max: readout.maxLuminance };
    }
    return null;
}

interface SensorTotals {
    /** Luminous and in-band radiant flux reaching the sensor, with the standard error of the former. */
    lumens: number;
    lumensSigma: number;
    watts: number;
    chromaticity: { x: number; y: number } | null;
    cct: number | null;
}

export interface PlaneReadout extends SensorTotals {
    kind: 'plane';
    id: string;
    /** For slices the bins hold irradiance or fluence rate, both lm/m² (lx). */
    mode: PlaneMode;
    binsU: number;
    binsV: number;
    /** Illuminance per bin, lx; row-major, v rows of u bins. */
    lux: Float64Array;
    /** Relative standard error of each bin's illuminance (Infinity when empty). */
    relativeError: Float64Array;
    binAreaM2: number;
    maxLux: number;
    /**
     * The top of the map's colour scale: the maximum for a receiver; for a
     * slice the 99th percentile of its lit bins, since a slice through a
     * source holds a near-singular bin there that would leave the rest dark.
     */
    scaleLux: number;
    meanLux: number;
    /** Mean of the bins around the sensor centre, with its standard error. */
    centreLux: number;
    centreLuxSigma: number;
    /** Median relative error over the bins above 10 % of the maximum. */
    medianRelativeError: number | null;
}

export interface FarFieldReadout extends SensorTotals {
    kind: 'farField';
    id: string;
    gammaBins: number;
    cBins: number;
    gammaStepDeg: number;
    cStepDeg: number;
    /** Luminous intensity per bin, cd; row-major, γ rows of C bins. */
    candela: Float64Array;
    /** Relative standard error of each bin (Infinity when empty). */
    relativeError: Float64Array;
    maxCd: number;
    /** Intensity averaged over C, per γ row: the rotationally averaged distribution. */
    meanCandela: Float64Array;
    /** Per γ row: lumens and (683 Φ/N)² ΣY², for band sums with errors (farFieldBand). */
    rowLumens: Float64Array;
    rowLumensSquared: Float64Array;
    photons: number;
}

export function readWorld(accumulator: TallyAccumulator, world: LightWorld, emission: EmissionSummary, surfaceAreas: ReadonlyMap<string, SurfaceAreas>): WorldReadout {
    const { photons } = accumulator;
    const lumensPerY = photons > 0 ? (LUMENS_PER_WATT_AT_PEAK * emission.inBandW) / photons : 0;

    const events: EventShare[] = EVENT_KINDS.map((kind, slot) => {
        const count = accumulator.events[slot * 4];
        // The share is weighted: with portal sampling it is Σw / N, not count / N.
        const weight = accumulator.events[slot * 4 + 3];
        return {
            key: kind.key,
            label: kind.label,
            photons: count,
            fraction: photons > 0 ? weight / photons : 0,
            lumens: lumensPerY * accumulator.events[slot * 4 + 1],
        };
    });
    const accounted = events.reduce((total, share) => total + share.photons, 0);
    let sumY = 0;
    let sumY2 = 0;
    for (let slot = 0; slot < EVENT_KINDS.length; slot++) {
        sumY += accumulator.events[slot * 4 + 1];
        sumY2 += accumulator.events[slot * 4 + 2];
    }

    return {
        photons,
        events,
        inFlight: accumulator.inFlight,
        bookkeepingCloses: photons > 0 && accounted === photons - accumulator.inFlight,
        crossings: accumulator.events[CROSSING_SLOT * 4],
        cameraEvents: accumulator.events[CAMERA_SLOT * 4],
        tracedLm: lumensPerY * sumY,
        tracedLmSigma: lumensPerY * standardError(sumY, sumY2, photons),
        sensors: world.sensors.map((sensor, index) => {
            const slot = accumulator.layout.slots[index];
            if (sensor.kind === 'plane') {
                return readPlane(accumulator, slot, sensor, emission);
            }
            if (sensor.kind === 'heat') {
                return readHeat(accumulator, slot, sensor, emission, surfaceAreas.get(sensor.id) ?? null);
            }
            if (sensor.kind === 'glow') {
                return readGlow(accumulator, slot, sensor, emission, surfaceAreas.get(sensor.id) ?? null);
            }
            return sensor.kind === 'camera'
                ? readCamera(accumulator, slot, sensor, emission)
                : readFarField(accumulator, slot, sensor, emission);
        }),
    };
}

/** The slot's bins as (ΣwX, ΣwY, ΣwZ, Σw) and Σ(wY)² per bin (Σw² for a heat sensor), row-major (w = 1 without a portal). */
function sliceSlot(accumulator: TallyAccumulator, slot: AtlasSlot): { tally: Float64Array; squared: Float64Array } {
    const bins = slot.width * slot.height;
    const tally = new Float64Array(bins * 4);
    const squared = new Float64Array(bins);
    const atlasWidth = accumulator.layout.width;
    for (let row = 0; row < slot.height; row++) {
        const source = (slot.y + row) * atlasWidth + slot.x;
        tally.set(accumulator.tally.subarray(source * 4, (source + slot.width) * 4), row * slot.width * 4);
        squared.set(accumulator.tallySquared.subarray(source, source + slot.width), row * slot.width);
    }
    return { tally, squared };
}

function sensorTotals(tally: Float64Array, squared: Float64Array, photons: number, emission: EmissionSummary): SensorTotals & { sumY: number } {
    let sumX = 0;
    let sumY = 0;
    let sumZ = 0;
    let sumW = 0;
    let sumY2 = 0;
    for (let bin = 0; bin < squared.length; bin++) {
        sumX += tally[bin * 4];
        sumY += tally[bin * 4 + 1];
        sumZ += tally[bin * 4 + 2];
        sumW += tally[bin * 4 + 3];
        sumY2 += squared[bin];
    }
    const wattsPerPhoton = photons > 0 ? emission.inBandW / photons : 0;
    const xy = chromaticity(sumX, sumY, sumZ);
    return {
        sumY,
        lumens: LUMENS_PER_WATT_AT_PEAK * wattsPerPhoton * sumY,
        lumensSigma: LUMENS_PER_WATT_AT_PEAK * wattsPerPhoton * standardError(sumY, sumY2, photons),
        watts: wattsPerPhoton * sumW,
        chromaticity: xy,
        cct: xy ? correlatedColourTemperature(xy.x, xy.y) : null,
    };
}

function readPlane(accumulator: TallyAccumulator, slot: AtlasSlot, sensor: PlaneSensorSpec, emission: EmissionSummary): PlaneReadout {
    const { photons } = accumulator;
    const { tally, squared } = sliceSlot(accumulator, slot);
    const binsU = slot.width;
    const binsV = slot.height;
    const bins = binsU * binsV;
    const binAreaM2 = (sensor.sizeMm[0] / binsU) * (sensor.sizeMm[1] / binsV) * 1e-6;
    const wattsPerPhoton = photons > 0 ? emission.inBandW / photons : 0;
    const luxPerY = (LUMENS_PER_WATT_AT_PEAK * wattsPerPhoton) / binAreaM2;

    const lux = new Float64Array(bins);
    const relativeError = new Float64Array(bins);
    let maxLux = 0;
    for (let bin = 0; bin < bins; bin++) {
        const y = tally[bin * 4 + 1];
        lux[bin] = y * luxPerY;
        relativeError[bin] = y > 0 ? standardError(y, squared[bin], photons) / y : Infinity;
        maxLux = Math.max(maxLux, lux[bin]);
    }

    const centreBins = centreBinIndices(binsU, binsV);
    let centreY = 0;
    let centreVariance = 0;
    for (const bin of centreBins) {
        const y = tally[bin * 4 + 1];
        centreY += y;
        const sigma = standardError(y, squared[bin], photons);
        centreVariance += sigma * sigma;
    }

    const brightErrors: number[] = [];
    for (let bin = 0; bin < bins; bin++) {
        if (lux[bin] >= maxLux * 0.1 && Number.isFinite(relativeError[bin])) {
            brightErrors.push(relativeError[bin]);
        }
    }
    brightErrors.sort((a, b) => a - b);

    const { sumY, ...totals } = sensorTotals(tally, squared, photons, emission);
    return {
        kind: 'plane',
        id: sensor.id,
        mode: sensor.mode,
        binsU,
        binsV,
        lux,
        relativeError,
        binAreaM2,
        maxLux,
        scaleLux: sensor.mode === 'absorb' ? maxLux : litPercentile(lux, 0.99, maxLux),
        meanLux: bins > 0 ? (sumY * luxPerY) / bins : 0,
        centreLux: (centreY * luxPerY) / centreBins.length,
        centreLuxSigma: (Math.sqrt(centreVariance) * luxPerY) / centreBins.length,
        medianRelativeError: brightErrors.length > 0 ? brightErrors[Math.floor(brightErrors.length / 2)] : null,
        ...totals,
    };
}

/**
 * A body sensor's bins per m² of surface: `channel` of the tally (1: Y, 3:
 * weight) times `perUnit`. `photons` for the errors: Infinity where a photon
 * can add to the sensor more than once, which makes a sum's error √ΣY².
 */
function readBodySurface(accumulator: TallyAccumulator, slot: AtlasSlot, channel: 1 | 3, perUnit: number, photons: number, areas: SurfaceAreas | null) {
    const { tally, squared } = sliceSlot(accumulator, slot);
    const density = new Float64Array(squared.length);
    const relativeError = new Float64Array(squared.length).fill(Infinity);
    const areaMm2 = areas ? areas.areaMm2.reduce((total, area) => total + area, 0) : 0;
    const least = (BODY_BIN_MIN_AREA * areaMm2) / squared.length;
    let sum = 0;
    let sumSquared = 0;
    let most = 0;
    for (let bin = 0; bin < squared.length; bin++) {
        const value = tally[bin * 4 + channel];
        sum += value;
        sumSquared += squared[bin];
        if (areas && value > 0 && areas.areaMm2[bin] > least) {
            density[bin] = (value * perUnit) / (areas.areaMm2[bin] * 1e-6);
            relativeError[bin] = Math.hypot(standardError(value, squared[bin], photons) / value, areas.relativeError[bin]);
            most = Math.max(most, density[bin]);
        }
    }
    const areaM2 = areaMm2 * 1e-6;
    return {
        density,
        relativeError,
        max: most,
        scale: litPercentile(density, 0.99, most),
        mean: areaM2 > 0 ? (sum * perUnit) / areaM2 : 0,
        total: sum * perUnit,
        totalSigma: standardError(sum, sumSquared, photons) * perUnit,
        areaM2,
        areaSigmaM2: areas ? Math.hypot(...areas.areaMm2.map((area, bin) => area * areas.relativeError[bin])) * 1e-6 : 0,
    };
}

function readHeat(accumulator: TallyAccumulator, slot: AtlasSlot, sensor: HeatSensorSpec, emission: EmissionSummary, areas: SurfaceAreas | null): HeatReadout {
    const wattsPerPhoton = accumulator.photons > 0 ? emission.inBandW / accumulator.photons : 0;
    const surface = readBodySurface(accumulator, slot, 3, wattsPerPhoton, accumulator.photons, areas);
    return {
        kind: 'heat',
        id: sensor.id,
        body: sensor.body,
        binsU: slot.width,
        binsV: slot.height,
        wattsPerM2: surface.density,
        relativeError: surface.relativeError,
        watts: surface.total,
        wattsSigma: surface.totalSigma,
        areaM2: surface.areaM2,
        areaSigmaM2: surface.areaSigmaM2,
        meanWattsPerM2: surface.mean,
        maxWattsPerM2: surface.max,
        scaleWattsPerM2: surface.scale,
    };
}

function readGlow(accumulator: TallyAccumulator, slot: AtlasSlot, sensor: GlowSensorSpec, emission: EmissionSummary, areas: SurfaceAreas | null): GlowReadout {
    const lumensPerY = accumulator.photons > 0 ? (LUMENS_PER_WATT_AT_PEAK * emission.inBandW) / accumulator.photons : 0;
    // A face sending out M lm/m² has the mean luminance M / π.
    const surface = readBodySurface(accumulator, slot, 1, lumensPerY / Math.PI, Infinity, areas);
    return {
        kind: 'glow',
        id: sensor.id,
        body: sensor.body,
        side: sensor.side,
        binsU: slot.width,
        binsV: slot.height,
        luminance: surface.density,
        relativeError: surface.relativeError,
        lumens: surface.total * Math.PI,
        lumensSigma: surface.totalSigma * Math.PI,
        areaM2: surface.areaM2,
        meanLuminance: surface.mean,
        meanLuminanceSigma: surface.areaM2 > 0 ? surface.mean * Math.hypot(surface.total > 0 ? surface.totalSigma / surface.total : 0, surface.areaSigmaM2 / surface.areaM2) : 0,
        maxLuminance: surface.max,
        scaleLuminance: surface.scale,
    };
}

function readFarField(accumulator: TallyAccumulator, slot: AtlasSlot, sensor: FarFieldSensorSpec, emission: EmissionSummary): FarFieldReadout {
    const { photons } = accumulator;
    const { tally, squared } = sliceSlot(accumulator, slot);
    const { gammaBins, cBins } = sensor;
    const gammaStep = Math.PI / gammaBins;
    const cStep = (2 * Math.PI) / cBins;
    const lumensPerY = photons > 0 ? (LUMENS_PER_WATT_AT_PEAK * emission.inBandW) / photons : 0;

    const candela = new Float64Array(gammaBins * cBins);
    const relativeError = new Float64Array(gammaBins * cBins);
    const meanCandela = new Float64Array(gammaBins);
    const rowLumens = new Float64Array(gammaBins);
    const rowLumensSquared = new Float64Array(gammaBins);
    let maxCd = 0;
    for (let row = 0; row < gammaBins; row++) {
        const binSolidAngle = cStep * (Math.cos(row * gammaStep) - Math.cos((row + 1) * gammaStep));
        let rowY = 0;
        let rowY2 = 0;
        for (let column = 0; column < cBins; column++) {
            const bin = row * cBins + column;
            const y = tally[bin * 4 + 1];
            candela[bin] = (lumensPerY * y) / binSolidAngle;
            relativeError[bin] = y > 0 ? standardError(y, squared[bin], photons) / y : Infinity;
            maxCd = Math.max(maxCd, candela[bin]);
            rowY += y;
            rowY2 += squared[bin];
        }
        rowLumens[row] = lumensPerY * rowY;
        rowLumensSquared[row] = lumensPerY * lumensPerY * rowY2;
        meanCandela[row] = rowLumens[row] / (binSolidAngle * cBins);
    }

    const { sumY: _sumY, ...totals } = sensorTotals(tally, squared, photons, emission);
    return {
        kind: 'farField',
        id: sensor.id,
        gammaBins,
        cBins,
        gammaStepDeg: 180 / gammaBins,
        cStepDeg: 360 / cBins,
        candela,
        relativeError,
        maxCd,
        meanCandela,
        rowLumens,
        rowLumensSquared,
        photons,
        ...totals,
    };
}

function readCamera(accumulator: TallyAccumulator, slot: AtlasSlot, sensor: CameraSensorSpec, emission: EmissionSummary): CameraReadout {
    // A camera that moved mid-run counts from its move (TallyAccumulator.takeCamera).
    const photons = accumulator.cameraPhotons;
    const { tally, squared } = sliceSlot(accumulator, slot);
    const pixels = slot.width * slot.height;
    // The trace weights each event by 1 / (d² Ω) with d in mm: 1e6 turns that into per m².
    const nitsPerY = photons > 0 ? (LUMENS_PER_WATT_AT_PEAK * emission.inBandW * 1e6) / photons : 0;
    const luminance = new Float64Array(pixels);
    const xyz = new Float64Array(pixels * 3);
    const relativeError = new Float64Array(pixels);
    const sharedError = new Float64Array(pixels);
    let maxLuminance = 0;
    // The camera pass's samples (what is seen through mirrors, dielectrics
    // and thin sheets), each per watt of in-band flux per mm² sr: their mean,
    // added to what the photons brought. What they read from the irradiance
    // grid carries the grid's noise, which every sample of a pixel, and the
    // pixels seeing the same cell, share: its σ is the mean of the samples'
    // grid variances, not divided down by their count.
    const pass = accumulator.camera;
    const nitsPerSampleY = LUMENS_PER_WATT_AT_PEAK * emission.inBandW * 1e6;
    for (let pixel = 0; pixel < pixels; pixel++) {
        const y = tally[pixel * 4 + 1];
        let sigma = standardError(y, squared[pixel], photons) * nitsPerY;
        luminance[pixel] = y * nitsPerY;
        xyz[pixel * 3] = tally[pixel * 4] * nitsPerY;
        xyz[pixel * 3 + 2] = tally[pixel * 4 + 2] * nitsPerY;
        const samples = pass ? pass.tally[pixel * 4 + 3] : 0;
        let shared = 0;
        if (pass && samples > 0) {
            const scale = nitsPerSampleY / samples;
            luminance[pixel] += pass.tally[pixel * 4 + 1] * scale;
            xyz[pixel * 3] += pass.tally[pixel * 4] * scale;
            xyz[pixel * 3 + 2] += pass.tally[pixel * 4 + 2] * scale;
            sigma = Math.hypot(sigma, standardError(pass.tally[pixel * 4 + 1], pass.squared[pixel], samples) * scale);
            shared = Math.sqrt(Math.max(0, pass.gridVariance[pixel]) / samples) * nitsPerSampleY;
        }
        xyz[pixel * 3 + 1] = luminance[pixel];
        relativeError[pixel] = luminance[pixel] > 0 ? Math.hypot(sigma, shared) / luminance[pixel] : Infinity;
        sharedError[pixel] = luminance[pixel] > 0 ? shared / luminance[pixel] : 0;
        maxLuminance = Math.max(maxLuminance, luminance[pixel]);
    }
    return {
        kind: 'camera',
        id: sensor.id,
        width: slot.width,
        height: slot.height,
        luminance,
        xyz,
        relativeError,
        sharedError,
        maxLuminance,
        scaleLuminance: litPercentile(luminance, 0.99, maxLuminance),
    };
}

/** The picture at 1 / `scale` of its resolution: each pixel the mean of `scale` × `scale`, as a camera that coarse would have measured it. */
export function binCamera(readout: CameraReadout, scale: number): CameraReadout {
    if (scale === 1) {
        return readout;
    }
    const [width, height] = [readout.width / scale, readout.height / scale];
    const luminance = new Float64Array(width * height);
    const xyz = new Float64Array(width * height * 3);
    const relativeError = new Float64Array(width * height);
    const sharedError = new Float64Array(width * height);
    let maxLuminance = 0;
    for (let pixel = 0; pixel < luminance.length; pixel++) {
        const [u, v] = [pixel % width, Math.floor(pixel / width)];
        const block = cameraBlock(readout, u * scale, v * scale, scale);
        luminance[pixel] = block.luminance;
        relativeError[pixel] = block.luminance > 0 ? block.luminanceSigma / block.luminance : Infinity;
        let shared = 0;
        for (let row = v * scale; row < (v + 1) * scale; row++) {
            for (let column = u * scale; column < (u + 1) * scale; column++) {
                const from = row * readout.width + column;
                shared += readout.sharedError[from] * readout.luminance[from];
                for (let channel = 0; channel < 3; channel++) {
                    xyz[pixel * 3 + channel] += readout.xyz[from * 3 + channel] / (scale * scale);
                }
            }
        }
        sharedError[pixel] = block.luminance > 0 ? shared / (scale * scale) / block.luminance : 0;
        maxLuminance = Math.max(maxLuminance, block.luminance);
    }
    return { ...readout, width, height, luminance, xyz, relativeError, sharedError, maxLuminance, scaleLuminance: litPercentile(luminance, 0.99, maxLuminance) };
}

/** Mean luminance over a block of pixels, with its standard error. */
export interface CameraBlock {
    luminance: number;
    luminanceSigma: number;
}

/** The mean over the `size` × `size` pixels whose lower left is (u, v). */
export function cameraBlock(readout: CameraReadout, u: number, v: number, size: number): CameraBlock {
    let sum = 0;
    let variance = 0;
    // The irradiance grid's share of the error adds up pixel by pixel, as
    // if the block saw one cell: averaging does not reduce it.
    let shared = 0;
    let count = 0;
    for (let row = v; row < v + size; row++) {
        for (let column = u; column < u + size; column++) {
            if (row < 0 || column < 0 || row >= readout.height || column >= readout.width) {
                throw new Error(`Pixel (${column}, ${row}) lies outside camera '${readout.id}' (${readout.width} × ${readout.height}).`);
            }
            const pixel = row * readout.width + column;
            const value = readout.luminance[pixel];
            sum += value;
            const error = Number.isFinite(readout.relativeError[pixel]) ? value * readout.relativeError[pixel] : 0;
            const common = value * readout.sharedError[pixel];
            variance += Math.max(0, error * error - common * common);
            shared += common;
            count += 1;
        }
    }
    return { luminance: sum / count, luminanceSigma: Math.hypot(Math.sqrt(variance), shared) / count };
}

/** Mean intensity over a band of γ rows, all C, with its standard error. */
export interface FarFieldBand {
    /** The band actually measured: the whole rows inside the requested one. */
    gamma0Deg: number;
    gamma1Deg: number;
    lumens: number;
    lumensSigma: number;
    candela: number;
    candelaSigma: number;
}

/** Sums the γ rows lying wholly inside [gamma0Deg, gamma1Deg]. */
export function farFieldBand(readout: FarFieldReadout, gamma0Deg: number, gamma1Deg: number): FarFieldBand {
    const first = Math.max(0, Math.ceil(gamma0Deg / readout.gammaStepDeg - 1e-9));
    const last = Math.min(readout.gammaBins, Math.floor(gamma1Deg / readout.gammaStepDeg + 1e-9));
    if (last <= first) {
        throw new Error(`The band ${gamma0Deg}°–${gamma1Deg}° holds no whole ${readout.gammaStepDeg}° row of '${readout.id}'.`);
    }
    let lumens = 0;
    let lumensSquared = 0;
    for (let row = first; row < last; row++) {
        lumens += readout.rowLumens[row];
        lumensSquared += readout.rowLumensSquared[row];
    }
    const g0 = (first * readout.gammaStepDeg * Math.PI) / 180;
    const g1 = (last * readout.gammaStepDeg * Math.PI) / 180;
    const solidAngle = 2 * Math.PI * (Math.cos(g0) - Math.cos(g1));
    const lumensSigma = readout.photons > 0 ? Math.sqrt(Math.max(0, lumensSquared - (lumens * lumens) / readout.photons)) : 0;
    return {
        gamma0Deg: first * readout.gammaStepDeg,
        gamma1Deg: last * readout.gammaStepDeg,
        lumens,
        lumensSigma,
        candela: lumens / solidAngle,
        candelaSigma: lumensSigma / solidAngle,
    };
}

/**
 * Standard error of a sum of per-photon contributions estimated over N
 * photons, each contributing ȳ or 0: sqrt(ΣY² − (ΣY)²/N).
 */
function standardError(sumY: number, sumY2: number, photons: number): number {
    if (photons <= 0) {
        return 0;
    }
    return Math.sqrt(Math.max(0, sumY2 - (sumY * sumY) / photons));
}

/** Percentiles of more values than any study's sensor has (a full-resolution picture) come from a sample of them: sorting takes too long. */
const PERCENTILE_VALUES = MAX_SENSOR_BINS * MAX_SENSOR_BINS;

/** The `share` percentile of the bins above zero; `fallback` when none is. */
export function litPercentile(values: Float64Array, share: number, fallback: number): number {
    // An odd stride, so the sample is not a few columns of the picture.
    const stride = values.length > PERCENTILE_VALUES ? Math.ceil(values.length / 50_000) | 1 : 1;
    const lit = values.filter((value, index) => value > 0 && index % stride === 0).sort();
    return lit.length > 0 ? lit[Math.min(lit.length - 1, Math.floor(share * lit.length))] : fallback;
}

function centreIndices(count: number): number[] {
    return count % 2 === 0 ? [count / 2 - 1, count / 2] : [(count - 1) / 2];
}

/** The 2 × 2 (even) or 1 × 1 (odd) bins straddling the centre. */
function centreBinIndices(binsU: number, binsV: number): number[] {
    const bins: number[] = [];
    for (const u of centreIndices(binsU)) {
        for (const v of centreIndices(binsV)) {
            bins.push(v * binsU + u);
        }
    }
    return bins;
}

/**
 * The average over the readout's centre bins of an illuminance that depends
 * on the distance r (mm) from the plane's centre, each bin sampled 4 × 4 for
 * the curvature of E(r): the analytic counterpart of `centreLux`.
 */
export function planeCentreAverage(sensor: PlaneSensorSpec, illuminance: (rMm: number) => number): number {
    const [binsU, binsV] = sensor.bins;
    const binU = sensor.sizeMm[0] / binsU;
    const binV = sensor.sizeMm[1] / binsV;
    let total = 0;
    let count = 0;
    for (const u of centreIndices(binsU)) {
        for (const v of centreIndices(binsV)) {
            for (let su = 0; su < 4; su++) {
                for (let sv = 0; sv < 4; sv++) {
                    const x = (u + (su + 0.5) / 4) * binU - sensor.sizeMm[0] / 2;
                    const y = (v + (sv + 0.5) / 4) * binV - sensor.sizeMm[1] / 2;
                    total += illuminance(Math.hypot(x, y));
                    count += 1;
                }
            }
        }
    }
    return total / count;
}
