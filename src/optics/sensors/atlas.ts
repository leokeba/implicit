/**
 * Every sensor's bins share one float atlas (OPTICS-PLAN.md section 4.9):
 * sensors are stacked in rows, in the world's order, each in its own
 * rectangle. The splat pass places each photon in its sensor's rectangle and
 * the readout slices the folded atlas back apart.
 */

import { sensorBinGrid, type SensorSpec } from '../world/types';

export interface AtlasSlot {
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface AtlasLayout {
    width: number;
    height: number;
    /** One rectangle per sensor, in the world's order. */
    slots: AtlasSlot[];
}

export function layoutAtlas(sensors: SensorSpec[]): AtlasLayout {
    let y = 0;
    let width = 1;
    const slots = sensors.map((sensor) => {
        const [binsWidth, binsHeight] = sensorBinGrid(sensor);
        const slot = { x: 0, y, width: binsWidth, height: binsHeight };
        y += binsHeight;
        width = Math.max(width, binsWidth);
        return slot;
    });
    return { width, height: Math.max(1, y), slots };
}
