/**
 * Printed plastic as an optical material, measured on a swatch
 * (OPTICS-PLAN.md, "Measured filaments"). A file
 * `optical-materials/<id>.json` holds the lux readings as they were taken;
 * the filament's scattering, absorption and diffusion are fitted to them
 * whenever the file is read, so the readings stay the record.
 *
 * The model is the thin sheet the tracer uses: a wall reflects a share R
 * diffusely and lets T through whatever the angle, R and T following from
 * the bead's width by Kubelka-Munk's two-flux formula. One filament's S and
 * K then cover every bead width. A stack of n panels is a layer n beads
 * thick, which is what tells absorption from reflection: one panel's
 * transmittance alone cannot.
 */

import type { SurfaceMaterial } from '../world/types';

/** The swatch file's readings and the rig they were taken in; lengths in mm. */
export interface SwatchReadings {
    /** The printed line width of the panels. */
    beadMm: number;
    /** Side of the square panels. */
    panelMm: number;
    /** From the lamp to the meter's sensor. */
    lampMm: number;
    /** From the sensor to the underside of a panel lying on the meter. */
    gapMm: number;
    /** The sensor bare, then under 1, 2, 3, 4 stacked panels. */
    bareLux: number;
    stackLux: number[];
    /** From the sensor up to the card, and the side of the card's square window. */
    awayMm: number;
    windowMm: number;
    /** Through the card's empty window, then with one panel on it. */
    awayBareLux: number;
    awayLux: number;
    /**
     * The wall's reflectance, when known from elsewhere. Needed for an opaque
     * filament, whose reflectance no reading through it can show.
     */
    reflectance: number | null;
}

/** A value and its standard error. */
export interface Estimate {
    value: number;
    sigma: number;
}

/** A filament's optics fitted to its swatch. */
export interface PrintedMaterial {
    id: string;
    name: string;
    swatch: SwatchReadings;
    /** Kubelka-Munk scattering and absorption per mm of bead width. */
    scatteringPerMm: Estimate;
    absorptionPerMm: Estimate;
    /** The share of the light through one wall that leaves diffusely. */
    diffusion: number;
    /** One wall at the swatch's bead width; absorptance is 1 − R − T. */
    reflectance: Estimate;
    transmittance: Estimate;
    absorptance: Estimate;
    /** The readings the fit gives back, in the swatch's order. */
    fitted: { stackLux: number[]; awayLux: number };
    /** The wall printed `beadMm` wide (default: as the swatch), for a body's material. */
    wall(beadMm?: number): SurfaceMaterial;
}

/** What a study sees of the material files: `import { materials } from 'implicit/study'`. */
export interface StudyMaterials {
    /** Every measured filament, by name. */
    list(): PrintedMaterial[];
    /** The filament of `optical-materials/<id>.json`; throws when there is none. */
    get(id: string): PrintedMaterial;
}

export interface OpticalMaterialFile {
    fileName: string;
    source: string;
}

/** Relative error assumed on every reading, and the meter's resolution in lux. */
const READING_ERROR = 0.02;
const READING_FLOOR_LUX = 0.5;
/** Error assumed on a stated reflectance. */
const REFLECTANCE_ERROR = 0.03;
const MAX_STACK = 4;

// --- The model -------------------------------------------------------------------

/** Reflectance and transmittance of a layer of optical thickness S d, K d (Kubelka-Munk, no backing). */
function layer(scattering: number, absorption: number): { reflectance: number; transmittance: number } {
    const a = 1 + absorption / scattering;
    const b = Math.sqrt(a * a - 1);
    const u = b * scattering;
    if (u < 1e-6) {
        return { reflectance: scattering / (1 + scattering), transmittance: 1 / (1 + scattering) };
    }
    const t = Math.tanh(u);
    return { reflectance: t / (a * t + b), transmittance: b / (Math.cosh(u) * (a * t + b)) };
}

/**
 * A wall printed `beadMm` wide from a filament's scattering and absorption
 * per mm, as thinSheet() shares. For estimates; a measured filament comes
 * from `materials`.
 */
export function printedSheet(options: { scatteringPerMm: number; absorptionPerMm: number; diffusion?: number; beadMm: number }): SurfaceMaterial {
    const { scatteringPerMm, absorptionPerMm, beadMm } = options;
    if (!(scatteringPerMm > 0) || !(absorptionPerMm >= 0) || !(beadMm > 0)) {
        throw new Error('printedSheet() needs scatteringPerMm and beadMm above 0, and absorptionPerMm of 0 or more.');
    }
    return { kind: 'thinSheet', ...layer(scatteringPerMm * beadMm, absorptionPerMm * beadMm), diffusion: options.diffusion ?? 1 };
}

/** Share of a square Lambertian patch's exitance arriving as illuminance `distanceMm` before its centre. */
function patchShare(sideMm: number, distanceMm: number): number {
    const x = sideMm / 2 / distanceMm;
    const y = x / Math.hypot(1, x);
    return (4 / Math.PI) * y * Math.atan(y);
}

/** Readings relative to the bare lamp, on the sensor and away from it. */
function relativeReadings(swatch: SwatchReadings, scattering: number, absorption: number, diffusion: number): { stack: number[]; away: number } {
    // A panel nearer the lamp than the sensor is lit a little more strongly.
    const nearer = (mm: number): number => (swatch.lampMm / (swatch.lampMm - mm)) ** 2;
    const one = layer(scattering, absorption).transmittance;
    const onSensor = patchShare(swatch.panelMm, swatch.gapMm);
    const away = patchShare(swatch.windowMm, swatch.awayMm) * nearer(swatch.awayMm);
    return {
        stack: swatch.stackLux.map((_, index) => {
            const through = layer(scattering * (index + 1), absorption * (index + 1)).transmittance;
            const straight = (one * (1 - diffusion)) ** (index + 1);
            return straight + (through - straight) * onSensor * nearer(swatch.gapMm + (index + 1) * swatch.beadMm);
        }),
        away: one * (1 - diffusion + diffusion * away),
    };
}

// --- The fit ---------------------------------------------------------------------

type Pair = [number, number];

/** Least squares over ln S and ln K of one wall, from several starts; the normal matrix gives the errors. */
function fitLayer(residuals: (logs: Pair) => number[]): { logs: Pair; covariance: [number, number, number] } {
    const cost = (values: number[]): number => values.reduce((sum, value) => sum + value * value, 0);
    const normal = (logs: Pair, at: number[]) => {
        const step = 1e-5;
        const ds = residuals([logs[0] + step, logs[1]]).map((value, index) => (value - at[index]) / step);
        const dk = residuals([logs[0], logs[1] + step]).map((value, index) => (value - at[index]) / step);
        const dot = (left: number[], right: number[]): number => left.reduce((sum, value, index) => sum + value * right[index], 0);
        return { ss: dot(ds, ds), sk: dot(ds, dk), kk: dot(dk, dk), gs: dot(ds, at), gk: dot(dk, at) };
    };
    let best: { logs: Pair; cost: number } | null = null;
    for (const start of [-2, 0, 2].flatMap((s) => [-6, -3, 0, 2].map((k): Pair => [s, k]))) {
        let logs = start;
        let at = residuals(logs);
        let damping = 1e-2;
        for (let iteration = 0; iteration < 80; iteration++) {
            const { ss, sk, kk, gs, gk } = normal(logs, at);
            const s = ss * (1 + damping);
            const k = kk * (1 + damping);
            const det = s * k - sk * sk;
            const next: Pair = [logs[0] - (k * gs - sk * gk) / det, logs[1] - (s * gk - sk * gs) / det];
            const there = residuals(next);
            if (cost(there) < cost(at)) {
                logs = next;
                at = there;
                damping /= 5;
            } else {
                damping *= 5;
            }
        }
        if (!best || cost(at) < best.cost) {
            best = { logs, cost: cost(at) };
        }
    }
    const { logs } = best!;
    const { ss, sk, kk } = normal(logs, residuals(logs));
    const det = ss * kk - sk * sk;
    return { logs, covariance: [kk / det, -sk / det, ss / det] };
}

function fitSwatch(id: string, name: string, swatch: SwatchReadings): PrintedMaterial {
    const away = swatch.awayLux / swatch.awayBareLux;
    const awayShare = patchShare(swatch.windowMm, swatch.awayMm) * (swatch.lampMm / (swatch.lampMm - swatch.awayMm)) ** 2;
    let diffusion = 1;
    let fit = { logs: [0, 0] as Pair, covariance: [0, 0, 0] as [number, number, number] };
    // The two depend on each other only through the light lost past the panel's edges.
    for (let round = 0; round < 4; round++) {
        fit = fitLayer((logs) => {
            const scattering = Math.exp(logs[0]);
            const absorption = Math.exp(logs[1]);
            const model = relativeReadings(swatch, scattering, absorption, diffusion);
            const values = swatch.stackLux.map((lux, index) => (
                (model.stack[index] * swatch.bareLux - lux) / Math.hypot(READING_ERROR * lux, READING_FLOOR_LUX)
            ));
            if (swatch.reflectance !== null) {
                values.push((layer(scattering, absorption).reflectance - swatch.reflectance) / REFLECTANCE_ERROR);
            }
            // Barely weighted: keeps a share too small to show from running off to zero.
            values.push(logs[0] / 2.3, (logs[1] - Math.log(0.03)) / 3);
            return values;
        });
        const one = layer(Math.exp(fit.logs[0]), Math.exp(fit.logs[1])).transmittance;
        diffusion = Math.min(1, Math.max(0, (1 - away / one) / (1 - awayShare)));
    }

    const { logs, covariance } = fit;
    const estimate = (of: (scattering: number, absorption: number) => number): Estimate => {
        const at = (ds: number, dk: number): number => of(Math.exp(logs[0] + ds), Math.exp(logs[1] + dk));
        const step = 1e-4;
        const ds = (at(step, 0) - at(-step, 0)) / (2 * step);
        const dk = (at(0, step) - at(0, -step)) / (2 * step);
        return { value: at(0, 0), sigma: Math.sqrt(Math.max(0, ds * ds * covariance[0] + 2 * ds * dk * covariance[1] + dk * dk * covariance[2])) };
    };
    const scatteringPerMm = estimate((scattering) => scattering / swatch.beadMm);
    const absorptionPerMm = estimate((_, absorption) => absorption / swatch.beadMm);
    const model = relativeReadings(swatch, Math.exp(logs[0]), Math.exp(logs[1]), diffusion);
    return {
        id,
        name,
        swatch,
        scatteringPerMm,
        absorptionPerMm,
        diffusion,
        reflectance: estimate((scattering, absorption) => layer(scattering, absorption).reflectance),
        transmittance: estimate((scattering, absorption) => layer(scattering, absorption).transmittance),
        absorptance: estimate((scattering, absorption) => {
            const { reflectance, transmittance } = layer(scattering, absorption);
            return 1 - reflectance - transmittance;
        }),
        fitted: { stackLux: model.stack.map((share) => share * swatch.bareLux), awayLux: model.away * swatch.awayBareLux },
        wall: (beadMm = swatch.beadMm) => printedSheet({ scatteringPerMm: scatteringPerMm.value, absorptionPerMm: absorptionPerMm.value, diffusion, beadMm }),
    };
}

// --- The files -------------------------------------------------------------------

/** Reads and fits one material file; throws a readable error naming the file. */
function readMaterial(file: OpticalMaterialFile): PrintedMaterial {
    const where = `optical-materials/${file.fileName}`;
    let payload: unknown;
    try {
        payload = JSON.parse(file.source);
    } catch (error) {
        throw new Error(`${where} is not JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    const root = asObject(payload, where);
    const readings = asObject(root.swatch, `${where}: swatch`);
    const positive = (key: string, zero = false): number => {
        const value = readings[key];
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || (value === 0 && !zero)) {
            throw new Error(`${where}: swatch.${key} must be a number ${zero ? 'of 0 or more' : 'above 0'}.`);
        }
        return value;
    };
    const { stackLux, reflectance } = readings;
    if (!Array.isArray(stackLux) || stackLux.length < 1 || stackLux.length > MAX_STACK || !stackLux.every((lux) => typeof lux === 'number' && Number.isFinite(lux) && lux >= 0)) {
        throw new Error(`${where}: swatch.stackLux must hold the readings under 1 to ${MAX_STACK} panels.`);
    }
    if (reflectance !== undefined && !(typeof reflectance === 'number' && reflectance > 0 && reflectance < 1)) {
        throw new Error(`${where}: swatch.reflectance must be a share between 0 and 1.`);
    }
    const swatch: SwatchReadings = {
        beadMm: positive('beadMm'),
        panelMm: positive('panelMm'),
        lampMm: positive('lampMm'),
        gapMm: positive('gapMm'),
        bareLux: positive('bareLux'),
        stackLux: [...(stackLux as number[])],
        awayMm: positive('awayMm'),
        windowMm: positive('windowMm'),
        awayBareLux: positive('awayBareLux'),
        awayLux: positive('awayLux', true),
        reflectance: typeof reflectance === 'number' ? reflectance : null,
    };
    if (swatch.awayMm >= swatch.lampMm || swatch.gapMm >= swatch.lampMm) {
        throw new Error(`${where}: the panel must lie between the lamp and the meter (awayMm and gapMm below lampMm).`);
    }
    if (swatch.reflectance === null && !(swatch.stackLux[1] >= 0.01 * swatch.bareLux)) {
        throw new Error(`${where}: under 1 % of the light comes through two panels (or there is no second reading), too little to tell reflection from absorption. Add swatch.reflectance: about 0.05 for black plastic.`);
    }
    const id = file.fileName.replace(/\.json$/i, '');
    return fitSwatch(id, typeof root.name === 'string' && root.name.trim() ? root.name.trim() : id, swatch);
}

/**
 * The materials one study reads. `onUse` hears of each file the study used,
 * so its records can name them. A broken file is reported to the studies
 * that ask for it.
 */
export function createStudyMaterials(files: OpticalMaterialFile[], onUse: (file: OpticalMaterialFile) => void = () => undefined): StudyMaterials {
    const read = (file: OpticalMaterialFile): PrintedMaterial => {
        onUse(file);
        return readMaterial(file);
    };
    return {
        list: () => files.map(read).sort((left, right) => left.name.localeCompare(right.name)),
        get: (id) => {
            const file = files.find((candidate) => candidate.fileName === `${id}.json`);
            if (!file) {
                throw new Error(`There is no optical-materials/${id}.json (found: ${files.map((candidate) => candidate.fileName).join(', ') || 'none'}).`);
            }
            return read(file);
        },
    };
}

function asObject(value: unknown, label: string): Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new Error(`${label} must be an object.`);
    }
    return value as Record<string, unknown>;
}
