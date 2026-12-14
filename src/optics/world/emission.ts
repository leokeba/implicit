/**
 * What an emitter puts out: its spectrum's sampling table and the flux the
 * readout scales tallies by (OPTICS-PLAN.md section 4.6, "Power").
 */

import { greyBodySpectrum, whiteLedSpectrum, type EmissionSpectrum } from '../spectra/spectra';
import type { EmitterSpec, SpectrumSpec } from './types';

export interface EmissionSummary {
    /** Radiant flux inside the band, W. */
    inBandW: number;
    /** Luminous flux, lm. */
    luminousLm: number;
    /** Share of the radiated power inside the band (1 for LEDs). */
    inBandFraction: number;
    /** Chromaticity of the emitted light. */
    chromaticity: { x: number; y: number };
}

export function spectrumKey(spectrum: SpectrumSpec): string {
    return spectrum.kind === 'planck' ? `planck:${spectrum.temperatureK}` : `whiteLed:${spectrum.cct}`;
}

const spectrumCache = new Map<string, EmissionSpectrum>();

export function emissionSpectrum(spectrum: SpectrumSpec): EmissionSpectrum {
    const key = spectrumKey(spectrum);
    let table = spectrumCache.get(key);
    if (!table) {
        table = spectrum.kind === 'planck' ? greyBodySpectrum(spectrum.temperatureK) : whiteLedSpectrum(spectrum.cct);
        spectrumCache.set(key, table);
    }
    return table;
}

export function emissionSummary(emitter: EmitterSpec): EmissionSummary {
    const spectrum = emissionSpectrum(emitter.spectrum);
    const { power } = emitter;
    const inBandW = power.kind === 'electrical'
        ? power.electricalW * power.radiatedFraction * spectrum.inBandFraction
        : power.kind === 'luminous'
            ? power.lumens / spectrum.inBandEfficacy
            : power.inBandW;
    return {
        inBandW,
        luminousLm: inBandW * spectrum.inBandEfficacy,
        inBandFraction: spectrum.inBandFraction,
        chromaticity: spectrum.chromaticity,
    };
}
