/**
 * The parity tool (SHAPE-AUTHORING-PLAN.md Phase S2): samples scenes on the
 * slicer's GPU grid and reports
 *
 * - the largest distance difference between two scenes (a shape program
 *   against the GLSL scene it re-expresses), and
 * - each scene's measured distance bound: the largest finite-difference
 *   gradient over the grid. A sampled bound can miss a narrow spike, so a
 *   consumer adds a margin.
 *
 * Both scenes are sampled with their own resolved configuration (defaults
 * through preprocess()) at the first scene's slicing bounds.
 */

import type { FilamentProfile } from '../filament-profiles';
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

export interface SceneGridSample {
    sceneId: string;
    /** Distances, layer-major then row-major, `layers × gridSize × gridSize`. */
    values: Float32Array;
    /** Largest |∇d| over the grid, by forward differences between unclamped samples. */
    measuredBound: number;
    /** Where that gradient is, in scene units. */
    measuredBoundAt: [number, number, number];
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
    boundA: number;
    boundB: number;
    boundAtA: [number, number, number];
    boundAtB: [number, number, number];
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
        boundA: a.measuredBound,
        boundB: b.measuredBound,
        boundAtA: a.measuredBoundAt,
        boundAtB: b.measuredBoundAt,
    };
}

/** One scene's measured distance bound on its own slicing bounds. */
export async function measureSceneBound(sceneId: string, presets: Presets, options: ParityOptions = {}): Promise<number> {
    return (await sampleSceneGrid(sceneId, planGrid(sceneId, presets, options), presets)).measuredBound;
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
    const { settings, gridSize, layers } = grid;
    const spacing = gridSpacing(grid);
    const values = await sampleDistances(sceneId, grid, configuration.uniformValues);

    // Samples at the clamp limit are not distances; skip differences that touch one.
    const clampLimit = Math.max(settings.hitEpsilon * 8, Math.hypot(2 * settings.maxRadius, 2 * settings.maxRadius)) * 0.999;
    const usable = (value: number): boolean => Math.abs(value) < clampLimit;
    const layerSize = gridSize * gridSize;
    let measuredBound = 0;
    let measuredBoundAt: [number, number, number] = [0, 0, 0];
    for (let layer = 0; layer < layers - 1; layer++) {
        for (let row = 0; row < gridSize - 1; row++) {
            for (let column = 0; column < gridSize - 1; column++) {
                const index = layer * layerSize + row * gridSize + column;
                const here = values[index];
                const alongX = values[index + 1];
                const alongZ = values[index + gridSize];
                const alongY = values[index + layerSize];
                if (!usable(here) || !usable(alongX) || !usable(alongZ) || !usable(alongY)) {
                    continue;
                }
                const gradient = Math.hypot(
                    (alongX - here) / spacing.xz,
                    (alongY - here) / spacing.y,
                    (alongZ - here) / spacing.xz,
                );
                if (gradient > measuredBound) {
                    measuredBound = gradient;
                    measuredBoundAt = [
                        -settings.maxRadius + column * spacing.xz,
                        settings.minY + layer * spacing.y,
                        -settings.maxRadius + row * spacing.xz,
                    ];
                }
            }
        }
    }
    return { sceneId, values, measuredBound, measuredBoundAt };
}
