<script lang="ts">
    import { evaluateCurve, MAX_CURVE_POINTS, MIN_CURVE_POINTS, type CurvePoint } from '../../core/curves';
    import type { SceneCurveView } from '../../studio/types';

    interface Props {
        curve: SceneCurveView;
        /** A drag in progress: uniforms only, nothing written. */
        onPreview: (points: CurvePoint[]) => void;
        /** A finished edit, to be written into the manifest. */
        onCommit: (points: CurvePoint[]) => void | Promise<void>;
        /** A drag that ended where it started: drop whatever it previewed. */
        onCancel: () => void;
        /**
         * The model's outer radius behind the curve, by curve t (its own
         * scale across the plot, labelled on top in `unit`).
         */
        backdrop?: { points: Array<[number, number | null]>; maxRadius: number; unitScale: number; unit: string } | null;
        /** The caption under the title; the default explains the manifest write. */
        caption?: string;
    }

    let { curve, onPreview, onCommit, onCancel, backdrop = null, caption }: Props = $props();
    const clipId = `curve-clip-${Math.random().toString(36).slice(2)}`;

    // Height runs up the panel (t), the value across it: the profile reads
    // like the side of the part it shapes.
    const WIDTH = 300;
    const HEIGHT = 220;
    const PAD = { left: 40, right: 12, top: 18, bottom: 22 };
    const PLOT_W = WIDTH - PAD.left - PAD.right;
    const PLOT_H = HEIGHT - PAD.top - PAD.bottom;
    const SAMPLES = 120;

    interface Domain {
        t: [number, number];
        v: [number, number];
    }

    let svg: SVGSVGElement | undefined = $state();
    let draft: CurvePoint[] | null = $state(null);
    let dragIndex: number | null = $state(null);
    let frozenDomain: Domain | null = $state(null);
    // The file's points when the drag began: `curve.points` echoes the
    // previewed draft back while dragging, so it cannot tell what changed.
    let dragStartPoints: CurvePoint[] = [];
    let previewFrame: number | null = null;

    const points = $derived(draft ?? curve.points);
    // Frozen during a drag, so the scale does not move under the pointer.
    const domain = $derived(frozenDomain ?? measureDomain(curve.points));
    const tResolution = $derived(niceStep(domain.t[1] - domain.t[0]));
    const vResolution = $derived(niceStep(domain.v[1] - domain.v[0]));

    const path = $derived.by(() => {
        const [t0, t1] = domain.t;
        const coords: string[] = [];
        for (let index = 0; index <= SAMPLES; index++) {
            const t = t0 + ((t1 - t0) * index) / SAMPLES;
            coords.push(`${toX(evaluateCurve(points, curve.interpolation, t)).toFixed(1)},${toY(t).toFixed(1)}`);
        }
        return `M${coords.join('L')}`;
    });

    // The silhouette: one closed outline per run of heights with material.
    const backdropPath = $derived.by(() => {
        if (!backdrop || backdrop.maxRadius <= 0) {
            return '';
        }
        const toBackdropX = (radius: number): number => PAD.left + (radius / backdrop.maxRadius) * PLOT_W;
        const runs: Array<Array<[number, number]>> = [];
        let run: Array<[number, number]> = [];
        for (const [t, radius] of backdrop.points) {
            if (radius === null) {
                if (run.length > 0) {
                    runs.push(run);
                }
                run = [];
            } else {
                run.push([t, radius]);
            }
        }
        if (run.length > 0) {
            runs.push(run);
        }
        return runs.map((points) => {
            const edge = points.map(([t, radius]) => `${toBackdropX(radius).toFixed(1)},${toY(t).toFixed(1)}`);
            return `M${PAD.left},${toY(points[0][0]).toFixed(1)}L${edge.join('L')}L${PAD.left},${toY(points[points.length - 1][0]).toFixed(1)}Z`;
        }).join('');
    });

    function measureDomain(source: CurvePoint[]): Domain {
        const ts = source.map(([t]) => t);
        const vs = source.map(([, value]) => value);
        const tSpan = ts[ts.length - 1] - ts[0];
        const tPad = tSpan * 0.06;

        const vLow = Math.min(...vs);
        const vHigh = Math.max(...vs);
        const vSpan = Math.max(vHigh - vLow, Math.abs(vHigh) * 0.5, 1e-3);
        let low = curve.min ?? vLow - vSpan * 0.25;
        let high = curve.max ?? vHigh + vSpan * 0.25;
        if (curve.min !== null && curve.max === null) {
            high = Math.max(high, low + vSpan);
        }
        if (curve.max !== null && curve.min === null) {
            low = Math.min(low, high - vSpan);
        }
        return { t: [ts[0] - tPad, ts[ts.length - 1] + tPad], v: [low, high] };
    }

    /** About a thousandth of `span`, as a power of ten. */
    function niceStep(span: number): number {
        return Math.pow(10, Math.floor(Math.log10(Math.max(span, 1e-9))) - 3);
    }

    function toX(value: number): number {
        const [low, high] = domain.v;
        return PAD.left + ((value - low) / (high - low)) * PLOT_W;
    }

    function toY(t: number): number {
        const [low, high] = domain.t;
        return PAD.top + PLOT_H - ((t - low) / (high - low)) * PLOT_H;
    }

    function fromPointer(event: PointerEvent | MouseEvent): CurvePoint | null {
        const matrix = svg?.getScreenCTM();
        if (!svg || !matrix) {
            return null;
        }
        const local = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
        const [tLow, tHigh] = domain.t;
        const [vLow, vHigh] = domain.v;
        return [
            tLow + ((PAD.top + PLOT_H - local.y) / PLOT_H) * (tHigh - tLow),
            vLow + ((local.x - PAD.left) / PLOT_W) * (vHigh - vLow),
        ];
    }

    /** Keeps a moved point between its neighbours and inside the curve's value range. */
    function constrain(source: CurvePoint[], index: number, [t, value]: CurvePoint): CurvePoint {
        const gap = tResolution * 2;
        const lowT = index > 0 ? source[index - 1][0] + gap : -Infinity;
        const highT = index < source.length - 1 ? source[index + 1][0] - gap : Infinity;
        const low = curve.min ?? -Infinity;
        const high = curve.max ?? Infinity;
        return [
            roundTo(Math.min(highT, Math.max(lowT, t)), tResolution),
            roundTo(Math.min(high, Math.max(low, value)), vResolution),
        ];
    }

    function roundTo(value: number, step: number): number {
        return Number((Math.round(value / step) * step).toPrecision(12));
    }

    function schedulePreview(): void {
        if (previewFrame !== null) {
            return;
        }
        previewFrame = requestAnimationFrame(() => {
            previewFrame = null;
            if (draft) {
                onPreview(draft);
            }
        });
    }

    // An editor removed mid-drag (scene switch) must not leave listeners behind.
    $effect(() => () => {
        window.removeEventListener('pointermove', moveDrag);
        window.removeEventListener('pointerup', endDrag);
        window.removeEventListener('pointercancel', endDrag);
    });

    function startDrag(event: PointerEvent, index: number): void {
        if (event.button !== 0) {
            return;
        }
        event.preventDefault();
        frozenDomain = measureDomain(curve.points);
        dragStartPoints = curve.points.map(([t, value]): CurvePoint => [t, value]);
        draft = dragStartPoints.map(([t, value]): CurvePoint => [t, value]);
        dragIndex = index;
        // On the window, so the drag survives the pointer leaving the panel.
        window.addEventListener('pointermove', moveDrag);
        window.addEventListener('pointerup', endDrag);
        window.addEventListener('pointercancel', endDrag);
    }

    function moveDrag(event: PointerEvent): void {
        if (dragIndex === null || !draft) {
            return;
        }
        const target = fromPointer(event);
        if (!target) {
            return;
        }
        const next = draft.map(([t, value]): CurvePoint => [t, value]);
        next[dragIndex] = constrain(next, dragIndex, target);
        draft = next;
        schedulePreview();
    }

    function endDrag(): void {
        window.removeEventListener('pointermove', moveDrag);
        window.removeEventListener('pointerup', endDrag);
        window.removeEventListener('pointercancel', endDrag);
        if (dragIndex === null) {
            return;
        }
        const finished = draft;
        const changed = Boolean(finished && finished.some(([t, value], index) => (
            t !== dragStartPoints[index][0] || value !== dragStartPoints[index][1]
        )));
        if (previewFrame !== null) {
            cancelAnimationFrame(previewFrame);
            previewFrame = null;
        }
        dragIndex = null;
        frozenDomain = null;
        draft = null;
        if (finished && changed) {
            void onCommit(finished);
        } else {
            onCancel();
        }
    }

    function addPoint(event: MouseEvent): void {
        if (curve.points.length >= MAX_CURVE_POINTS) {
            return;
        }
        const target = fromPointer(event);
        if (!target) {
            return;
        }
        const gap = tResolution * 2;
        if (curve.points.some(([t]) => Math.abs(t - target[0]) < gap)) {
            return;
        }
        const next = [...curve.points.map(([t, value]): CurvePoint => [t, value]), target]
            .sort((left, right) => left[0] - right[0]);
        const index = next.indexOf(target);
        next[index] = constrain(next, index, target);
        void onCommit(next);
    }

    function removePoint(index: number): void {
        if (curve.points.length <= MIN_CURVE_POINTS) {
            return;
        }
        void onCommit(curve.points.filter((_, candidate) => candidate !== index));
    }

    function nudge(event: KeyboardEvent, index: number): void {
        const factor = event.shiftKey ? 100 : 10;
        const [t, value] = curve.points[index];
        let target: CurvePoint | null = null;
        if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
            target = [t + (event.key === 'ArrowUp' ? 1 : -1) * tResolution * factor, value];
        } else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
            target = [t, value + (event.key === 'ArrowRight' ? 1 : -1) * vResolution * factor];
        } else if (event.key === 'Delete' || event.key === 'Backspace') {
            event.preventDefault();
            removePoint(index);
            return;
        }
        if (!target) {
            return;
        }
        event.preventDefault();
        const next = curve.points.map(([pointT, pointValue]): CurvePoint => [pointT, pointValue]);
        next[index] = constrain(next, index, target);
        void onCommit(next);
    }

    function formatTick(value: number): string {
        return String(Number(value.toPrecision(3)));
    }
</script>

<figure class="curve-editor">
    <figcaption>
        <span class="curve-editor-label">{curve.label}</span>
        <span class="curve-editor-meta">{curve.key}(t) · {curve.interpolation}</span>
    </figcaption>
    <p class="group-caption">{caption ?? `${curve.description ? `${curve.description} ` : ''}Drag a point; the curve is written into scene.ts on release. Double-click to add or remove a point.`}</p>
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <svg
        bind:this={svg}
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        role="application"
        aria-label={`${curve.label} curve. Drag points, double-click to add or remove one; focus a point and use the arrow keys to nudge it.`}
        ondblclick={addPoint}
    >
        <rect class="curve-plot" x={PAD.left} y={PAD.top} width={PLOT_W} height={PLOT_H} />
        {#if backdrop && backdropPath}
            <defs>
                <clipPath id={clipId}>
                    <rect x={PAD.left} y={PAD.top} width={PLOT_W} height={PLOT_H} />
                </clipPath>
            </defs>
            <path class="curve-backdrop" d={backdropPath} clip-path={`url(#${clipId})`} />
            {#each [0, 0.5, 1] as fraction}
                <text class="curve-tick curve-backdrop-tick" x={PAD.left + fraction * PLOT_W} y={PAD.top - 5} text-anchor={fraction === 0 ? 'start' : fraction === 1 ? 'end' : 'middle'}>
                    {formatTick(fraction * backdrop.maxRadius * backdrop.unitScale)}{fraction === 1 ? ` ${backdrop.unit}` : ''}
                </text>
            {/each}
        {/if}
        {#each [domain.v[0], (domain.v[0] + domain.v[1]) / 2, domain.v[1]] as tick}
            <line class="curve-grid" x1={toX(tick)} x2={toX(tick)} y1={PAD.top} y2={PAD.top + PLOT_H} />
            <text class="curve-tick" x={toX(tick)} y={HEIGHT - 6} text-anchor="middle">{formatTick(tick)}</text>
        {/each}
        {#each [points[0][0], points[points.length - 1][0]] as tick}
            <line class="curve-grid" x1={PAD.left} x2={PAD.left + PLOT_W} y1={toY(tick)} y2={toY(tick)} />
            <text class="curve-tick" x={PAD.left - 5} y={toY(tick) + 3} text-anchor="end">{formatTick(tick)}</text>
        {/each}
        <path class="curve-line" d={path} />
        {#each points as [t, value], index}
            <circle
                class="curve-point"
                class:curve-point-active={dragIndex === index}
                cx={toX(value)}
                cy={toY(t)}
                r="5.5"
                role="slider"
                tabindex="0"
                aria-label={`${curve.label} point ${index + 1}`}
                aria-valuenow={value}
                aria-valuemin={domain.v[0]}
                aria-valuemax={domain.v[1]}
                aria-valuetext={`t ${formatTick(t)}, value ${formatTick(value)}`}
                onpointerdown={(event) => startDrag(event, index)}
                ondblclick={(event) => {
                    event.stopPropagation();
                    removePoint(index);
                }}
                onkeydown={(event) => nudge(event, index)}
            >
                <title>{`t ${formatTick(t)}, value ${formatTick(value)}`}</title>
            </circle>
        {/each}
    </svg>
</figure>

<style>
    .curve-editor {
        margin: 10px 0 0;
    }

    figcaption {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: 8px;
        font-size: var(--text-sm);
    }

    .curve-editor-label {
        color: var(--ink-muted);
    }

    .curve-editor-meta {
        color: var(--ink-faint);
        font-family: var(--font-mono);
        font-size: var(--text-xs);
    }

    svg {
        display: block;
        width: 100%;
        height: auto;
        margin-top: 6px;
        touch-action: none;
        user-select: none;
    }

    .curve-plot {
        fill: var(--input-bg);
        stroke: var(--line);
    }

    .curve-backdrop {
        fill: color-mix(in srgb, var(--ink-faint) 22%, transparent);
        stroke: color-mix(in srgb, var(--ink-faint) 55%, transparent);
        stroke-width: 1;
    }

    .curve-backdrop-tick {
        fill: color-mix(in srgb, var(--ink-faint) 80%, transparent);
    }

    .curve-grid {
        stroke: var(--line);
        stroke-dasharray: 2 3;
    }

    .curve-tick {
        fill: var(--ink-faint);
        font-family: var(--font-mono);
        font-size: 9px;
    }

    .curve-line {
        fill: none;
        stroke: var(--accent);
        stroke-width: 1.75;
    }

    .curve-point {
        fill: var(--panel-raised);
        stroke: var(--accent);
        stroke-width: 1.75;
        cursor: grab;
    }

    .curve-point:hover,
    .curve-point:focus-visible,
    .curve-point-active {
        fill: var(--accent);
        outline: none;
    }

    .curve-point-active {
        cursor: grabbing;
    }
</style>
