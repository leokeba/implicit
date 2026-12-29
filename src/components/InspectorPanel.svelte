<script lang="ts">
    import InspectorSchemaTab from './inspector/InspectorSchemaTab.svelte';
    import ShapeFeatureList from './inspector/ShapeFeatureList.svelte';
    import type { ShapePanelHandlers, ShapePanelState } from '../ui/shape-panel';
    import {
        buildInspectorTabSchema,
        INSPECTOR_TABS,
        type ControlTabId,
        type InspectorSchemaHandlers,
        type InspectorSchemaState,
    } from '../ui/inspector-schema';

    interface Props {
        activeTab: ControlTabId;
        state: InspectorSchemaState;
        handlers: InspectorSchemaHandlers;
        onSelectTab: (tabId: ControlTabId) => void | Promise<void>;
        /** The feature list of a shape-program scene; null hides the Shape tab. */
        shapeState?: ShapePanelState | null;
        shapeHandlers?: ShapePanelHandlers | null;
    }

    let {
        activeTab,
        state,
        handlers,
        onSelectTab,
        shapeState = null,
        shapeHandlers = null,
    }: Props = $props();

    const tabs = $derived(INSPECTOR_TABS.filter((tab) => tab.id !== 'shape' || shapeState !== null));
    const shownTab = $derived(tabs.some((tab) => tab.id === activeTab) ? activeTab : 'scene');
    const activeSchema = $derived(buildInspectorTabSchema(shownTab, state));

    function handleTabKeydown(event: KeyboardEvent): void {
        const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
        if (!keys.includes(event.key)) {
            return;
        }
        event.preventDefault();

        const currentIndex = tabs.findIndex((tab) => tab.id === shownTab);
        let nextIndex = currentIndex;
        if (event.key === 'ArrowLeft') {
            nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
        } else if (event.key === 'ArrowRight') {
            nextIndex = (currentIndex + 1) % tabs.length;
        } else if (event.key === 'Home') {
            nextIndex = 0;
        } else {
            nextIndex = tabs.length - 1;
        }

        const nextTab = tabs[nextIndex];
        void onSelectTab(nextTab.id);
        const tabBar = (event.currentTarget as HTMLElement);
        const buttons = tabBar.querySelectorAll<HTMLButtonElement>('[role="tab"]');
        buttons[nextIndex]?.focus();
    }
</script>

<aside id="controls" aria-label="Inspector">
    <div class="controls-shell">
        <!-- svelte-ignore a11y_interactive_supports_focus -->
        <div class="tab-bar" role="tablist" aria-label="Inspector sections" onkeydown={handleTabKeydown}>
            {#each tabs as tab}
                <button
                    class:is-active={shownTab === tab.id}
                    class="tab-button"
                    type="button"
                    role="tab"
                    id={`inspector-tab-${tab.id}`}
                    aria-selected={shownTab === tab.id}
                    aria-controls="inspector-tabpanel"
                    tabindex={shownTab === tab.id ? 0 : -1}
                    onclick={() => onSelectTab(tab.id)}
                >
                    {tab.label}
                </button>
            {/each}
        </div>

        <div class="tab-panels" id="inspector-tabpanel" role="tabpanel" aria-labelledby={`inspector-tab-${shownTab}`}>
            {#if shownTab === 'shape' && shapeState && shapeHandlers}
                <ShapeFeatureList panel={shapeState} handlers={shapeHandlers} />
            {:else}
                <InspectorSchemaTab tab={activeSchema} {state} {handlers} />
            {/if}
        </div>
    </div>
</aside>
