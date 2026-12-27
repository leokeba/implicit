/**
 * The paths printed around and inside the first layers, planned from the
 * finished spiral: brim loops and the concentric fill of solid bottoms. The
 * G-code builder emits them and the preview draws them.
 */

import type { VaseSlicerSettings } from './config';
import { decimateClosedLoop, offsetOutline, offsetRegion, type Point2 } from './polygon-offset';
import type { ToolpathPoint, VaseToolpath } from './types';

/** A closed 2D loop in bed coordinates (X, Y = the toolpath's X, Z). */
export type SupportLoop2D = Array<{ x: number; y: number }>;

/**
 * Groups the points of each solid bottom layer into that layer's perimeter
 * ring. Only the flat layers below `bottomLayers` get concentric fill.
 */
export function collectBottomLayerRings(
    toolpath: VaseToolpath,
    settings: VaseSlicerSettings,
): Map<number, ToolpathPoint[]> {
    const rings = new Map<number, ToolpathPoint[]>();
    if (settings.bottomLayers <= 0) {
        return rings;
    }

    for (const point of toolpath.points) {
        if (point.layer >= settings.bottomLayers) {
            break;
        }
        const ring = rings.get(point.layer);
        if (ring) {
            ring.push(point);
        } else {
            rings.set(point.layer, [point]);
        }
    }

    return rings;
}

/**
 * Brim loops for the first layer, in print order (outermost first).
 *
 * Each ring is grown from the one inside it by a line width rather than from
 * the outline by its full distance; see polygon-offset.ts for why that is
 * both exact and cheap. A ring can come back as several loops - an inlet in
 * the first layer pinching shut leaves its chamber as a hole - and every
 * loop of a ring is printed.
 */
export function buildBrimLoopSet(toolpath: VaseToolpath, settings: VaseSlicerSettings): SupportLoop2D[] {
    const lineWidth = Math.max(0.01, settings.firstLayerLineWidth);
    const brimLoops = Math.floor(settings.brimWidthMm / lineWidth);
    const brimGap = Math.max(0, settings.brimGapMm);
    if (brimLoops <= 0 || toolpath.pointsPerLayer < 3) {
        return [];
    }

    const firstLayer = toolpath.points.filter((point) => point.layer === 0);
    if (firstLayer.length < 3) {
        return [];
    }

    const options = { minArea: lineWidth * lineWidth, maxStep: lineWidth };
    const rings: Point2[][][] = [];
    let ring = offsetOutline(bedOutline(firstLayer), lineWidth + brimGap, options);
    for (let loopIndex = 0; loopIndex < brimLoops && ring.length > 0; loopIndex++) {
        rings.push(ring);
        ring = offsetRegion(ring, lineWidth, options);
    }

    return rings.reverse().flat();
}

/**
 * Concentric inward fill loops for one solid bottom layer, outermost first.
 *
 * The first ring sits 0.9 line widths inside the perimeter for a slight
 * overlap, and each further ring shrinks the last by a line width, so the
 * spacing between neighbouring rings is exact wherever the outline goes. A
 * ring that pinches through a narrow waist comes back as two islands, both
 * printed; the fill ends when nothing larger than a couple of bead
 * cross-sections is left.
 */
export function buildBottomFillLoopSet(
    ring: ToolpathPoint[],
    layerIndex: number,
    settings: VaseSlicerSettings,
): SupportLoop2D[] {
    if (ring.length < 3) {
        return [];
    }

    const fillLineWidth = layerIndex === 0 ? settings.firstLayerLineWidth : settings.lineWidth;
    const options = { minArea: fillLineWidth * fillLineWidth * 2, maxStep: fillLineWidth };
    // Interior fill does not need surface resolution; coarse segments keep
    // the G-code size proportional to fill area.
    const fillSegmentMm = Math.max(0.8, settings.targetSegmentMm);
    const coarsen = (loops: Point2[][]) => loops.map((loop) => decimateClosedLoop(loop, fillSegmentMm));

    const loops: SupportLoop2D[] = [];
    let current = coarsen(offsetOutline(bedOutline(ring), -fillLineWidth * 0.9, options));
    for (let step = 0; step < 512 && current.length > 0; step++) {
        loops.push(...current);
        current = coarsen(offsetRegion(current, -fillLineWidth, options));
    }

    return loops;
}

/** A toolpath ring as a closed outline in bed coordinates (X, Y = the toolpath's X, Z). */
function bedOutline(points: ToolpathPoint[]): Point2[] {
    return points.map((point) => ({ x: point.x, y: point.z }));
}
