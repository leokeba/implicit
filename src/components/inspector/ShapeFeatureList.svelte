<script lang="ts">
    import type { SceneDistanceBound } from '../../studio/types';
    import CurveEditor from './CurveEditor.svelte';
    import ShapeArgs from './ShapeArgs.svelte';
    import ShapeLiteral from './ShapeLiteral.svelte';
    import type { ShapeCurveStep } from '../../core/shape/handles';
    import ShapeMenu from './ShapeMenu.svelte';
    import { paletteMenu, stepMenu, type ShapeMenuItem } from '../../core/shape/edit-menu';
    import type { ShapeFeature, ShapeFeatureField } from '../../core/shape/features';
    import { SHAPE_ROLE_LABELS as ROLE_LABELS, type ShapePanelHandlers, type ShapePanelState } from '../../ui/shape-panel';

    interface Props {
        panel: ShapePanelState;
        handlers: ShapePanelHandlers;
    }

    let { panel, handlers }: Props = $props();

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

    function uniformLabel(key: string): string {
        return panel.uniformControls.find((control) => control.key === key)?.label ?? key;
    }

    /** A uniform's spec, minus the text fields (label, section, description) the Scene tab shows. */
    function numberFields(feature: ShapeFeature): ShapeFeatureField[] {
        return feature.fields.filter((field) => field.tokens.some((token) => token.kind === 'number'));
    }

    function commitValue(feature: ShapeFeature, value: number, step?: number): void {
        const token = feature.value!;
        void handlers.commitLiteral({ label: feature.name, span: token.span, text: token.text }, value, step);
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
                            <ShapeArgs {panel} {handlers} {feature} fields={numberFields(feature)} layout="inline" onMenu={openMenu} />
                        {/if}
                        {#if overridden}
                            <span class="shape-session" title="Session value (overrides the default)">
                                {Number(panel.uniformValues[feature.name]?.toPrecision(6))}
                                <button class="field-override-reset" type="button" title="Reset to the default" aria-label={`Reset ${feature.name}`} onclick={() => handlers.resetUniform(feature.name)}>&#8634;</button>
                                <button class="field-override-reset" type="button" title="Write the session value as the default" aria-label={`Commit ${feature.name} to scene.ts`} onclick={() => handlers.commitUniform(feature.name)}>&#8615;</button>
                            </span>
                        {/if}
                        {#if isSelected(feature.name)}
                            <div class="shape-uniform-args"><ShapeArgs {panel} {handlers} {feature} layout="rows" showAdds onMenu={openMenu} /></div>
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
                                onCommit={(value, step) => commitValue(feature, value, step)}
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
                        <ShapeArgs {panel} {handlers} {feature} layout="rows" showAdds={isSelected(feature.name)} onMenu={openMenu} />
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

    .shape-uniform-args :global(.shape-args[data-layout]) {
        margin: 2px 0 4px;
    }

    .shape-curve {
        margin: 0 0 0 calc(5.5ch + 6px);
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

    .shape-arg-label {
        color: var(--ink-faint);
        font-size: var(--text-xs);
    }

    .shape-code-text {
        color: var(--ink-muted);
        font-family: var(--font-mono);
        white-space: pre-wrap;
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

</style>
