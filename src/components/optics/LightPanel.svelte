<script lang="ts">
    import type { LightSession, LightSessionState } from '../../optics/light-session';
    import { divergingGradient, LOG_DECADES, rampGradient, renderDiverging } from '../../optics/sensors/false-colour';
    import { planeDifference, type DifferenceMode } from '../../optics/sensors/difference';
    import type { StudyParamSpec } from '../../optics/study/params';
    import { downloadBlob, downloadTextFile } from '../../ui/file-export';
    import { lineProfile, type PlanePointMm } from '../../optics/sensors/profile';
    import FarFieldPolar from './FarFieldPolar.svelte';
    import SeriesPlot from './SeriesPlot.svelte';

    let { session }: { session: LightSession } = $props();

    let view = $state<LightSessionState | null>(null);
    let mapCanvas = $state<HTMLCanvasElement | null>(null);
    let hover = $state<{ u: number; v: number; lux: number; error: number } | null>(null);

    $effect(() => session.subscribe((next) => {
        view = next;
    }));

    // Redraw the map whenever the session publishes new pixels. Rows are
    // flipped so +v points up.
    $effect(() => {
        void view?.mapVersion;
        const canvas = mapCanvas;
        const map = session.mapPixels();
        if (!canvas) {
            return;
        }
        const context = canvas.getContext('2d');
        if (!context) {
            return;
        }
        if (!map) {
            context.clearRect(0, 0, canvas.width, canvas.height);
            return;
        }
        canvas.width = map.width;
        canvas.height = map.height;
        const flipped = new Uint8ClampedArray(map.pixels.length);
        const rowBytes = map.width * 4;
        for (let row = 0; row < map.height; row++) {
            flipped.set(map.pixels.subarray(row * rowBytes, (row + 1) * rowBytes), (map.height - 1 - row) * rowBytes);
        }
        context.putImageData(new ImageData(flipped, map.width, map.height), 0, 0);
    });

    const sections = $derived.by(() => {
        const groups = new Map<string, StudyParamSpec[]>();
        for (const spec of view?.paramSpecs ?? []) {
            const list = groups.get(spec.section) ?? [];
            list.push(spec);
            groups.set(spec.section, list);
        }
        return [...groups.entries()];
    });

    const worldReadout = $derived(view?.readout ?? null);
    const selectedSensor = $derived(view?.sensors.find((sensor) => sensor.id === view?.selectedSensorId) ?? null);
    const selectedReadout = $derived(worldReadout?.sensors.find((sensor) => sensor.id === view?.selectedSensorId) ?? null);
    const readout = $derived(selectedReadout?.kind === 'plane' ? selectedReadout : null);
    const farReadout = $derived(selectedReadout?.kind === 'farField' ? selectedReadout : null);
    const cameraView = $derived(selectedReadout?.kind === 'camera' ? selectedReadout : null);
    let cameraHover = $state<{ u: number; v: number; luminance: number; error: number } | null>(null);
    const planeSpec = $derived(selectedSensor?.kind === 'plane' ? selectedSensor : null);
    // What a plane's bins hold: illuminance, or for a fluence slice the fluence rate (also lm/m²).
    const quantity = $derived(planeSpec?.mode === 'fluence' ? 'Fluence rate' : 'Illuminance');
    const mapTitle = $derived(planeSpec?.mode === 'fluence'
        ? 'Slice fluence rate'
        : planeSpec?.mode === 'irradiance' ? 'Slice illuminance (front)' : 'Receiver illuminance');
    const axisLabels = $derived({
        u: axisName(planeSpec?.uAxis),
        v: axisName(planeSpec?.vAxis),
    });
    let copyStatus = $state('');

    // The line-profile tool: a line dragged across the map, in mm on the plane.
    let profileLine = $state<{ from: PlanePointMm; to: PlanePointMm } | null>(null);
    let profileDragging = false;
    const profile = $derived(profileLine && readout && planeSpec ? lineProfile(readout, planeSpec, profileLine.from, profileLine.to) : null);

    // Another study or sensor: the old line means nothing there.
    $effect(() => {
        void view?.studyId;
        void view?.selectedSensorId;
        profileLine = null;
    });
    const legendMin = $derived(view?.scale === 'log' && readout ? readout.scaleLux / 10 ** LOG_DECADES : 0);
    const statusLabel = $derived.by(() => {
        switch (view?.status) {
            case 'tracing':
                return 'Tracing';
            case 'compiling':
                return 'Compiling';
            case 'paused':
                return 'Paused';
            case 'done':
                return 'Done';
            case 'error':
                return 'Error';
            default:
                return 'Starting';
        }
    });

    function formatLux(value: number): string {
        if (!Number.isFinite(value)) {
            return '–';
        }
        if (Math.abs(value) >= 10_000) {
            return `${(value / 1000).toFixed(1)} klx`;
        }
        if (Math.abs(value) >= 100) {
            return `${value.toFixed(0)} lx`;
        }
        return `${value.toPrecision(3)} lx`;
    }

    function formatCount(value: number): string {
        if (value >= 1e9) {
            return `${(value / 1e9).toFixed(2)} G`;
        }
        if (value >= 1e6) {
            return `${(value / 1e6).toFixed(1)} M`;
        }
        if (value >= 1e3) {
            return `${(value / 1e3).toFixed(0)} k`;
        }
        return value.toFixed(0);
    }

    function formatPercent(value: number): string {
        if (value === 0) {
            return '0 %';
        }
        return value >= 0.001 ? `${(value * 100).toFixed(1)} %` : `${(value * 100).toPrecision(2)} %`;
    }

    function formatParam(spec: StudyParamSpec, value: number): string {
        const decimals = spec.step >= 1 ? 0 : Math.min(4, Math.ceil(-Math.log10(spec.step)));
        return value.toFixed(decimals);
    }

    function commit(spec: StudyParamSpec, raw: string): void {
        const value = Number(raw);
        if (Number.isFinite(value)) {
            session.setParam(spec.key, value);
        }
    }

    /** The pointer's position on the plane, mm from its centre (+v up). */
    function mapPointMm(event: PointerEvent): PlanePointMm | null {
        const canvas = mapCanvas;
        if (!canvas || !planeSpec) {
            return null;
        }
        const rect = canvas.getBoundingClientRect();
        const [sizeU, sizeV] = planeSpec.sizeMm;
        const fu = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
        const fv = Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height));
        return [(fu - 0.5) * sizeU, (0.5 - fv) * sizeV];
    }

    function startProfile(event: PointerEvent): void {
        const point = mapPointMm(event);
        if (!point || !readout) {
            return;
        }
        (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
        profileDragging = true;
        profileLine = { from: point, to: point };
    }

    function endProfile(): void {
        if (!profileDragging) {
            return;
        }
        profileDragging = false;
        // A click without a drag clears the line.
        if (profileLine && planeSpec) {
            const binMm = Math.min(planeSpec.sizeMm[0] / (readout?.binsU ?? 1), planeSpec.sizeMm[1] / (readout?.binsV ?? 1));
            if (Math.hypot(profileLine.to[0] - profileLine.from[0], profileLine.to[1] - profileLine.from[1]) < binMm) {
                profileLine = null;
            }
        }
    }

    function handleCameraPointer(event: PointerEvent): void {
        const canvas = mapCanvas;
        const current = cameraView;
        if (!canvas || !current) {
            cameraHover = null;
            return;
        }
        const rect = canvas.getBoundingClientRect();
        const u = Math.floor(((event.clientX - rect.left) / rect.width) * current.width);
        const v = current.height - 1 - Math.floor(((event.clientY - rect.top) / rect.height) * current.height);
        if (u < 0 || v < 0 || u >= current.width || v >= current.height) {
            cameraHover = null;
            return;
        }
        const pixel = v * current.width + u;
        cameraHover = { u, v, luminance: current.luminance[pixel], error: current.relativeError[pixel] };
    }

    function formatNits(value: number): string {
        if (!Number.isFinite(value)) {
            return '–';
        }
        return value >= 1000 ? `${(value / 1000).toPrecision(3)} kcd/m²` : `${value.toPrecision(3)} cd/m²`;
    }

    function handleMapPointer(event: PointerEvent): void {
        const canvas = mapCanvas;
        const current = readout;
        if (!canvas || !current) {
            hover = null;
            return;
        }
        if (profileDragging && profileLine) {
            const point = mapPointMm(event);
            if (point) {
                profileLine = { from: profileLine.from, to: point };
            }
        }
        const rect = canvas.getBoundingClientRect();
        const u = Math.floor(((event.clientX - rect.left) / rect.width) * current.binsU);
        const v = current.binsV - 1 - Math.floor(((event.clientY - rect.top) / rect.height) * current.binsV);
        if (u < 0 || v < 0 || u >= current.binsU || v >= current.binsV) {
            hover = null;
            return;
        }
        const bin = v * current.binsU + u;
        hover = { u, v, lux: current.lux[bin], error: current.relativeError[bin] };
    }

    function hoverPositionMm(index: number, bins: number, axis: 0 | 1): string {
        const size = planeSpec?.sizeMm[axis] ?? 0;
        return ((index + 0.5) * (size / bins) - size / 2).toFixed(1);
    }

    /** '+X', '−Z', … for an axis-aligned vector; 'u'/'v' style fallback otherwise. */
    function axisName(axis: readonly number[] | undefined): string {
        if (!axis) {
            return '';
        }
        const index = [0, 1, 2].reduce((best, candidate) => (Math.abs(axis[candidate]) > Math.abs(axis[best]) ? candidate : best), 0);
        if (Math.abs(axis[index]) < 0.999) {
            return `(${axis.map((component) => component.toFixed(2)).join(', ')})`;
        }
        return `${axis[index] > 0 ? '+' : '−'}${'XYZ'[index]}`;
    }

    async function copyOverrides(): Promise<void> {
        const code = session.overridesAsCode();
        if (!code) {
            return;
        }
        try {
            await navigator.clipboard.writeText(code);
            copyStatus = 'Copied: paste the defaults into the study file.';
        } catch {
            copyStatus = code;
        }
    }

    function exportCsv(): void {
        const result = session.exportCsv();
        if (result) {
            downloadTextFile(result.name, result.csv);
        }
    }

    function exportPhotometry(format: 'ies' | 'ldt'): void {
        const result = session.exportPhotometry(format);
        if (result) {
            downloadTextFile(result.name, result.text);
        }
    }

    function exportRecord(): void {
        const result = session.exportRecord();
        if (result) {
            downloadTextFile(result.name, result.json);
        }
    }

    /** The receiver map as drawn, each bin scaled up to whole pixels at least 1024 wide. */
    function exportPng(): void {
        const source = mapCanvas;
        const shown = readout ?? cameraView;
        if (!source || !shown || !view) {
            return;
        }
        const factor = Math.max(1, Math.ceil(1024 / Math.max(source.width, source.height)));
        const canvas = document.createElement('canvas');
        canvas.width = source.width * factor;
        canvas.height = source.height * factor;
        const context = canvas.getContext('2d');
        if (!context) {
            return;
        }
        // A camera picture scales smoothly; a map keeps its bins.
        context.imageSmoothingEnabled = shown.kind === 'camera';
        context.drawImage(source, 0, 0, canvas.width, canvas.height);
        const name = shown.kind === 'camera'
            ? `light-${view.studyId ?? 'study'}-${shown.id}-${view.exposureEv >= 0 ? '+' : ''}${view.exposureEv}ev-${view.whiteBalance === 'source' ? 'source' : 'd65'}-${view.shoulder ? 'shoulder' : 'clip'}.png`
            : `light-${view.studyId ?? 'study'}-${shown.id}-${view.scale}-max${shown.scaleLux.toPrecision(3)}lx.png`;
        canvas.toBlob((blob) => {
            if (blob) {
                downloadBlob(name, blob);
            }
        }, 'image/png');
    }

    // --- Comparisons (variants and sweeps) ---------------------------------------

    let comparisonChoice = $state<string | null>(null);
    const chosenComparison = $derived(
        view?.comparisons.find((option) => option.id === comparisonChoice)?.id ?? view?.comparisons[0]?.id ?? null,
    );
    const comparison = $derived(view?.comparison ?? null);
    const batchRunning = $derived(Boolean(view?.suite?.running || view?.comparison?.running));
    const doneRuns = $derived(comparison?.runs.filter((run) => run.status === 'done') ?? []);

    /** Every figure the finished runs report, in the order they first appear. */
    const figureLabels = $derived.by(() => {
        const labels: string[] = [];
        for (const run of doneRuns) {
            for (const figure of run.figures) {
                if (!labels.includes(figure.label)) {
                    labels.push(figure.label);
                }
            }
        }
        return labels;
    });
    let figureChoice = $state<string | null>(null);
    const chosenFigure = $derived(figureChoice && figureLabels.includes(figureChoice) ? figureChoice : figureLabels[0] ?? null);

    function runFigure(run: { figures: Array<{ label: string; value: number; sigma: number | null; unit: string }> }) {
        return run.figures.find((figure) => figure.label === chosenFigure) ?? null;
    }

    /** The run's figure against the first finished run's: in σ when both carry one, else in %. */
    function figureDelta(run: (typeof doneRuns)[number]): string {
        const reference = doneRuns[0] ? runFigure(doneRuns[0]) : null;
        const figure = runFigure(run);
        if (!reference || !figure || run === doneRuns[0]) {
            return '';
        }
        const sigma = reference.sigma !== null && figure.sigma !== null ? Math.hypot(reference.sigma, figure.sigma) : 0;
        if (sigma > 0) {
            const deviation = (figure.value - reference.value) / sigma;
            return `${deviation >= 0 ? '+' : ''}${deviation.toFixed(1)} σ`;
        }
        if (reference.value !== 0) {
            const relative = (figure.value - reference.value) / Math.abs(reference.value);
            return `${relative >= 0 ? '+' : ''}${(relative * 100).toFixed(1)} %`;
        }
        return '';
    }

    function formatSweepX(x: number): string {
        const param = comparison?.param;
        if (param?.options) {
            return param.options[Math.round(x)] ?? String(x);
        }
        return `${Number(x.toPrecision(6))}${param?.unit ? ` ${param.unit}` : ''}`;
    }

    const sweepPoints = $derived.by(() => {
        if (comparison?.kind !== 'sweep') {
            return [];
        }
        return doneRuns.flatMap((run) => {
            const figure = runFigure(run);
            return figure && run.x !== null ? [{ x: run.x, y: figure.value, sigma: figure.sigma }] : [];
        }).sort((a, b) => a.x - b.x);
    });
    const sweepUnit = $derived(doneRuns.map(runFigure).find((figure) => figure)?.unit ?? '');

    // Difference maps: B − A on one plane sensor.
    const differenceSensors = $derived([...new Set(doneRuns.flatMap((run) => run.planes.map((plane) => plane.id)))]);
    let differenceSensorChoice = $state<string | null>(null);
    const differenceSensor = $derived(differenceSensorChoice && differenceSensors.includes(differenceSensorChoice) ? differenceSensorChoice : differenceSensors[0] ?? null);
    let differenceA = $state(0);
    let differenceB = $state(1);
    let differenceMode = $state<DifferenceMode>('lux');
    let differenceCanvas = $state<HTMLCanvasElement | null>(null);
    const difference = $derived.by(() => {
        const runs = doneRuns;
        const a = runs[Math.min(differenceA, runs.length - 1)]?.planes.find((plane) => plane.id === differenceSensor);
        const b = runs[Math.min(differenceB, runs.length - 1)]?.planes.find((plane) => plane.id === differenceSensor);
        return a && b ? planeDifference(a, b, differenceMode) : null;
    });

    $effect(() => {
        const canvas = differenceCanvas;
        const map = difference;
        const context = canvas?.getContext('2d');
        if (!canvas || !context || !map) {
            return;
        }
        const pixels = renderDiverging(map.values, map.binsU, map.binsV, map.limit);
        canvas.width = map.binsU;
        canvas.height = map.binsV;
        // Rows flipped so +v points up, as on the live map.
        const flipped = new Uint8ClampedArray(pixels.length);
        const rowBytes = map.binsU * 4;
        for (let row = 0; row < map.binsV; row++) {
            flipped.set(pixels.subarray(row * rowBytes, (row + 1) * rowBytes), (map.binsV - 1 - row) * rowBytes);
        }
        context.putImageData(new ImageData(flipped, map.binsU, map.binsV), 0, 0);
    });

    function formatDifference(value: number): string {
        return differenceMode === 'sigma' ? `${value >= 0 ? '+' : ''}${value.toFixed(0)} σ` : `${value > 0 ? '+' : ''}${formatLux(value)}`;
    }

    function exportComparison(): void {
        const result = session.exportComparison();
        if (result) {
            downloadTextFile(result.name, result.json);
        }
    }

    function formatFigure(value: number, sigma: number | null, unit: string): string {
        return `${value.toPrecision(4)}${sigma !== null ? ` ± ${sigma.toPrecision(2)}` : ''} ${unit}`.trimEnd();
    }
</script>

<aside class="light-panel" aria-label="Light workbench">
    {#if view}
        <header class="light-header">
            <div class="light-title">
                <select id="light-study" class="light-study-picker" aria-label="Study" value={view.studyId ?? ''} onchange={(event) => session.selectStudy(event.currentTarget.value)}>
                    {#each view.studies as study}
                        <option value={study.id}>{study.title}{study.error ? ' (error)' : ''}</option>
                    {/each}
                </select>
                <span class="light-subtitle">
                    {view.studyId ? `studies/${view.studyId}/study.ts` : ''}{view.geometryLabel ? ` · ${view.geometryLabel}` : ''}
                </span>
            </div>
            <span class="light-status" data-status={view.status}>{statusLabel}</span>
        </header>
        {#if view.studyDescription}
            <p class="light-description">{view.studyDescription}</p>
        {/if}

        {#if view.status === 'error'}
            <p class="light-error" role="alert">{view.message}</p>
        {/if}

        <div class="action-row light-actions">
            <button class="action-button action-button-secondary" type="button" onclick={() => session.togglePause()} disabled={view.status === 'error' || view.status === 'done'}>
                {view.status === 'paused' ? 'Resume' : 'Pause'}
            </button>
            <button class="action-button action-button-secondary" type="button" onclick={() => session.restart()}>Restart</button>
            <button class="action-button action-button-secondary" type="button" onclick={exportCsv} disabled={!selectedReadout}>Download CSV</button>
        </div>
        <div class="action-row">
            <button class="action-button action-button-secondary" type="button" onclick={exportRecord} disabled={!worldReadout} title="The run's figures as result.json; commit it in the study folder to compare later runs against it.">Download JSON</button>
            {#if farReadout}
                <button class="action-button action-button-secondary" type="button" onclick={() => exportPhotometry('ies')} title="The far field as IES LM-63-2002 photometry">IES</button>
                <button class="action-button action-button-secondary" type="button" onclick={() => exportPhotometry('ldt')} title="The far field as EULUMDAT photometry">LDT</button>
            {:else}
                <button class="action-button action-button-secondary" type="button" onclick={exportPng} disabled={!readout && !cameraView} title={cameraView ? 'The camera picture, as exposed' : 'The receiver map, as shown'}>Download PNG</button>
            {/if}
        </div>

        <div class="action-row">
            <button class="action-button action-button-secondary" type="button" onclick={() => (view?.suite?.running ? session.stopBatch() : session.runValidationSuite())} disabled={batchRunning && !view.suite?.running}>
                {view.suite?.running ? 'Stop validation' : 'Run validation suite'}
            </button>
        </div>
        {#if view.comparisons.length > 0}
            <div class="action-row">
                <select class="light-comparison-picker" aria-label="Comparison" value={chosenComparison ?? ''} onchange={(event) => { comparisonChoice = event.currentTarget.value; }} disabled={batchRunning}>
                    {#each view.comparisons as option}
                        <option value={option.id}>{option.label} ({option.runs} runs)</option>
                    {/each}
                </select>
                <button
                    class="action-button action-button-secondary"
                    type="button"
                    onclick={() => (comparison?.running ? session.stopBatch() : chosenComparison && session.runComparison(chosenComparison))}
                    disabled={batchRunning && !comparison?.running}
                    title="Runs each variant or swept value in turn to the photon budget, on top of the current params."
                >{comparison?.running ? 'Stop' : 'Compare'}</button>
            </div>
        {/if}
        {#if comparison}
            <section class="inspector-group">
                <h3>{comparison.label}</h3>
                {#if figureLabels.length > 0}
                    <div class="field-row">
                        <label for="light-comparison-figure">Figure</label>
                        <select id="light-comparison-figure" value={chosenFigure ?? ''} onchange={(event) => { figureChoice = event.currentTarget.value; }}>
                            {#each figureLabels as label}
                                <option value={label}>{label}</option>
                            {/each}
                        </select>
                    </div>
                {/if}
                <table class="light-events">
                    <tbody>
                        {#each comparison.runs as run}
                            {@const figure = run.status === 'done' ? runFigure(run) : null}
                            <tr>
                                <th scope="row" title={run.message ?? JSON.stringify(run.overrides)}>{run.label}</th>
                                <td>
                                    {#if figure}
                                        {formatFigure(figure.value, figure.sigma, figure.unit)}
                                    {:else}
                                        <strong class:light-check-fail={run.status === 'error'}>{run.status === 'error' ? run.message ?? 'error' : run.status}</strong>
                                    {/if}
                                </td>
                                <td>{run.status === 'done' ? figureDelta(run) : ''}</td>
                            </tr>
                        {/each}
                    </tbody>
                </table>
                <p class="group-caption">Each run sets its params on top of the session's{Object.keys(comparison.base).length > 0 ? ` (overrides: ${Object.keys(comparison.base).join(', ')})` : ''}; the last column is the difference from the first run, in combined σ when both have one.</p>
                {#if sweepPoints.length >= 2}
                    <SeriesPlot
                        points={sweepPoints}
                        formatX={formatSweepX}
                        formatY={(y) => `${Number(y.toPrecision(4))}${sweepUnit ? ` ${sweepUnit}` : ''}`}
                        label={`${chosenFigure} against ${comparison.param?.label ?? 'the swept param'}`}
                        caption={`${chosenFigure} against ${comparison.param?.label ?? 'the swept param'}, ± one standard error (shaded).`}
                        markers
                    />
                {/if}
                {#if differenceSensor && doneRuns.length >= 2}
                    <h3>Difference map</h3>
                    <div class="field-grid">
                        {#if differenceSensors.length > 1}
                            <div class="field-row">
                                <label for="light-difference-sensor">Sensor</label>
                                <select id="light-difference-sensor" value={differenceSensor} onchange={(event) => { differenceSensorChoice = event.currentTarget.value; }}>
                                    {#each differenceSensors as id}
                                        <option value={id}>{id}</option>
                                    {/each}
                                </select>
                            </div>
                        {/if}
                        <div class="field-row">
                            <label for="light-difference-b">B</label>
                            <select id="light-difference-b" value={String(Math.min(differenceB, doneRuns.length - 1))} onchange={(event) => { differenceB = Number(event.currentTarget.value); }}>
                                {#each doneRuns as run, index}
                                    <option value={String(index)}>{run.label}</option>
                                {/each}
                            </select>
                        </div>
                        <div class="field-row">
                            <label for="light-difference-a">minus A</label>
                            <select id="light-difference-a" value={String(Math.min(differenceA, doneRuns.length - 1))} onchange={(event) => { differenceA = Number(event.currentTarget.value); }}>
                                {#each doneRuns as run, index}
                                    <option value={String(index)}>{run.label}</option>
                                {/each}
                            </select>
                        </div>
                    </div>
                    {#if difference}
                        <div class="light-map-frame">
                            <canvas class="light-map" bind:this={differenceCanvas} width="1" height="1"></canvas>
                        </div>
                        <div class="light-legend">
                            <span class="light-legend-bar" style={`background: ${divergingGradient()}`}></span>
                            <div class="light-legend-labels">
                                <span>{formatDifference(-difference.limit)}</span>
                                <div class="segmented" role="group" aria-label="Difference unit">
                                    <button type="button" aria-pressed={differenceMode === 'lux'} onclick={() => { differenceMode = 'lux'; }}>lx</button>
                                    <button type="button" aria-pressed={differenceMode === 'sigma'} onclick={() => { differenceMode = 'sigma'; }}>σ</button>
                                </div>
                                <span>{formatDifference(difference.limit)}</span>
                            </div>
                        </div>
                        <p class="group-caption">B − A per bin; red where B is brighter. {(difference.significantShare * 100).toFixed(1)} % of the lit bins differ by more than 3 σ.</p>
                    {:else}
                        <p class="group-caption">These two runs bin the sensor differently; pick runs with the same bins.</p>
                    {/if}
                {/if}
                <div class="action-row">
                    <button class="action-button action-button-secondary" type="button" onclick={exportComparison} disabled={doneRuns.length === 0}>Download comparison JSON</button>
                </div>
            </section>
        {/if}
        {#if view.suite}
            <section class="inspector-group">
                <h3>Validation suite</h3>
                <table class="light-events">
                    <tbody>
                        {#each view.suite.entries as entry}
                            <tr>
                                <th scope="row" title={entry.message ?? ''}>{entry.title}</th>
                                <td>{entry.checks.map((check) => `${check.deviationSigma >= 0 ? '+' : ''}${check.deviationSigma.toFixed(1)}σ`).join(' ')}</td>
                                <td><strong class:light-check-pass={entry.status === 'passed'} class:light-check-fail={entry.status === 'failed' || entry.status === 'error'}>{entry.status}</strong></td>
                            </tr>
                        {/each}
                    </tbody>
                </table>
            </section>
        {/if}

        <div class="light-sensor-row">
            {#if view.sensors.length > 1}
                <div class="segmented" role="group" aria-label="Sensor">
                    {#each view.sensors as sensor}
                        <button type="button" aria-pressed={sensor.id === view.selectedSensorId} onclick={() => session.selectSensor(sensor.id)}>{sensor.id}</button>
                    {/each}
                </div>
            {/if}
            <button
                class="action-button action-button-secondary"
                type="button"
                aria-pressed={view.viewCamera}
                onclick={() => session.setViewCamera(!view?.viewCamera)}
                title="A camera following the viewport (sensor 'view'): the scene as the light leaves it, from where you look. Moving the view restarts the run."
            >{view.viewCamera ? 'Stop viewing' : 'See from the viewport'}</button>
        </div>
        {#if view.viewCamera}
            <p class="group-caption">Camera 'view' follows the viewport and replaces any camera the study declares, so checks reading that camera fail until you stop viewing.</p>
        {/if}

        {#if farReadout}
            <section class="inspector-summary" aria-label="Far field">
                <article class="summary-chip">
                    <span class="summary-chip-label">Peak intensity</span>
                    <strong class="summary-chip-value">{farReadout.maxCd.toPrecision(3)} cd</strong>
                </article>
                <article class="summary-chip">
                    <span class="summary-chip-label">Nadir (γ 0°)</span>
                    <strong class="summary-chip-value">{farReadout.meanCandela[0].toPrecision(3)} cd</strong>
                </article>
                <article class="summary-chip">
                    <span class="summary-chip-label">Escaped</span>
                    <strong class="summary-chip-value">{farReadout.lumens.toPrecision(3)} ± {farReadout.lumensSigma.toPrecision(2)} lm</strong>
                </article>
                <article class="summary-chip">
                    <span class="summary-chip-label">Bins</span>
                    <strong class="summary-chip-value">γ {farReadout.gammaStepDeg}° × C {farReadout.cStepDeg}°</strong>
                </article>
            </section>
        {/if}

        {#if farReadout}
            <section class="inspector-group">
                <h3>Far-field intensity</h3>
                <FarFieldPolar readout={farReadout} />
                <p class="group-caption">Intensity of the light leaving the world bounds, which act as the luminaire: γ 0° points down (−Y), C0 along +X, C90 along +Z.</p>
            </section>
        {:else if cameraView}
            <section class="inspector-group">
                <h3>Camera</h3>
                <div class="light-map-frame">
                    <canvas
                        class="light-map light-camera"
                        style={`aspect-ratio: ${cameraView.width} / ${cameraView.height}`}
                        bind:this={mapCanvas}
                        width="1"
                        height="1"
                        onpointermove={handleCameraPointer}
                        onpointerleave={() => { cameraHover = null; }}
                    ></canvas>
                </div>
                <label class="light-exposure">
                    <span>Exposure</span>
                    <input type="range" min="-6" max="6" step="0.5" value={view.exposureEv} oninput={(event) => session.setExposure(Number(event.currentTarget.value))} />
                    <span>{view.exposureEv >= 0 ? '+' : ''}{view.exposureEv} EV</span>
                </label>
                <div class="light-display">
                    <span>White</span>
                    <div class="segmented" role="group" aria-label="White balance">
                        <button type="button" aria-pressed={view.whiteBalance === 'source'} onclick={() => session.setWhiteBalance('source')} title="The emitted light, all sources mixed, shows as white">Source</button>
                        <button type="button" aria-pressed={view.whiteBalance === 'none'} onclick={() => session.setWhiteBalance('none')} title="No adaptation: sRGB's D65 shows as white, so warm sources look warm">D65</button>
                    </div>
                    <span>Highlights</span>
                    <div class="segmented" role="group" aria-label="Highlights">
                        <button type="button" aria-pressed={view.shoulder} onclick={() => session.setShoulder(true)} title="Linear up to 0.6 of the white, then rolled off to white 4 EV past it">Shoulder</button>
                        <button type="button" aria-pressed={!view.shoulder} onclick={() => session.setShoulder(false)} title="Linear, clipped at the white">Clip</button>
                    </div>
                </div>
                <p class="group-caption light-hover">
                    {#if cameraHover}
                        Pixel ({cameraHover.u}, {cameraHover.v}): {formatNits(cameraHover.luminance)}{Number.isFinite(cameraHover.error) ? ` ± ${(cameraHover.error * 100).toFixed(1)} %` : ''}
                    {:else}
                        Point at the picture to read a pixel's luminance. White at 0 EV: {formatNits(cameraView.scaleLuminance)} (the 99th percentile); brightest pixel {formatNits(cameraView.maxLuminance)}.
                    {/if}
                </p>
                <p class="group-caption">Light traced to a pinhole: each emission point, each diffuse or glossy hit, each light a thin sheet lets through diffusely and each later scattering in hazy air with a clear line to the camera adds its light to the pixel it falls in. A second pass from the camera shows the sources in mirrors, through glass and through clear sheets, the diffuse surfaces seen that way from an irradiance grid the photons fill (glossy ones stay dark there), and the haze lit straight by the sources along each pixel's ray; sensors do not show. Colours are sRGB, white balanced to the emitted light (Source) or not at all (D65, warm sources look warm); the shoulder keeps highlights up to 4 EV past the white from clipping. Both change the picture only: hover readings and the CSV are the measured luminance and XYZ.</p>
            </section>
        {:else}
            <section class="inspector-group">
                <h3>{mapTitle}</h3>
                <div class="light-map-frame">
                    <canvas
                        class="light-map"
                        bind:this={mapCanvas}
                        width="1"
                        height="1"
                        onpointerdown={startProfile}
                        onpointermove={handleMapPointer}
                        onpointerup={endProfile}
                        onpointercancel={endProfile}
                        onpointerleave={() => { hover = null; }}
                    ></canvas>
                    {#if profileLine && planeSpec}
                        <svg class="light-profile-overlay" viewBox={`${-planeSpec.sizeMm[0] / 2} ${-planeSpec.sizeMm[1] / 2} ${planeSpec.sizeMm[0]} ${planeSpec.sizeMm[1]}`} preserveAspectRatio="none" aria-hidden="true">
                            <line x1={profileLine.from[0]} y1={-profileLine.from[1]} x2={profileLine.to[0]} y2={-profileLine.to[1]} />
                        </svg>
                    {/if}
                    <span class="light-axis light-axis-u">u {axisLabels.u} →</span>
                    <span class="light-axis light-axis-v">v {axisLabels.v} ↑</span>
                </div>
                <div class="light-legend">
                    <span class="light-legend-bar" style={`background: ${rampGradient()}`}></span>
                    <div class="light-legend-labels">
                        <span>{readout ? formatLux(legendMin) : '–'}</span>
                        <div class="segmented" role="group" aria-label="Map scale">
                            <button type="button" aria-pressed={view.scale === 'linear'} onclick={() => session.setScale('linear')}>Linear</button>
                            <button type="button" aria-pressed={view.scale === 'log'} onclick={() => session.setScale('log')}>Log</button>
                        </div>
                        <span>{readout ? `${readout.scaleLux < readout.maxLux ? '≥ ' : ''}${formatLux(readout.scaleLux)}` : '–'}</span>
                    </div>
                </div>
                <p class="group-caption light-hover">
                    {#if hover && readout}
                        u {hoverPositionMm(hover.u, readout.binsU, 0)} mm, v {hoverPositionMm(hover.v, readout.binsV, 1)} mm: {formatLux(hover.lux)}{Number.isFinite(hover.error) ? ` ± ${(hover.error * 100).toFixed(1)} %` : ''}
                    {:else}
                        Point at the map to read a bin; drag across it for a profile.{#if readout && planeSpec} Bins: {readout.binsU} × {readout.binsV} over {planeSpec.sizeMm[0]} × {planeSpec.sizeMm[1]} mm.{/if}
                    {/if}
                </p>
                {#if planeSpec && planeSpec.mode !== 'absorb'}
                    <p class="group-caption">
                        {planeSpec.mode === 'fluence'
                            ? 'A slice: photons cross it and go on. It maps the fluence rate, the light through each point from every direction per m² of cross-section (lm/m², shown as lx).'
                            : 'A slice: photons cross it and go on. It maps the illuminance of the light crossing it from its front.'}
                    </p>
                {/if}
                {#if profile && profile.lengthMm > 0}
                    <div class="light-profile-head">
                        <span class="group-caption">Profile, ({profileLine?.from.map((value) => value.toFixed(1)).join(', ')}) → ({profileLine?.to.map((value) => value.toFixed(1)).join(', ')}) mm</span>
                        <button class="action-button action-button-secondary" type="button" onclick={() => { profileLine = null; }}>Clear</button>
                    </div>
                    <SeriesPlot
                        points={profile.samples.map((sample) => ({ x: sample.distanceMm, y: sample.lux, sigma: sample.sigma }))}
                        formatX={(x) => `${x.toFixed(1)} mm`}
                        formatY={formatLux}
                        label={`${quantity} along the drawn line`}
                        caption={`${quantity} along the line, ± one standard error (shaded). Drag on the map for another line.`}
                    />
                {/if}
            </section>
        {/if}

        <section class="inspector-summary" aria-label="Light summary">
            {#if readout}
                <article class="summary-chip">
                    <span class="summary-chip-label">Centre</span>
                    <strong class="summary-chip-value">{formatLux(readout.centreLux)} ± {formatLux(readout.centreLuxSigma)}</strong>
                </article>
                <article class="summary-chip">
                    <span class="summary-chip-label">Peak</span>
                    <strong class="summary-chip-value">{formatLux(readout.maxLux)}</strong>
                </article>
                {#if readout.mode !== 'fluence'}
                    <!-- A fluence slice weights crossings by 1 / |cos θ|: its sum is no flux. -->
                    <article class="summary-chip">
                        <span class="summary-chip-label">{readout.mode === 'absorb' ? 'On receiver' : 'Through it'}</span>
                        <strong class="summary-chip-value">{view.emission ? `${readout.lumens.toPrecision(3)} lm (${formatPercent(readout.lumens / view.emission.luminousLm)})` : '–'}</strong>
                    </article>
                {/if}
            {/if}
            <article class="summary-chip">
                <span class="summary-chip-label">Source</span>
                <strong class="summary-chip-value">{view.emission ? `${view.emission.luminousLm.toPrecision(3)} lm, ${view.emission.inBandW.toPrecision(3)} W visible` : '–'}</strong>
            </article>
            <article class="summary-chip">
                <span class="summary-chip-label">Photons</span>
                <strong class="summary-chip-value">{worldReadout ? `${formatCount(worldReadout.photons)} / ${formatCount(view.photonBudget)}` : '–'}</strong>
            </article>
            <article class="summary-chip">
                <span class="summary-chip-label">Rate</span>
                <strong class="summary-chip-value">{view.photonsPerSecond > 0 ? `${formatCount(view.photonsPerSecond)}/s` : '–'}</strong>
            </article>
            {#if readout}
                <article class="summary-chip">
                    <span class="summary-chip-label">Median error</span>
                    <strong class="summary-chip-value" title="Relative standard error, median over bins above 10 % of the peak">{readout?.medianRelativeError != null ? `${(readout.medianRelativeError * 100).toFixed(1)} %` : '–'}</strong>
                </article>
                <article class="summary-chip">
                    <span class="summary-chip-label">Colour</span>
                    <strong class="summary-chip-value">{readout?.chromaticity && readout.cct ? `${readout.cct.toFixed(0)} K (x ${readout.chromaticity.x.toFixed(3)}, y ${readout.chromaticity.y.toFixed(3)})` : '–'}</strong>
                </article>
            {/if}
        </section>

        {#if view.results.length > 0 || view.resultsError}
            <section class="inspector-group">
                <h3>Results</h3>
                {#if view.resultsError}
                    <p class="light-error" role="alert">{view.resultsError}</p>
                {/if}
                <table class="light-events">
                    <tbody>
                        {#each view.results as result}
                            <tr>
                                <th scope="row">{result.label}</th>
                                <td>{Number.isFinite(result.value) ? result.value.toPrecision(4) : '–'}{result.sigma !== null && Number.isFinite(result.value) ? ` ± ${result.sigma.toPrecision(2)}` : ''} {result.unit}</td>
                            </tr>
                        {/each}
                    </tbody>
                </table>
            </section>
        {/if}

        {#if view.record || view.recordError}
            <section class="inspector-group">
                <h3>Committed result</h3>
                {#if view.recordError}
                    <p class="light-error" role="alert">{view.recordError}</p>
                {/if}
                {#if view.record}
                    {@const record = view.record}
                    {@const mismatches = record.rows.filter((row) => !row.matches).length}
                    <p class="group-caption">
                        studies/{view.studyId}/result.json, {formatCount(record.recordPhotons)} photons.
                        {#if record.filesChanged.length > 0}
                            Changed since: {record.filesChanged.join(', ')}.
                        {/if}
                        {#if record.paramsDiffer.length > 0}
                            Its params differ in {record.paramsDiffer.join(', ')}.
                        {:else if !record.complete}
                            Compared when the run reaches its photon count.
                        {:else}
                            {mismatches === 0 ? 'Every figure reproduces.' : `${mismatches} of ${record.rows.length} figures differ.`}
                        {/if}
                    </p>
                    {#if record.paramsDiffer.length > 0}
                        <div class="action-row">
                            <button class="action-button action-button-secondary" type="button" onclick={() => session.useRecordParams()}>Use its params</button>
                        </div>
                    {/if}
                    <table class="light-events">
                        <tbody>
                            {#each record.rows as row}
                                <tr>
                                    <th scope="row" title={`result.json: ${formatFigure(row.recorded.value, row.recorded.sigma, row.unit)}`}>{row.label}</th>
                                    <td>{row.current ? formatFigure(row.current.value, row.current.sigma, row.unit) : 'not reported'}</td>
                                    <td>
                                        <strong class:light-check-pass={record.complete && row.matches} class:light-check-fail={record.complete && !row.matches}>
                                            {row.deviationSigma !== null
                                                ? `${row.deviationSigma >= 0 ? '+' : ''}${row.deviationSigma.toFixed(1)} σ`
                                                : row.relativeDifference !== null
                                                    ? `${row.relativeDifference >= 0 ? '+' : ''}${(row.relativeDifference * 100).toFixed(2)} %`
                                                    : '–'}
                                        </strong>
                                    </td>
                                </tr>
                            {/each}
                        </tbody>
                    </table>
                    <p class="group-caption">A figure with a standard error matches within 3 σ of the two runs combined; one without, within 1 %. Hover a label for the committed value.</p>
                {/if}
            </section>
        {/if}

        {#if view.checks.length > 0 || view.checksError}
            <section class="inspector-group">
                <h3>Checks</h3>
                {#if view.checksError}
                    <p class="light-error" role="alert">{view.checksError}</p>
                {/if}
                <table class="light-events">
                    <tbody>
                        {#each view.checks as check}
                            {@const pass = Math.abs(check.deviationSigma) <= 3}
                            <tr>
                                <th scope="row">{check.label}</th>
                                <td title={`expected ${check.expected.toPrecision(5)} ${check.unit}`}>{check.measured.toPrecision(4)} ± {check.sigma.toPrecision(2)} {check.unit}</td>
                                <td><strong class:light-check-fail={!pass} class:light-check-pass={pass}>{check.deviationSigma >= 0 ? '+' : ''}{check.deviationSigma.toFixed(2)} σ</strong></td>
                            </tr>
                        {/each}
                    </tbody>
                </table>
                <p class="group-caption">Each check states its analytic expectation in the study file; it passes within 3 σ.</p>
            </section>
        {/if}

        {#if worldReadout}
            <section class="inspector-group">
                <h3>Where the light went</h3>
                <table class="light-events">
                    <tbody>
                        {#each worldReadout.events as share}
                            <tr>
                                <th scope="row">{share.label}</th>
                                <td>{formatPercent(share.fraction)}</td>
                                <td>{share.lumens.toPrecision(3)} lm</td>
                            </tr>
                        {/each}
                    </tbody>
                </table>
                <p class="group-caption">
                    {worldReadout.bookkeepingCloses ? 'Every photon is accounted for.' : 'Bookkeeping does not close: some photons are missing from the counters.'}
                    {#if worldReadout.cameraEvents > 0}
                        The camera saw {formatCount(worldReadout.cameraEvents)} points.
                    {/if}
                    {#if worldReadout.inFlight > 0}
                        {formatCount(worldReadout.inFlight)} photons are still in flight; their later events are still to come.
                    {/if}
                    {#if view.sensors.some((sensor) => sensor.kind === 'plane' && sensor.mode !== 'absorb')}
                        Photons crossed the slices {formatCount(worldReadout.crossings)} times on their way.
                    {/if}
                    Radiometric values cover 360–830 nm only.
                </p>
            </section>
        {/if}

        {#each sections as [title, specs]}
            <section class="inspector-group">
                <h3>{title}</h3>
                <div class="field-grid">
                    {#each specs as spec}
                        {@const overridden = view.overriddenKeys.includes(spec.key)}
                        {@const value = view.params[spec.key]}
                        <div class="field-row" class:field-row-slider={!spec.options} class:field-row-overridden={overridden}>
                            <label for={`light-${spec.key}`} title={spec.description ?? ''}>
                                {spec.label}{spec.unit ? ` (${spec.unit})` : ''}
                                {#if overridden}
                                    <button
                                        class="field-override-reset"
                                        type="button"
                                        title="Reset to the study default."
                                        aria-label={`Reset ${spec.label} to the study default`}
                                        onclick={() => session.resetParam(spec.key)}
                                    >&#8634;</button>
                                {/if}
                            </label>
                            {#if spec.options}
                                <select id={`light-${spec.key}`} value={String(value)} onchange={(event) => commit(spec, event.currentTarget.value)}>
                                    {#each spec.options as option, index}
                                        <option value={String(index)}>{option}</option>
                                    {/each}
                                </select>
                            {:else}
                                <input
                                    class="field-slider"
                                    type="range"
                                    min={spec.min}
                                    max={spec.max}
                                    step={spec.step}
                                    value={value}
                                    aria-label={`${spec.label} slider`}
                                    oninput={(event) => commit(spec, event.currentTarget.value)}
                                >
                                <input
                                    id={`light-${spec.key}`}
                                    type="number"
                                    min={spec.min}
                                    max={spec.max}
                                    step={spec.step}
                                    value={formatParam(spec, value)}
                                    onchange={(event) => commit(spec, event.currentTarget.value)}
                                >
                            {/if}
                        </div>
                    {/each}
                </div>
            </section>
        {/each}

        <p class="group-caption">
            The study file holds the defaults; changes here are session overrides. Copy them as code to commit an
            exploration. Scene parameters (the Scene tab) apply live to a body that follows the open scene; a pinned
            scene takes its uniforms from the study.
        </p>
        {#if view.overriddenKeys.length > 0}
            <div class="action-row">
                <button class="action-button action-button-secondary" type="button" onclick={copyOverrides}>Copy overrides as code</button>
                <button class="action-button action-button-secondary" type="button" onclick={() => session.resetAllParams()}>Reset all</button>
            </div>
            {#if copyStatus}
                <pre class="light-copy-status">{copyStatus}</pre>
            {/if}
        {/if}
    {/if}
</aside>
