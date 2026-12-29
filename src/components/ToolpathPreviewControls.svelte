<script lang="ts">
    import { buildLegendGradient, toCssColor } from '../core/toolpath-preview/color-ramps';
    import type { ToolpathChannelSummary } from '../core/toolpath-preview/types';
    import type { ToolpathPreviewView } from '../studio/types';

    interface Props {
        view?: ToolpathPreviewView | null;
        onSelectChannel: (key: string) => void;
        onLayerRange: (minLayer: number, maxLayer: number) => void;
        onToggleTravels: (visible: boolean) => void;
        onToggleAutoScale: (autoScale: boolean) => void;
        /** Start folded where the legend would cover most of a small viewport. */
        startCollapsed?: boolean;
    }

    let {
        view = null,
        onSelectChannel,
        onLayerRange,
        onToggleTravels,
        onToggleAutoScale,
        startCollapsed = false,
    }: Props = $props();

    // Only where it starts; the reader folds it from then on.
    // svelte-ignore state_referenced_locally
    let collapsed = $state(startCollapsed);
    let layerFrom = $state(0);
    let layerTo = $state(0);
    let showTravels = $state(true);

    const lastLayer = $derived(Math.max(0, (view?.layerCount ?? 1) - 1));

    // A new slice resets the scrubber: layer indices from the previous
    // toolpath mean nothing against a different layer count.
    const signature = $derived(view ? `${view.layerCount}:${view.segmentCount}` : '');
    $effect.pre(() => {
        void signature;
        layerFrom = 0;
        layerTo = lastLayer;
    });

    const activeChannel = $derived(view?.channels.find((channel) => channel.key === view?.activeChannelKey) ?? null);
    const isCategorical = $derived(activeChannel?.kind === 'categorical');
    const gradient = $derived(activeChannel && !isCategorical ? buildLegendGradient(activeChannel) : '');
    // The legend labels the domain in use, not the channel's whole-toolpath
    // range: with auto-scaling on, those differ as soon as layers are hidden.
    const domainMin = $derived(view?.domainMin ?? 0);
    const domainMax = $derived(view?.domainMax ?? 1);
    const midpoint = $derived(activeChannel?.neutral ?? (domainMin + domainMax) / 2);
    const rangeIsFull = $derived(layerFrom === 0 && layerTo === lastLayer);

    function formatValue(channel: ToolpathChannelSummary, value: number): string {
        const text = value.toFixed(channel.decimals);
        return channel.unit ? `${text} ${channel.unit}` : text;
    }

    function selectChannel(event: Event): void {
        onSelectChannel((event.currentTarget as HTMLSelectElement).value);
    }

    function setLayerFrom(event: Event): void {
        const value = Number((event.currentTarget as HTMLInputElement).value);
        layerFrom = Math.min(value, layerTo);
        onLayerRange(layerFrom, layerTo);
    }

    function setLayerTo(event: Event): void {
        const value = Number((event.currentTarget as HTMLInputElement).value);
        layerTo = Math.max(value, layerFrom);
        onLayerRange(layerFrom, layerTo);
    }

    function showAllLayers(): void {
        layerFrom = 0;
        layerTo = lastLayer;
        onLayerRange(layerFrom, layerTo);
    }

    function toggleTravels(event: Event): void {
        showTravels = (event.currentTarget as HTMLInputElement).checked;
        onToggleTravels(showTravels);
    }

    function toggleAutoScale(event: Event): void {
        onToggleAutoScale((event.currentTarget as HTMLInputElement).checked);
    }
</script>

{#if view}
    <section class="toolpath-controls" aria-label="Toolpath preview controls">
        <button
            class="toolpath-controls-header"
            type="button"
            aria-expanded={!collapsed}
            onclick={() => (collapsed = !collapsed)}
        >
            <span class="toolpath-controls-title">Toolpath</span>
            <span class="toolpath-controls-meta">
                {view.segmentCount.toLocaleString()} segments · {view.layerCount.toLocaleString()} layers
            </span>
            <span class="toolpath-controls-chevron" aria-hidden="true">{collapsed ? '+' : '−'}</span>
        </button>

        {#if !collapsed}
            <div class="toolpath-controls-body">
                {#if view.error}
                    <p class="toolpath-controls-error">{view.error}</p>
                {:else}
                    <label class="toolpath-field">
                        <span class="toolpath-field-label">Colour by</span>
                        <select
                            class="toolpath-select"
                            value={view.activeChannelKey ?? ''}
                            onchange={selectChannel}
                        >
                            {#each view.channels as channel (channel.key)}
                                <option value={channel.key}>{channel.label}</option>
                            {/each}
                        </select>
                    </label>

                    {#if activeChannel}
                        {#if isCategorical}
                            <ul class="toolpath-legend-categories">
                                {#each activeChannel.categories ?? [] as category (category.label)}
                                    <li>
                                        <span
                                            class="toolpath-legend-swatch"
                                            style:background={toCssColor(category.color)}
                                        ></span>
                                        {category.label}
                                    </li>
                                {/each}
                            </ul>
                        {:else}
                            <div class="toolpath-legend">
                                <div class="toolpath-legend-bar" style:background={gradient}></div>
                                <div class="toolpath-legend-scale">
                                    <span>{formatValue(activeChannel, domainMin)}</span>
                                    <span>{formatValue(activeChannel, midpoint)}</span>
                                    <span>{formatValue(activeChannel, domainMax)}</span>
                                </div>
                            </div>
                        {/if}
                        {#if activeChannel.description}
                            <p class="toolpath-legend-note">{activeChannel.description}</p>
                        {/if}
                    {/if}

                    <div class="toolpath-field">
                        <span class="toolpath-field-label">
                            Layers {layerFrom}–{layerTo}
                            {#if !rangeIsFull}
                                <button class="toolpath-inline-reset" type="button" onclick={showAllLayers}>
                                    show all
                                </button>
                            {/if}
                        </span>
                        <input
                            class="toolpath-range"
                            type="range"
                            min="0"
                            max={lastLayer}
                            value={layerFrom}
                            aria-label="First visible layer"
                            oninput={setLayerFrom}
                        />
                        <input
                            class="toolpath-range"
                            type="range"
                            min="0"
                            max={lastLayer}
                            value={layerTo}
                            aria-label="Last visible layer"
                            oninput={setLayerTo}
                        />
                    </div>

                    {#if !isCategorical}
                        <label class="toolpath-check">
                            <input
                                type="checkbox"
                                checked={view.autoScaleDomain}
                                onchange={toggleAutoScale}
                            />
                            Scale ramp to visible layers
                        </label>
                    {/if}

                    {#if view.travelSegmentCount > 0}
                        <label class="toolpath-check">
                            <input type="checkbox" checked={showTravels} onchange={toggleTravels} />
                            Show travels ({view.travelSegmentCount.toLocaleString()})
                        </label>
                    {/if}
                {/if}
            </div>
        {/if}
    </section>
{/if}
