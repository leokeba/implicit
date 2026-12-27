/**
 * The feature list (SHAPE-AUTHORING-PLAN.md, "UI"): a shape program's
 * top-level statements as the UI lists them, built from the source's AST
 * and the evaluated steps. Each argument is shown as written, a run of
 * tokens: number literals edit in place, references are chips, calls have a
 * head. Every value the vocabulary types (`catalog.ts`) carries a slot: what
 * kind of value fits there, so the UI can offer replacements, wraps and
 * removal, and each call lists the arguments and options it could take.
 * Every edit is a text edit of the span it names and nothing else.
 */

import ts from 'typescript';

import { isShapeNode } from '../../shape-runtime';
import type { ShapeProgramRecord } from '../scene-manifest';
import { argumentType, findBuilder, isOptionsType, type BuilderSpec, type ParamSpec, type ValueType } from './catalog';
import type { SourceSpan } from './steps';

/** Where a value sits and what may replace it. */
export interface ValueSlot {
    span: SourceSpan;
    /** The value's text when the list was built: edits are checked against it. */
    text: string;
    type: ValueType;
    /** A shorthand property (`{ halfHeight }`): a replacement writes `halfHeight: <code>`. */
    shorthand: string | null;
    /** An optional option, or a variadic argument beyond the minimum. */
    removable: boolean;
}

/** An argument or option a call does not have yet. */
export interface AddAction {
    kind: 'option' | 'argument';
    /** The option's name, or the variadic parameter's ('shape', 'value'). */
    name: string;
    type: ValueType;
    template: string;
    /** The options object (kind 'option') or the call (kind 'argument'), with its text. */
    target: SourceSpan;
    expected: string;
}

export type ShapeFeatureToken =
    | { kind: 'text'; text: string }
    /** An editable number literal; `slots` are the program slots it feeds (live preview while dragging). */
    | { kind: 'number'; text: string; value: number; span: SourceSpan; slots: number[]; slot: ValueSlot | null }
    /** A reference: `step` when it names one of the file's consts, else an import (`height`). */
    | { kind: 'ref'; name: string; step: boolean; slot: ValueSlot | null }
    | { kind: 'string'; text: string; value: string; slot: ValueSlot | null }
    /** A call's head, `name(`: its arguments follow as tokens. */
    | { kind: 'call'; name: string; slot: ValueSlot | null; adds: AddAction[]; unwraps: string[] }
    /** Any other expression, shown as code (it can still be replaced). */
    | { kind: 'code'; text: string; slot: ValueSlot | null };

export interface ShapeFeatureField {
    /** 'radius', 'orbit.turns', or '' for a positional argument. */
    label: string;
    tokens: ShapeFeatureToken[];
    /** The whole value. */
    slot: ValueSlot | null;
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
    /** What the step's own call could still take. */
    adds: AddAction[];
    /** The const's initializer (null for a function), for wrapping it in place. */
    initializer: { span: SourceSpan; text: string } | null;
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
    const values = new Map(input.steps);
    const slotsByLiteral = new Map<number, number[]>();
    for (const slot of program.slots) {
        if (slot.source) {
            const list = slotsByLiteral.get(slot.source.span.start) ?? [];
            list.push(slot.index);
            slotsByLiteral.set(slot.source.span.start, list);
        }
    }

    const rootName = input.steps.find(([, value]) => value === input.shape)?.[0] ?? null;
    const fieldKeysByStep = new Map<string, string[]>();
    for (const { key, field } of input.fields) {
        const name = input.steps.find(([, value]) => value === field)?.[0];
        if (name) {
            fieldKeysByStep.set(name, [...(fieldKeysByStep.get(name) ?? []), key]);
        }
    }

    const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2020, true, ts.ScriptKind.TS);
    const declarations: Array<{ name: string; node: ts.Node; initializer: ts.Expression | null; helper: boolean }> = [];
    for (const statement of file.statements) {
        if (ts.isFunctionDeclaration(statement) && statement.name) {
            declarations.push({ name: statement.name.text, node: statement, initializer: null, helper: true });
        } else if (ts.isVariableStatement(statement) && statement.declarationList.flags & ts.NodeFlags.Const) {
            for (const declaration of statement.declarationList.declarations) {
                if (ts.isIdentifier(declaration.name)) {
                    // A statement declaring several consts: each spans its own declaration.
                    const node = statement.declarationList.declarations.length === 1 ? statement : declaration;
                    declarations.push({ name: declaration.name.text, node, initializer: declaration.initializer ?? null, helper: false });
                }
            }
        }
    }
    const tokenizer = new Tokenizer(source, file, new Set(declarations.map((entry) => entry.name)), slotsByLiteral);

    const features: ShapeFeature[] = declarations.map(({ name, node: declarationNode, initializer, helper }) => {
        const value = values.get(name);
        const node = isShapeNode(value) ? value : null;
        const expression = initializer ? unwrap(initializer) : null;
        const literal = expression && isNumberLiteral(expression) ? expression : null;
        const role: ShapeFeatureRole = node
            ? node.op === 'uniform' ? 'uniform' : node.kind === 'shape2d' ? 'section' : node.kind
            : literal && typeof value === 'number' ? 'value' : 'opaque';
        const call = expression && ts.isCallExpression(expression) ? expression : null;
        const { fields, adds } = call && !helper ? tokenizer.stepFields(call) : { fields: [], adds: [] };
        const span = spanOf(declarationNode, file);
        return {
            name,
            role,
            op: node?.op ?? (helper ? 'function' : call ? call.expression.getText(file) : null),
            line: file.getLineAndCharacterOfPosition(span.start).line + 1,
            span,
            fields,
            adds,
            initializer: initializer ? { span: spanOf(initializer, file), text: initializer.getText(file) } : null,
            value: role === 'value' && literal
                ? tokenizer.numberToken(literal, { span: spanOf(literal, file), text: literal.getText(file), type: 'number', shorthand: null, removable: false })
                : null,
            reads: helper || !initializer ? [] : readsOf(initializer, tokenizer.stepNames),
            usedBy: [],
            code: source.slice(span.start, span.end),
            isRoot: name === rootName,
            fieldKeys: fieldKeysByStep.get(name) ?? [],
        };
    });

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

/**
 * Turns values into tokens. Text between the tokens it recognises is copied
 * from the source with comments dropped and whitespace collapsed, so
 * punctuation and property names read as written.
 */
class Tokenizer {
    private tokens: ShapeFeatureToken[] = [];
    private cursor = 0;

    public constructor(
        private readonly source: string,
        private readonly file: ts.SourceFile,
        public readonly stepNames: Set<string>,
        private readonly slotsByLiteral: Map<number, number[]>,
    ) {}

    /** A step's call as fields: each option of an options object (nested option objects flattened), each other argument. */
    public stepFields(call: ts.CallExpression): { fields: ShapeFeatureField[]; adds: AddAction[] } {
        const builder = findBuilder(call.expression.getText(this.file));
        const fields: ShapeFeatureField[] = [];
        const addObject = (object: ts.ObjectLiteralExpression, params: ParamSpec[] | null, label: string): void => {
            for (const property of object.properties) {
                const name = propertyName(property);
                if (name === null || !(ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property))) {
                    continue;
                }
                const spec = params?.find((param) => param.name === name) ?? null;
                const value = ts.isPropertyAssignment(property) ? unwrap(property.initializer) : property.name;
                const childLabel = label ? `${label}.${name}` : name;
                if (ts.isObjectLiteralExpression(value) && (spec === null || isOptionsType(spec.type))) {
                    addObject(value, spec && isOptionsType(spec.type) ? spec.type.options : null, childLabel);
                    continue;
                }
                const slot = this.slot(value, spec?.type ?? 'opaque', Boolean(spec?.optional), ts.isShorthandPropertyAssignment(property) ? name : null);
                fields.push({ label: childLabel, tokens: this.run(value, slot), slot });
            }
        };
        call.arguments.forEach((argument, index) => {
            const value = unwrap(argument);
            const type = builder ? argumentType(builder, index) : 'opaque';
            if (ts.isObjectLiteralExpression(value) && (isOptionsType(type) || !builder)) {
                addObject(value, isOptionsType(type) ? type.options : null, '');
                return;
            }
            const slot = this.slot(value, type, isRemovableArgument(builder, call, index), null);
            fields.push({ label: '', tokens: this.run(value, slot), slot });
        });
        return { fields, adds: builder ? this.addsOf(call, builder) : [] };
    }

    public numberToken(node: ts.Expression, slot: ValueSlot | null): Extract<ShapeFeatureToken, { kind: 'number' }> {
        const text = node.getText(this.file);
        const span = spanOf(node, this.file);
        return { kind: 'number', text, value: Number(text.replace(/_/g, '')), span, slots: this.slotsByLiteral.get(span.start) ?? [], slot };
    }

    /** One value's tokens. */
    private run(node: ts.Expression, slot: ValueSlot | null): ShapeFeatureToken[] {
        this.tokens = [];
        this.cursor = node.getStart(this.file);
        this.emit(node, slot);
        return this.tokens;
    }

    private emit(node: ts.Expression, slot: ValueSlot | null): void {
        this.text(node.getStart(this.file));
        const value = unwrap(node);
        if (value !== node) {
            // Parentheses or a type assertion: the inner value is the slot.
            this.emit(value, slot && { ...slot, span: spanOf(value, this.file), text: value.getText(this.file) });
            this.text(node.getEnd());
            return;
        }

        if (isNumberLiteral(node)) {
            this.leaf(node, this.numberToken(node, slot));
        } else if (ts.isIdentifier(node)) {
            this.leaf(node, { kind: 'ref', name: node.text, step: this.stepNames.has(node.text), slot });
        } else if (ts.isStringLiteralLike(node)) {
            this.leaf(node, { kind: 'string', text: node.getText(this.file), value: node.text, slot });
        } else if (ts.isCallExpression(node)) {
            this.emitCall(node, slot);
        } else if (ts.isArrayLiteralExpression(node)) {
            // A vector's components are numbers or fields; a point or harmonic is a row of plain numbers.
            const rows = slot?.type === 'points' || slot?.type === 'harmonics';
            for (const element of node.elements) {
                if (ts.isSpreadElement(element) || ts.isOmittedExpression(element)) {
                    continue;
                }
                const row = unwrap(element);
                if (rows && ts.isArrayLiteralExpression(row)) {
                    for (const number of row.elements) {
                        if (!ts.isSpreadElement(number) && !ts.isOmittedExpression(number)) {
                            this.emit(number, this.slot(number, 'number', false, null));
                        }
                    }
                    this.text(row.getEnd());
                    continue;
                }
                // A num may also be written per axis (scale, noise scale).
                const type: ValueType = slot?.type === 'vec2' || slot?.type === 'vec3' || slot?.type === 'num' ? 'num' : slot?.type === 'strings' ? 'string' : 'opaque';
                this.emit(element, this.slot(element, type, slot?.type === 'strings' && node.elements.length > 1, null));
            }
            this.text(node.getEnd());
        } else if (ts.isObjectLiteralExpression(node)) {
            const params = slot && isOptionsType(slot.type) ? slot.type.options : null;
            for (const property of node.properties) {
                const name = propertyName(property);
                if (name === null || !(ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property))) {
                    continue;
                }
                const spec = params?.find((param) => param.name === name) ?? null;
                const value = ts.isPropertyAssignment(property) ? property.initializer : property.name;
                this.emit(value, this.slot(value, spec?.type ?? 'opaque', Boolean(spec?.optional), ts.isShorthandPropertyAssignment(property) ? name : null));
            }
            this.text(node.getEnd());
        } else {
            this.leaf(node, { kind: 'code', text: collapse(node.getText(this.file)), slot });
        }
    }

    private leaf(node: ts.Node, token: ShapeFeatureToken): void {
        this.tokens.push(token);
        this.cursor = node.getEnd();
    }

    private emitCall(call: ts.CallExpression, slot: ValueSlot | null): void {
        const name = call.expression.getText(this.file);
        const builder = findBuilder(name);
        const open = this.source.indexOf('(', call.expression.getEnd());
        // The arguments a wrap took, in the slot's type: unwrapping puts one back.
        const unwraps = slot && slot.type !== 'opaque' && builder
            ? call.arguments
                .filter((argument, index) => sameType(argumentType(builder, index), slot.type))
                .map((argument) => argument.getText(this.file))
            : [];
        this.tokens.push({ kind: 'call', name, slot, adds: builder ? this.addsOf(call, builder) : [], unwraps });
        this.cursor = open + 1;
        call.arguments.forEach((argument, index) => {
            const type = builder ? argumentType(builder, index) : 'opaque';
            this.emit(argument, this.slot(argument, type, isRemovableArgument(builder, call, index), null));
        });
        this.text(call.getEnd());
    }

    /** The options a call's options objects lack and the arguments a variadic call could take. */
    private addsOf(call: ts.CallExpression, builder: BuilderSpec): AddAction[] {
        const adds: AddAction[] = [];
        const addMissing = (object: ts.ObjectLiteralExpression, params: ParamSpec[]): void => {
            const present = new Set(object.properties.map(propertyName));
            for (const param of params) {
                if (!present.has(param.name) && param.type !== 'opaque') {
                    adds.push({
                        kind: 'option',
                        name: param.name,
                        type: param.type,
                        template: param.template,
                        target: spanOf(object, this.file),
                        expected: object.getText(this.file),
                    });
                }
            }
            // A nested options object (sweep's orbit) lists its own.
            for (const property of object.properties) {
                const spec = params.find((param) => param.name === propertyName(property));
                if (spec && isOptionsType(spec.type) && ts.isPropertyAssignment(property) && ts.isObjectLiteralExpression(unwrap(property.initializer))) {
                    addMissing(unwrap(property.initializer) as ts.ObjectLiteralExpression, spec.type.options);
                }
            }
        };
        builder.params.forEach((param, index) => {
            const argument = call.arguments[index] ? unwrap(call.arguments[index]) : null;
            if (isOptionsType(param.type) && argument && ts.isObjectLiteralExpression(argument)) {
                addMissing(argument, param.type.options);
            }
        });
        if (builder.variadic && call.arguments.length >= builder.params.length) {
            adds.push({
                kind: 'argument',
                name: builder.variadic.type === 'shape' ? 'shape' : 'value',
                type: builder.variadic.type,
                template: builder.variadic.template,
                target: spanOf(call, this.file),
                expected: call.getText(this.file),
            });
        }
        return adds;
    }

    private slot(node: ts.Expression, type: ValueType, removable: boolean, shorthand: string | null): ValueSlot {
        const value = unwrap(node);
        return { span: spanOf(value, this.file), text: value.getText(this.file), type, shorthand, removable };
    }

    /** Copies the source up to `end` as text. */
    private text(end: number): void {
        if (end <= this.cursor) {
            return;
        }
        const text = collapse(this.source.slice(this.cursor, end));
        this.cursor = end;
        if (text.length === 0) {
            return;
        }
        const last = this.tokens[this.tokens.length - 1];
        if (last?.kind === 'text') {
            last.text += text;
        } else {
            this.tokens.push({ kind: 'text', text });
        }
    }
}

function isRemovableArgument(builder: BuilderSpec | null, call: ts.CallExpression, index: number): boolean {
    if (!builder?.variadic || index < builder.params.length) {
        return false;
    }
    return call.arguments.length > Math.max(builder.variadic.min, builder.params.length);
}

/** A value of type `type` fits where `slot` is expected. */
function sameType(type: ValueType, slot: ValueType): boolean {
    if (typeof type === 'object' || typeof slot === 'object') {
        return false;
    }
    if (slot === 'handedness') {
        return type === 'num';
    }
    return type === slot;
}

/** The step names an initializer reads, in source order. */
function readsOf(initializer: ts.Expression, stepNames: Set<string>): string[] {
    const reads: string[] = [];
    const visit = (node: ts.Node): void => {
        if (ts.isIdentifier(node) && stepNames.has(node.text) && isReference(node) && !reads.includes(node.text)) {
            reads.push(node.text);
        }
        ts.forEachChild(node, visit);
    };
    visit(initializer);
    return reads;
}

function isReference(node: ts.Identifier): boolean {
    const parent = node.parent;
    if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
        return false;
    }
    if ((ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent)) && parent.name === node) {
        return false;
    }
    if (ts.isParameter(parent) || ts.isFunctionDeclaration(parent) || ts.isVariableDeclaration(parent)) {
        return parent.name !== node;
    }
    return true;
}

function propertyName(property: ts.ObjectLiteralElementLike): string | null {
    const name = property.name;
    return name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : null;
}

function collapse(text: string): string {
    return text.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, ' ').replace(/\s+/g, ' ');
}

function unwrap(expression: ts.Expression): ts.Expression {
    let current = expression;
    while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current)) {
        current = current.expression;
    }
    return current;
}

function isNumberLiteral(node: ts.Expression): boolean {
    return ts.isNumericLiteral(node)
        || (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand));
}

function spanOf(node: ts.Node, file: ts.SourceFile): SourceSpan {
    return { start: node.getStart(file), end: node.getEnd() };
}
