<script lang="ts">
    import { onDestroy } from 'svelte';
    import type { CameraState } from '../core/renderer/types';
    import type { ShapeHandle, Vec3 } from '../core/shape/handles';

    interface Props {
        handles: ShapeHandle[];
        camera: () => CameraState | null;
        /** A drag in progress: the driver's new value, nothing written. */
        onPreview: (handle: ShapeHandle, value: number) => void;
        /** A finished drag; `step` is the resolution the driver is written at. */
        onCommit: (handle: ShapeHandle, value: number, step: number) => void | Promise<void>;
        onCancel: (handle: ShapeHandle) => void;
    }

    let { handles, camera, onPreview, onCommit, onCancel }: Props = $props();

    /** Screen length of an axis arrow, CSS pixels. */
    const ARROW = 56;
    /** Screen radius of a rotate ring, CSS pixels. */
    const RING = 64;
    const RING_SEGMENTS = 64;

    /** A ring in the scene: its centre, unit normal and in-plane basis (u × v = normal), and radius. */
    interface Ring {
        centre: Vec3;
        normal: Vec3;
        u: Vec3;
        v: Vec3;
        radius: number;
    }

    interface Projected {
        handle: ShapeHandle;
        origin: [number, number];
        at: [number, number];
        /** Screen pixels per scene unit along the handle's axis. */
        direction: [number, number];
        tip: [number, number];
        /** For an angle handle: the ring, and its outline on screen. */
        ring: Ring | null;
        outline: string;
    }

    let element: HTMLElement | undefined = $state();
    let projected: Projected[] = $state([]);
    let drag: {
        handle: ShapeHandle;
        pointerId: number;
        start: [number, number];
        direction: [number, number];
        delta: number;
        /** The unrounded quantity change, accumulated by ring drags. */
        rawDelta: number;
        unit: number;
        /** An angle drag: the ring and the pointer's last angle on it, radians. */
        ring: Ring | null;
        angle: number;
    } | null = $state(null);
    /** A committed drag, held where it ended until the rebuilt handle carries the written value. */
    let settled: { id: string; value: number; delta: number; handle: ShapeHandle } | null = null;
    let frame: number | null = null;
    let lastKey = '';

    // Re-projects every frame while there are handles: the camera moves under them.
    $effect(() => {
        if (handles.length === 0) {
            projected = [];
            lastKey = '';
            return;
        }
        const loop = (): void => {
            project();
            frame = requestAnimationFrame(loop);
        };
        loop();
        return () => {
            if (frame !== null) {
                cancelAnimationFrame(frame);
                frame = null;
            }
        };
    });

    onDestroy(() => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', end);
        window.removeEventListener('pointercancel', end);
    });

    function project(): void {
        const state = camera();
        const box = element?.getBoundingClientRect();
        if (!state || !box || box.width === 0) {
            return;
        }
        const key = JSON.stringify([state.position, state.forward, box.width, box.height, drag?.delta ?? null, settled?.delta ?? null, handles.map((handle) => handle.id + handle.value)]);
        if (key === lastKey) {
            return;
        }
        lastKey = key;
        const toScreen = makeProjection(state, box.width, box.height);
        const next: Projected[] = [];
        if (settled && !handles.some((handle) => handle.id === settled!.id && handle.value === settled!.value)) {
            settled = null;
        }
        for (const handle of handles) {
            const dragging = drag && drag.handle.id === handle.id ? drag : settled && settled.id === handle.id ? settled : null;
            if (handle.kind === 'angle') {
                // A ring stays put while its angle is dragged: the model turns inside it.
                const source = dragging ? dragging.handle : handle;
                const item = projectRing(handle, source, toScreen);
                if (item) {
                    next.push(item);
                }
                continue;
            }
            // The dragged handle follows the pointer from where the drag began.
            const source = dragging ? dragging.handle : handle;
            const moved = dragging ? dragging.delta : 0;
            const origin = handle.kind === 'axis' ? offset(source.origin, source.axis, moved) : source.origin;
            const at = offset(source.position, source.axis, moved);
            const a = toScreen(at);
            const b = toScreen(offset(at, source.axis, 1e-3));
            const o = toScreen(origin);
            if (!a || !b || !o) {
                continue;
            }
            const direction: [number, number] = [(b[0] - a[0]) / 1e-3, (b[1] - a[1]) / 1e-3];
            const length = Math.hypot(direction[0], direction[1]);
            const tip: [number, number] = length > 1e-6
                ? [a[0] + (direction[0] / length) * ARROW, a[1] + (direction[1] / length) * ARROW]
                : a;
            next.push({ handle, origin: o, at: a, direction, tip, ring: null, outline: '' });
        }
        projected = next;
    }

    /** A rotate ring about the handle's normal, about RING pixels across at its centre. */
    function projectRing(handle: ShapeHandle, source: ShapeHandle, toScreen: (point: Vec3) => [number, number] | null): Projected | null {
        const centre = source.position;
        const normal = source.axis;
        const helper: Vec3 = Math.abs(normal[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
        const u = normalized(cross(normal, helper));
        const v = cross(normal, u);
        const c = toScreen(centre);
        const pu = toScreen(offset(centre, u, 1e-3));
        const pv = toScreen(offset(centre, v, 1e-3));
        if (!c || !pu || !pv) {
            return null;
        }
        const pixelsPerUnit = Math.max(Math.hypot(pu[0] - c[0], pu[1] - c[1]), Math.hypot(pv[0] - c[0], pv[1] - c[1])) / 1e-3;
        if (pixelsPerUnit < 1e-6) {
            return null;
        }
        const ring: Ring = { centre, normal, u, v, radius: RING / pixelsPerUnit };
        const points: string[] = [];
        let grip: [number, number] | null = null;
        for (let index = 0; index <= RING_SEGMENTS; index++) {
            const angle = (index / RING_SEGMENTS) * Math.PI * 2;
            const point = toScreen(ringPoint(ring, angle));
            if (!point) {
                continue;
            }
            points.push(`${points.length === 0 ? 'M' : 'L'}${point[0].toFixed(1)} ${point[1].toFixed(1)}`);
            // The readout sits at the ring's topmost point on screen.
            if (!grip || point[1] < grip[1]) {
                grip = point;
            }
        }
        return { handle, origin: c, at: grip ?? c, direction: [0, 0], tip: c, ring, outline: points.join(' ') };
    }

    function ringPoint(ring: Ring, angle: number): Vec3 {
        const cos = Math.cos(angle) * ring.radius;
        const sin = Math.sin(angle) * ring.radius;
        return [
            ring.centre[0] + ring.u[0] * cos + ring.v[0] * sin,
            ring.centre[1] + ring.u[1] * cos + ring.v[1] * sin,
            ring.centre[2] + ring.u[2] * cos + ring.v[2] * sin,
        ];
    }

    /** The pointer's angle on a ring's plane (anticlockwise about its normal), or null when the plane is edge-on. */
    function pointerAngle(ring: Ring, clientX: number, clientY: number): number | null {
        const state = camera();
        const box = element?.getBoundingClientRect();
        if (!state || !box || box.width === 0) {
            return null;
        }
        const aspect = box.width / box.height;
        const focal = state.focalLength * Math.min(aspect, 1);
        const x = ((clientX - box.left) / box.width) * 2 - 1;
        const y = 1 - ((clientY - box.top) / box.height) * 2;
        const ray: Vec3 = [0, 1, 2].map((index) => {
            const axis = (['x', 'y', 'z'] as const)[index];
            return state.forward[axis] + state.right[axis] * ((x * aspect) / focal) + state.up[axis] * (y / focal);
        }) as Vec3;
        const facing = ray[0] * ring.normal[0] + ray[1] * ring.normal[1] + ray[2] * ring.normal[2];
        if (Math.abs(facing) < 1e-3 * Math.hypot(...ray)) {
            return null;
        }
        const toCentre: Vec3 = [ring.centre[0] - state.position.x, ring.centre[1] - state.position.y, ring.centre[2] - state.position.z];
        const t = (toCentre[0] * ring.normal[0] + toCentre[1] * ring.normal[1] + toCentre[2] * ring.normal[2]) / facing;
        const hit: Vec3 = [
            state.position.x + ray[0] * t - ring.centre[0],
            state.position.y + ray[1] * t - ring.centre[1],
            state.position.z + ray[2] * t - ring.centre[2],
        ];
        return Math.atan2(
            hit[0] * ring.v[0] + hit[1] * ring.v[1] + hit[2] * ring.v[2],
            hit[0] * ring.u[0] + hit[1] * ring.u[1] + hit[2] * ring.u[2],
        );
    }

    function cross(a: Vec3, b: Vec3): Vec3 {
        return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    }

    function normalized(a: Vec3): Vec3 {
        const length = Math.hypot(a[0], a[1], a[2]) || 1;
        return [a[0] / length, a[1] / length, a[2] / length];
    }

    /** Scene point to overlay pixels, through the renderer's pinhole camera. */
    function makeProjection(state: CameraState, width: number, height: number): (point: Vec3) => [number, number] | null {
        const aspect = width / height;
        const focal = state.focalLength * Math.min(aspect, 1);
        return (point) => {
            const v: Vec3 = [point[0] - state.position.x, point[1] - state.position.y, point[2] - state.position.z];
            const z = dot(v, state.forward);
            if (z <= 1e-4) {
                return null;
            }
            const u = (dot(v, state.right) * focal) / (z * aspect);
            const w = (dot(v, state.up) * focal) / z;
            return [(u + 1) * 0.5 * width, (1 - w) * 0.5 * height];
        };
    }

    function dot(a: Vec3, b: { x: number; y: number; z: number }): number {
        return a[0] * b.x + a[1] * b.y + a[2] * b.z;
    }

    function offset(point: Vec3, axis: Vec3, amount: number): Vec3 {
        return [point[0] + axis[0] * amount, point[1] + axis[1] * amount, point[2] + axis[2] * amount];
    }

    function start(event: PointerEvent, item: Projected): void {
        if (event.button !== 0) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        const coefficient = Math.abs(item.handle.driver.coefficient) || 1;
        let unit: number;
        let angle = 0;
        if (item.ring) {
            const at = pointerAngle(item.ring, event.clientX, event.clientY);
            if (at === null) {
                return;
            }
            angle = at;
            // About one screen pixel of arc, in degrees of the driver.
            unit = Math.pow(10, Math.floor(Math.log10(180 / (Math.PI * RING * coefficient))));
        } else {
            const pixelsPerUnit = Math.hypot(item.direction[0], item.direction[1]);
            if (pixelsPerUnit < 1e-6) {
                return;
            }
            // About one screen pixel of the driver, as a power of ten.
            unit = Math.pow(10, Math.floor(Math.log10(1 / (pixelsPerUnit * coefficient))));
        }
        drag = {
            handle: item.handle,
            pointerId: event.pointerId,
            start: [event.clientX, event.clientY],
            direction: item.direction,
            delta: 0,
            rawDelta: 0,
            unit,
            ring: item.ring,
            angle,
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', end);
        window.addEventListener('pointercancel', end);
    }

    /** The driver's value for a quantity change of `delta`, rounded to the drag's unit. */
    function driverValue(handle: ShapeHandle, delta: number, unit: number): number {
        const raw = handle.driver.value + delta / handle.driver.coefficient;
        return Number((Math.round(raw / unit) * unit).toPrecision(12));
    }

    function move(event: PointerEvent): void {
        if (!drag || event.pointerId !== drag.pointerId) {
            return;
        }
        let delta: number;
        let angle = drag.angle;
        if (drag.ring) {
            const at = pointerAngle(drag.ring, event.clientX, event.clientY);
            if (at === null) {
                return;
            }
            // Unwrapped, so a drag can go round more than once.
            let turn = at - drag.angle;
            turn -= Math.round(turn / (2 * Math.PI)) * 2 * Math.PI;
            angle = at;
            delta = drag.rawDelta + (turn * 180) / Math.PI;
        } else {
            const dx = event.clientX - drag.start[0];
            const dy = event.clientY - drag.start[1];
            const [px, py] = drag.direction;
            delta = (dx * px + dy * py) / (px * px + py * py);
        }
        const rawDelta = delta;
        const { handle } = drag;
        if (handle.min !== null) {
            delta = Math.max(delta, handle.min - handle.value);
        }
        // Snap the quantity to what the rounded driver gives, so the handle sits where the file will.
        const value = driverValue(handle, delta, drag.unit);
        drag = { ...drag, delta: (value - handle.driver.value) * handle.driver.coefficient, rawDelta, angle };
        onPreview(handle, value);
    }

    function end(event: PointerEvent): void {
        if (!drag || event.pointerId !== drag.pointerId) {
            return;
        }
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', end);
        window.removeEventListener('pointercancel', end);
        const finished = drag;
        drag = null;
        const value = driverValue(finished.handle, finished.delta, finished.unit);
        if (value === finished.handle.driver.value) {
            onCancel(finished.handle);
        } else {
            const held = { id: finished.handle.id, value: finished.handle.value, delta: finished.delta, handle: finished.handle };
            settled = held;
            // A write that never lands (refused, or the same text) must not leave the handle astray.
            setTimeout(() => {
                if (settled === held) {
                    settled = null;
                    lastKey = '';
                }
            }, 2000);
            void onCommit(finished.handle, value, finished.unit);
        }
    }

    function readout(item: Projected): string {
        const active = drag && drag.handle.id === item.handle.id ? drag : null;
        // From the value the drag began at: a uniform's preview rebuilds the handle with the new value already in.
        const value = active ? active.handle.value + active.delta : item.handle.value;
        return `${item.handle.label} = ${Number(value.toPrecision(4))}${item.handle.kind === 'angle' ? '°' : ''}`;
    }
</script>

<div class="shape-handles" bind:this={element} aria-hidden={handles.length === 0}>
    {#if projected.length > 0}
        <svg>
            {#each projected as item (item.handle.id)}
                {@const active = drag?.handle.id === item.handle.id}
                {#if item.ring}
                    <!-- svelte-ignore a11y_no_static_element_interactions -->
                    <g
                        class="handle ring"
                        class:is-active={active}
                        data-axis={item.handle.axisName}
                        data-handle={item.handle.id}
                        onpointerdown={(event) => start(event, item)}
                    >
                        <path d={item.outline} class="ring-hit" />
                        <path d={item.outline} class="ring-line" />
                        <title>{readout(item)}</title>
                    </g>
                {:else if item.handle.kind === 'axis'}
                    <line class="handle-guide" data-axis={item.handle.axisName} x1={item.at[0]} y1={item.at[1]} x2={item.tip[0]} y2={item.tip[1]} />
                    <!-- svelte-ignore a11y_no_static_element_interactions -->
                    <g
                        class="handle"
                        class:is-active={active}
                        data-axis={item.handle.axisName}
                        data-handle={item.handle.id}
                        onpointerdown={(event) => start(event, item)}
                    >
                        <circle cx={item.tip[0]} cy={item.tip[1]} r="11" class="handle-hit" />
                        <circle cx={item.tip[0]} cy={item.tip[1]} r="5" class="handle-tip" />
                        <title>{readout(item)}</title>
                    </g>
                {:else}
                    <line class="handle-guide" x1={item.origin[0]} y1={item.origin[1]} x2={item.at[0]} y2={item.at[1]} />
                    <!-- svelte-ignore a11y_no_static_element_interactions -->
                    <g
                        class="handle"
                        class:is-active={active}
                        data-kind={item.handle.kind}
                        data-handle={item.handle.id}
                        onpointerdown={(event) => start(event, item)}
                    >
                        <circle cx={item.at[0]} cy={item.at[1]} r="11" class="handle-hit" />
                        <rect x={item.at[0] - 4.5} y={item.at[1] - 4.5} width="9" height="9" class="handle-tip" />
                        <title>{readout(item)}</title>
                    </g>
                {/if}
                {#if active}
                    <text class="handle-readout" x={item.at[0] + 12} y={item.at[1] - 12}>{readout(item)}</text>
                {/if}
            {/each}
        </svg>
    {/if}
</div>

<style>
    .shape-handles {
        position: absolute;
        inset: 0;
        z-index: 4;
        pointer-events: none;
    }

    svg {
        width: 100%;
        height: 100%;
        overflow: visible;
    }

    .handle-guide {
        stroke: rgb(255 255 255 / 55%);
        stroke-width: 1.5;
        stroke-dasharray: 3 3;
    }

    .handle-guide[data-axis='x'] {
        stroke: #ff6b6b;
        stroke-dasharray: none;
    }

    .handle-guide[data-axis='y'] {
        stroke: #6bd36b;
        stroke-dasharray: none;
    }

    .handle-guide[data-axis='z'] {
        stroke: #6b9bff;
        stroke-dasharray: none;
    }

    .handle {
        pointer-events: auto;
        cursor: grab;
    }

    .handle.is-active {
        cursor: grabbing;
    }

    .handle-hit {
        fill: transparent;
    }

    .handle-tip {
        fill: #ff9429;
        stroke: #1b1d22;
        stroke-width: 1.5;
    }

    .handle[data-axis='x'] .handle-tip {
        fill: #ff6b6b;
    }

    .handle[data-axis='y'] .handle-tip {
        fill: #6bd36b;
    }

    .handle[data-axis='z'] .handle-tip {
        fill: #6b9bff;
    }

    .ring-hit {
        fill: none;
        stroke: transparent;
        stroke-width: 12;
    }

    .ring-line {
        fill: none;
        stroke-width: 2;
        opacity: 0.8;
    }

    .ring[data-axis='x'] .ring-line {
        stroke: #ff6b6b;
    }

    .ring[data-axis='y'] .ring-line {
        stroke: #6bd36b;
    }

    .ring[data-axis='z'] .ring-line {
        stroke: #6b9bff;
    }

    .ring:hover .ring-line,
    .ring.is-active .ring-line {
        stroke-width: 3;
        opacity: 1;
    }

    .handle:hover .handle-tip,
    .handle.is-active .handle-tip {
        stroke: #fff;
        stroke-width: 2;
    }

    .handle-readout {
        fill: #fff;
        font: 600 12px var(--font-mono);
        paint-order: stroke;
        stroke: rgb(0 0 0 / 70%);
        stroke-width: 3px;
    }
</style>
