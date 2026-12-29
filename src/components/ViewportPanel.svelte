<script lang="ts">
    import Icon from './Icon.svelte';
    import ShapeHandles from './ShapeHandles.svelte';
    import ToolpathPreviewControls from './ToolpathPreviewControls.svelte';
    import type { ComponentProps, Snippet } from 'svelte';
    import type { ToolpathPreviewView } from '../studio/types';
    import type { LayoutMode } from '../app/layout-mode';
    import { VIEW_MODE_OPTIONS } from '../ui/inspector-schema';

    interface Props {
        layoutMode: LayoutMode;
        viewMode: number;
        /** Off while another workbench draws its own picture over the model's. */
        showViewModes: boolean;
        onCommitViewMode: (viewMode: number) => void;
        /** Held in the scene, rather than turning with the camera. */
        lightFixed: boolean;
        onToggleLight: () => void;
        inspectorCollapsed: boolean;
        editorVisible: boolean;
        viewerFullscreen: boolean;
        onResetView: () => void;
        onToggleInspector: () => void | Promise<void>;
        onToggleEditor: () => void | Promise<void>;
        onToggleViewerFullscreen: () => void | Promise<void>;
        hasToolpath: boolean;
        toolpathVisible: boolean;
        onToggleToolpath: () => void;
        toolpathPreview: ToolpathPreviewView | null;
        onSelectToolpathChannel: (key: string) => void;
        onToolpathLayerRange: (minLayer: number, maxLayer: number) => void;
        onToggleToolpathTravels: (visible: boolean) => void;
        onToggleToolpathAutoScale: (autoScale: boolean) => void;
        /** Viewport handles of the selected shape steps (the Shape tab); null when there are none to show. */
        shapeHandles?: ComponentProps<typeof ShapeHandles> | null;
        /** What the Light and Sun workbenches lay over the viewport. */
        children?: Snippet;
    }

    let {
        layoutMode,
        viewMode,
        showViewModes,
        onCommitViewMode,
        lightFixed,
        onToggleLight,
        inspectorCollapsed,
        editorVisible,
        viewerFullscreen,
        onResetView,
        onToggleInspector,
        onToggleEditor,
        onToggleViewerFullscreen,
        hasToolpath,
        toolpathVisible,
        onToggleToolpath,
        toolpathPreview,
        onSelectToolpathChannel,
        onToolpathLayerRange,
        onToggleToolpathTravels,
        onToggleToolpathAutoScale,
        shapeHandles = null,
        children,
    }: Props = $props();

    const panelIcon = $derived(layoutMode === 'narrow' ? 'panel-bottom' as const : 'panel-right' as const);
</script>

<main class="workspace-main">
    <section class="viewport-stage" aria-label="Viewport workspace">
        <div class="viewport-toolbar">
            <div class="viewport-toolbar-group">
                {#if showViewModes}
                    <select
                        id="viewport-view-mode"
                        name="view"
                        class="viewport-select"
                        aria-label="View mode"
                        value={String(viewMode)}
                        onchange={(event) => onCommitViewMode(Number((event.currentTarget as HTMLSelectElement).value))}
                    >
                        {#each VIEW_MODE_OPTIONS as option}
                            <option value={option.value}>{option.label}</option>
                        {/each}
                    </select>
                    {#if viewMode === 0 || viewMode === 3}
                        <button
                            class="icon-button"
                            type="button"
                            aria-label="Hold the light in place"
                            title={lightFixed ? 'The light is held in place. Click to let it turn with the camera' : 'The light turns with the camera. Click to hold it where it is'}
                            aria-pressed={lightFixed}
                            onclick={onToggleLight}
                        >
                            <Icon name="light" />
                        </button>
                    {/if}
                {/if}
                <button class="icon-button" type="button" aria-label="Reset view (F)" title="Reset view (F)" onclick={onResetView}>
                    <Icon name="reset-view" />
                </button>
                {#if hasToolpath}
                    <button class="icon-button" type="button" aria-label="Toolpath" title="Toolpath" aria-pressed={toolpathVisible} onclick={onToggleToolpath}>
                        <Icon name="layers" />
                    </button>
                {/if}
                <button class="icon-button" type="button" aria-label="Fullscreen preview" title={viewerFullscreen ? 'Exit fullscreen (Esc)' : 'Fullscreen preview'} aria-pressed={viewerFullscreen} onclick={onToggleViewerFullscreen}>
                    <Icon name={viewerFullscreen ? 'collapse' : 'expand'} />
                </button>
            </div>

            {#if !viewerFullscreen}
                <div class="viewport-toolbar-group">
                    {#if layoutMode === 'wide'}
                        <button class="icon-button" type="button" aria-label="Code editor" title="Code editor" aria-pressed={editorVisible} onclick={onToggleEditor}>
                            <Icon name="code" />
                        </button>
                    {/if}
                    <button class="icon-button" type="button" aria-label="Side panel" title="Side panel" aria-pressed={!inspectorCollapsed} onclick={onToggleInspector}>
                        <Icon name={panelIcon} />
                    </button>
                </div>
            {/if}
        </div>
        <section id="preview" aria-label="Surface preview"></section>
        {@render children?.()}
        {#if shapeHandles}
            <ShapeHandles {...shapeHandles} />
        {/if}
        {#if toolpathVisible}
            <ToolpathPreviewControls
                view={toolpathPreview}
                onSelectChannel={onSelectToolpathChannel}
                onLayerRange={onToolpathLayerRange}
                onToggleTravels={onToggleToolpathTravels}
                onToggleAutoScale={onToggleToolpathAutoScale}
                startCollapsed={layoutMode === 'narrow'}
            />
        {/if}
    </section>
</main>
