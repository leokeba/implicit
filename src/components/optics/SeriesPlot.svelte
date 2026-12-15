<script lang="ts" module>
    /** A figure against a coordinate with a ± one-σ band: line profiles and sweeps. */
    export interface SeriesPoint {
        x: number;
        y: number;
        /** Standard error of y; null or non-finite draws no band there. */
        sigma: number | null;
    }
</script>

<script lang="ts">
    let {
        points,
        formatX,
        formatY,
        label,
        caption,
        markers = false,
    }: {
        points: SeriesPoint[];
        formatX: (x: number) => string;
        formatY: (y: number) => string;
        label: string;
        /** Shown under the plot while nothing is hovered. */
        caption: string;
        /** Dots at each point (a sweep's few runs) rather than a bare line. */
        markers?: boolean;
    } = $props();

    const WIDTH = 300;
    const HEIGHT = 130;
    const LEFT = 6;
    const RIGHT = 6;
    const TOP = 8;
    const BOTTOM = 18;

    let hoverIndex = $state<number | null>(null);

    const sigmaOf = (point: SeriesPoint): number => (point.sigma !== null && Number.isFinite(point.sigma) ? point.sigma : 0);

    const plot = $derived.by(() => {
        const xs = points.map((point) => point.x);
        const xMin = Math.min(...xs);
        const xMax = Math.max(...xs);
        const top = Math.max(1e-12, ...points.map((point) => point.y + sigmaOf(point)));
        const bottom = Math.min(0, ...points.map((point) => point.y - sigmaOf(point)));
        const x = (value: number): number => LEFT + ((value - xMin) / Math.max(1e-12, xMax - xMin)) * (WIDTH - LEFT - RIGHT);
        const y = (value: number): number => TOP + (1 - Math.min(1, Math.max(0, (value - bottom) / (top - bottom)))) * (HEIGHT - TOP - BOTTOM);
        const line = points.map((point, index) => `${index === 0 ? 'M' : 'L'}${x(point.x).toFixed(2)},${y(point.y).toFixed(2)}`).join('');
        const upper = points.map((point) => `${x(point.x).toFixed(2)},${y(point.y + sigmaOf(point)).toFixed(2)}`);
        const lower = points.map((point) => `${x(point.x).toFixed(2)},${y(point.y - sigmaOf(point)).toFixed(2)}`).reverse();
        return { xMin, xMax, top, bottom, line, band: [...upper, ...lower].join(' '), x, y };
    });

    const hovered = $derived(hoverIndex === null ? null : points[hoverIndex] ?? null);

    function handlePointer(event: PointerEvent): void {
        const svg = event.currentTarget as SVGSVGElement;
        const rect = svg.getBoundingClientRect();
        const px = ((event.clientX - rect.left) / rect.width) * WIDTH;
        let best = 0;
        for (let index = 1; index < points.length; index++) {
            if (Math.abs(plot.x(points[index].x) - px) < Math.abs(plot.x(points[best].x) - px)) {
                best = index;
            }
        }
        hoverIndex = points.length > 0 ? best : null;
    }
</script>

<figure class="light-plot">
    <svg
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        role="img"
        aria-label={label}
        onpointermove={handlePointer}
        onpointerleave={() => { hoverIndex = null; }}
    >
        <line class="light-plot-axis" x1={LEFT} y1={plot.y(0)} x2={WIDTH - RIGHT} y2={plot.y(0)} />
        <polygon class="light-plot-band" points={plot.band} />
        <path class="light-plot-line" d={plot.line} />
        {#if markers}
            {#each points as point}
                <circle class="light-plot-marker" cx={plot.x(point.x)} cy={plot.y(point.y)} r="2.4" />
            {/each}
        {/if}
        {#if hovered}
            <line class="light-plot-cursor" x1={plot.x(hovered.x)} y1={TOP} x2={plot.x(hovered.x)} y2={HEIGHT - BOTTOM} />
        {/if}
        <text x={LEFT} y={HEIGHT - 4}>{formatX(plot.xMin)}</text>
        <text x={WIDTH - RIGHT} y={HEIGHT - 4} text-anchor="end">{formatX(plot.xMax)}</text>
        <text x={LEFT + 2} y={TOP + 8}>{formatY(plot.top)}</text>
    </svg>
    <figcaption class="group-caption">
        {#if hovered}
            {formatX(hovered.x)}: {formatY(hovered.y)}{hovered.sigma !== null && Number.isFinite(hovered.sigma) ? ` ± ${formatY(hovered.sigma)}` : ''}
        {:else}
            {caption}
        {/if}
    </figcaption>
</figure>
