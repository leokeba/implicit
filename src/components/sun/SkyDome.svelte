<script lang="ts">
    /** The sky from below, laid flat: north up, the horizon as the rim, the day's path of the sun across it. */
    import { solarPosition } from '../../sun/solar-position';
    import type { SunSite } from '../../sun/site';

    const { site, startMs, endMs, timeMs }: { site: SunSite; startMs: number; endMs: number; timeMs: number } = $props();

    function place(at: number): { x: number; y: number; up: boolean } {
        const { azimuthDeg, altitudeDeg } = solarPosition(at, site);
        const radius = 1 - Math.max(0, altitudeDeg) / 90;
        const azimuth = azimuthDeg * (Math.PI / 180);
        return { x: radius * Math.sin(azimuth), y: -radius * Math.cos(azimuth), up: altitudeDeg > 0 };
    }

    const path = $derived.by(() => {
        let text = '';
        let drawing = false;
        for (let index = 0; index <= 144; index++) {
            const { x, y, up } = place(startMs + ((endMs - startMs) * index) / 144);
            text += up ? `${drawing ? 'L' : 'M'}${x.toFixed(3)} ${y.toFixed(3)}` : '';
            drawing = up;
        }
        return text;
    });
    const sun = $derived(place(timeMs));
</script>

<svg class="sun-dome" viewBox="-1.25 -1.25 2.5 2.5" role="img" aria-label="Sun path over the sky, north up">
    <circle r="1" class="sun-dome-rim" />
    <circle r={2 / 3} class="sun-dome-ring" />
    <circle r={1 / 3} class="sun-dome-ring" />
    {#each [['N', 0, -1.13], ['E', 1.13, 0], ['S', 0, 1.13], ['W', -1.13, 0]] as const as [name, x, y]}
        <text {x} {y}>{name}</text>
    {/each}
    <g transform={`rotate(${site.bearingDeg})`} class="sun-dome-front"><path d="M0 -0.16 L0.07 0.06 L-0.07 0.06 Z" /></g>
    <path d={path} class="sun-dome-path" />
    <circle cx={sun.x} cy={sun.y} r="0.07" class={sun.up ? 'sun-dome-sun' : 'sun-dome-sun sun-dome-set'} />
</svg>
