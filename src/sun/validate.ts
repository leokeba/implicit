/**
 * The Sun workbench against published and exact answers
 * (`await implicitDev.sun()` in the dev console).
 */

import type { GeometryModule } from '../optics/geometry/contract';
import { daylight } from './daylight';
import { solarPosition } from './solar-position';
import { HALF_CONTRAST_PITCH } from './sun-session';
import { SunRenderer, type SunLight } from './sun-renderer';

interface Check {
    check: string;
    expected: number;
    measured: number;
    tolerance: number;
    passed: boolean;
}

const RAD = Math.PI / 180;

export function validateSun(): Check[] {
    const checks: Check[] = [];
    const add = (check: string, expected: number, measured: number, tolerance: number): void => {
        checks.push({ check, expected, measured, tolerance, passed: Math.abs(measured - expected) <= tolerance });
    };

    // Reda and Andreas, Solar Position Algorithm for Solar Radiation Applications (NREL), example in A.5.
    const golden = solarPosition(Date.UTC(2003, 9, 17, 19, 30, 30), { latitude: 39.742476, longitude: -105.1786, elevationM: 1830.14 }, 820, 11);
    add('NREL example, altitude (°)', 90 - 50.11162, golden.altitudeDeg, 0.01);
    add('NREL example, azimuth (°)', 194.34024, golden.azimuthDeg, 0.01);

    const renderer = new SunRenderer(document.createElement('canvas'));
    try {
        // Heights in metres; the sun over the +X, +Z quarter.
        const altitude = 50 * RAD;
        const azimuth = 90 * RAD;
        const radius = 0.2665 * RAD;
        const light = lightFrom(altitude, azimuth, radius);
        const height = 10;
        const shift = -height / Math.tan(altitude);

        // A wide sheet with its edge along z: the half shadow is the disc's share past a line.
        renderer.setModule(module('return max(abs(p.y - 10.0) - 0.0001, p.x);', height));
        const slope = height / Math.sin(altitude) ** 2;
        for (const offset of [-0.75, -0.4, 0, 0.4, 0.75]) {
            // The edge's shadow along x; the exact place of a ray at angle a off the centre.
            const x = height / Math.tan(altitude) * -1 + offset * slope * radius;
            const { sun } = renderer.measureGround(light, { centre: [x, 0], size: [1e-4, 1e-4], cells: [16, 16], samples: 1024 });
            const seen = Math.atan2(height, -x) - altitude;
            add(`Half shadow, ${offset} sun radii out`, discShare(seen / radius), mean(sun), 0.004);
        }

        // Slats half open, far finer than the blur: the ground sees half the light and no bars.
        renderer.setModule(module('float d = abs(p.x - 0.04 * floor(p.x / 0.04 + 0.5)) - 0.01; return max(d, abs(p.y - 10.0) - 0.0001);', height));
        const fine = renderer.measureGround(light, { centre: [shift, 0], size: [0.04, 0.04], cells: [32, 32], samples: 1024 });
        // Each slat blocks its width, its thickness seen aslant, and the hit tolerance around both.
        const tolerance = 5e-6 * 20;
        const blocked = 0.02 + 2 * tolerance + (0.0002 + 2 * tolerance) / Math.tan(altitude);
        add('Fine slats, mean light', 1 - blocked / 0.04, mean(fine.sun), 0.004);
        add('Fine slats, contrast left', 0, contrast(fine.sun, 32), 0.03);

        // Slats at the pitch whose first harmonic keeps half its contrast.
        const blur = 2 * radius * height / Math.sin(altitude);
        const pitch = HALF_CONTRAST_PITCH * blur / Math.sin(altitude);
        renderer.setModule(module(`float d = abs(p.x - ${pitch.toFixed(6)} * floor(p.x / ${pitch.toFixed(6)} + 0.5)) - ${(pitch / 4).toFixed(6)}; return max(d, abs(p.y - 10.0) - 0.0001);`, height));
        const coarse = renderer.measureGround(light, { centre: [shift, 0], size: [pitch, pitch], cells: [64, 8], samples: 1024 });
        const open = firstHarmonic(coarse.sun, 64);
        // A square wave's first harmonic is 2/π.
        add('Slats at half contrast', 0.5, open / (2 / Math.PI), 0.01);

        // Open sky beside a wall 10 m high without end: half the sky is gone at its foot.
        renderer.setModule(module('return abs(p.x + 0.05) - 0.05;', height, 400));
        const foot = renderer.measureGround(light, { centre: [0.01, 0], size: [1e-3, 1e-3], cells: [16, 16], samples: 1024 });
        add('Sky at the foot of a wall', 0.5, mean(foot.sky), 0.01);
    } finally {
        renderer.dispose();
    }
    return checks;
}

function lightFrom(altitude: number, azimuth: number, angularRadius: number): SunLight {
    const sun = { azimuthDeg: azimuth / RAD, altitudeDeg: altitude / RAD, geometricAltitudeDeg: altitude / RAD, angularRadiusDeg: angularRadius / RAD, distanceAu: 1 };
    return {
        direction: [Math.cos(altitude) * Math.sin(azimuth), Math.sin(altitude), Math.cos(altitude) * Math.cos(azimuth)],
        angularRadius,
        daylight: daylight(sun, 'clear'),
    };
}

function module(body: string, height: number, reach = 10): GeometryModule {
    return {
        id: 'sun-check', title: 'Check', glsl: `float mapCheck(vec3 p) { ${body} }`, entry: 'mapCheck',
        uniforms: {}, uniformArrays: {}, unitsToMm: 1000,
        bounds: { min: [-reach, 0, -reach], max: [reach, height + 0.1, reach] },
        form: { kind: 'solid' }, lipschitz: 1, lipschitzBands: null, hash: '',
    };
}

/** Share of a limb-darkened disc's light on one side of a line `at` radii from its centre, by quadrature. */
function discShare(at: number): number {
    let total = 0;
    let past = 0;
    const steps = 800;
    for (let i = 0; i < steps; i++) {
        const x = -1 + (2 * (i + 0.5)) / steps;
        // Across the line, ∫ (0.4 + 0.6 √(1 − x² − y²)) dy over the chord.
        const half = Math.sqrt(1 - x * x);
        const strip = 0.8 * half + 0.3 * Math.PI * half * half;
        total += strip;
        past += x < at ? strip : 0;
    }
    return past / total;
}

function mean(values: Float32Array): number {
    return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function columnMeans(values: Float32Array, columns: number): number[] {
    const rows = values.length / columns;
    return Array.from({ length: columns }, (_, x) => {
        let sum = 0;
        for (let y = 0; y < rows; y++) {
            sum += values[y * columns + x];
        }
        return sum / rows;
    });
}

function contrast(values: Float32Array, columns: number): number {
    const means = columnMeans(values, columns);
    return (Math.max(...means) - Math.min(...means)) / 2;
}

function firstHarmonic(values: Float32Array, columns: number): number {
    const means = columnMeans(values, columns);
    let [re, im] = [0, 0];
    means.forEach((value, index) => {
        const angle = (2 * Math.PI * (index + 0.5)) / columns;
        re += (value * Math.cos(angle) * 2) / columns;
        im += (value * Math.sin(angle) * 2) / columns;
    });
    return Math.hypot(re, im);
}
