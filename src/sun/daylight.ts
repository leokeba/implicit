/**
 * How bright sun and sky are, after the IES daylight equations (Illuminating
 * Engineering Society, RP-21), with Kasten and Young's air mass so a low sun
 * stays right, and their colours from the air's scattering. Averages: a real
 * day's haze moves the figures by some 20 %.
 */

import type { SkyKind } from './site';
import type { SolarPosition } from './solar-position';

export interface Daylight {
    /** On a surface facing the sun, lux. */
    sunNormalLux: number;
    /** On open level ground from the sun, lux. */
    sunGroundLux: number;
    /** On open level ground from the sky, lux. */
    skyGroundLux: number;
    /** Linear sRGB with a luminance of 1. */
    sunColor: [number, number, number];
    skyColor: [number, number, number];
}

const SOLAR_LUX = 127_500;
const SKIES: Record<SkyKind, { extinction: number; base: number; gain: number; exponent: number }> = {
    clear: { extinction: 0.21, base: 800, gain: 15_500, exponent: 0.5 },
    'partly-cloudy': { extinction: 0.8, base: 300, gain: 45_000, exponent: 1 },
};
/** Extinction beyond the average eye's, per air mass, for red, green and blue. */
const REDDENING = [-0.055, 0.005, 0.12];

export function daylight(sun: SolarPosition, kind: SkyKind): Daylight {
    const sky = SKIES[kind];
    const altitude = sun.altitudeDeg;
    const sine = Math.sin(Math.max(0, altitude) * (Math.PI / 180));
    const airMass = 1 / (sine + 0.50572 * (Math.max(0, altitude) + 6.07995) ** -1.6364);
    // While the disc sinks behind the horizon, the shader cuts it; below, none is left.
    const sunNormalLux = altitude + sun.angularRadiusDeg <= 0 ? 0 : (SOLAR_LUX / sun.distanceAu ** 2) * Math.exp(-sky.extinction * airMass);
    // Twilight: the sky fades about tenfold per 3° below the horizon.
    const twilight = 10 ** (Math.min(0, altitude) / 3);
    const redness = Math.min(1, Math.max(0, (12 - altitude) / 12));
    return {
        sunNormalLux,
        sunGroundLux: sunNormalLux * sine,
        skyGroundLux: (sky.base + sky.gain * sine ** sky.exponent) * twilight,
        sunColor: unitLuminance(REDDENING.map((extra) => Math.exp(-extra * Math.min(airMass, 14)))),
        skyColor: unitLuminance(kind === 'clear' ? [0.55 + 0.35 * redness, 0.78, 1.35 - 0.3 * redness] : [0.9, 0.98, 1.12]),
    };
}

function unitLuminance([r, g, b]: number[]): [number, number, number] {
    const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    return [r / luminance, g / luminance, b / luminance];
}
