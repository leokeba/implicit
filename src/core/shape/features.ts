/**
 * The feature list (SHAPE-AUTHORING-PLAN.md, "UI"): a shape program's
 * top-level statements as the UI lists them, built from the source analysis
 * and the evaluated steps. Each argument is shown as written, a run of text
 * with its number literals editable in place and its references as chips;
 * an edit replaces one literal's span and nothing else.
 */

import { isShapeNode } from '../../shape-runtime';
import type { ShapeProgramRecord } from '../scene-manifest';
import type { SourceSpan, StepArgumentSource } from './steps';

export type ShapeFeatureToken =
    | { kind: 'text'; text: string }
    /** An editable number literal; `slots` are the program slots it feeds (live preview while dragging). */
    | { kind: 'number'; text: string; value: number; span: SourceSpan; slots: number[] }
    | { kind: 'ref'; name: string };

export interface ShapeFeatureField {
    /** 'radius', 'orbit.turns', or '' for a positional argument. */
    label: string;
    tokens: ShapeFeatureToken[];
}

/**
 * - shape: a 3D shape step (pickable when the viewport picks)
 * - section: a 2D section for `sweep`
 * - field: a number field
 * - uniform: a `uniform()` step (a scene uniform)
 * - value: `const name = <number>`
 * - opaque: anything else, shown as code
 */
export type ShapeFeatureRole = 'shape' | 'section' | 'field' | 'uniform' | 'value' | 'opaque';

export interface ShapeFeature {
    name: string;
    role: ShapeFeatureRole;
    /** The IR operation ('sweep', 'uniform', 'noise.simplex'), else the called function, else null. */
    op: string | null;
    /** 1-based line in the entry file. */
    line: number;
    span: SourceSpan;
    fields: ShapeFeatureField[];
    /** A value step's literal. */
    value: Extract<ShapeFeatureToken, { kind: 'number' }> | null;
    /** Other features this one reads, in source order. */
    reads: string[];
    /** Features that read this one. */
    usedBy: string[];
    /** The statement's code (shown collapsed for opaque statements). */
    code: string;
    /** This is the scene's `shape:`. */
    isRoot: boolean;
    /** Manifest field keys whose `fn` is this step. */
    fieldKeys: string[];
}

export interface ShapeFeatureList {
    fileName: string;
    /** The entry file's text the list was built from: edits are checked against it. */
    source: string;
    features: ShapeFeature[];
    root: string | null;
}

const featureLists = new WeakMap<ShapeProgramRecord, ShapeFeatureList>();

export function buildShapeFeatureList(record: ShapeProgramRecord): ShapeFeatureList {
    const cached = featureLists.get(record);
    if (cached) {
        return cached;
    }

    const { input, program, source, fileName } = record;
    const analysis = input.analysis;
    const values = new Map(input.steps);
    const slotsByLiteral = new Map<number, number[]>();
    for (const slot of program.slots) {
        if (slot.source) {
            const list = slotsByLiteral.get(slot.source.span.start) ?? [];
            list.push(slot.index);
            slotsByLiteral.set(slot.source.span.start, list);
        }
    }
    const numberToken = (span: SourceSpan, text: string): Extract<ShapeFeatureToken, { kind: 'number' }> => ({
        kind: 'number',
        text,
        value: Number(text.replace(/_/g, '')),
        span,
        slots: slotsByLiteral.get(span.start) ?? [],
    });

    const rootName = input.steps.find(([, value]) => value === input.shape)?.[0] ?? null;
    const fieldKeysByStep = new Map<string, string[]>();
    for (const { key, field } of input.fields) {
        const name = input.steps.find(([, value]) => value === field)?.[0];
        if (name) {
            fieldKeysByStep.set(name, [...(fieldKeysByStep.get(name) ?? []), key]);
        }
    }

    const stepNames = new Set(analysis?.stepNames ?? []);
    const features: ShapeFeature[] = [];
    for (const name of analysis?.stepNames ?? []) {
        const step = analysis!.steps[name];
        const value = values.get(name);
        const node = isShapeNode(value) ? value : null;
        const role: ShapeFeatureRole = node
            ? node.op === 'uniform' ? 'uniform' : node.kind === 'shape2d' ? 'section' : node.kind
            : step.valueLiteral && typeof value === 'number' ? 'value' : 'opaque';
        const sources = Object.values(step.args);
        features.push({
            name,
            role,
            op: node?.op ?? step.callee,
            line: step.line,
            span: step.span,
            fields: role === 'opaque' && !step.callee
                ? []
                : step.fields.map((field) => ({
                    label: field.label,
                    tokens: tokenize(source, field.span, sources, stepNames, numberToken),
                })),
            value: role === 'value' && step.valueLiteral ? numberToken(step.valueLiteral.span, step.valueLiteral.text) : null,
            reads: [...new Set(sources.flatMap((entry) => (entry.kind === 'ref' ? [entry.name] : [])))],
            usedBy: [],
            code: source.slice(step.span.start, step.span.end),
            isRoot: name === rootName,
            fieldKeys: fieldKeysByStep.get(name) ?? [],
        });
    }
    for (const helper of analysis?.helpers ?? []) {
        features.push({
            name: helper.name,
            role: 'opaque',
            op: 'function',
            line: helper.line,
            span: helper.span,
            fields: [],
            value: null,
            reads: [],
            usedBy: [],
            code: source.slice(helper.span.start, helper.span.end),
            isRoot: false,
            fieldKeys: [],
        });
    }
    features.sort((a, b) => a.span.start - b.span.start);

    const byName = new Map(features.map((feature) => [feature.name, feature]));
    for (const feature of features) {
        feature.reads = feature.reads.filter((name) => byName.has(name) && name !== feature.name);
        for (const name of feature.reads) {
            byName.get(name)!.usedBy.push(feature.name);
        }
    }

    const list = { fileName, source, features, root: rootName };
    featureLists.set(record, list);
    return list;
}

/** One argument's source text as tokens: literals and references spliced out of whitespace-collapsed text. */
function tokenize(
    source: string,
    span: SourceSpan,
    entries: StepArgumentSource[],
    stepNames: Set<string>,
    numberToken: (span: SourceSpan, text: string) => Extract<ShapeFeatureToken, { kind: 'number' }>,
): ShapeFeatureToken[] {
    const inside = entries
        .filter((entry): entry is Extract<StepArgumentSource, { kind: 'literal' | 'ref' }> => entry.kind !== 'expression')
        .filter((entry) => entry.span.start >= span.start && entry.span.end <= span.end)
        .sort((a, b) => a.span.start - b.span.start);

    const tokens: ShapeFeatureToken[] = [];
    const pushText = (from: number, to: number): void => {
        const text = source.slice(from, to).replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, ' ').replace(/\s+/g, ' ');
        const last = tokens[tokens.length - 1];
        if (text.length > 0 && last?.kind === 'text') {
            last.text += text;
        } else if (text.length > 0) {
            tokens.push({ kind: 'text', text });
        }
    };
    let cursor = span.start;
    for (const entry of inside) {
        pushText(cursor, entry.span.start);
        // A reference to an import (`height`) is plain code; only scene.ts's own consts are chips.
        if (entry.kind === 'literal') {
            tokens.push(numberToken(entry.span, entry.text));
        } else if (stepNames.has(entry.name)) {
            tokens.push({ kind: 'ref', name: entry.name });
        } else {
            pushText(entry.span.start, entry.span.end);
        }
        cursor = entry.span.end;
    }
    pushText(cursor, span.end);
    return tokens;
}
