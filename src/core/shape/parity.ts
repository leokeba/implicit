/**
 * The parity tool (SHAPE-AUTHORING-PLAN.md Phase S2): samples scenes on the
 * slicer's GPU grid and reports
 *
 * - the largest distance difference between two scenes (a shape program
 *   against the GLSL scene it re-expresses), and
 * - each scene's measured distance bound (`gradientStatistics`): the
 *   largest difference quotient over the grid, and a robust value over
 *   height that a few singular layers (a slope that is infinite at a tip)
 *   do not dominate.
 *
 * Both scenes are sampled with their own resolved configuration (defaults
 * through preprocess()) at the first scene's slicing bounds.
 */

import type { FilamentProfile } from '../filament-profiles';
import { STEP_BAND_COUNT } from '../gl/step-bands';
import type { PrinterModel } from '../printer-models';
import { NO_SCENE_OVERRIDES, resolveSceneConfiguration } from '../scene-configuration';
import {
    composeSlicerFragmentSource,
    getSceneControlDefinitions,
    getSceneManifestById,
    getSlicerVertexSource,
} from '../shader-pipeline';
import type { VaseSlicerSettings } from '../slicer/config';
import { GpuFieldSampler } from '../slicer/field-sampler-gpu';

export interface ParityOptions {
    /** Grid columns and rows per layer. Default 192. */
    gridSize?: number;
    /** Layers between the slicing bounds' minY and maxY. Default 96. */
    layers?: number;
}

/** A field's gradient over a grid, by forward differences between unclamped samples. */
export interface MeasuredBound {
    /**
     * The largest difference quotient along the grid's axes and cell diagonals: a lower
     * bound on L. Above the analytic bound, that bound is wrong (or the field jumps).
     */
    max: number;
    /** Where it is, in scene units. */
    maxAt: [number, number, number];
    /**
     * The bound used for marching when there is no analytic one: per layer the largest
     * gradient, the 90th percentile of those over height, and a 25% margin.
     */
    robust: number;
    /**
     * `max` per height band (gl/step-bands.ts), each cell counted in every band
     * its height span touches: the check of the analytic bound per band.
     */
    bandMax: number[];
}

export interface SceneGridSample {
    sceneId: string;
    /** Distances, layer-major then row-major, `layers × gridSize × gridSize`. */
    values: Float32Array;
    bound: MeasuredBound;
}

export interface ParityReport {
    sceneA: string;
    sceneB: string;
    gridSize: number;
    layers: number;
    /** Scene-unit spacing of the grid: x/z within a layer, y between layers. */
    spacing: { xz: number; y: number };
    maxDifference: number;
    /** Where the largest difference is, in scene units. */
    maxDifferenceAt: [number, number, number];
    /** Differences only where either scene is within 0.1 units of its surface. */
    maxDifferenceNearSurface: number;
    boundA: MeasuredBound;
    boundB: MeasuredBound;
}

interface Presets {
    printerModels: PrinterModel[];
    filamentProfiles: FilamentProfile[];
}

export interface Grid {
    settings: VaseSlicerSettings;
    gridSize: number;
    layers: number;
}

export async function measureSceneParity(sceneA: string, sceneB: string, presets: Presets, options: ParityOptions = {}): Promise<ParityReport> {
    const grid = planGrid(sceneA, presets, options);
    const a = await sampleSceneGrid(sceneA, grid, presets);
    const b = await sampleSceneGrid(sceneB, grid, presets);

    const { settings, gridSize, layers } = grid;
    const spacing = gridSpacing(grid);
    let maxDifference = 0;
    let maxDifferenceNearSurface = 0;
    let maxIndex = 0;
    for (let index = 0; index < a.values.length; index++) {
        const difference = Math.abs(a.values[index] - b.values[index]);
        if (difference > maxDifference) {
            maxDifference = difference;
            maxIndex = index;
        }
        if ((Math.abs(a.values[index]) < 0.1 || Math.abs(b.values[index]) < 0.1) && difference > maxDifferenceNearSurface) {
            maxDifferenceNearSurface = difference;
        }
    }
    const layer = Math.floor(maxIndex / (gridSize * gridSize));
    const row = Math.floor((maxIndex % (gridSize * gridSize)) / gridSize);
    const column = maxIndex % gridSize;

    return {
        sceneA,
        sceneB,
        gridSize,
        layers,
        spacing,
        maxDifference,
        maxDifferenceAt: [
            -settings.maxRadius + column * spacing.xz,
            settings.minY + layer * spacing.y,
            -settings.maxRadius + row * spacing.xz,
        ],
        maxDifferenceNearSurface,
        boundA: a.bound,
        boundB: b.bound,
    };
}

/** One scene's measured distance bound on its own slicing bounds, at its default values. */
/** A scene's measured bound at its defaults, beside its analytic one and the bands where the measurement exceeds it. */
export interface SceneBoundCheck {
    measured: MeasuredBound;
    analytic: number | null;
    unknown: string | null;
    /** The analytic bound per height band (null without one). */
    bands: number[] | null;
    /** Bands whose measured gradient exceeds the bound the march uses there (the band's and its neighbours'). */
    overruns: Array<{ band: number; measured: number; bound: number }>;
}

export async function measureSceneBound(sceneId: string, presets: Presets, options: ParityOptions = {}): Promise<SceneBoundCheck> {
    const configuration = resolveScene(sceneId, presets);
    const measured = (await sampleSceneGrid(sceneId, planGrid(sceneId, presets, options), presets)).bound;
    const bands = configuration.shapeBound?.bands?.lipschitz ?? null;
    const overruns: SceneBoundCheck['overruns'] = [];
    bands?.forEach((_, index) => {
        const bound = Math.max(bands[Math.max(0, index - 1)], bands[index], bands[Math.min(bands.length - 1, index + 1)]);
        if (measured.bandMax[index] > bound * 1.02) {
            overruns.push({ band: index, measured: measured.bandMax[index], bound });
        }
    });
    return {
        measured,
        analytic: configuration.shapeBound?.lipschitz ?? null,
        unknown: configuration.shapeBound?.unknown ?? null,
        bands,
        overruns,
    };
}

/** A scene's measured distance bound at the given values (the studio's, drafts included). */
export async function measureDistanceBound(
    sceneId: string,
    settings: VaseSlicerSettings,
    uniformValues: Record<string, number>,
    options: ParityOptions = {},
): Promise<MeasuredBound> {
    const grid: Grid = {
        settings: { ...settings, sliceIsoSnapFactor: 0 },
        gridSize: Math.max(16, Math.round(options.gridSize ?? 128)),
        layers: Math.max(2, Math.round(options.layers ?? 96)),
    };
    return gradientStatistics(await sampleDistances(sceneId, grid, uniformValues), grid);
}

/**
 * Distances on a grid over the slicing bounds (`layers` from minY to maxY,
 * `gridSize`² across ±maxRadius), layer-major then row (z) then column (x),
 * with the given uniform values.
 */
export async function sampleDistances(sceneId: string, grid: Grid, uniformValues: Record<string, number>): Promise<Float32Array> {
    const { settings, gridSize, layers } = grid;
    const spacing = gridSpacing(grid);
    const sampler = new GpuFieldSampler();
    const fragment = composeSlicerFragmentSource(sceneId);
    sampler.setProgramSourcesOverride(getSlicerVertexSource(), fragment, `grid:${sceneId}:${fragment.length}`);
    sampler.setSceneControlState(getSceneControlDefinitions(sceneId), uniformValues);

    const bounds = { minX: -settings.maxRadius, maxX: settings.maxRadius, minZ: -settings.maxRadius, maxZ: settings.maxRadius };
    const values = new Float32Array(layers * gridSize * gridSize);
    try {
        const capacity = sampler.batchCapacity(gridSize);
        for (let first = 0; first < layers; first += capacity) {
            const count = Math.min(capacity, layers - first);
            const pending = sampler.issueBatch(settings, {
                bounds,
                gridSize,
                firstSampleY: settings.minY + first * spacing.y,
                sliceYStep: spacing.y,
                batchLayerCount: count,
            });
            await pending.wait();
            pending.read().forEach((batch, offset) => values.set(batch.field, (first + offset) * gridSize * gridSize));
        }
    } finally {
        sampler.dispose();
    }
    return values;
}

function planGrid(sceneId: string, presets: Presets, options: ParityOptions): Grid {
    return {
        settings: { ...resolveScene(sceneId, presets).settings, sliceIsoSnapFactor: 0 },
        gridSize: Math.max(16, Math.round(options.gridSize ?? 192)),
        layers: Math.max(2, Math.round(options.layers ?? 96)),
    };
}

function gridSpacing(grid: Grid): { xz: number; y: number } {
    return {
        xz: (2 * grid.settings.maxRadius) / (grid.gridSize - 1),
        y: (grid.settings.maxY - grid.settings.minY) / (grid.layers - 1),
    };
}

function resolveScene(sceneId: string, presets: Presets) {
    const scene = getSceneManifestById(sceneId);
    if (!scene) {
        throw new Error(`There is no scene '${sceneId}'.`);
    }
    if (scene.manifestError) {
        throw new Error(`Scene '${sceneId}' manifest: ${scene.manifestError}`);
    }
    const configuration = resolveSceneConfiguration({
        manifest: scene.manifest,
        printerModels: presets.printerModels,
        filamentProfiles: presets.filamentProfiles,
        overrides: NO_SCENE_OVERRIDES,
    });
    if (configuration.preprocessError) {
        throw new Error(`Scene '${sceneId}' preprocess(): ${configuration.preprocessError}`);
    }
    return configuration;
}

export async function sampleSceneGrid(sceneId: string, grid: Grid, presets: Presets): Promise<SceneGridSample> {
    const configuration = resolveScene(sceneId, presets);
    const values = await sampleDistances(sceneId, grid, configuration.uniformValues);
    return { sceneId, values, bound: gradientStatistics(values, grid) };
}

export function gradientStatistics(values: Float32Array, grid: Grid): MeasuredBound {
    const { settings, gridSize, layers } = grid;
    const spacing = gridSpacing(grid);
    // Samples at the clamp limit are not distances; skip differences that touch one.
    const clampLimit = Math.max(settings.hitEpsilon * 8, Math.hypot(2 * settings.maxRadius, 2 * settings.maxRadius)) * 0.999;
    const usable = (value: number): boolean => Math.abs(value) < clampLimit;
    const layerSize = gridSize * gridSize;
    const diagonal = Math.hypot(spacing.xz, spacing.y, spacing.xz);
    const layerMaxima: number[] = [];
    const bandMax = new Array<number>(STEP_BAND_COUNT).fill(0);
    const bandHeight = (settings.maxY - settings.minY) / STEP_BAND_COUNT;
    const bandOf = (y: number): number => Math.min(STEP_BAND_COUNT - 1, Math.max(0, Math.floor((y - settings.minY) / bandHeight)));
    let max = 0;
    let maxAt: [number, number, number] = [0, 0, 0];
    for (let layer = 0; layer < layers - 1; layer++) {
        let layerMax = 0;
        const firstBand = bandOf(settings.minY + layer * spacing.y);
        const lastBand = bandOf(settings.minY + (layer + 1) * spacing.y);
        for (let row = 0; row < gridSize - 1; row++) {
            for (let column = 0; column < gridSize - 1; column++) {
                const index = layer * layerSize + row * gridSize + column;
                // The cell's eight corners: bit 0 = x, bit 1 = z, bit 2 = y.
                const corner = (bits: number): number => values[index + (bits & 1) + ((bits >> 1) & 1) * gridSize + ((bits >> 2) & 1) * layerSize];
                const c = [0, 1, 2, 3, 4, 5, 6, 7].map(corner);
                if (!c.every(usable)) {
                    continue;
                }
                // Along one direction a difference quotient never exceeds L, so the largest of
                // the axes and the four diagonals checks the analytic bound soundly.
                const along = Math.max(
                    Math.abs(c[1] - c[0]) / spacing.xz,
                    Math.abs(c[2] - c[0]) / spacing.xz,
                    Math.abs(c[4] - c[0]) / spacing.y,
                    Math.abs(c[7] - c[0]) / diagonal,
                    Math.abs(c[6] - c[1]) / diagonal,
                    Math.abs(c[5] - c[2]) / diagonal,
                    Math.abs(c[3] - c[4]) / diagonal,
                );
                for (let band = firstBand; band <= lastBand; band++) {
                    bandMax[band] = Math.max(bandMax[band], along);
                }
                if (along > max) {
                    max = along;
                    maxAt = [
                        -settings.maxRadius + column * spacing.xz,
                        settings.minY + layer * spacing.y,
                        -settings.maxRadius + row * spacing.xz,
                    ];
                }
                // The forward-difference vector overestimates |∇d| at creases, which suits a marching bound.
                layerMax = Math.max(layerMax, Math.hypot((c[1] - c[0]) / spacing.xz, (c[4] - c[0]) / spacing.y, (c[2] - c[0]) / spacing.xz));
            }
        }
        layerMaxima.push(layerMax);
    }
    // Over height: each layer's largest gradient, then the 90th percentile of those, so a
    // few singular layers (a profile with an infinite slope at its tip) do not set the pace.
    layerMaxima.sort((a, b) => a - b);
    const percentile = layerMaxima.length > 0 ? layerMaxima[Math.min(layerMaxima.length - 1, Math.floor(layerMaxima.length * 0.9))] : 1;
    return { max, maxAt, robust: Math.max(1, percentile * 1.25), bandMax };
}
