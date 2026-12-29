/**
 * Result records (OPTICS-PLAN.md section 4.12): a run's figures as JSON. A
 * record committed as `studies/<id>/result.json` is what the panel compares
 * the live run against, so a study's numbers reproduce from committed files.
 */

import type { WorldReadout } from '../sensors/readout';
import type { EmissionSummary } from '../world/emission';

/** The file a study folder commits its reference run as. */
export const STUDY_RECORD_FILE = 'result.json';
/** A figure stated without σ matches within this relative difference. */
export const RECORD_RELATIVE_TOLERANCE = 0.01;
/** A figure with σ matches within this many combined standard errors. */
export const RECORD_TOLERANCE_SIGMA = 3;

export interface RecordFigure {
    label: string;
    value: number;
    /** Standard error, when the figure has one. */
    sigma: number | null;
    unit: string;
}

export interface StudyRecord {
    study: string;
    /** Study source files by name, as `fnv1a:<hash>`. */
    files: Record<string, string>;
    params: Record<string, number>;
    photons: number;
    figures: RecordFigure[];
}

export interface RecordComparisonRow {
    label: string;
    unit: string;
    recorded: RecordFigure;
    /** null when the live run does not report this figure. */
    current: RecordFigure | null;
    /** (current − recorded) / combined σ, when both carry one. */
    deviationSigma: number | null;
    /** (current − recorded) / |recorded|, otherwise. */
    relativeDifference: number | null;
    matches: boolean;
}

export interface RecordComparison {
    recordPhotons: number;
    /** Files added, removed or edited since the record was made. */
    filesChanged: string[];
    /** Params whose value differs from the record's. */
    paramsDiffer: string[];
    rows: RecordComparisonRow[];
    /** The live run has reached the record's photon count. */
    complete: boolean;
}

interface FigureSource {
    readout: WorldReadout;
    emission: EmissionSummary;
    results: Array<{ label: string; value: number; sigma: number | null; unit: string }>;
    checks: Array<{ label: string; measured: number; sigma: number; unit: string }>;
}

/** Every figure a run reports: results, check measurements, sensor fluxes, event shares, emitted flux. */
export function runFigures(source: FigureSource): RecordFigure[] {
    const { readout, emission } = source;
    const photons = Math.max(1, readout.photons);
    return [
        ...source.results.map((result) => ({ label: result.label, value: result.value, sigma: result.sigma, unit: result.unit })),
        ...source.checks.map((check) => ({ label: `Check: ${check.label}`, value: check.measured, sigma: check.sigma, unit: check.unit })),
        // A camera's pixels hold luminance, not flux.
        ...readout.sensors.flatMap((sensor) => sensor.kind === 'camera'
            ? []
            : sensor.kind === 'heat'
                ? [{ label: `Absorbed by ${sensor.body}`, value: sensor.watts, sigma: sensor.wattsSigma, unit: 'W' }]
                : sensor.kind === 'glow'
                    ? [{ label: `Glow of ${sensor.body}`, value: sensor.meanLuminance, sigma: sensor.meanLuminanceSigma, unit: 'cd/m²' }]
                    : [{ label: `Flux on ${sensor.id}`, value: sensor.lumens, sigma: sensor.lumensSigma, unit: 'lm' }]),
        ...readout.events.map((share) => ({
            label: `Share: ${share.label}`,
            value: share.fraction * 100,
            sigma: Math.sqrt((share.fraction * (1 - share.fraction)) / photons) * 100,
            unit: '%',
        })),
        { label: 'Emitted', value: emission.luminousLm, sigma: null, unit: 'lm' },
    ];
}

export function buildStudyRecord(input: { study: string; files: Array<{ name: string; hash: string }>; params: Record<string, number>; photons: number; figures: RecordFigure[] }): StudyRecord {
    return {
        study: input.study,
        files: Object.fromEntries(input.files.map((file) => [file.name, `fnv1a:${file.hash}`])),
        params: { ...input.params },
        photons: input.photons,
        figures: input.figures.map((figure) => ({ ...figure })),
    };
}

export function formatStudyRecord(record: StudyRecord): string {
    return `${JSON.stringify(record, null, 4)}\n`;
}

/** Reads a committed record; a readable error instead of throwing. */
export function parseStudyRecord(text: string): { record: StudyRecord | null; error: string | null } {
    let payload: unknown;
    try {
        payload = JSON.parse(text);
    } catch (error) {
        return { record: null, error: `${STUDY_RECORD_FILE} is not JSON: ${error instanceof Error ? error.message : String(error)}` };
    }
    const record = normalizeRecord(payload);
    return record ? { record, error: null } : { record: null, error: `${STUDY_RECORD_FILE} must hold { study, files, params, photons, figures }, as Download JSON writes it.` };
}

function normalizeRecord(payload: unknown): StudyRecord | null {
    if (!isObject(payload) || typeof payload.study !== 'string' || !isFiniteNumber(payload.photons) || !Array.isArray(payload.figures)) {
        return null;
    }
    const files: Record<string, string> = {};
    if (isObject(payload.files)) {
        for (const [name, hash] of Object.entries(payload.files)) {
            if (typeof hash === 'string') {
                files[name] = hash;
            }
        }
    }
    const params: Record<string, number> = {};
    if (isObject(payload.params)) {
        for (const [key, value] of Object.entries(payload.params)) {
            if (isFiniteNumber(value)) {
                params[key] = value;
            }
        }
    }
    const figures: RecordFigure[] = [];
    for (const figure of payload.figures) {
        if (!isObject(figure) || typeof figure.label !== 'string' || !isFiniteNumber(figure.value)) {
            return null;
        }
        figures.push({
            label: figure.label,
            value: figure.value,
            sigma: isFiniteNumber(figure.sigma) ? figure.sigma : null,
            unit: typeof figure.unit === 'string' ? figure.unit : '',
        });
    }
    return { study: payload.study, files, params, photons: payload.photons, figures };
}

export function compareWithRecord(
    record: StudyRecord,
    current: { files: Array<{ name: string; hash: string }>; params: Record<string, number>; photons: number; figures: RecordFigure[] },
): RecordComparison {
    const currentFiles = new Map(current.files.map((file) => [file.name, `fnv1a:${file.hash}`]));
    const fileNames = new Set([...Object.keys(record.files), ...currentFiles.keys()]);
    const filesChanged = [...fileNames].filter((name) => record.files[name] !== currentFiles.get(name)).sort();
    const paramKeys = new Set([...Object.keys(record.params), ...Object.keys(current.params)]);
    const paramsDiffer = [...paramKeys].filter((key) => record.params[key] !== current.params[key]).sort();
    const byLabel = new Map(current.figures.map((figure) => [figure.label, figure]));
    const rows = record.figures.map((recorded): RecordComparisonRow => {
        const live = byLabel.get(recorded.label) ?? null;
        if (!live) {
            return { label: recorded.label, unit: recorded.unit, recorded, current: null, deviationSigma: null, relativeDifference: null, matches: false };
        }
        const sigma = recorded.sigma !== null && live.sigma !== null ? Math.hypot(recorded.sigma, live.sigma) : 0;
        if (sigma > 0) {
            const deviationSigma = (live.value - recorded.value) / sigma;
            return { label: recorded.label, unit: recorded.unit, recorded, current: live, deviationSigma, relativeDifference: null, matches: Math.abs(deviationSigma) <= RECORD_TOLERANCE_SIGMA };
        }
        const relativeDifference = recorded.value === 0 ? live.value - recorded.value : (live.value - recorded.value) / Math.abs(recorded.value);
        return { label: recorded.label, unit: recorded.unit, recorded, current: live, deviationSigma: null, relativeDifference, matches: Math.abs(relativeDifference) <= RECORD_RELATIVE_TOLERANCE };
    });
    return { recordPhotons: record.photons, filesChanged, paramsDiffer, rows, complete: current.photons >= record.photons };
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}
