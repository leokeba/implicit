<script lang="ts">
    import type { FarFieldReadout } from '../../optics/sensors/readout';

    let { readout }: { readout: FarFieldReadout } = $props();

    // Photometric polar diagram: γ 0° (straight down) at the bottom, the
    // C0 / C90 half-planes on the right and C180 / C270 on the left, radius
    // linear in candela.
    const SIZE = 240;
    const CENTRE = SIZE / 2;
    const RADIUS = SIZE / 2 - 18;

    /** Candela per γ row in the half-plane C, averaging the two columns that share an edge at C. */
    function halfPlane(source: FarFieldReadout, cDeg: number): number[] {
        const position = cDeg / source.cStepDeg;
        const nearest = Math.round(position);
        const columns = Math.abs(position - nearest) < 1e-6
            ? [(nearest - 1 + source.cBins) % source.cBins, nearest % source.cBins]
            : [Math.floor(position) % source.cBins];
        const values: number[] = [];
        for (let row = 0; row < source.gammaBins; row++) {
            let sum = 0;
            for (const column of columns) {
                sum += source.candela[row * source.cBins + column];
            }
            values.push(sum / columns.length);
        }
        return values;
    }

    /** One closed-at-nadir path: the left half-plane from γ 180° down to 0°, then the right half back up. */
    function curve(left: number[], right: number[], scale: number, step: number): string {
        const points: string[] = [];
        for (let row = left.length - 1; row >= 0; row--) {
            points.push(point(left[row], -1, (row + 0.5) * step, scale));
        }
        for (let row = 0; row < right.length; row++) {
            points.push(point(right[row], 1, (row + 0.5) * step, scale));
        }
        return `M${points.join('L')}`;
    }

    function point(candela: number, side: -1 | 1, gammaDeg: number, scale: number): string {
        const gamma = (gammaDeg * Math.PI) / 180;
        const radius = (candela / scale) * RADIUS;
        return `${(CENTRE + side * radius * Math.sin(gamma)).toFixed(1)},${(CENTRE + radius * Math.cos(gamma)).toFixed(1)}`;
    }

    /** 1, 2 or 5 × 10^n, giving three to five rings under the peak. */
    function ringStep(peak: number): number {
        const raw = peak / 4;
        const magnitude = 10 ** Math.floor(Math.log10(raw));
        const fraction = raw / magnitude;
        return (fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10) * magnitude;
    }

    const plot = $derived.by(() => {
        const source = readout;
        if (!(source.maxCd > 0)) {
            return null;
        }
        const step = ringStep(source.maxCd);
        const scale = Math.ceil(source.maxCd / step) * step;
        const rings: { radius: number; label: string }[] = [];
        const count = Math.round(scale / step);
        for (let index = 1; index <= count; index++) {
            const value = index * step;
            rings.push({ radius: (value / scale) * RADIUS, label: String(Number(value.toPrecision(3))) });
        }
        const mean = Array.from(source.meanCandela);
        return {
            rings,
            c0: curve(halfPlane(source, 180), halfPlane(source, 0), scale, source.gammaStepDeg),
            c90: curve(halfPlane(source, 270), halfPlane(source, 90), scale, source.gammaStepDeg),
            mean: curve(mean, mean, scale, source.gammaStepDeg),
        };
    });

    const spokes = [0, 30, 60, 90, 120, 150, 180].map((gammaDeg) => {
        const gamma = (gammaDeg * Math.PI) / 180;
        return {
            gammaDeg,
            x: RADIUS * Math.sin(gamma),
            y: RADIUS * Math.cos(gamma),
        };
    });
</script>

<figure class="light-polar">
    <svg viewBox={`0 0 ${SIZE} ${SIZE}`} role="img" aria-label="Far-field intensity, polar diagram in candela">
        <g class="light-polar-grid">
            {#each spokes as spoke}
                <line x1={CENTRE} y1={CENTRE} x2={CENTRE + spoke.x} y2={CENTRE + spoke.y} />
                <line x1={CENTRE} y1={CENTRE} x2={CENTRE - spoke.x} y2={CENTRE + spoke.y} />
                <text x={CENTRE + spoke.x * 1.09} y={CENTRE + spoke.y * 1.09} dy="0.35em">{spoke.gammaDeg}°</text>
            {/each}
            {#if plot}
                {#each plot.rings as ring}
                    <circle cx={CENTRE} cy={CENTRE} r={ring.radius} />
                    <text class="light-polar-ring-label" x={CENTRE - ring.radius + 2} y={CENTRE - 3}>{ring.label}</text>
                {/each}
            {/if}
        </g>
        {#if plot}
            <path class="light-polar-mean" d={plot.mean} />
            <path class="light-polar-c90" d={plot.c90} />
            <path class="light-polar-c0" d={plot.c0} />
        {/if}
    </svg>
    <figcaption class="light-polar-legend">
        <span><i class="light-polar-swatch light-polar-c0"></i>C0–C180</span>
        <span><i class="light-polar-swatch light-polar-c90"></i>C90–C270</span>
        <span><i class="light-polar-swatch light-polar-mean"></i>mean over C</span>
        <span>cd</span>
    </figcaption>
</figure>
