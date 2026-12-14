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

    interface Projected {
        handle: ShapeHandle;
        origin: [number, number];
        at: [number, number];
        /** Screen pixels per scene unit along the handle's axis. */
        direction: [number, number];
        tip: [number, number];
    }

    let element: HTMLElement | undefined = $state();
    let projected: Projected[] = $state([]);
    let drag: {
        handle: ShapeHandle;
        pointerId: number;
        start: [number, number];
        direction: [number, number];
        delta: number;
        unit: number;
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
            next.push({ handle, origin: o, at: a, direction, tip });
        }
        projected = next;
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
        const pixelsPerUnit = Math.hypot(item.direction[0], item.direction[1]);
        if (pixelsPerUnit < 1e-6) {
            return;
        }
        // About one screen pixel of the driver, as a power of ten.
        const coefficient = Math.abs(item.handle.driver.coefficient) || 1;
        const unit = Math.pow(10, Math.floor(Math.log10(1 / (pixelsPerUnit * coefficient))));
        drag = {
            handle: item.handle,
            pointerId: event.pointerId,
            start: [event.clientX, event.clientY],
            direction: item.direction,
            delta: 0,
            unit,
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
        const dx = event.clientX - drag.start[0];
        const dy = event.clientY - drag.start[1];
        const [px, py] = drag.direction;
        let delta = (dx * px + dy * py) / (px * px + py * py);
        const { handle } = drag;
        if (handle.min !== null) {
            delta = Math.max(delta, handle.min - handle.value);
        }
        // Snap the quantity to what the rounded driver gives, so the handle sits where the file will.
        const value = driverValue(handle, delta, drag.unit);
        drag = { ...drag, delta: (value - handle.driver.value) * handle.driver.coefficient };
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

    function axisName(axis: Vec3): string {
        return axis[0] ? 'x' : axis[1] ? 'y' : 'z';
    }

    function readout(item: Projected): string {
        const active = drag && drag.handle.id === item.handle.id ? drag : null;
        const value = item.handle.value + (active?.delta ?? 0);
        return `${item.handle.label} = ${Number(value.toPrecision(4))}`;
    }
</script>

<div class="shape-handles" bind:this={element} aria-hidden={handles.length === 0}>
    {#if projected.length > 0}
        <svg>
            {#each projected as item (item.handle.id)}
                {@const active = drag?.handle.id === item.handle.id}
                {#if item.handle.kind === 'axis'}
                    <line class="handle-guide" data-axis={axisName(item.handle.axis)} x1={item.at[0]} y1={item.at[1]} x2={item.tip[0]} y2={item.tip[1]} />
                    <!-- svelte-ignore a11y_no_static_element_interactions -->
                    <g
                        class="handle"
                        class:is-active={active}
                        data-axis={axisName(item.handle.axis)}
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
