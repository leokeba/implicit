<script lang="ts">
    import ShapeLiteral from './ShapeLiteral.svelte';
    import type { ShapeFeature, ShapeFeatureField, ShapeFeatureToken } from '../../core/shape/features';
    import type { ShapePanelHandlers, ShapePanelState } from '../../ui/shape-panel';

    interface Props {
        panel: ShapePanelState;
        handlers: ShapePanelHandlers;
    }

    let { panel, handlers }: Props = $props();

    const ROLE_LABELS: Record<ShapeFeature['role'], string> = {
        shape: 'shape',
        section: '2D',
        field: 'field',
        uniform: 'uniform',
        value: 'value',
        opaque: 'code',
    };

    const byName = $derived(new Map(panel.features.features.map((feature) => [feature.name, feature])));
    const uniforms = $derived(panel.features.features.filter((feature) => feature.role === 'uniform'));
    const steps = $derived(panel.features.features.filter((feature) => feature.role !== 'uniform'));

    let listElement: HTMLElement | undefined = $state();

    // A pick in the viewport scrolls its step into view.
    $effect(() => {
        const selected = panel.selected;
        if (!selected || !listElement) {
            return;
        }
        listElement.querySelector(`[data-step="${CSS.escape(selected)}"]`)?.scrollIntoView({ block: 'nearest' });
    });

    function uniformLabel(key: string): string {
        return panel.uniformControls.find((control) => control.key === key)?.label ?? key;
    }

    /** A uniform's spec, minus the text fields (label, section, description) the Scene tab shows. */
    function numberFields(feature: ShapeFeature): ShapeFeatureField[] {
        return feature.fields.filter((field) => field.tokens.some((token) => token.kind === 'number'));
    }

    function refTitle(name: string): string {
        const target = byName.get(name);
        if (!target) {
            return name;
        }
        if (target.role === 'value' && target.value) {
            return `${name} = ${target.value.text}`;
        }
        return `${name}: ${ROLE_LABELS[target.role]}${target.op ? ` (${target.op})` : ''}`;
    }

    function literalLabel(feature: ShapeFeature, field: ShapeFeatureField | null): string {
        return field?.label ? `${feature.name} · ${field.label}` : feature.name;
    }

    function commitToken(feature: ShapeFeature, field: ShapeFeatureField | null, token: Extract<ShapeFeatureToken, { kind: 'number' }>, value: number, step?: number): void {
        void handlers.commitLiteral({ label: literalLabel(feature, field), span: token.span, text: token.text }, value, step);
    }

    function firstLine(code: string): string {
        const line = code.split('\n')[0];
        return code.includes('\n') ? `${line} …` : line;
    }
</script>

{#snippet tokens(feature: ShapeFeature, field: ShapeFeatureField | null, list: ShapeFeatureToken[])}
    {#each list as token, index (index)}
        {#if token.kind === 'text'}
            <span class="shape-code-text">{token.text}</span>
        {:else if token.kind === 'ref'}
            {@const target = byName.get(token.name)}
            <button
                class="shape-ref"
                data-role={target?.role ?? 'opaque'}
                type="button"
                title={refTitle(token.name)}
                onclick={(event) => { event.stopPropagation(); handlers.select(token.name, true); }}
                onmouseenter={() => handlers.hover(token.name)}
                onmouseleave={() => handlers.hover(feature.name)}
            >{token.name}{#if target?.role === 'value' && target.value}<span class="shape-ref-value">{target.value.text}</span>{/if}</button>
        {:else}
            <ShapeLiteral
                {token}
                label={literalLabel(feature, field)}
                onPreview={(value) => handlers.previewLiteral(token.slots, value)}
                onCommit={(value, step) => commitToken(feature, field, token, value, step)}
                onCancel={handlers.cancelPreview}
            />
        {/if}
    {/each}
{/snippet}

<section class="tab-panel shape-panel" bind:this={listElement}>
    <p class="group-caption">
        {panel.features.fileName}: drag a number to change it, click the model to find its step.
    </p>

    {#if uniforms.length > 0}
        <details class="inspector-group shape-uniforms">
            <summary><h3>Uniforms <span class="shape-count">{uniforms.length}</span></h3></summary>
            <div class="shape-uniform-grid">
                {#each uniforms as feature (feature.name)}
                    {@const overridden = panel.overriddenUniformKeys.includes(feature.name)}
                    <div
                        class="shape-uniform"
                        class:is-selected={panel.selected === feature.name}
                        data-step={feature.name}
                    >
                        <button class="shape-name" type="button" title={`${uniformLabel(feature.name)} (line ${feature.line})`} onclick={() => handlers.select(feature.name, true)}>
                            {feature.name}
                        </button>
                        <span class="shape-args">
                            {#each numberFields(feature) as field (field.label)}
                                <span class="shape-arg-inline">
                                    <span class="shape-arg-label">{field.label}</span>
                                    {@render tokens(feature, field, field.tokens)}
                                </span>
                            {/each}
                        </span>
                        {#if overridden}
                            <span class="shape-session" title="Session value (overrides the default)">
                                {Number(panel.uniformValues[feature.name]?.toPrecision(6))}
                                <button class="field-override-reset" type="button" title="Reset to the default" aria-label={`Reset ${feature.name}`} onclick={() => handlers.resetUniform(feature.name)}>&#8634;</button>
                                <button class="field-override-reset" type="button" title="Write the session value as the default" aria-label={`Commit ${feature.name} to scene.ts`} onclick={() => handlers.commitUniform(feature.name)}>&#8615;</button>
                            </span>
                        {/if}
                    </div>
                {/each}
            </div>
        </details>
    {/if}

    <section class="inspector-group shape-steps">
        <h3>Steps</h3>
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div class="shape-step-list" onmouseleave={() => handlers.hover(null)}>
            {#each steps as feature (feature.name)}
                <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
                <div
                    class="shape-step"
                    class:is-selected={panel.selected === feature.name}
                    class:is-hovered={panel.hovered === feature.name}
                    data-role={feature.role}
                    data-step={feature.name}
                    onmouseenter={() => handlers.hover(feature.name)}
                    onclick={() => handlers.select(feature.name, true)}
                >
                    <header class="shape-step-head">
                        <span class="shape-role">{ROLE_LABELS[feature.role]}</span>
                        <strong class="shape-name">{feature.name}</strong>
                        {#if feature.value}
                            <span class="shape-code-text">=</span>
                            <ShapeLiteral
                                token={feature.value}
                                label={feature.name}
                                onPreview={(value) => handlers.previewLiteral(feature.value!.slots, value)}
                                onCommit={(value, step) => commitToken(feature, null, feature.value!, value, step)}
                                onCancel={handlers.cancelPreview}
                            />
                        {:else if feature.op}
                            <span class="shape-op">{feature.op}</span>
                        {/if}
                        {#if feature.isRoot}
                            <span class="shape-badge" title="The scene's shape">scene</span>
                        {/if}
                        {#each feature.fieldKeys as key (key)}
                            <span class="shape-badge" title={`Manifest field '${key}'`}>field {key}</span>
                        {/each}
                        <button
                            class="shape-line"
                            type="button"
                            title="Show in the code editor"
                            onclick={(event) => { event.stopPropagation(); void handlers.showCode(feature.name); }}
                        >:{feature.line}</button>
                    </header>

                    {#if feature.fields.length > 0}
                        <div class="shape-args">
                            {#each feature.fields as field, index (index)}
                                <div class="shape-arg">
                                    {#if field.label}
                                        <span class="shape-arg-label">{field.label}</span>
                                    {/if}
                                    <span class="shape-arg-code">{@render tokens(feature, field, field.tokens)}</span>
                                </div>
                            {/each}
                        </div>
                    {:else if feature.role === 'opaque'}
                        <pre class="shape-opaque" title={feature.code}>{panel.selected === feature.name ? feature.code : firstLine(feature.code)}</pre>
                    {/if}

                    {#if feature.usedBy.length > 0}
                        <div class="shape-used-by">
                            <span class="shape-arg-label">used by</span>
                            {#each feature.usedBy as name (name)}
                                <button
                                    class="shape-ref"
                                    data-role={byName.get(name)?.role ?? 'opaque'}
                                    type="button"
                                    onclick={(event) => { event.stopPropagation(); handlers.select(name, true); }}
                                    onmouseenter={() => handlers.hover(name)}
                                    onmouseleave={() => handlers.hover(feature.name)}
                                >{name}</button>
                            {/each}
                        </div>
                    {/if}
                </div>
            {/each}
        </div>
    </section>
</section>

<style>
    .shape-panel {
        --pick-selected: #ff9429;
        --pick-hovered: #59bfff;
    }

    .shape-panel > .group-caption {
        padding: 12px 14px 0;
    }

    .shape-uniforms > summary {
        cursor: pointer;
        list-style: none;
    }

    .shape-uniforms > summary::-webkit-details-marker {
        display: none;
    }

    .shape-uniforms > summary h3::before {
        content: '▸';
        display: inline-block;
        width: 1.1em;
        color: var(--ink-faint);
        transition: transform 120ms ease;
    }

    .shape-uniforms[open] > summary h3::before {
        transform: rotate(90deg);
    }

    .shape-count {
        margin-left: 4px;
        color: var(--ink-faint);
        font-weight: 400;
    }

    .shape-uniform-grid {
        display: grid;
        gap: 4px;
        margin-top: 10px;
    }

    .shape-uniform {
        display: flex;
        flex-wrap: wrap;
        align-items: baseline;
        gap: 2px 10px;
        padding: 3px 6px;
        border-radius: var(--radius-sm);
    }

    .shape-uniform.is-selected {
        box-shadow: inset 2px 0 0 var(--pick-selected);
    }

    .shape-uniform .shape-name {
        min-width: 9ch;
        padding: 0;
        border: 0;
        background: none;
        color: var(--ink);
        font: 600 var(--text-sm) var(--font-mono);
        text-align: left;
        cursor: pointer;
    }

    .shape-arg-inline {
        display: inline-flex;
        align-items: baseline;
        gap: 3px;
        margin-right: 8px;
    }

    .shape-session {
        display: inline-flex;
        align-items: baseline;
        color: var(--accent);
        font: var(--text-sm) var(--font-mono);
    }

    .shape-step-list {
        display: grid;
        gap: 2px;
        margin-top: 10px;
    }

    .shape-step {
        padding: 5px 8px 6px;
        border-radius: var(--radius-sm);
        box-shadow: inset 2px 0 0 transparent;
        cursor: default;
    }

    .shape-step.is-hovered {
        background: var(--hover);
    }

    .shape-step[data-role='shape'].is-hovered {
        box-shadow: inset 2px 0 0 var(--pick-hovered);
    }

    .shape-step.is-selected {
        background: var(--accent-soft);
        box-shadow: inset 2px 0 0 var(--pick-selected);
    }

    .shape-step-head {
        display: flex;
        flex-wrap: wrap;
        align-items: baseline;
        gap: 6px;
        font-family: var(--font-mono);
        font-size: var(--text-sm);
    }

    .shape-role {
        min-width: 5.5ch;
        color: var(--ink-faint);
        font-size: var(--text-xs);
        text-transform: uppercase;
        letter-spacing: 0.04em;
    }

    .shape-step[data-role='shape'] .shape-role {
        color: var(--pick-selected);
    }

    .shape-name {
        font-weight: 600;
    }

    .shape-op {
        color: var(--ink-muted);
    }

    .shape-badge {
        padding: 0 5px;
        border-radius: 999px;
        background: var(--accent-soft);
        color: var(--accent);
        font-size: var(--text-xs);
    }

    .shape-line {
        margin-left: auto;
        padding: 0 4px;
        border: 0;
        border-radius: var(--radius-sm);
        background: none;
        color: var(--ink-faint);
        font: var(--text-xs) var(--font-mono);
        cursor: pointer;
    }

    .shape-line:hover {
        background: var(--hover);
        color: var(--accent);
    }

    .shape-args {
        display: grid;
        gap: 2px;
        margin: 4px 0 0 calc(5.5ch + 6px);
    }

    .shape-uniform .shape-args {
        display: block;
        margin: 0;
    }

    .shape-arg {
        display: grid;
        grid-template-columns: minmax(7ch, max-content) minmax(0, 1fr);
        align-items: baseline;
        gap: 8px;
    }

    .shape-arg-label {
        color: var(--ink-faint);
        font-size: var(--text-xs);
    }

    .shape-arg-code {
        font: var(--text-sm) / 1.7 var(--font-mono);
        overflow-wrap: anywhere;
    }

    .shape-code-text {
        color: var(--ink-muted);
        font-family: var(--font-mono);
        white-space: pre-wrap;
    }

    .shape-ref {
        display: inline-flex;
        align-items: baseline;
        gap: 4px;
        margin: 0 1px;
        padding: 0 5px;
        border: 1px solid var(--line-strong);
        border-radius: 999px;
        background: var(--panel-raised);
        color: var(--ink);
        font: var(--text-sm) var(--font-mono);
        line-height: 1.45;
        cursor: pointer;
    }

    .shape-ref:hover {
        border-color: var(--accent);
        color: var(--accent);
    }

    .shape-ref[data-role='shape'] {
        border-color: color-mix(in srgb, var(--pick-selected) 55%, var(--line-strong));
    }

    .shape-ref[data-role='uniform'] {
        border-style: dashed;
    }

    .shape-ref-value {
        color: var(--ink-faint);
    }

    .shape-used-by {
        display: flex;
        flex-wrap: wrap;
        align-items: baseline;
        gap: 4px;
        margin: 4px 0 0 calc(5.5ch + 6px);
    }

    .shape-opaque {
        margin: 4px 0 0 calc(5.5ch + 6px);
        overflow-x: auto;
        color: var(--ink-muted);
        font: var(--text-xs) / 1.5 var(--font-mono);
        white-space: pre;
    }

    :global(.shape-literal) {
        min-width: 3ch;
        height: 20px;
        margin: 0 1px;
        padding: 0 3px;
        border: 1px solid transparent;
        border-radius: var(--radius-sm);
        background: var(--accent-soft);
        color: var(--accent);
        font: 500 var(--text-sm) var(--font-mono);
        text-align: right;
        cursor: ew-resize;
    }

    :global(.shape-literal:hover) {
        border-color: var(--accent);
    }

    :global(.shape-literal:focus) {
        border-color: var(--accent);
        background: var(--input-bg);
        color: var(--ink);
        cursor: text;
        outline: none;
    }

    :global(.shape-literal.is-draft) {
        color: var(--ink);
    }
</style>
