<script lang="ts">
    import type { LightSession, LightSessionState } from '../../optics/light-session';
    import { LOG_DECADES, rampGradient } from '../../optics/sensors/false-colour';
    import type { StudyParamSpec } from '../../optics/study/params';
    import { downloadTextFile } from '../../ui/file-export';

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

    const readout = $derived(view?.readout ?? null);
    const axisLabels = $derived(view?.params.receiverSide === 2 ? { u: '+Z', v: '+Y' } : { u: '+X', v: '+Z' });
    const legendMin = $derived(view?.scale === 'log' && readout ? readout.maxLux / 10 ** LOG_DECADES : 0);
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

    function handleMapPointer(event: PointerEvent): void {
        const canvas = mapCanvas;
        const current = readout;
        if (!canvas || !current) {
            hover = null;
            return;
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

    function hoverPositionMm(index: number, bins: number): string {
        const size = view?.params.receiverSizeMm ?? 0;
        return ((index + 0.5) * (size / bins) - size / 2).toFixed(1);
    }

    function exportCsv(): void {
        const csv = session.exportCsv();
        if (csv) {
            downloadTextFile(`light-${Date.now()}.csv`, csv);
        }
    }
</script>

<aside class="light-panel" aria-label="Light workbench">
    {#if view}
        <header class="light-header">
            <div class="light-title">
                <h2>{view.studyTitle}</h2>
                <span class="light-subtitle">{view.geometryTitle ? `Following ${view.geometryTitle}` : 'No geometry yet'}</span>
            </div>
            <span class="light-status" data-status={view.status}>{statusLabel}</span>
        </header>

        {#if view.status === 'error'}
            <p class="light-error" role="alert">{view.message}</p>
        {/if}

        <div class="action-row light-actions">
            <button class="action-button action-button-secondary" type="button" onclick={() => session.togglePause()} disabled={view.status === 'error' || view.status === 'done'}>
                {view.status === 'paused' ? 'Resume' : 'Pause'}
            </button>
            <button class="action-button action-button-secondary" type="button" onclick={() => session.restart()}>Restart</button>
            <button class="action-button action-button-secondary" type="button" onclick={exportCsv} disabled={!readout}>Download CSV</button>
        </div>

        <section class="inspector-group">
            <h3>Receiver illuminance</h3>
            <div class="light-map-frame">
                <canvas
                    class="light-map"
                    bind:this={mapCanvas}
                    width="1"
                    height="1"
                    onpointermove={handleMapPointer}
                    onpointerleave={() => { hover = null; }}
                ></canvas>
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
                    <span>{readout ? formatLux(readout.maxLux) : '–'}</span>
                </div>
            </div>
            <p class="group-caption light-hover">
                {#if hover && readout}
                    u {hoverPositionMm(hover.u, readout.binsU)} mm, v {hoverPositionMm(hover.v, readout.binsV)} mm: {formatLux(hover.lux)}{Number.isFinite(hover.error) ? ` ± ${(hover.error * 100).toFixed(1)} %` : ''}
                {:else}
                    Point at the map to read a bin. Bins: {view.params.receiverBins} × {view.params.receiverBins}, {view.params.receiverSizeMm} mm square.
                {/if}
            </p>
        </section>

        <section class="inspector-summary" aria-label="Light summary">
            <article class="summary-chip">
                <span class="summary-chip-label">Centre</span>
                <strong class="summary-chip-value">{readout ? `${formatLux(readout.centreLux)} ± ${formatLux(readout.centreLuxSigma)}` : '–'}</strong>
            </article>
            <article class="summary-chip">
                <span class="summary-chip-label">Peak</span>
                <strong class="summary-chip-value">{readout ? formatLux(readout.maxLux) : '–'}</strong>
            </article>
            <article class="summary-chip">
                <span class="summary-chip-label">On receiver</span>
                <strong class="summary-chip-value">{readout && view.emission ? `${readout.sensorLm.toPrecision(3)} lm (${formatPercent(readout.sensorLm / view.emission.luminousLm)})` : '–'}</strong>
            </article>
            <article class="summary-chip">
                <span class="summary-chip-label">Source</span>
                <strong class="summary-chip-value">{view.emission ? `${view.emission.luminousLm.toPrecision(3)} lm, ${view.emission.inBandW.toPrecision(3)} W visible` : '–'}</strong>
            </article>
            <article class="summary-chip">
                <span class="summary-chip-label">Photons</span>
                <strong class="summary-chip-value">{readout ? `${formatCount(readout.photons)} / ${formatCount(view.photonBudget)}` : '–'}</strong>
            </article>
            <article class="summary-chip">
                <span class="summary-chip-label">Rate</span>
                <strong class="summary-chip-value">{view.photonsPerSecond > 0 ? `${formatCount(view.photonsPerSecond)}/s` : '–'}</strong>
            </article>
            <article class="summary-chip">
                <span class="summary-chip-label">Median error</span>
                <strong class="summary-chip-value" title="Relative standard error, median over bins above 10 % of the peak">{readout?.medianRelativeError != null ? `${(readout.medianRelativeError * 100).toFixed(1)} %` : '–'}</strong>
            </article>
            <article class="summary-chip">
                <span class="summary-chip-label">Colour</span>
                <strong class="summary-chip-value">{readout?.chromaticity && readout.cct ? `${readout.cct.toFixed(0)} K (x ${readout.chromaticity.x.toFixed(3)}, y ${readout.chromaticity.y.toFixed(3)})` : '–'}</strong>
            </article>
        </section>

        {#if view.validation}
            {@const check = view.validation}
            <section class="inspector-group">
                <h3>Validation</h3>
                <p class="group-caption">
                    {check.label}: expected {formatLux(check.expectedLux)}, measured {formatLux(check.measuredLux)} ± {formatLux(check.sigmaLux)}
                    (<strong class:light-check-fail={Math.abs(check.deviationSigma) > 3}>{check.deviationSigma >= 0 ? '+' : ''}{check.deviationSigma.toFixed(2)} σ</strong>).
                    Passes within 3 σ.
                </p>
            </section>
        {/if}

        {#if readout}
            <section class="inspector-group">
                <h3>Where the light went</h3>
                <table class="light-events">
                    <tbody>
                        {#each readout.events as share}
                            <tr>
                                <th scope="row">{share.label}</th>
                                <td>{formatPercent(share.fraction)}</td>
                                <td>{share.lumens.toPrecision(3)} lm</td>
                            </tr>
                        {/each}
                    </tbody>
                </table>
                <p class="group-caption">
                    {readout.bookkeepingCloses ? 'Every photon is accounted for.' : 'Bookkeeping does not close: some photons are missing from the counters.'}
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
            The study's parameters are session-only for now: studies as committed files come next. Scene
            parameters (the Inspector tab above) apply here live.
        </p>
        {#if view.overriddenKeys.length > 0}
            <div class="action-row">
                <button class="action-button action-button-secondary" type="button" onclick={() => session.resetAllParams()}>Reset all study parameters</button>
            </div>
        {/if}
    {/if}
</aside>
