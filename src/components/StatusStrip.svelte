<script lang="ts">
    import Icon from './Icon.svelte';
    import type { ShaderStatusMode } from '../studio/types';

    interface Props {
        shaderStatusMode: ShaderStatusMode;
        shaderStatusText: string;
        shaderStatusDetail: string;
        workspaceStatus: string;
        workspaceActionLabel?: string | null;
        onWorkspaceAction?: (() => void) | null;
        outputStatus: string;
        sliceWarnings?: string[];
        actionPending: boolean;
        progressVisible: boolean;
        progressPercent: number;
        progressPhaseLabel: string;
        progressDetail: string;
    }

    let {
        shaderStatusMode,
        shaderStatusText,
        shaderStatusDetail,
        workspaceStatus,
        workspaceActionLabel = null,
        onWorkspaceAction = null,
        outputStatus,
        sliceWarnings = [],
        actionPending,
        progressVisible,
        progressPercent,
        progressPhaseLabel,
        progressDetail,
    }: Props = $props();

    let diagnosticsOpen = $state(false);
    let warningsOpen = $state(false);
    const shaderFailed = $derived(shaderStatusMode === 'error');
    const hasWarnings = $derived(sliceWarnings.length > 0);
    const clampedProgress = $derived(Math.max(0, Math.min(100, progressPercent)));

    // Compile errors open the diagnostics once per transition into the error
    // state; after that the reader decides whether they stay open.
    $effect(() => {
        if (shaderFailed) {
            diagnosticsOpen = true;
            warningsOpen = false;
        }
    });

    $effect(() => {
        if (!hasWarnings) {
            warningsOpen = false;
        }
    });

    // One panel at a time: both open above the left end of the bar.
    function toggleDiagnostics(): void {
        diagnosticsOpen = !diagnosticsOpen;
        warningsOpen = false;
    }

    function toggleWarnings(): void {
        warningsOpen = !warningsOpen;
        diagnosticsOpen = false;
    }
</script>

<footer class="status-strip">
    {#if diagnosticsOpen}
        <section class="status-diagnostics" aria-label="Shader diagnostics">
            <header>
                <span>Shader diagnostics</span>
                <button class="icon-button icon-button-small" type="button" aria-label="Close shader diagnostics" onclick={() => (diagnosticsOpen = false)}>
                    <Icon name="close" size={14} />
                </button>
            </header>
            <pre aria-live="polite">{shaderStatusDetail}</pre>
        </section>
    {/if}
    {#if warningsOpen}
        <section class="status-diagnostics" aria-label="Slicer warnings">
            <header>
                <span>Slicer warnings</span>
                <button class="icon-button icon-button-small" type="button" aria-label="Close slicer warnings" onclick={() => (warningsOpen = false)}>
                    <Icon name="close" size={14} />
                </button>
            </header>
            <ul class="status-warnings-list">
                {#each sliceWarnings as warning}
                    <li>{warning}</li>
                {/each}
            </ul>
        </section>
    {/if}

    <button
        class={`status-item status-shader status-shader-${shaderStatusMode}`}
        type="button"
        aria-expanded={diagnosticsOpen}
        title="Shader diagnostics"
        onclick={toggleDiagnostics}
    >
        <span class="status-dot" aria-hidden="true"></span>
        <span class="status-text" role="status" aria-live="polite">{shaderStatusText}</span>
    </button>

    <div class="status-item status-command" title={progressDetail || outputStatus}>
        {#if progressVisible}
            <div class="slice-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progressPercent} aria-label="Slicing progress">
                <span class="slice-progress-label">{progressPhaseLabel || 'Slicing'}</span>
                <span class="slice-progress-track"><span class="slice-progress-fill" style={`width: ${clampedProgress}%`}></span></span>
                <span class="slice-progress-percent">{`${Math.round(clampedProgress)}%`}</span>
                {#if progressDetail}
                    <span class="status-text status-muted">{progressDetail}</span>
                {/if}
            </div>
        {:else}
            <span class="status-text">{actionPending ? 'Running…' : outputStatus}</span>
        {/if}
    </div>

    {#if hasWarnings}
        <button
            class="status-item status-warnings"
            type="button"
            aria-expanded={warningsOpen}
            title={sliceWarnings.join('\n')}
            onclick={toggleWarnings}
        >
            <span class="status-dot" aria-hidden="true"></span>
            <span class="status-text">{sliceWarnings.length} warning{sliceWarnings.length === 1 ? '' : 's'}</span>
        </button>
    {/if}

    <div class="status-item status-workspace" title={workspaceStatus}>
        <span class="status-text status-muted">{workspaceStatus}</span>
        {#if workspaceActionLabel && onWorkspaceAction}
            <button class="status-link" type="button" onclick={onWorkspaceAction}>{workspaceActionLabel}</button>
        {/if}
    </div>

    <button class="icon-button icon-button-small" type="button" popovertarget="navigation-help" aria-label="Viewport controls" title="Viewport controls">
        <Icon name="help" size={14} />
    </button>
    <div id="navigation-help" class="navigation-help" popover>
        <dl>
            <dt>Orbit</dt><dd>Left-drag, or one finger</dd>
            <dt>Pan</dt><dd>Shift-drag or right-drag</dd>
            <dt>Dolly</dt><dd>Middle-drag, or pinch</dd>
            <dt>Zoom</dt><dd>Scroll wheel</dd>
            <dt>Reset</dt><dd>F</dd>
            <dt>Save file</dt><dd>⌘S / Ctrl+S</dd>
        </dl>
    </div>
</footer>
