/**
 * What an emitter puts out: its spectrum's sampling table and the flux the
 * readout scales tallies by (OPTICS-PLAN.md section 4.6, "Power").
 */

import { greyBodySpectrum, tungstenSpectrum, whiteLedSpectrum, type EmissionSpectrum } from '../spectra/spectra';
import type { EmitterSpec, SpectrumSpec } from './types';

export interface EmissionSummary {
    /** Radiant flux inside the band, W, over every emitter. */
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

export function spectrumKey(spectrum: SpectrumSpec): string {
    return spectrum.kind === 'whiteLed' ? `whiteLed:${spectrum.cct}` : `${spectrum.kind}:${spectrum.temperatureK}`;
}

const spectrumCache = new Map<string, EmissionSpectrum>();

export function emissionSpectrum(spectrum: SpectrumSpec): EmissionSpectrum {
    const key = spectrumKey(spectrum);
    let table = spectrumCache.get(key);
    if (!table) {
        table = spectrum.kind === 'planck'
            ? greyBodySpectrum(spectrum.temperatureK)
            : spectrum.kind === 'tungsten' ? tungstenSpectrum(spectrum.temperatureK) : whiteLedSpectrum(spectrum.cct);
        spectrumCache.set(key, table);
    }
    return table;
}

/** In-band radiant flux of one emitter, W. */
export function emitterInBandW(emitter: EmitterSpec): number {
    const spectrum = emissionSpectrum(emitter.spectrum);
    const { power } = emitter;
    return power.kind === 'electrical'
        ? power.electricalW * power.radiatedFraction * spectrum.inBandFraction
        : power.kind === 'luminous'
            ? power.lumens / spectrum.inBandEfficacy
            : power.inBandW;
}

export function emissionSummary(emitters: EmitterSpec[]): EmissionSummary {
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
        const spectrum = emissionSpectrum(emitter.spectrum);
        const watts = emitterInBandW(emitter);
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
