<script lang="ts">
    import type { LineProfile } from '../../optics/sensors/profile';

    let { profile, formatLux }: { profile: LineProfile; formatLux: (value: number) => string } = $props();

    const WIDTH = 300;
    const HEIGHT = 130;
    const LEFT = 6;
    const RIGHT = 6;
    const TOP = 8;
    const BOTTOM = 18;

    let hoverIndex = $state<number | null>(null);

    const plot = $derived.by(() => {
        const samples = profile.samples;
        const finite = (value: number): number => (Number.isFinite(value) ? value : 0);
        const top = Math.max(1e-12, ...samples.map((sample) => sample.lux + finite(sample.sigma)));
        const x = (distance: number): number => LEFT + (distance / Math.max(1e-9, profile.lengthMm)) * (WIDTH - LEFT - RIGHT);
        const y = (lux: number): number => TOP + (1 - Math.min(1, Math.max(0, lux / top))) * (HEIGHT - TOP - BOTTOM);
        const line = samples.map((sample, index) => `${index === 0 ? 'M' : 'L'}${x(sample.distanceMm).toFixed(2)},${y(sample.lux).toFixed(2)}`).join('');
        const upper = samples.map((sample) => `${x(sample.distanceMm).toFixed(2)},${y(sample.lux + finite(sample.sigma)).toFixed(2)}`);
        const lower = samples.map((sample) => `${x(sample.distanceMm).toFixed(2)},${y(Math.max(0, sample.lux - finite(sample.sigma))).toFixed(2)}`).reverse();
        return { top, line, band: [...upper, ...lower].join(' '), x, y };
    });

    const hovered = $derived(hoverIndex === null ? null : profile.samples[hoverIndex] ?? null);

    function handlePointer(event: PointerEvent): void {
        const svg = event.currentTarget as SVGSVGElement;
        const rect = svg.getBoundingClientRect();
        const fraction = ((event.clientX - rect.left) / rect.width * WIDTH - LEFT) / (WIDTH - LEFT - RIGHT);
        const count = profile.samples.length;
        hoverIndex = Math.min(count - 1, Math.max(0, Math.round(fraction * (count - 1))));
    }
</script>

<figure class="light-profile">
    <svg
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        role="img"
        aria-label="Illuminance along the drawn line"
        onpointermove={handlePointer}
        onpointerleave={() => { hoverIndex = null; }}
    >
        <line class="light-profile-axis" x1={LEFT} y1={HEIGHT - BOTTOM} x2={WIDTH - RIGHT} y2={HEIGHT - BOTTOM} />
        <polygon class="light-profile-band" points={plot.band} />
        <path class="light-profile-line" d={plot.line} />
        {#if hovered}
            <line class="light-profile-cursor" x1={plot.x(hovered.distanceMm)} y1={TOP} x2={plot.x(hovered.distanceMm)} y2={HEIGHT - BOTTOM} />
        {/if}
        <text x={LEFT} y={HEIGHT - 4}>0</text>
        <text x={WIDTH - RIGHT} y={HEIGHT - 4} text-anchor="end">{profile.lengthMm.toFixed(1)} mm</text>
        <text x={LEFT + 2} y={TOP + 8}>{formatLux(plot.top)}</text>
    </svg>
    <figcaption class="group-caption">
        {#if hovered}
            {hovered.distanceMm.toFixed(1)} mm: {formatLux(hovered.lux)}{Number.isFinite(hovered.sigma) ? ` ± ${formatLux(hovered.sigma)}` : ''}
        {:else}
            Illuminance along the line, ± one standard error (shaded). Drag on the map for another line.
        {/if}
    </figcaption>
</figure>
