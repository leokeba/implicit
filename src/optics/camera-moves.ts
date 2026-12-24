/**
 * Moving a camera sensor by hand: orbit, pan and dolly about the point it
 * looks at, with the viewport's conventions (yaw about +Y, right = up ×
 * forward). Each returns a new camera; the picture stays level.
 */

import type { Vec3 } from './geometry/contract';
import type { CameraSensorSpec } from './world/types';

/** How close to straight up or down an orbit goes, radians. */
const PITCH_LIMIT = 1.5;

/** A camera as camera({...}) takes it. */
export interface CameraView {
    position: Vec3;
    target: Vec3;
    up: Vec3;
    fovDeg: number;
}

export function cameraView(camera: CameraSensorSpec): CameraView {
    return { position: camera.position, target: target(camera), up: camera.up, fovDeg: camera.fovDeg };
}

function target(camera: CameraSensorSpec): Vec3 {
    return [0, 1, 2].map((axis) => camera.position[axis] + camera.forward[axis] * camera.distanceMm) as Vec3;
}

export function orbitCamera(camera: CameraSensorSpec, yaw: number, pitch: number): CameraSensorSpec {
    // From the right axis, which stays defined when looking straight down.
    const heading = Math.atan2(-camera.right[2], camera.right[0]) + yaw;
    const tilt = Math.max(-PITCH_LIMIT, Math.min(PITCH_LIMIT, Math.asin(Math.max(-1, Math.min(1, camera.forward[1]))) + pitch));
    const [ch, sh, ct, st] = [Math.cos(heading), Math.sin(heading), Math.cos(tilt), Math.sin(tilt)];
    const forward: Vec3 = [ct * sh, st, ct * ch];
    const pivot = target(camera);
    return {
        ...camera,
        position: [0, 1, 2].map((axis) => pivot[axis] - forward[axis] * camera.distanceMm) as Vec3,
        forward,
        right: [ch, 0, -sh],
        up: [-st * sh, ct, -st * ch],
    };
}

/** Moves the camera and its target sideways; the shifts are in picture heights at the target. */
export function panCamera(camera: CameraSensorSpec, right: number, up: number): CameraSensorSpec {
    const height = 2 * camera.distanceMm * Math.tan((camera.fovDeg * Math.PI) / 360);
    return {
        ...camera,
        position: [0, 1, 2].map((axis) => camera.position[axis] + (camera.right[axis] * right + camera.up[axis] * up) * height) as Vec3,
    };
}

/** Scales the distance to the target. */
export function dollyCamera(camera: CameraSensorSpec, factor: number): CameraSensorSpec {
    const distanceMm = Math.max(1, Math.min(1e6, camera.distanceMm * factor));
    const pivot = target(camera);
    return {
        ...camera,
        distanceMm,
        position: [0, 1, 2].map((axis) => pivot[axis] - camera.forward[axis] * distanceMm) as Vec3,
    };
}
