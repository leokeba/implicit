<script lang="ts">
    /**
     * A step's arguments as the Shape tab and the node canvas show them: one
     * row per argument (or option), each value a run of tokens. Numbers scrub
     * in place, references are chips, any typed value opens its menu.
     */
    import ShapeLiteral from './ShapeLiteral.svelte';
    import { addMenu, valueMenu, type ShapeMenuItem } from '../../core/shape/edit-menu';
    import type { AddAction, ShapeFeature, ShapeFeatureField, ShapeFeatureToken } from '../../core/shape/features';
    import { SHAPE_ROLE_LABELS, type ShapePanelHandlers, type ShapePanelState } from '../../ui/shape-panel';

    interface Props {
        panel: ShapePanelState;
        handlers: ShapePanelHandlers;
        feature: ShapeFeature;
        /** The fields to show; the feature's own by default. */
        fields?: ShapeFeatureField[];
        /**
         * - rows: label and value per line, wrapping (the feature list)
         * - inline: label and value side by side, in a line of text
         * - graph: one fixed-height line per row, cut short with an ellipsis (the node canvas)
         */
        layout: 'rows' | 'inline' | 'graph';
        /** Show the call's missing options and extra arguments as buttons. */
        showAdds?: boolean;
        onMenu: (event: MouseEvent, title: string, items: ShapeMenuItem[]) => void;
        /** A class for each row (the node canvas marks drop targets). */
        rowClass?: (index: number) => string;
    }

    let { panel, handlers, feature, fields, layout, showAdds = false, onMenu, rowClass }: Props = $props();

    const shown = $derived(fields ?? feature.fields);
    /** The graph's label column: as wide as the longest label, within reason. */
    const labelWidth = $derived(Math.min(10, Math.max(1, ...shown.map((field) => field.label.length))));
    const byName = $derived(new Map(panel.features.features.map((candidate) => [candidate.name, candidate])));

    function selectFrom(event: MouseEvent, name: string): void {
        handlers.select(name, { reveal: true, extend: event.shiftKey || event.metaKey || event.ctrlKey });
    }

    function openValueMenu(event: MouseEvent, field: ShapeFeatureField | null, token: ShapeFeatureToken): void {
        const items = valueMenu(panel.features, feature.name, token, field?.label ?? '');
        if (items.length > 0) {
            onMenu(event, `${feature.name}${field?.label ? ` · ${field.label}` : ''}: ${tokenText(token)}`, items);
        } else {
            event.preventDefault();
        }
    }

    /** A field's whole value, as the token that spans it (or a stand-in for an array or object). */
    function fieldToken(field: ShapeFeatureField): ShapeFeatureToken | null {
        const slot = field.slot;
        if (!slot) {
            return null;
        }
        return field.tokens.find((token) => 'slot' in token && token.slot?.span.start === slot.span.start && token.slot.span.end === slot.span.end)
            ?? { kind: 'code', text: slot.text, slot };
    }

    function openAdd(event: MouseEvent, add: AddAction): void {
        const items = addMenu(panel.features, feature.name, add);
        if (items.length === 1) {
            event.stopPropagation();
            void handlers.run(items[0].action);
            return;
        }
        onMenu(event, `${feature.name}: add ${add.name}`, items);
    }

    function tokenText(token: ShapeFeatureToken): string {
        switch (token.kind) {
            case 'ref':
                return token.name;
            case 'call':
                return `${token.name}()`;
            default:
                return token.text.length > 24 ? `${token.text.slice(0, 23)}…` : token.text;
        }
    }

    /** A row's whole text, for the tooltip of a row cut short. */
    function rowText(field: ShapeFeatureField): string {
        const value = field.tokens.map((token) => token.kind === 'call' ? `${token.name}(` : token.kind === 'ref' ? token.name : token.text).join('');
        return field.label ? `${field.label}: ${value}` : value;
    }

    function refTitle(name: string): string {
        const target = byName.get(name);
        if (!target) {
            return name;
        }
        if (target.role === 'value' && target.value) {
            return `${name} = ${target.value.text}`;
        }
        return `${name}: ${SHAPE_ROLE_LABELS[target.role]}${target.op ? ` (${target.op})` : ''}`;
    }

    function literalLabel(field: ShapeFeatureField | null): string {
        return field?.label ? `${feature.name} · ${field.label}` : feature.name;
    }

    function commitToken(field: ShapeFeatureField | null, token: Extract<ShapeFeatureToken, { kind: 'number' }>, value: number, step?: number): void {
        void handlers.commitLiteral({ label: literalLabel(field), span: token.span, text: token.text }, value, step);
    }
</script>

{#snippet tokens(field: ShapeFeatureField, list: ShapeFeatureToken[])}
    {#each list as token, index (index)}
        {#if token.kind === 'text'}
            <span class="shape-code-text">{token.text}</span>
        {:else if token.kind === 'ref' && token.step}
            {@const target = byName.get(token.name)}
            <button
                class="shape-ref"
                data-role={target?.role ?? 'opaque'}
                type="button"
                title={`${refTitle(token.name)} (right-click to replace)`}
                onclick={(event) => { event.stopPropagation(); selectFrom(event, token.name); }}
                oncontextmenu={(event) => openValueMenu(event, field, token)}
                onmouseenter={() => handlers.hover(token.name)}
                onmouseleave={() => handlers.hover(feature.name)}
            >{token.name}{#if target?.role === 'value' && target.value}<span class="shape-ref-value">{target.value.text}</span>{/if}</button>
        {:else if token.kind === 'number'}
            <!-- svelte-ignore a11y_no_static_element_interactions -->
            <span class="shape-slot" oncontextmenu={(event) => openValueMenu(event, field, token)}>
                <ShapeLiteral
                    {token}
                    label={literalLabel(field)}
                    onPreview={(value) => handlers.previewLiteral(token.slots, value)}
                    onCommit={(value, step) => commitToken(field, token, value, step)}
                    onCancel={handlers.cancelPreview}
                />
            </span>
        {:else}
            <button
                class="shape-token"
                data-kind={token.kind}
                type="button"
                disabled={!token.slot || token.slot.type === 'opaque'}
                title={token.kind === 'call' ? `${token.name}: replace, unwrap, add an argument` : 'Replace'}
                onclick={(event) => openValueMenu(event, field, token)}
                oncontextmenu={(event) => openValueMenu(event, field, token)}
            >{token.kind === 'call' ? `${token.name}(` : token.kind === 'ref' ? token.name : token.text}</button>
        {/if}
    {/each}
{/snippet}

{#snippet label(field: ShapeFeatureField)}
    {@const whole = fieldToken(field)}
    {#if whole && whole.kind !== 'text' && whole.slot && whole.slot.type !== 'opaque'}
        <button
            class="shape-arg-label shape-arg-menu"
            type="button"
            title={`Replace${field.slot?.removable ? ' or remove' : ''} ${field.label || 'this argument'}`}
            onclick={(event) => openValueMenu(event, field, whole)}
            oncontextmenu={(event) => openValueMenu(event, field, whole)}
        >{field.label || '·'}</button>
    {:else}
        <span class="shape-arg-label">{field.label}</span>
    {/if}
{/snippet}

{#if layout === 'inline'}
    <span class="shape-args" data-layout="inline">
        {#each shown as field, index (index)}
            <span class="shape-arg-inline">
                <span class="shape-arg-label">{field.label}</span>
                {@render tokens(field, field.tokens)}
            </span>
        {/each}
    </span>
{:else}
    <div class="shape-args" data-layout={layout} style={layout === 'graph' ? `--label-width: ${labelWidth}ch` : undefined}>
        {#each shown as field, index (index)}
            <div
                class={`shape-arg ${rowClass?.(index) ?? ''}`}
                data-row={index}
                title={layout === 'graph' ? rowText(field) : undefined}
            >
                {@render label(field)}
                <span class="shape-arg-code">{@render tokens(field, field.tokens)}</span>
            </div>
        {/each}
        {#if showAdds && feature.adds.length > 0}
            <div class="shape-adds">
                {#each feature.adds as add (`${add.kind}:${add.name}:${add.target.start}`)}
                    <button
                        class="shape-add"
                        type="button"
                        title={add.kind === 'option' ? `Set ${add.name}` : `Add another ${add.name}`}
                        onclick={(event) => openAdd(event, add)}
                    >+ {add.name}</button>
                {/each}
            </div>
        {/if}
    </div>
{/if}

<style>
    .shape-args[data-layout='rows'] {
        display: grid;
        gap: 2px;
        margin: 4px 0 0 calc(5.5ch + 6px);
    }

    .shape-args[data-layout='inline'] {
        display: inline;
    }

    .shape-args[data-layout='rows'] .shape-arg {
        display: grid;
        grid-template-columns: minmax(7ch, max-content) minmax(0, 1fr);
        align-items: baseline;
        gap: 8px;
    }

    .shape-args[data-layout='rows'] .shape-arg-code {
        font: var(--text-sm) / 1.7 var(--font-mono);
        overflow-wrap: anywhere;
    }

    .shape-args[data-layout='graph'] {
        display: grid;
        grid-auto-rows: 22px;
    }

    .shape-args[data-layout='graph'] .shape-arg {
        display: grid;
        grid-template-columns: var(--label-width, 8ch) minmax(0, 1fr);
        align-items: center;
        gap: 6px;
        padding: 0 8px 0 10px;
        overflow: hidden;
        white-space: nowrap;
    }

    .shape-args[data-layout='graph'] .shape-arg-label {
        overflow: hidden;
        text-overflow: ellipsis;
    }

    .shape-args[data-layout='graph'] .shape-arg-code {
        overflow: hidden;
        font: var(--text-sm) / 20px var(--font-mono);
        text-overflow: ellipsis;
    }

    .shape-args[data-layout='graph'] .shape-code-text {
        white-space: pre;
    }

    .shape-arg-inline {
        display: inline-flex;
        align-items: baseline;
        gap: 3px;
        margin-right: 8px;
    }

    .shape-arg-label {
        color: var(--ink-faint);
        font-size: var(--text-xs);
    }

    .shape-arg-menu {
        padding: 0;
        border: 0;
        background: none;
        text-align: left;
        cursor: pointer;
    }

    .shape-arg-menu:hover {
        color: var(--accent);
        text-decoration: underline dotted;
    }

    .shape-code-text {
        color: var(--ink-muted);
        font-family: var(--font-mono);
        white-space: pre-wrap;
    }

    .shape-token {
        margin: 0;
        padding: 0 1px;
        border: 0;
        border-radius: var(--radius-sm);
        background: none;
        color: var(--ink);
        font: var(--text-sm) var(--font-mono);
        cursor: pointer;
    }

    .shape-token[data-kind='call'] {
        color: var(--ink-muted);
        font-weight: 600;
    }

    .shape-token[data-kind='string'] {
        color: var(--success, #5fae6a);
    }

    .shape-token:disabled {
        color: var(--ink-muted);
        cursor: default;
    }

    .shape-token:not(:disabled):hover {
        background: var(--hover);
        color: var(--accent);
    }

    .shape-adds {
        display: flex;
        flex-wrap: wrap;
        gap: 4px;
        margin-top: 2px;
    }

    .shape-add {
        padding: 0 6px;
        border: 1px dashed var(--line-strong);
        border-radius: 999px;
        background: none;
        color: var(--ink-faint);
        font: var(--text-xs) var(--font-mono);
        cursor: pointer;
    }

    .shape-add:hover {
        border-color: var(--accent);
        color: var(--accent);
    }
</style>
