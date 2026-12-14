/**
 * The model's silhouette for the curve editor (SHAPE-AUTHORING-PLAN.md
 * Phase S5): its outer radius at each height, sampled on the slicer's GPU
 * grid with the scene's current values. Inside a cell the surface is at
 * least |d| further out, so each layer's radius is the largest r + |d| over
 * the cells inside the model: exact for a cylinder, close for anything
 * whose nearest surface points outward.
 */

import type { VaseSlicerSettings } from '../slicer/config';
import { sampleDistances } from './parity';

export interface SceneSilhouette {
    /** Layer heights, bottom to top, in scene units. */
    heights: number[];
    /** Outer radius at each height (scene units); null where the model has no material. */
    radii: Array<number | null>;
    /** Millimetres per scene unit. */
    modelScale: number;
}

export async function measureSilhouette(
    sceneId: string,
    settings: VaseSlicerSettings,
    uniformValues: Record<string, number>,
    options: { layers?: number; gridSize?: number } = {},
): Promise<SceneSilhouette> {
    const layers = options.layers ?? 96;
    const gridSize = options.gridSize ?? 96;
    const grid = { settings: { ...settings, sliceIsoSnapFactor: 0 }, gridSize, layers };
    const values = await sampleDistances(sceneId, grid, uniformValues);

    const spacing = (2 * settings.maxRadius) / (gridSize - 1);
    const layerStep = (settings.maxY - settings.minY) / (layers - 1);
    const heights: number[] = [];
    const radii: Array<number | null> = [];
    for (let layer = 0; layer < layers; layer++) {
        let radius: number | null = null;
        for (let row = 0; row < gridSize; row++) {
            const z = -settings.maxRadius + row * spacing;
            for (let column = 0; column < gridSize; column++) {
                const distance = values[(layer * gridSize + row) * gridSize + column];
                if (!(distance < 0)) {
                    continue;
                }
                const x = -settings.maxRadius + column * spacing;
                const reach = Math.min(Math.hypot(x, z) - distance, settings.maxRadius);
                radius = radius === null ? reach : Math.max(radius, reach);
            }
        }
        heights.push(settings.minY + layer * layerStep);
        radii.push(radius);
    }
    return { heights, radii, modelScale: settings.modelScale };
}
