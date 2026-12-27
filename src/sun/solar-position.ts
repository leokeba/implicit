/**
 * Where the sun stands over a place on Earth: Meeus' low-precision solar
 * coordinates (Astronomical Algorithms, ch. 25), good to about 0.01°, a
 * fiftieth of the sun's width. `implicitDev.sun()` checks it against the
 * worked example of NREL's Solar Position Algorithm.
 */

const RAD = Math.PI / 180;
/** The sun's radius over one astronomical unit, in degrees. */
const SUN_RADIUS_DEG = 0.26656;

export interface SolarObserver {
    /** Degrees, north positive. */
    latitude: number;
    /** Degrees, east positive. */
    longitude: number;
    elevationM: number;
}

export interface SolarPosition {
    /** Degrees clockwise from true north. */
    azimuthDeg: number;
    /** Of the disc's centre above the horizon, as seen: lifted by refraction. */
    altitudeDeg: number;
    /** Without refraction. */
    geometricAltitudeDeg: number;
    /** Half the disc's angular width. */
    angularRadiusDeg: number;
    distanceAu: number;
}

export function solarPosition(timeMs: number, observer: SolarObserver, pressureHpa = pressureAt(observer.elevationM), temperatureC = 12): SolarPosition {
    const julianDay = timeMs / 86_400_000 + 2_440_587.5;
    // Universal time stands in for dynamical time: the minute between them moves the sun by 0.001°.
    const t = (julianDay - 2_451_545) / 36_525;
    const meanLongitude = 280.46646 + t * (36_000.76983 + t * 0.0003032);
    const anomaly = (357.52911 + t * (35_999.05029 - t * 0.0001537)) * RAD;
    const eccentricity = 0.016708634 - t * (0.000042037 + t * 0.0000001267);
    const centre = (1.914602 - t * (0.004817 + t * 0.000014)) * Math.sin(anomaly)
        + (0.019993 - t * 0.000101) * Math.sin(2 * anomaly)
        + 0.000289 * Math.sin(3 * anomaly);
    const node = (125.04 - 1934.136 * t) * RAD;
    const longitude = (meanLongitude + centre - 0.00569 - 0.00478 * Math.sin(node)) * RAD;
    const obliquity = (23.4392911 - t * 0.0130042 + 0.00256 * Math.cos(node)) * RAD;
    const distanceAu = (1.000001018 * (1 - eccentricity * eccentricity)) / (1 + eccentricity * Math.cos(anomaly + centre * RAD));

    const declination = Math.asin(Math.sin(obliquity) * Math.sin(longitude));
    const rightAscension = Math.atan2(Math.cos(obliquity) * Math.sin(longitude), Math.cos(longitude));
    const nutation = -0.00478 * Math.sin(node) * Math.cos(obliquity);
    const siderealDeg = 280.46061837 + 360.98564736629 * (julianDay - 2_451_545) + 0.000387933 * t * t + nutation;
    const hourAngle = (siderealDeg + observer.longitude) * RAD - rightAscension;

    const latitude = observer.latitude * RAD;
    const east = -Math.cos(declination) * Math.sin(hourAngle);
    const north = Math.sin(declination) * Math.cos(latitude) - Math.cos(declination) * Math.cos(hourAngle) * Math.sin(latitude);
    const up = Math.sin(declination) * Math.sin(latitude) + Math.cos(declination) * Math.cos(hourAngle) * Math.cos(latitude);
    // Seen from the surface, not the Earth's centre.
    const geometricAltitudeDeg = Math.atan2(up, Math.hypot(east, north)) / RAD - (0.002443 / distanceAu) * Math.hypot(east, north);

    return {
        azimuthDeg: (Math.atan2(east, north) / RAD + 360) % 360,
        altitudeDeg: geometricAltitudeDeg + refractionDeg(geometricAltitudeDeg, pressureHpa, temperatureC),
        geometricAltitudeDeg,
        angularRadiusDeg: SUN_RADIUS_DEG / distanceAu,
        distanceAu,
    };
}

/** Sæmundsson's refraction, faded out below the horizon where it has no meaning. */
function refractionDeg(altitudeDeg: number, pressureHpa: number, temperatureC: number): number {
    if (altitudeDeg < -2) {
        return 0;
    }
    const lift = 1.02 / Math.tan((altitudeDeg + 10.3 / (altitudeDeg + 5.11)) * RAD) / 60;
    const fade = Math.min(1, (altitudeDeg + 2) / 1);
    return Math.max(0, lift) * fade * (pressureHpa / 1010) * (283 / (273 + temperatureC));
}

function pressureAt(elevationM: number): number {
    return 1013.25 * (1 - 2.25577e-5 * elevationM) ** 5.25588;
}

export interface DaylightEvents {
    /** The disc's upper edge on the horizon; null when the sun does not cross it that day. */
    sunriseMs: number | null;
    sunsetMs: number | null;
    /** When the sun stands highest. */
    noonMs: number;
}

/** Sunrise, noon and sunset between two instants, one local day apart. */
export function daylightEvents(startMs: number, endMs: number, observer: SolarObserver): DaylightEvents {
    const edge = (timeMs: number): number => {
        const sun = solarPosition(timeMs, observer);
        return sun.altitudeDeg + sun.angularRadiusDeg;
    };
    const step = (endMs - startMs) / 288;
    let sunriseMs: number | null = null;
    let sunsetMs: number | null = null;
    let noonMs = startMs;
    let highest = -Infinity;
    let previous = edge(startMs);
    for (let index = 1; index <= 288; index++) {
        const time = startMs + index * step;
        const current = edge(time);
        if (previous < 0 && current >= 0) {
            sunriseMs ??= bisect(time - step, time, edge);
        } else if (previous >= 0 && current < 0) {
            sunsetMs = bisect(time - step, time, edge);
        }
        if (current > highest) {
            highest = current;
            noonMs = time;
        }
        previous = current;
    }
    return { sunriseMs, sunsetMs, noonMs };
}

function bisect(low: number, high: number, value: (timeMs: number) => number): number {
    const rising = value(high) >= 0;
    for (let index = 0; index < 24; index++) {
        const middle = (low + high) / 2;
        if ((value(middle) >= 0) === rising) {
            high = middle;
        } else {
            low = middle;
        }
    }
    return (low + high) / 2;
}
