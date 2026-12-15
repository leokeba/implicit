<script lang="ts">
    import type { SceneDistanceBound } from '../../studio/types';
    import CurveEditor from './CurveEditor.svelte';
    import ShapeLiteral from './ShapeLiteral.svelte';
    import type { ShapeCurveStep } from '../../core/shape/handles';
    import ShapeMenu from './ShapeMenu.svelte';
    import { addMenu, paletteMenu, stepMenu, valueMenu, type ShapeMenuItem } from '../../core/shape/edit-menu';
    import type { AddAction, ShapeFeature, ShapeFeatureField, ShapeFeatureToken } from '../../core/shape/features';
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

    /** Step actions shown as buttons; the rest go in the Edit menu. */
    const QUICK_ACTIONS: Record<string, { text: string; title: string }> = {
        'Move up': { text: '↑', title: 'Move up' },
        'Move down': { text: '↓', title: 'Move down' },
        'Rename…': { text: 'Rename', title: 'Rename (every reference follows)' },
        Delete: { text: 'Delete', title: 'Delete the step' },
    };

    const byName = $derived(new Map(panel.features.features.map((feature) => [feature.name, feature])));
    const uniforms = $derived(panel.features.features.filter((feature) => feature.role === 'uniform'));
    const steps = $derived(panel.features.features.filter((feature) => feature.role !== 'uniform'));
    const selection = $derived(stepMenu(panel.features, panel.selected));
    const quickActions = $derived(selection.filter((item) => item.label in QUICK_ACTIONS));
    const moreActions = $derived(selection.filter((item) => !(item.label in QUICK_ACTIONS)));

    let listElement: HTMLElement | undefined = $state();
    let menu: { title: string; items: ShapeMenuItem[]; x: number; y: number } | null = $state(null);

    // A pick in the viewport scrolls its step into view.
    $effect(() => {
        const selected = panel.selected[panel.selected.length - 1];
        if (!selected || !listElement) {
            return;
        }
        listElement.querySelector(`[data-step="${CSS.escape(selected)}"]`)?.scrollIntoView({ block: 'nearest' });
    });

    /** A curve step the editor can write: every point a pair of literals feeding slots. */
    function editableCurve(feature: ShapeFeature): ShapeCurveStep | null {
        const curve = panel.curves.find((candidate) => candidate.name === feature.name);
        return curve && curve.array && curve.slots.every(([t, value]) => t !== null && value !== null) ? curve : null;
    }

    /** The silhouette in the curve's t (0 at -halfHeight, 1 at +halfHeight). */
    function backdropFor(curve: ShapeCurveStep) {
        const silhouette = panel.silhouette;
        const halfHeight = curve.halfHeight;
        if (!silhouette || !halfHeight) {
            return null;
        }
        const radii = silhouette.radii.filter((radius): radius is number => radius !== null);
        if (radii.length === 0) {
            return null;
        }
        return {
            points: silhouette.heights.map((height, index): [number, number | null] => [height / (2 * halfHeight) + 0.5, silhouette.radii[index]]),
            maxRadius: Math.max(...radii) * 1.05,
            unitScale: silhouette.modelScale,
            unit: 'mm',
        };
    }

    function isSelected(name: string): boolean {
        return panel.selected.includes(name);
    }

    function selectFrom(event: MouseEvent, name: string): void {
        handlers.select(name, { reveal: true, extend: event.shiftKey || event.metaKey || event.ctrlKey });
    }

    function openMenu(event: MouseEvent, title: string, items: ShapeMenuItem[]): void {
        event.preventDefault();
        event.stopPropagation();
        const anchor = event.currentTarget instanceof HTMLElement && event.type === 'click'
            ? event.currentTarget.getBoundingClientRect()
            : null;
        menu = { title, items, x: anchor ? anchor.left : event.clientX, y: anchor ? anchor.bottom + 2 : event.clientY };
    }

    function choose(item: ShapeMenuItem): void {
        menu = null;
        void handlers.run(item.action);
    }

    function openValueMenu(event: MouseEvent, feature: ShapeFeature, field: ShapeFeatureField | null, token: ShapeFeatureToken): void {
        const items = valueMenu(panel.features, feature.name, token, field?.label ?? '');
        if (items.length > 0) {
            openMenu(event, `${feature.name}${field?.label ? ` · ${field.label}` : ''}: ${tokenText(token)}`, items);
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

    function openAdd(event: MouseEvent, feature: ShapeFeature, add: AddAction): void {
        const items = addMenu(panel.features, feature.name, add);
        if (items.length === 1) {
            event.stopPropagation();
            choose(items[0]);
            return;
        }
        openMenu(event, `${feature.name}: add ${add.name}`, items);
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

    function significant(value: number): string {
        return String(Number(value.toPrecision(3)));
    }

    /**
     * The first band whose measured gradient exceeds the bound the march uses
     * there: the largest of the band's and its neighbours' (gl/step-bands.ts).
     */
    function bandOverrun(bound: SceneDistanceBound): { measured: number; bound: number; from: number; to: number } | null {
        const bands = bound.bands;
        const measured = bound.measured?.bandMax;
        if (!bands || !measured || measured.length !== bands.lipschitz.length) {
            return null;
        }
        const values = bands.lipschitz;
        const height = (bands.maxY - bands.minY) / values.length;
        for (let index = 0; index < values.length; index++) {
            const widened = Math.max(values[Math.max(0, index - 1)], values[index], values[Math.min(values.length - 1, index + 1)]);
            if (measured[index] > widened * 1.02) {
                return { measured: measured[index], bound: widened, from: bands.minY + index * height, to: bands.minY + (index + 1) * height };
            }
        }
        return null;
    }

    function bandSpan(bound: SceneDistanceBound): string | null {
        if (!bound.bands) {
            return null;
        }
        const lowest = Math.min(...bound.bands.lipschitz);
        return lowest < (bound.analytic ?? Infinity) * 0.98 ? `${significant(lowest)}–${significant(bound.analytic ?? lowest)} by height` : null;
    }

    function boundWarning(bound: SceneDistanceBound): string | null {
        if (bound.analytic === null) {
            return `No analytic bound: ${bound.unknown ?? 'unknown'}. ${bound.measured ? 'The viewport marches by the measured one: per layer the largest gradient, the 90th percentile over height, plus 25%.' : 'Measuring…'}`;
        }
        if (bound.measured?.current && bound.measured.max > bound.analytic * 1.02) {
            const at = bound.measured.maxAt.map((value) => significant(value)).join(', ');
            return `The measured gradient ${significant(bound.measured.max)} at (${at}) exceeds the analytic bound: a step's bound is wrong there, or the field jumps.`;
        }
        const band = bound.measured?.current ? bandOverrun(bound) : null;
        if (band) {
            return `The measured gradient ${significant(band.measured)} between heights ${significant(band.from)} and ${significant(band.to)} exceeds that band's bound ${significant(band.bound)}: a step's band bound is wrong there.`;
        }
        if (bound.analytic > 8) {
            return `A large bound: the viewport steps ${significant(bound.stepScale)} of the distance at a time.`;
        }
        return null;
    }
</script>

{#snippet tokens(feature: ShapeFeature, field: ShapeFeatureField | null, list: ShapeFeatureToken[])}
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
                oncontextmenu={(event) => openValueMenu(event, feature, field, token)}
                onmouseenter={() => handlers.hover(token.name)}
                onmouseleave={() => handlers.hover(feature.name)}
            >{token.name}{#if target?.role === 'value' && target.value}<span class="shape-ref-value">{target.value.text}</span>{/if}</button>
        {:else if token.kind === 'number'}
            <!-- svelte-ignore a11y_no_static_element_interactions -->
            <span class="shape-slot" oncontextmenu={(event) => openValueMenu(event, feature, field, token)}>
                <ShapeLiteral
                    {token}
                    label={literalLabel(feature, field)}
                    onPreview={(value) => handlers.previewLiteral(token.slots, value)}
                    onCommit={(value, step) => commitToken(feature, field, token, value, step)}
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
                onclick={(event) => openValueMenu(event, feature, field, token)}
                oncontextmenu={(event) => openValueMenu(event, feature, field, token)}
            >{token.kind === 'call' ? `${token.name}(` : token.kind === 'ref' ? token.name : token.text}</button>
        {/if}
    {/each}
{/snippet}

{#snippet args(feature: ShapeFeature)}
    <div class="shape-args">
        {#each feature.fields as field, index (index)}
            {@const whole = fieldToken(field)}
            <div class="shape-arg">
                {#if whole && whole.kind !== 'text' && whole.slot && whole.slot.type !== 'opaque'}
                    <button
                        class="shape-arg-label shape-arg-menu"
                        type="button"
                        title={`Replace${field.slot?.removable ? ' or remove' : ''} ${field.label || 'this argument'}`}
                        onclick={(event) => openValueMenu(event, feature, field, whole)}
                        oncontextmenu={(event) => openValueMenu(event, feature, field, whole)}
                    >{field.label || '·'}</button>
                {:else}
                    <span class="shape-arg-label">{field.label}</span>
                {/if}
                <span class="shape-arg-code">{@render tokens(feature, field, field.tokens)}</span>
            </div>
        {/each}
        {#if feature.adds.length > 0 && isSelected(feature.name)}
            <div class="shape-adds">
                {#each feature.adds as add (`${add.kind}:${add.name}:${add.target.start}`)}
                    <button
                        class="shape-add"
                        type="button"
                        title={add.kind === 'option' ? `Set ${add.name}` : `Add another ${add.name}`}
                        onclick={(event) => openAdd(event, feature, add)}
                    >+ {add.name}</button>
                {/each}
            </div>
        {/if}
    </div>
{/snippet}

<section class="tab-panel shape-panel" bind:this={listElement}>
    <p class="group-caption">
        {panel.features.fileName}: drag a number to change it, right-click a value to replace it, click the model to find its step.
    </p>

    {#if panel.distanceBound}
        {@const bound = panel.distanceBound}
        {@const warning = boundWarning(bound)}
        <div class="shape-bound" class:is-warning={warning !== null}>
            <span title="How far mapScene can overestimate the distance to the surface: the viewport steps by 0.9 / L of it, the light tracer by 1 / L.">
                Distance bound <strong>L {bound.used === null ? '—' : significant(bound.used)}</strong>
                {bound.source === 'analytic' ? 'analytic' : bound.source === 'measured' ? 'measured' : ''}
            </span>
            {#if bandSpan(bound)}
                <span title="The bound per height band (32 bands of the slicing box): the viewport and the light tracer step by the band's, so a loose feature only slows the march near its own height.">{bandSpan(bound)}</span>
            {/if}
            <span title="Largest difference quotient on a 128² × 96 grid of the slicing box{bound.measured && !bound.measured.current ? ' (at earlier values)' : ''}">
                max {bound.measured ? significant(bound.measured.max) : '…'}{bound.measured && !bound.measured.current ? '*' : ''}
            </span>
            <span title="The viewport's step scale">step {significant(bound.stepScale)}</span>
        </div>
        {#if warning}
            <p class="shape-bound-warning">{warning}</p>
        {/if}
    {/if}

    {#if uniforms.length > 0}
        <details class="inspector-group shape-uniforms">
            <summary><h3>Uniforms <span class="shape-count">{uniforms.length}</span></h3></summary>
            <div class="shape-uniform-grid">
                {#each uniforms as feature (feature.name)}
                    {@const overridden = panel.overriddenUniformKeys.includes(feature.name)}
                    <div
                        class="shape-uniform"
                        class:is-selected={isSelected(feature.name)}
                        data-step={feature.name}
                    >
                        <button class="shape-name" type="button" title={`${uniformLabel(feature.name)} (line ${feature.line})`} onclick={(event) => selectFrom(event, feature.name)}>
                            {feature.name}
                        </button>
                        {#if !isSelected(feature.name)}
                            <span class="shape-args">
                                {#each numberFields(feature) as field (field.label)}
                                    <span class="shape-arg-inline">
                                        <span class="shape-arg-label">{field.label}</span>
                                        {@render tokens(feature, field, field.tokens)}
                                    </span>
                                {/each}
                            </span>
                        {/if}
                        {#if overridden}
                            <span class="shape-session" title="Session value (overrides the default)">
                                {Number(panel.uniformValues[feature.name]?.toPrecision(6))}
                                <button class="field-override-reset" type="button" title="Reset to the default" aria-label={`Reset ${feature.name}`} onclick={() => handlers.resetUniform(feature.name)}>&#8634;</button>
                                <button class="field-override-reset" type="button" title="Write the session value as the default" aria-label={`Commit ${feature.name} to scene.ts`} onclick={() => handlers.commitUniform(feature.name)}>&#8615;</button>
                            </span>
                        {/if}
                        {#if isSelected(feature.name)}
                            <div class="shape-uniform-args">{@render args(feature)}</div>
                        {/if}
                    </div>
                {/each}
            </div>
        </details>
    {/if}

    <section class="inspector-group shape-steps">
        <div class="shape-toolbar">
            <h3>Steps</h3>
            <button
                class="chrome-button chrome-button-ghost shape-tool"
                type="button"
                title="Add a step after the selection (or at the end)"
                onclick={(event) => openMenu(event, 'New step', paletteMenu(panel.selected[panel.selected.length - 1] ?? null))}
            >+ Add</button>
            {#if panel.selected.length > 0}
                <span class="shape-toolbar-selection" title={panel.selected.join(', ')}>
                    {panel.selected.length === 1 ? panel.selected[0] : `${panel.selected.length} selected`}
                </span>
                {#each quickActions as item (item.label)}
                    <button
                        class="chrome-button chrome-button-ghost shape-tool"
                        type="button"
                        title={item.detail ? `${QUICK_ACTIONS[item.label].title} (${item.detail})` : QUICK_ACTIONS[item.label].title}
                        onclick={() => choose(item)}
                    >{QUICK_ACTIONS[item.label].text}</button>
                {/each}
                {#if moreActions.length > 0}
                    <button
                        class="chrome-button chrome-button-ghost shape-tool"
                        type="button"
                        title="Wrap, inline, use as the scene shape"
                        onclick={(event) => openMenu(event, panel.selected.join(', '), moreActions)}
                    >Edit ▾</button>
                {/if}
            {/if}
        </div>
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div class="shape-step-list" onmouseleave={() => handlers.hover(null)}>
            {#each steps as feature (feature.name)}
                <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
                <div
                    class="shape-step"
                    class:is-selected={isSelected(feature.name)}
                    class:is-hovered={panel.hovered === feature.name}
                    data-role={feature.role}
                    data-step={feature.name}
                    onmouseenter={() => handlers.hover(feature.name)}
                    onclick={(event) => selectFrom(event, feature.name)}
                    oncontextmenu={(event) => { if (!isSelected(feature.name)) handlers.select(feature.name); openMenu(event, feature.name, stepMenu(panel.features, isSelected(feature.name) ? panel.selected : [feature.name])); }}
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

                    {#if feature.fields.length > 0 || feature.adds.length > 0}
                        {@render args(feature)}
                    {/if}
                    {#if feature.op === 'curve.y'}
                        {@const curve = editableCurve(feature)}
                        {#if curve}
                            <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
                            <div class="shape-curve" onclick={(event) => event.stopPropagation()}>
                                <CurveEditor
                                    curve={{ key: curve.name, label: curve.name, section: '', interpolation: curve.interpolation, min: null, max: null, points: curve.points }}
                                    backdrop={backdropFor(curve)}
                                    caption="Value against height (t), over the model's outer radius. Drag a point; double-click to add or remove one."
                                    onPreview={(points) => handlers.previewCurve(curve, points)}
                                    onCommit={(points) => handlers.commitCurve(curve, points)}
                                    onCancel={handlers.cancelPreview}
                                />
                            </div>
                        {/if}
                    {/if}
                    {#if feature.fields.length === 0 && feature.adds.length === 0 && feature.role === 'opaque'}
                        <pre class="shape-opaque" title={feature.code}>{isSelected(feature.name) ? feature.code : firstLine(feature.code)}</pre>
                    {/if}

                    {#if feature.usedBy.length > 0}
                        <div class="shape-used-by">
                            <span class="shape-arg-label">used by</span>
                            {#each feature.usedBy as name (name)}
                                <button
                                    class="shape-ref"
                                    data-role={byName.get(name)?.role ?? 'opaque'}
                                    type="button"
                                    onclick={(event) => { event.stopPropagation(); selectFrom(event, name); }}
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

{#if menu}
    <ShapeMenu title={menu.title} items={menu.items} x={menu.x} y={menu.y} onChoose={choose} onClose={() => { menu = null; }} />
{/if}

<style>
    .shape-panel {
        --pick-selected: #ff9429;
        --pick-hovered: #59bfff;
    }

    .shape-panel > .group-caption {
        padding: 12px 14px 0;
    }

    .shape-bound {
        display: flex;
        flex-wrap: wrap;
        gap: 4px 14px;
        padding: 8px 14px 0;
        color: var(--ink-faint);
        font-size: 12px;
    }

    .shape-bound strong {
        color: var(--ink);
        font-family: var(--font-mono);
        font-weight: 600;
    }

    .shape-bound.is-warning strong {
        color: #ffb454;
    }

    .shape-bound-warning {
        margin: 4px 14px 0;
        color: #ffb454;
        font-size: 12px;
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

    .shape-uniform-args {
        flex-basis: 100%;
    }

    .shape-uniform-args .shape-args {
        display: grid;
        margin: 2px 0 4px;
    }

    .shape-curve {
        margin: 0 0 0 calc(5.5ch + 6px);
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

    .shape-toolbar {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 4px;
    }

    .shape-toolbar h3 {
        margin-right: 6px;
    }

    .shape-toolbar-selection {
        max-width: 14ch;
        margin-left: 6px;
        overflow: hidden;
        color: var(--pick-selected);
        font: 600 var(--text-xs) var(--font-mono);
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .shape-tool {
        min-height: 22px;
        padding: 0 7px;
        font-size: var(--text-xs);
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
