/**
 * The node canvas's model (SHAPE-AUTHORING-PLAN.md Phase S7): a shape
 * program's top-level consts as nodes, their arguments as input rows, and
 * an edge for every argument that reads another step. The layout is
 * computed from the feature list and never stored: columns by the longest
 * path from the leaves (the scene's shape last), rows within a column by
 * the barycentre of their neighbours with ties in source order, and a fixed
 * node size per argument count, so nothing measures the DOM. Pure.
 */

import type { ShapeFeature, ShapeFeatureField, ShapeFeatureList, ShapeFeatureToken } from './features';
import type { ValueType } from './catalog';

type RefToken = Extract<ShapeFeatureToken, { kind: 'ref' }>;

export interface ShapeGraphNode {
    name: string;
    feature: ShapeFeature;
    /** The argument rows (input ports), in order. */
    rows: ShapeFeatureField[];
    /** An opaque statement's first line of code, shown in place of rows. */
    code: string | null;
    /** Source order among the nodes. */
    order: number;
}

export interface ShapeGraphEdge {
    from: string;
    to: string;
    /** The consumer's row that reads `from`; null when the read is not in an argument (opaque code). */
    row: number | null;
    field: ShapeFeatureField | null;
    /** The references in that row that read `from` (what dragging the edge off its row removes). */
    refs: RefToken[];
}

export interface ShapeGraph {
    list: ShapeFeatureList;
    showValues: boolean;
    nodes: ShapeGraphNode[];
    edges: ShapeGraphEdge[];
}

export interface GraphPoint {
    x: number;
    y: number;
}

export interface ShapeGraphNodeLayout {
    name: string;
    column: number;
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface ShapeGraphLayout {
    graph: ShapeGraph;
    nodes: Map<string, ShapeGraphNodeLayout>;
    edges: Array<{ edge: ShapeGraphEdge; from: GraphPoint; to: GraphPoint; path: string }>;
    width: number;
    height: number;
}

export const NODE_WIDTH = 264;
export const NODE_HEADER = 28;
export const NODE_ROW = 22;
export const NODE_PADDING = 6;
const COLUMN_GAP = 84;
const NODE_GAP = 18;

const graphs = new WeakMap<ShapeFeatureList, Map<boolean, ShapeGraph>>();
const layouts = new WeakMap<ShapeGraph, ShapeGraphLayout>();

/**
 * Nodes, rows and edges. Uniforms and value steps are chips in the rows
 * that read them unless `showValues` draws them as nodes too.
 */
export function buildShapeGraph(list: ShapeFeatureList, options: { showValues: boolean }): ShapeGraph {
    const cached = graphs.get(list)?.get(options.showValues);
    if (cached) {
        return cached;
    }

    const shown = list.features.filter((feature) => options.showValues || (feature.role !== 'uniform' && feature.role !== 'value'));
    const names = new Set(shown.map((feature) => feature.name));
    const nodes: ShapeGraphNode[] = shown.map((feature, order) => {
        const rows = feature.role === 'uniform'
            ? feature.fields.filter((field) => field.tokens.some((token) => token.kind === 'number'))
            : feature.fields;
        const code = rows.length === 0 && feature.role === 'opaque' ? firstLine(feature.code) : null;
        return { name: feature.name, feature, rows, code, order };
    });

    const edges: ShapeGraphEdge[] = [];
    for (const node of nodes) {
        const covered = new Set<string>();
        node.rows.forEach((field, row) => {
            const refs = new Map<string, RefToken[]>();
            for (const token of field.tokens) {
                if (token.kind === 'ref' && token.step && names.has(token.name) && token.name !== node.name) {
                    refs.set(token.name, [...(refs.get(token.name) ?? []), token]);
                }
            }
            for (const [from, tokens] of refs) {
                edges.push({ from, to: node.name, row, field, refs: tokens });
                covered.add(from);
            }
        });
        // Reads outside the argument rows (opaque code, a helper call) go to the node itself.
        for (const from of node.feature.reads) {
            if (names.has(from) && !covered.has(from)) {
                edges.push({ from, to: node.name, row: null, field: null, refs: [] });
            }
        }
    }

    const graph: ShapeGraph = { list, showValues: options.showValues, nodes, edges };
    const byOption = graphs.get(list) ?? new Map<boolean, ShapeGraph>();
    byOption.set(options.showValues, graph);
    graphs.set(list, byOption);
    return graph;
}

export function nodeHeight(node: ShapeGraphNode): number {
    const lines = node.rows.length + (node.code !== null ? 1 : 0);
    return NODE_HEADER + lines * NODE_ROW + (lines > 0 ? NODE_PADDING : 0);
}

/** Where an edge leaves a node: the right edge, level with the header. */
export function outputPort(node: { x: number; y: number; width: number }): GraphPoint {
    return { x: node.x + node.width, y: node.y + NODE_HEADER / 2 };
}

/** Where an edge enters a node: the left edge, level with its row (or the header). */
export function inputPort(node: { x: number; y: number }, row: number | null): GraphPoint {
    return { x: node.x, y: node.y + (row === null ? NODE_HEADER / 2 : NODE_HEADER + row * NODE_ROW + NODE_ROW / 2) };
}

/** A cubic from an output to an input, leaving and arriving horizontally. */
export function edgePath(from: GraphPoint, to: GraphPoint): string {
    const reach = Math.max(36, Math.abs(to.x - from.x) / 2);
    return `M ${from.x} ${from.y} C ${from.x + reach} ${from.y}, ${to.x - reach} ${to.y}, ${to.x} ${to.y}`;
}

/** Positions and edge routes, origin at the top-left node. */
export function layoutShapeGraph(graph: ShapeGraph): ShapeGraphLayout {
    const cached = layouts.get(graph);
    if (cached) {
        return cached;
    }

    const inputs = new Map<string, ShapeGraphEdge[]>(graph.nodes.map((node) => [node.name, []]));
    const outputs = new Map<string, ShapeGraphEdge[]>(graph.nodes.map((node) => [node.name, []]));
    for (const edge of graph.edges) {
        inputs.get(edge.to)!.push(edge);
        outputs.get(edge.from)!.push(edge);
    }

    // Columns: the longest path from a node without inputs. Consts read only
    // earlier consts, so this terminates; the guard covers hand-written oddities.
    const column = new Map<string, number>();
    const visiting = new Set<string>();
    const columnOf = (name: string): number => {
        const known = column.get(name);
        if (known !== undefined) {
            return known;
        }
        if (visiting.has(name)) {
            return 0;
        }
        visiting.add(name);
        const value = inputs.get(name)!.reduce((deepest, edge) => Math.max(deepest, columnOf(edge.from) + 1), 0);
        visiting.delete(name);
        column.set(name, value);
        return value;
    };
    graph.nodes.forEach((node) => columnOf(node.name));
    const last = Math.max(0, ...column.values());
    const root = graph.list.root;
    if (root !== null && column.has(root)) {
        column.set(root, last);
    }

    const columns: ShapeGraphNode[][] = Array.from({ length: last + 1 }, () => []);
    for (const node of graph.nodes) {
        columns[column.get(node.name)!].push(node);
    }

    const placed = new Map<string, ShapeGraphNodeLayout>();
    const place = (nodes: ShapeGraphNode[], index: number, desired: (node: ShapeGraphNode) => number | null): void => {
        let cursor = 0;
        for (const node of nodes) {
            const height = nodeHeight(node);
            const want = desired(node);
            const y = Math.max(cursor, want ?? cursor);
            placed.set(node.name, { name: node.name, column: index, x: index * (NODE_WIDTH + COLUMN_GAP), y, width: NODE_WIDTH, height });
            cursor = y + height + NODE_GAP;
        }
    };
    const average = (values: number[]): number | null => values.length > 0 ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
    /** The node's top that would level its inputs' rows with the outputs feeding them. */
    const fromInputs = (node: ShapeGraphNode): number | null => average(inputs.get(node.name)!
        .filter((edge) => placed.has(edge.from))
        .map((edge) => outputPort(placed.get(edge.from)!).y - inputPort({ x: 0, y: 0 }, edge.row).y));
    /** The node's top that would level its output with the rows it feeds. */
    const fromOutputs = (node: ShapeGraphNode): number | null => average(outputs.get(node.name)!
        .filter((edge) => placed.has(edge.to))
        .map((edge) => inputPort(placed.get(edge.to)!, edge.row).y - NODE_HEADER / 2));
    const order = (nodes: ShapeGraphNode[], key: (node: ShapeGraphNode) => number | null): ShapeGraphNode[] => nodes
        .map((node) => ({ node, key: key(node) ?? (placed.get(node.name)?.y ?? node.order * NODE_ROW) }))
        .sort((a, b) => a.key - b.key || a.node.order - b.node.order)
        .map((entry) => entry.node);

    // A first placement in source order, then sweeps that order each column
    // by its neighbours and pull nodes level with them.
    columns.forEach((nodes, index) => place(nodes, index, index === 0 ? () => null : fromInputs));
    for (let sweep = 0; sweep < 3; sweep++) {
        for (let index = last - 1; index >= 0; index--) {
            columns[index] = order(columns[index], fromOutputs);
            place(columns[index], index, fromOutputs);
        }
        for (let index = 1; index <= last; index++) {
            columns[index] = order(columns[index], fromInputs);
            place(columns[index], index, fromInputs);
        }
    }

    const top = Math.min(...[...placed.values()].map((node) => node.y));
    for (const node of placed.values()) {
        node.y -= top;
    }
    const nodes = new Map(graph.nodes.map((node) => [node.name, placed.get(node.name)!]));
    const edges = graph.edges.map((edge) => {
        const from = outputPort(nodes.get(edge.from)!);
        const to = inputPort(nodes.get(edge.to)!, edge.row);
        return { edge, from, to, path: edgePath(from, to) };
    });
    const layout: ShapeGraphLayout = {
        graph,
        nodes,
        edges,
        width: Math.max(0, ...[...nodes.values()].map((node) => node.x + node.width)),
        height: Math.max(0, ...[...nodes.values()].map((node) => node.y + node.height)),
    };
    layouts.set(graph, layout);
    return layout;
}

/** Pairs of nodes whose boxes overlap (the layout's own check). */
export function overlappingNodes(layout: ShapeGraphLayout): Array<[string, string]> {
    const list = [...layout.nodes.values()];
    const found: Array<[string, string]> = [];
    for (let a = 0; a < list.length; a++) {
        for (let b = a + 1; b < list.length; b++) {
            const p = list[a];
            const q = list[b];
            if (p.x < q.x + q.width && q.x < p.x + p.width && p.y < q.y + q.height && q.y < p.y + p.height) {
                found.push([p.name, q.name]);
            }
        }
    }
    return found;
}

/** The value types a step's output fits into. */
export function outputFits(feature: ShapeFeature, type: ValueType): boolean {
    switch (feature.role) {
        case 'shape':
            return type === 'shape';
        case 'section':
            return type === 'section';
        case 'field':
        case 'value':
        case 'uniform':
            return type === 'num' || type === 'handedness';
        default:
            return false;
    }
}

/** Every step `name` reads, directly or through others. */
export function upstreamOf(list: ShapeFeatureList, name: string): Set<string> {
    const byName = new Map(list.features.map((feature) => [feature.name, feature]));
    const found = new Set<string>();
    const stack = [...(byName.get(name)?.reads ?? [])];
    while (stack.length > 0) {
        const next = stack.pop()!;
        if (found.has(next)) {
            continue;
        }
        found.add(next);
        stack.push(...(byName.get(next)?.reads ?? []));
    }
    return found;
}

function firstLine(code: string): string {
    const line = code.split('\n')[0];
    return code.includes('\n') ? `${line} …` : line;
}

export interface ShapeGraphReport {
    showValues: boolean;
    nodes: number;
    edges: number;
    columns: number;
    width: number;
    height: number;
    overlaps: Array<[string, string]>;
    layout: Array<{ name: string; column: number; x: number; y: number; width: number; height: number }>;
}

/** The layout as `implicitDev.graph(id)` dumps it. */
export function reportShapeGraph(list: ShapeFeatureList, options: { showValues: boolean }): ShapeGraphReport {
    const layout = layoutShapeGraph(buildShapeGraph(list, options));
    const nodes = [...layout.nodes.values()];
    return {
        showValues: options.showValues,
        nodes: nodes.length,
        edges: layout.edges.length,
        columns: nodes.reduce((count, node) => Math.max(count, node.column + 1), 0),
        width: layout.width,
        height: layout.height,
        overlaps: overlappingNodes(layout),
        layout: nodes.map((node) => ({ ...node })),
    };
}
