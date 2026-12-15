/**
 * The far field as luminaire photometry files: IES LM-63-2002 and
 * EULUMDAT, readable by lighting design tools (OPTICS-PLAN.md section 4.12).
 * Both list intensities at angles rather than over bins: each angle takes
 * the mean of the bins on either side of it, and the poles (γ 0° and 180°)
 * the mean over all C.
 */

import type { FarFieldReadout } from './readout';

export interface PhotometryMeta {
    /** Study id and title, for the files' identification lines. */
    studyId: string;
    title: string;
    /** Total luminous flux of the sources, lm. */
    sourceLumens: number;
    /** Total electrical power of the sources, W (0 when not given as electrical). */
    inputWatts: number;
    /** Correlated colour temperature of the sources, K, when known. */
    cct: number | null;
    photons: number;
    /** ISO date, for the issue lines. */
    date: string;
}

interface AngleGrid {
    gammaDeg: number[];
    /** C angles from 0 up to, not including, 360. */
    cDeg: number[];
    /** [c][gamma] in cd. */
    candela: number[][];
}

function angleGrid(readout: FarFieldReadout): AngleGrid {
    const { gammaBins, cBins, gammaStepDeg, cStepDeg } = readout;
    const bin = (row: number, column: number): number => readout.candela[row * cBins + ((column + cBins) % cBins)];
    const gammaDeg = Array.from({ length: gammaBins + 1 }, (_, index) => index * gammaStepDeg);
    const cDeg = Array.from({ length: cBins }, (_, index) => index * cStepDeg);
    const candela = cDeg.map((_, column) => gammaDeg.map((__, point) => {
        if (point === 0) {
            return readout.meanCandela[0];
        }
        if (point === gammaBins) {
            return readout.meanCandela[gammaBins - 1];
        }
        // Angle point between rows point − 1 and point, and between C bins column − 1 and column.
        return (bin(point - 1, column - 1) + bin(point - 1, column) + bin(point, column - 1) + bin(point, column)) / 4;
    }));
    return { gammaDeg, cDeg, candela };
}

/** IES LM-63-2002, absolute photometry (lumens per lamp −1, intensities in cd). */
export function farFieldToIes(readout: FarFieldReadout, meta: PhotometryMeta): string {
    const grid = angleGrid(readout);
    // Horizontal angles run 0–360 inclusive; 360 repeats 0.
    const horizontal = [...grid.cDeg, 360];
    const columns = [...grid.candela, grid.candela[0]];
    const lines = [
        'IESNA:LM-63-2002',
        `[TEST] implicit light study ${meta.studyId}, ${meta.photons} photons`,
        `[TESTLAB] implicit (simulated)`,
        `[ISSUEDATE] ${meta.date}`,
        `[MANUFAC] implicit`,
        `[LUMINAIRE] ${meta.title}`,
        `[LAMP] ${meta.sourceLumens.toFixed(1)} lm${meta.cct ? `, ${Math.round(meta.cct)} K` : ''}`,
        '[OTHER] Far field of the world bounds: gamma 0 points down (-Y), C0 along +X, C90 along +Z (Y up).',
        'TILT=NONE',
        // Lamps, lumens per lamp (−1: absolute), multiplier, vertical and horizontal angle counts,
        // photometric type C, units metres, luminous opening width, length, height (a point).
        `1 -1 1 ${grid.gammaDeg.length} ${horizontal.length} 1 2 0 0 0`,
        // Ballast factor, future use, input watts.
        `1 1 ${formatValue(meta.inputWatts)}`,
        ...wrap(grid.gammaDeg.map(formatAngle)),
        ...wrap(horizontal.map(formatAngle)),
        ...columns.flatMap((column) => wrap(column.map(formatValue))),
    ];
    return `${lines.join('\r\n')}\r\n`;
}

/** EULUMDAT (.ldt), no symmetry; intensities in cd per 1000 lm of the sources. */
export function farFieldToEulumdat(readout: FarFieldReadout, meta: PhotometryMeta): string {
    const grid = angleGrid(readout);
    const perKilolumen = meta.sourceLumens > 0 ? 1000 / meta.sourceLumens : 0;
    // Downward flux share and light output ratio, from the far field's own rows.
    let down = 0;
    let total = 0;
    readout.rowLumens.forEach((lumens, row) => {
        total += lumens;
        if ((row + 0.5) * readout.gammaStepDeg < 90) {
            down += lumens;
        }
    });
    const lines = [
        'implicit (simulated)',
        '0', // Ityp: point source, no symmetry
        '0', // Isym: no symmetry
        String(grid.cDeg.length),
        formatAngle(readout.cStepDeg),
        String(grid.gammaDeg.length),
        formatAngle(readout.gammaStepDeg),
        `${meta.studyId}, ${meta.photons} photons`,
        truncate(meta.title, 78),
        meta.studyId,
        `${meta.studyId}.ldt`,
        meta.date,
        '0', '0', '0', // luminaire length / diameter, width, height (mm)
        '0', '0', // luminous area length / diameter, width (mm)
        '0', '0', '0', '0', // luminous area heights at C0, C90, C180, C270 (mm)
        formatValue(total > 0 ? (100 * down) / total : 0),
        formatValue(meta.sourceLumens > 0 ? (100 * total) / meta.sourceLumens : 0),
        '1', // conversion factor for the intensities
        '0', // tilt during measurement
        '1', // one standard set of lamps
        '1',
        'simulated source',
        formatValue(meta.sourceLumens),
        meta.cct ? `${Math.round(meta.cct)} K` : '',
        '',
        formatValue(meta.inputWatts),
        ...Array.from({ length: 10 }, () => '0'), // direct ratios for room indices 0.6 … 5 (not computed)
        ...grid.cDeg.map(formatAngle),
        ...grid.gammaDeg.map(formatAngle),
        ...grid.candela.flatMap((column) => column.map((value) => formatValue(value * perKilolumen))),
    ];
    return `${lines.join('\r\n')}\r\n`;
}

function formatAngle(value: number): string {
    return Number(value.toFixed(4)).toString();
}

function formatValue(value: number): string {
    return Number.isFinite(value) ? Number(value.toPrecision(6)).toString() : '0';
}

/** LM-63 lines stay under 256 characters; ten values a line. */
function wrap(values: string[]): string[] {
    const lines: string[] = [];
    for (let index = 0; index < values.length; index += 10) {
        lines.push(values.slice(index, index + 10).join(' '));
    }
    return lines;
}

function truncate(text: string, length: number): string {
    return text.length > length ? text.slice(0, length) : text;
}
