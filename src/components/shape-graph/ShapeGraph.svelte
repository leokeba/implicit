<script module lang="ts">
    interface GraphView {
        x: number;
        y: number;
        scale: number;
    }

    /** Pan and zoom per scene, for the session only. */
    const views = new Map<string, GraphView>();
    /** Whether uniforms and value steps are drawn as nodes (else chips), for the session. */
    let showValuesPreference = false;
</script>

<script lang="ts">
    /**
     * The node canvas (SHAPE-AUTHORING-PLAN.md Phase S7): the shape
     * program's steps as a graph, a third view of the feature list beside
     * the list and the viewport, sharing their selection. The layout is
     * computed from the code (`core/shape/graph.ts`); every change made here
     * is one of the feature list's text edits of scene.ts.
     */
    import { untrack } from 'svelte';

    import ShapeArgs from '../inspector/ShapeArgs.svelte';
    import ShapeLiteral from '../inspector/ShapeLiteral.svelte';
    import ShapeMenu from '../inspector/ShapeMenu.svelte';
    import { addMenu, outputMenu, paletteMenu, stepMenu, valueMenu, type ShapeMenuItem } from '../../core/shape/edit-menu';
    import {
        NODE_HEADER,
        NODE_ROW,
        buildShapeGraph,
        edgePath,
        inputPort,
        layoutShapeGraph,
        outputFits,
        outputPort,
        upstreamOf,
        type GraphPoint,
        type ShapeGraphEdge,
        type ShapeGraphNode,
    } from '../../core/shape/graph';
    import type { ShapeEdit } from '../../core/shape/structure-edit';
    import { SHAPE_ROLE_LABELS, type ShapePanelHandlers, type ShapePanelState } from '../../ui/shape-panel';

    interface Props {
        panel: ShapePanelState;
        handlers: ShapePanelHandlers;
        sceneId: string;
        /** Switches the editor column back to the code; null hides the Code | Graph switch. */
        onShowCode?: (() => void) | null;
        onClose?: (() => void) | null;
    }

    let { panel, handlers, sceneId, onShowCode = null, onClose = null }: Props = $props();

    const MIN_SCALE = 0.2;
    const MAX_SCALE = 2;
    const MARGIN = 24;
    const TWEEN_MS = 220;

    type WireDrag =
        /** From a step's output, looking for an argument to read it. */
        | { kind: 'out'; from: string; pointer: GraphPoint; targets: Set<string>; over: string | null; moved: boolean }
        /** An edge lifted off the row it enters. */
        | { kind: 'in'; edge: ShapeGraphEdge; pointer: GraphPoint; over: string | null; moved: boolean };

    let showValues = $state(showValuesPreference);
    let viewportElement: HTMLElement | undefined = $state();
    let viewportWidth = $state(0);
    let viewportHeight = $state(0);
    let view = $state.raw<GraphView>({ x: MARGIN, y: MARGIN, scale: 1 });
    let viewScene: string | null = null;
    let shown = $state.raw<Record<string, GraphPoint>>({});
    let tween: number | null = null;
    let wire = $state.raw<WireDrag | null>(null);
    let pan: { pointerId: number; startX: number; startY: number; view: GraphView; moved: boolean } | null = null;
    let menu: { title: string; items: ShapeMenuItem[]; x: number; y: number } | null = $state(null);

    const graph = $derived(buildShapeGraph(panel.features, { showValues }));
    const layout = $derived(layoutShapeGraph(graph));
    const byName = $derived(new Map(graph.nodes.map((node) => [node.name, node])));
    const edgesByRow = $derived.by(() => {
        const map = new Map<string, ShapeGraphEdge[]>();
        for (const edge of graph.edges) {
            const key = rowKey(edge.to, edge.row);
            map.set(key, [...(map.get(key) ?? []), edge]);
        }
        return map;
    });

    /** Where a node is drawn now: its layout position, or on its way there. */
    function position(name: string): { x: number; y: number; width: number; height: number } {
        const placed = layout.nodes.get(name)!;
        const at = shown[name];
        return at ? { ...placed, x: at.x, y: at.y } : placed;
    }

    const routes = $derived(layout.edges.map(({ edge }) => {
        const from = outputPort(position(edge.from));
        const to = inputPort(position(edge.to), edge.row);
        return { edge, path: edgePath(from, to) };
    }));

    const wirePath = $derived.by(() => {
        if (!wire || !wire.moved) {
            return null;
        }
        const from = wire.kind === 'out' ? wire.from : wire.edge.from;
        return layout.nodes.has(from) ? edgePath(outputPort(position(from)), wire.pointer) : null;
    });

    function rowKey(name: string, row: number | null): string {
        return `${name}:${row === null ? 'head' : row}`;
    }

    // Positions move to a new layout over a moment, so the eye can follow an edit.
    $effect(() => {
        const target = layout;
        untrack(() => {
            if (tween !== null) {
                cancelAnimationFrame(tween);
                tween = null;
            }
            const to: Record<string, GraphPoint> = {};
            for (const [name, node] of target.nodes) {
                to[name] = { x: node.x, y: node.y };
            }
            const from = { ...shown };
            const moving = Object.keys(to).some((name) => from[name] && (from[name].x !== to[name].x || from[name].y !== to[name].y));
            const still = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
            if (!moving || still) {
                shown = to;
                return;
            }
            const start = performance.now();
            const frame = (now: number): void => {
                const t = Math.min(1, (now - start) / TWEEN_MS);
                const eased = 1 - Math.pow(1 - t, 3);
                const next: Record<string, GraphPoint> = {};
                for (const name of Object.keys(to)) {
                    const a = from[name] ?? to[name];
                    next[name] = { x: a.x + (to[name].x - a.x) * eased, y: a.y + (to[name].y - a.y) * eased };
                }
                shown = next;
                tween = t < 1 ? requestAnimationFrame(frame) : null;
            };
            tween = requestAnimationFrame(frame);
        });
        return () => {
            if (tween !== null) {
                cancelAnimationFrame(tween);
                tween = null;
            }
        };
    });

    // Each scene keeps its own pan and zoom; a scene seen for the first time is fitted.
    $effect(() => {
        const id = sceneId;
        const ready = viewportWidth > 0 && viewportHeight > 0 && layout.nodes.size > 0;
        if (!ready || id === viewScene) {
            return;
        }
        untrack(() => {
            viewScene = id;
            const stored = views.get(id);
            if (stored) {
                view = { ...stored };
            } else {
                fit();
            }
        });
    });

    // A step selected elsewhere (the list, a pick in the viewport) is panned into view.
    $effect(() => {
        const name = panel.selected[panel.selected.length - 1] ?? null;
        const node = name ? layout.nodes.get(name) : null;
        const width = viewportWidth;
        const height = viewportHeight;
        if (!node || width === 0) {
            return;
        }
        untrack(() => {
            const { x, y, scale } = view;
            const left = x + node.x * scale;
            const top = y + node.y * scale;
            const right = left + node.width * scale;
            const bottom = top + node.height * scale;
            if (left >= 0 && top >= 0 && right <= width && bottom <= height) {
                return;
            }
            const tall = node.height * scale > height - 2 * MARGIN;
            setView({
                scale,
                x: width / 2 - (node.x + node.width / 2) * scale,
                y: tall ? MARGIN - node.y * scale : height / 2 - (node.y + node.height / 2) * scale,
            });
        });
    });

    // Wheel: scroll pans, pinch (or a modifier) zooms. Not passive, so the page does not scroll.
    $effect(() => {
        const element = viewportElement;
        if (!element) {
            return;
        }
        const handleWheel = (event: WheelEvent): void => {
            event.preventDefault();
            const scale = event.deltaMode === 1 ? 16 : 1;
            if (event.ctrlKey || event.metaKey || event.altKey) {
                const rect = element.getBoundingClientRect();
                zoomAt(event.clientX - rect.left, event.clientY - rect.top, Math.exp(-event.deltaY * scale * 0.01));
            } else {
                setView({ ...view, x: view.x - event.deltaX * scale, y: view.y - event.deltaY * scale });
            }
        };
        element.addEventListener('wheel', handleWheel, { passive: false });
        return () => element.removeEventListener('wheel', handleWheel);
    });

    function setView(next: GraphView): void {
        view = next;
        views.set(sceneId, next);
    }

    function zoomAt(px: number, py: number, factor: number): void {
        const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, view.scale * factor));
        const ratio = scale / view.scale;
        setView({ scale, x: px - (px - view.x) * ratio, y: py - (py - view.y) * ratio });
    }

    function fit(): void {
        if (viewportWidth === 0 || layout.width === 0) {
            return;
        }
        const scale = Math.min(1, Math.max(MIN_SCALE, Math.min(
            (viewportWidth - 2 * MARGIN) / layout.width,
            (viewportHeight - 2 * MARGIN) / layout.height,
        )));
        setView({
            scale,
            x: Math.max(MARGIN, (viewportWidth - layout.width * scale) / 2),
            y: Math.max(MARGIN, (viewportHeight - layout.height * scale) / 2),
        });
    }

    function toggleValues(): void {
        showValues = !showValues;
        showValuesPreference = showValues;
    }

    function isSelected(name: string): boolean {
        return panel.selected.includes(name);
    }

    function toWorld(clientX: number, clientY: number): GraphPoint {
        const rect = viewportElement!.getBoundingClientRect();
        return { x: (clientX - rect.left - view.x) / view.scale, y: (clientY - rect.top - view.y) / view.scale };
    }

    // --- Menus -----------------------------------------------------------------------

    function openMenu(event: MouseEvent, title: string, items: ShapeMenuItem[]): void {
        event.preventDefault();
        event.stopPropagation();
        const anchor = event.currentTarget instanceof HTMLElement && event.type === 'click'
            ? event.currentTarget.getBoundingClientRect()
            : null;
        menu = { title, items, x: anchor ? anchor.left : event.clientX, y: anchor ? anchor.bottom + 2 : event.clientY };
    }

    function openMenuAt(clientX: number, clientY: number, title: string, items: ShapeMenuItem[]): void {
        if (items.length > 0) {
            menu = { title, items, x: clientX, y: clientY };
        }
    }

    function choose(item: ShapeMenuItem): void {
        menu = null;
        void handlers.run(item.action);
    }

    function run(edit: ShapeEdit): void {
        void handlers.run({ kind: 'edit', edit });
    }

    function nodeMenu(event: MouseEvent, node: ShapeGraphNode): void {
        if (!isSelected(node.name)) {
            handlers.select(node.name);
        }
        openMenu(event, node.name, stepMenu(panel.features, isSelected(node.name) ? panel.selected : [node.name]));
    }

    function addsMenu(event: MouseEvent, node: ShapeGraphNode): void {
        const items = node.feature.adds.flatMap((add) => addMenu(panel.features, node.name, add).map((item) => ({
            ...item,
            group: add.kind === 'option' ? `Set ${add.name}` : `Add another ${add.name}`,
        })));
        openMenu(event, `${node.name}: add`, items);
    }

    function canvasMenu(event: MouseEvent): void {
        openMenu(event, 'New step', paletteMenu(panel.selected[panel.selected.length - 1] ?? null));
    }

    // --- Panning ---------------------------------------------------------------------

    function startPan(event: PointerEvent): void {
        if (event.button !== 0 && event.button !== 1) {
            return;
        }
        pan = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, view: { ...view }, moved: false };
        viewportElement?.setPointerCapture(event.pointerId);
    }

    function movePan(event: PointerEvent): void {
        if (!pan || pan.pointerId !== event.pointerId) {
            return;
        }
        const dx = event.clientX - pan.startX;
        const dy = event.clientY - pan.startY;
        pan.moved ||= Math.abs(dx) + Math.abs(dy) > 3;
        if (pan.moved) {
            setView({ ...pan.view, x: pan.view.x + dx, y: pan.view.y + dy });
        }
    }

    function endPan(event: PointerEvent): void {
        if (!pan || pan.pointerId !== event.pointerId) {
            return;
        }
        // A click on empty canvas clears the selection.
        if (!pan.moved && event.button === 0) {
            handlers.select(null);
        }
        pan = null;
    }

    // --- Wiring ----------------------------------------------------------------------

    /** The row (`name:index`) or node header (`name:head`) under the pointer. */
    function targetAt(clientX: number, clientY: number): { key: string | null; onNode: boolean } {
        const element = document.elementFromPoint(clientX, clientY);
        const node = element?.closest<HTMLElement>('[data-node]');
        if (!element || !node || !viewportElement?.contains(node)) {
            return { key: null, onNode: false };
        }
        const name = node.dataset.node!;
        const row = element.closest<HTMLElement>('[data-row]');
        if (row && node.contains(row)) {
            return { key: rowKey(name, Number(row.dataset.row)), onNode: true };
        }
        return { key: element.closest('.graph-node-head') ? rowKey(name, null) : null, onNode: true };
    }

    function startOut(event: PointerEvent, node: ShapeGraphNode): void {
        if (event.button !== 0) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        const source = node.feature;
        const upstream = upstreamOf(panel.features, node.name);
        const targets = new Set<string>();
        for (const candidate of graph.nodes) {
            // A step that the source reads would close a cycle.
            if (candidate.name === node.name || upstream.has(candidate.name)) {
                continue;
            }
            candidate.rows.forEach((field, index) => {
                if (field.slot && typeof field.slot.type !== 'object' && outputFits(source, field.slot.type) && field.slot.text !== node.name) {
                    targets.add(rowKey(candidate.name, index));
                }
            });
            if (candidate.feature.adds.some((add) => add.kind === 'argument' && outputFits(source, add.type))) {
                targets.add(rowKey(candidate.name, null));
            }
        }
        wire = { kind: 'out', from: node.name, pointer: toWorld(event.clientX, event.clientY), targets, over: null, moved: false };
        listenToWire();
    }

    function startIn(event: PointerEvent, edge: ShapeGraphEdge): void {
        if (event.button !== 0 || edge.refs.length === 0) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        wire = { kind: 'in', edge, pointer: toWorld(event.clientX, event.clientY), over: rowKey(edge.to, edge.row), moved: false };
        listenToWire();
    }

    function listenToWire(): void {
        window.addEventListener('pointermove', moveWire);
        window.addEventListener('pointerup', endWire);
        window.addEventListener('keydown', cancelWireOnEscape, true);
    }

    function stopWire(): void {
        wire = null;
        window.removeEventListener('pointermove', moveWire);
        window.removeEventListener('pointerup', endWire);
        window.removeEventListener('keydown', cancelWireOnEscape, true);
    }

    function cancelWireOnEscape(event: KeyboardEvent): void {
        if (event.key === 'Escape' && wire) {
            event.preventDefault();
            event.stopPropagation();
            stopWire();
        }
    }

    function moveWire(event: PointerEvent): void {
        if (!wire) {
            return;
        }
        wire = { ...wire, pointer: toWorld(event.clientX, event.clientY), moved: true, over: targetAt(event.clientX, event.clientY).key };
    }

    function endWire(event: PointerEvent): void {
        const drag = wire;
        stopWire();
        if (!drag || !drag.moved) {
            return;
        }
        const { key, onNode } = targetAt(event.clientX, event.clientY);
        if (drag.kind === 'out') {
            if (key && drag.targets.has(key)) {
                connect(drag.from, key);
            } else if (!onNode) {
                openMenuAt(event.clientX, event.clientY, `New step reading ${drag.from}`, outputMenu(panel.features, drag.from));
            }
            return;
        }
        if (key === rowKey(drag.edge.to, drag.edge.row)) {
            return;
        }
        detach(drag.edge, event.clientX, event.clientY);
    }

    /** Makes the row (or, on a node header, a new argument) read step `from`. */
    function connect(from: string, key: string): void {
        const split = key.lastIndexOf(':');
        const name = key.slice(0, split);
        const row = key.slice(split + 1);
        const node = byName.get(name);
        if (!node) {
            return;
        }
        if (row === 'head') {
            const source = panel.features.features.find((feature) => feature.name === from);
            const add = source && node.feature.adds.find((candidate) => candidate.kind === 'argument' && outputFits(source, candidate.type));
            if (add) {
                run({ kind: 'connect', name: from, span: add.target, expected: add.expected, mode: 'append' });
            }
            return;
        }
        const slot = node.rows[Number(row)]?.slot;
        if (slot) {
            run({ kind: 'connect', name: from, span: slot.span, expected: slot.text, mode: 'replace', shorthand: slot.shorthand ?? undefined });
        }
    }

    /**
     * An edge dragged off its row: an optional option or an extra argument
     * goes; a required one cannot be left empty, so its menu offers what may
     * replace the reference.
     */
    function detach(edge: ShapeGraphEdge, clientX: number, clientY: number): void {
        const ref = edge.refs[0];
        const slot = ref?.slot;
        if (!ref || !slot) {
            return;
        }
        if (slot.removable) {
            run({ kind: 'remove-item', span: slot.span, expected: slot.text });
            return;
        }
        const label = edge.field?.label ?? '';
        openMenuAt(clientX, clientY, `${edge.to}${label ? ` · ${label}` : ''}: replace ${edge.from}`, valueMenu(panel.features, edge.to, ref, label));
    }

    function rowClass(name: string): (index: number) => string {
        return (index) => {
            const key = rowKey(name, index);
            if (wire?.kind === 'out' && wire.moved && wire.targets.has(key)) {
                return wire.over === key ? 'is-target is-over' : 'is-target';
            }
            return '';
        };
    }

    function isLifted(edge: ShapeGraphEdge): boolean {
        return wire?.kind === 'in' && wire.moved && wire.edge === edge;
    }

    function isActive(edge: ShapeGraphEdge): boolean {
        return isSelected(edge.from) || isSelected(edge.to) || panel.hovered === edge.from || panel.hovered === edge.to;
    }

    function commitValue(node: ShapeGraphNode, value: number, step?: number): void {
        const token = node.feature.value!;
        void handlers.commitLiteral({ label: node.name, span: token.span, text: token.text }, value, step);
    }

    function selectNode(event: MouseEvent, name: string): void {
        handlers.select(name, { reveal: true, extend: event.shiftKey || event.metaKey || event.ctrlKey });
    }

    function showCode(event: MouseEvent, name: string): void {
        if (event.target instanceof HTMLElement && event.target.closest('input, .shape-ref, .shape-token, .shape-arg-menu')) {
            return;
        }
        void handlers.showCode(name);
    }

    function hasOutput(node: ShapeGraphNode): boolean {
        return node.feature.role !== 'opaque';
    }
</script>

<section class="shape-graph" aria-label="Shape graph">
    <header class="shape-graph-header">
        {#if onShowCode}
            <div class="segmented" role="group" aria-label="Editor view">
                <button type="button" aria-pressed="false" onclick={onShowCode}>Code</button>
                <button type="button" aria-pressed="true">Graph</button>
            </div>
        {/if}
        <span class="shape-graph-file" title={panel.features.fileName}>{panel.features.fileName}</span>
        <div class="shape-graph-tools">
            <button
                class="chrome-button chrome-button-ghost shape-graph-tool"
                type="button"
                title="Add a step after the selection (or at the end); also right-click the canvas"
                onclick={canvasMenu}
            >+ Add</button>
            <button
                class="chrome-button chrome-button-ghost shape-graph-tool"
                type="button"
                aria-pressed={showValues}
                title="Draw uniforms and value steps as nodes (otherwise they are chips in the rows that read them)"
                onclick={toggleValues}
            >Values</button>
            <button class="chrome-button chrome-button-ghost shape-graph-tool" type="button" title="Zoom out" onclick={() => zoomAt(viewportWidth / 2, viewportHeight / 2, 1 / 1.25)}>−</button>
            <button class="chrome-button chrome-button-ghost shape-graph-tool shape-graph-zoom" type="button" title="Fit the graph" onclick={fit}>{Math.round(view.scale * 100)}%</button>
            <button class="chrome-button chrome-button-ghost shape-graph-tool" type="button" title="Zoom in" onclick={() => zoomAt(viewportWidth / 2, viewportHeight / 2, 1.25)}>+</button>
            {#if onClose}
                <button class="icon-button" type="button" aria-label="Hide editor" title="Hide editor" onclick={onClose}>×</button>
            {/if}
        </div>
    </header>

    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
        class="shape-graph-viewport"
        class:is-wiring={wire !== null && wire.moved}
        bind:this={viewportElement}
        bind:clientWidth={viewportWidth}
        bind:clientHeight={viewportHeight}
        onpointerdown={startPan}
        onpointermove={movePan}
        onpointerup={endPan}
        onpointercancel={() => { pan = null; }}
        oncontextmenu={canvasMenu}
    >
        <div class="shape-graph-world" style={`transform: translate(${view.x}px, ${view.y}px) scale(${view.scale});`}>
            <svg class="shape-graph-edges" width={layout.width} height={layout.height} aria-hidden="true">
                {#each routes as route, index (index)}
                    <path
                        class="shape-graph-edge"
                        class:is-active={isActive(route.edge)}
                        class:is-lifted={isLifted(route.edge)}
                        class:is-code={route.edge.row === null}
                        d={route.path}
                    />
                {/each}
                {#if wirePath}
                    <path class="shape-graph-edge is-wire" d={wirePath} />
                {/if}
            </svg>

            {#each graph.nodes as node (node.name)}
                {@const box = position(node.name)}
                {@const feature = node.feature}
                <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
                <div
                    class="graph-node"
                    class:is-selected={isSelected(node.name)}
                    class:is-hovered={panel.hovered === node.name}
                    class:is-root={feature.isRoot}
                    class:is-head-target={wire?.kind === 'out' && wire.moved && wire.targets.has(rowKey(node.name, null))}
                    class:is-head-over={wire?.kind === 'out' && wire.over === rowKey(node.name, null) && wire.targets.has(rowKey(node.name, null))}
                    data-node={node.name}
                    data-role={feature.role}
                    style={`transform: translate(${box.x}px, ${box.y}px); width: ${box.width}px; height: ${box.height}px;`}
                    onpointerdown={(event) => event.stopPropagation()}
                    onclick={(event) => selectNode(event, node.name)}
                    ondblclick={(event) => showCode(event, node.name)}
                    oncontextmenu={(event) => nodeMenu(event, node)}
                    onmouseenter={() => handlers.hover(node.name)}
                    onmouseleave={() => handlers.hover(null)}
                >
                    <header class="graph-node-head">
                        <span class="graph-node-role">{SHAPE_ROLE_LABELS[feature.role]}</span>
                        <strong class="graph-node-name" title={node.name}>{node.name}</strong>
                        {#if feature.value}
                            <span class="graph-node-op">=</span>
                            <ShapeLiteral
                                token={feature.value}
                                label={node.name}
                                onPreview={(value) => handlers.previewLiteral(feature.value!.slots, value)}
                                onCommit={(value, step) => commitValue(node, value, step)}
                                onCancel={handlers.cancelPreview}
                            />
                        {:else if feature.op}
                            <span class="graph-node-op">{feature.op}</span>
                        {/if}
                        {#if feature.isRoot}
                            <span class="graph-node-badge" title="The scene's shape">scene</span>
                        {/if}
                        {#each feature.fieldKeys as key (key)}
                            <span class="graph-node-badge" title={`Manifest field '${key}'`}>{key}</span>
                        {/each}
                        <span class="graph-node-tail">
                            {#if feature.adds.length > 0}
                                <button
                                    class="graph-node-button"
                                    type="button"
                                    title={`Add: ${feature.adds.map((add) => add.name).join(', ')}`}
                                    onclick={(event) => addsMenu(event, node)}
                                >+</button>
                            {/if}
                            <button
                                class="graph-node-button"
                                type="button"
                                title="Show in the code editor (or double-click the node)"
                                onclick={(event) => { event.stopPropagation(); void handlers.showCode(node.name); }}
                            >:{feature.line}</button>
                        </span>
                    </header>

                    {#if node.rows.length > 0}
                        <ShapeArgs {panel} {handlers} {feature} fields={node.rows} layout="graph" onMenu={openMenu} rowClass={rowClass(node.name)} />
                    {/if}
                    {#if node.code !== null}
                        <pre class="graph-node-code" title={feature.code}>{node.code}</pre>
                    {/if}

                    {#each node.rows as _field, index (index)}
                        {@const incoming = edgesByRow.get(rowKey(node.name, index))}
                        {#if incoming}
                            <!-- svelte-ignore a11y_no_static_element_interactions -->
                            <span
                                class="graph-port graph-port-in"
                                style={`top: ${NODE_HEADER + index * NODE_ROW + NODE_ROW / 2 - 1}px;`}
                                title={`Reads ${incoming.map((edge) => edge.from).join(', ')}: drag off to remove`}
                                onpointerdown={(event) => startIn(event, incoming[0])}
                            ></span>
                        {/if}
                    {/each}
                    {#if edgesByRow.has(rowKey(node.name, null))}
                        <span class="graph-port graph-port-in is-fixed" style={`top: ${NODE_HEADER / 2 - 1}px;`}></span>
                    {/if}
                    {#if hasOutput(node)}
                        <!-- svelte-ignore a11y_no_static_element_interactions -->
                        <span
                            class="graph-port graph-port-out"
                            style={`top: ${NODE_HEADER / 2 - 1}px;`}
                            title={`Drag onto an argument to read ${node.name}, or onto empty canvas for a new step`}
                            onpointerdown={(event) => startOut(event, node)}
                        ></span>
                    {/if}
                </div>
            {/each}
        </div>

        {#if graph.nodes.length === 0}
            <p class="shape-graph-empty">No steps yet: right-click to add one.</p>
        {/if}
    </div>

    <footer class="shape-graph-footer">
        Drag an output onto an argument to connect it, an edge's end off its row to remove it. Right-click for menus; double-click a node for its code.
    </footer>
</section>

{#if menu}
    <ShapeMenu title={menu.title} items={menu.items} x={menu.x} y={menu.y} onChoose={choose} onClose={() => { menu = null; }} />
{/if}

<style>
    .shape-graph {
        display: flex;
        flex: 1 1 auto;
        flex-direction: column;
        min-width: 0;
        min-height: 0;
        background: var(--editor-bg);
    }

    .shape-graph-header {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 4px 6px;
        flex: none;
        min-height: 40px;
        padding: 6px 6px 6px 8px;
        border-bottom: 1px solid var(--line);
        background: var(--panel);
    }

    .shape-graph-file {
        flex: 1 1 60px;
        min-width: 0;
        overflow: hidden;
        padding: 0 4px;
        font: var(--text-sm) var(--font-mono);
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .shape-graph-tools {
        display: flex;
        align-items: center;
        gap: 2px;
        margin-left: auto;
    }

    .shape-graph-tool {
        min-height: 24px;
        padding: 0 7px;
        font-size: var(--text-xs);
    }

    .shape-graph-tool[aria-pressed='true'] {
        background: var(--accent-soft);
        color: var(--accent);
    }

    .shape-graph-zoom {
        min-width: 5ch;
        font-family: var(--font-mono);
    }

    .shape-graph-viewport {
        position: relative;
        flex: 1 1 auto;
        min-height: 0;
        overflow: hidden;
        background:
            radial-gradient(circle, var(--line) 1px, transparent 1.2px) 0 0 / 20px 20px,
            var(--canvas);
        cursor: grab;
        touch-action: none;
        user-select: none;
    }

    .shape-graph-viewport.is-wiring {
        cursor: crosshair;
    }

    .shape-graph-world {
        position: absolute;
        top: 0;
        left: 0;
        transform-origin: 0 0;
    }

    .shape-graph-edges {
        position: absolute;
        top: 0;
        left: 0;
        overflow: visible;
        pointer-events: none;
    }

    .shape-graph-edge {
        fill: none;
        stroke: var(--ink-faint);
        stroke-width: 1.5;
        opacity: 0.7;
    }

    .shape-graph-edge.is-code {
        stroke-dasharray: 4 3;
    }

    .shape-graph-edge.is-active {
        stroke: var(--pick-selected);
        stroke-width: 2;
        opacity: 1;
    }

    .shape-graph-edge.is-lifted {
        opacity: 0.15;
    }

    .shape-graph-edge.is-wire {
        stroke: var(--accent);
        stroke-width: 2;
        stroke-dasharray: 6 4;
        opacity: 1;
    }

    .graph-node {
        position: absolute;
        top: 0;
        left: 0;
        border: 1px solid var(--line-strong);
        border-radius: var(--radius);
        background: var(--panel-raised);
        box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12), inset 3px 0 0 var(--role-color, var(--line-strong));
        color: var(--ink);
        cursor: default;
    }

    .graph-node[data-role='shape'] {
        --role-color: var(--pick-selected);
    }

    .graph-node[data-role='section'] {
        --role-color: #b07cff;
    }

    .graph-node[data-role='field'] {
        --role-color: var(--accent);
    }

    .graph-node[data-role='uniform'],
    .graph-node[data-role='value'] {
        --role-color: var(--success);
        border-style: dashed;
    }

    .graph-node[data-role='opaque'] {
        background: var(--panel);
        color: var(--ink-muted);
    }

    .graph-node.is-root {
        border-color: color-mix(in srgb, var(--pick-selected) 60%, var(--line-strong));
    }

    .graph-node.is-hovered {
        border-color: var(--pick-hovered);
    }

    .graph-node.is-selected {
        border-color: var(--pick-selected);
        box-shadow: 0 0 0 1px var(--pick-selected), inset 3px 0 0 var(--role-color, var(--line-strong));
    }

    .graph-node.is-head-target .graph-node-head {
        background: var(--accent-soft);
    }

    .graph-node.is-head-over .graph-node-head {
        box-shadow: inset 0 0 0 1px var(--accent);
    }

    .graph-node-head {
        display: flex;
        align-items: center;
        gap: 6px;
        /* With the node's top border, rows start NODE_HEADER below the node's top edge. */
        height: 27px;
        padding: 0 4px 0 10px;
        overflow: hidden;
        border-bottom: 1px solid var(--line);
        border-radius: var(--radius) var(--radius) 0 0;
        font: var(--text-sm) var(--font-mono);
        white-space: nowrap;
    }

    .graph-node-role {
        flex: none;
        color: var(--ink-faint);
        font-size: var(--text-xs);
        letter-spacing: 0.04em;
        text-transform: uppercase;
    }

    .graph-node-name {
        min-width: 0;
        overflow: hidden;
        font-weight: 600;
        text-overflow: ellipsis;
    }

    .graph-node-op {
        flex: none;
        color: var(--ink-muted);
    }

    .graph-node-badge {
        flex: none;
        padding: 0 5px;
        border-radius: 999px;
        background: var(--accent-soft);
        color: var(--accent);
        font-size: var(--text-xs);
    }

    .graph-node-tail {
        display: flex;
        flex: none;
        gap: 1px;
        margin-left: auto;
    }

    .graph-node-button {
        padding: 0 4px;
        border: 0;
        border-radius: var(--radius-sm);
        background: none;
        color: var(--ink-faint);
        font: var(--text-xs) var(--font-mono);
        cursor: pointer;
    }

    .graph-node-button:hover {
        background: var(--hover);
        color: var(--accent);
    }

    .graph-node :global(.shape-arg.is-target) {
        background: var(--accent-soft);
    }

    .graph-node :global(.shape-arg.is-over) {
        box-shadow: inset 0 0 0 1px var(--accent);
    }

    .graph-node-code {
        height: 22px;
        margin: 0;
        padding: 0 10px;
        overflow: hidden;
        color: var(--ink-muted);
        font: var(--text-xs) / 22px var(--font-mono);
        text-overflow: ellipsis;
        white-space: pre;
    }

    .graph-port {
        position: absolute;
        width: 10px;
        height: 10px;
        margin-top: -5px;
        border: 2px solid var(--panel-raised);
        border-radius: 50%;
        background: var(--ink-faint);
    }

    .graph-port-out {
        right: -6px;
        background: var(--role-color, var(--ink-faint));
        cursor: crosshair;
    }

    .graph-port-in {
        left: -6px;
        cursor: grab;
    }

    .graph-port-in.is-fixed {
        cursor: default;
    }

    .graph-port:hover {
        transform: scale(1.3);
    }

    .graph-port.is-fixed:hover {
        transform: none;
    }

    .shape-graph-empty {
        position: absolute;
        inset: 0;
        display: grid;
        place-items: center;
        margin: 0;
        color: var(--ink-faint);
        font-size: var(--text-sm);
        pointer-events: none;
    }

    .shape-graph-footer {
        flex: none;
        padding: 4px 10px;
        overflow: hidden;
        border-top: 1px solid var(--line);
        background: var(--panel);
        color: var(--ink-faint);
        font-size: var(--text-xs);
        text-overflow: ellipsis;
        white-space: nowrap;
    }
</style>
