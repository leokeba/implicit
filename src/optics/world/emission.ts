/**
 * What an emitter puts out: its spectrum's sampling table and the flux the
 * readout scales tallies by (OPTICS-PLAN.md section 4.6, "Power").
 */

import { greyBodySpectrum, measuredSpectrum, tungstenSpectrum, whiteLedSpectrum, type EmissionSpectrum, type SpectralBand } from '../spectra/spectra';
import type { EmitterSpec, SpectrumSpec } from './types';

export interface EmissionSummary {
    /** Radiant flux inside the traced band, W, over every emitter. */
    inBandW: number;
    /** Luminous flux, lm, over every emitter. */
    luminousLm: number;
    /** Share of the radiated power inside the band (1 for LEDs), over every emitter. */
    inBandFraction: number;
    /** Chromaticity of the emitted light, all emitters mixed. */
    chromaticity: { x: number; y: number };
    /** CIE XYZ per watt of in-band flux, all emitters mixed. */
    xyzPerWatt: [number, number, number];
    /** Per emitter, in the world's order: its in-band flux, W (what a photon's emitter is chosen by). */
    emitterInBandW: number[];
    /** Per emitter, in the world's order: its luminous flux, lm. */
    emitterLm: number[];
}

export function spectrumKey(spectrum: SpectrumSpec, band: SpectralBand): string {
    return `${band}:${JSON.stringify(spectrum)}`;
}

const spectrumCache = new Map<string, EmissionSpectrum>();

function tabulateSpectrum(spectrum: SpectrumSpec, band: SpectralBand): EmissionSpectrum {
    switch (spectrum.kind) {
        case 'planck':
            return greyBodySpectrum(spectrum.temperatureK, band);
        case 'tungsten':
            return tungstenSpectrum(spectrum.temperatureK, band);
        case 'whiteLed':
            return whiteLedSpectrum(spectrum.cct, band);
        case 'measured':
            return measuredSpectrum(spectrum.points, band);
    }
}

export function emissionSpectrum(spectrum: SpectrumSpec, band: SpectralBand): EmissionSpectrum {
    const key = spectrumKey(spectrum, band);
    let table = spectrumCache.get(key);
    if (!table) {
        table = tabulateSpectrum(spectrum, band);
        spectrumCache.set(key, table);
    }
    return table;
}

/** Radiant flux of one emitter inside the band, W. */
export function emitterInBandW(emitter: EmitterSpec, band: SpectralBand): number {
    const spectrum = emissionSpectrum(emitter.spectrum, band);
    const { power } = emitter;
    return power.kind === 'electrical'
        ? power.electricalW * power.radiatedFraction * spectrum.inBandFraction
        : power.kind === 'luminous'
            ? power.lumens / spectrum.inBandEfficacy
            : power.inBandW * (spectrum.inBandFraction / emissionSpectrum(emitter.spectrum, 'visible').inBandFraction);
}

export function emissionSummary(emitters: EmitterSpec[], band: SpectralBand): EmissionSummary {
    let inBandW = 0;
    let radiatedW = 0;
    let luminousLm = 0;
    // Chromaticities mix through tristimulus values, weighted by luminous flux (Y).
    let sumX = 0;
    let sumY = 0;
    let sumZ = 0;
    const xyz: [number, number, number] = [0, 0, 0];
    const emitterLm: number[] = [];
    const perEmitter = emitters.map((emitter) => {
        const spectrum = emissionSpectrum(emitter.spectrum, band);
        const watts = emitterInBandW(emitter, band);
        const lumens = watts * spectrum.inBandEfficacy;
        const { x, y } = spectrum.chromaticity;
        inBandW += watts;
        radiatedW += spectrum.inBandFraction > 0 ? watts / spectrum.inBandFraction : 0;
        luminousLm += lumens;
        emitterLm.push(lumens);
        spectrum.xyzPerWatt.forEach((value, channel) => { xyz[channel] += watts * value; });
        if (y > 0) {
            sumX += (x / y) * lumens;
            sumY += lumens;
            sumZ += ((1 - x - y) / y) * lumens;
        }
        return watts;
    });
    const total = sumX + sumY + sumZ;
    return {
        inBandW,
        luminousLm,
        inBandFraction: radiatedW > 0 ? inBandW / radiatedW : 1,
        chromaticity: total > 0 ? { x: sumX / total, y: sumY / total } : { x: 1 / 3, y: 1 / 3 },
        xyzPerWatt: inBandW > 0 ? (xyz.map((value) => value / inBandW) as [number, number, number]) : [0, 0, 0],
        emitterInBandW: perEmitter,
        emitterLm,
    };
}
