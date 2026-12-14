/**
 * The source side of a shape program (SHAPE-AUTHORING-PLAN.md, "Compiler"):
 * which top-level consts a scene.ts declares, and where each editable number
 * sits. The analysis records; it never rewrites the author's code. The only
 * change to the evaluated text is one statement appended after it, which
 * hands the step values back to the evaluator so the compiler can name the
 * IR nodes after their consts.
 */

import ts from 'typescript';

/** The export the appended statement fills: [const name, value] in source order. */
export const STEP_TABLE_EXPORT = '__implicitSteps';

export interface SourceSpan {
    start: number;
    end: number;
}

/** What sits at one argument path of a builder call inside a step. */
export type StepArgumentSource =
    | { kind: 'literal'; span: SourceSpan; text: string }
    /** A reference to another top-level const (a value step, a uniform, another step). */
    | { kind: 'ref'; name: string; span: SourceSpan }
    /** A non-literal number expression, e.g. Math.PI or 2 * radius: read-only. */
    | { kind: 'expression'; text: string; span: SourceSpan };

/** One argument of a step's call as the UI lists it: a property of an options object, or a positional argument. */
export interface StepArgumentField {
    /** 'radius', 'orbit.turns', or '' for a positional argument. */
    label: string;
    /** The argument path of the value ('0.radius', '1'). */
    path: string;
    span: SourceSpan;
}

export interface ShapeStepSource {
    name: string;
    /** The whole statement (`const name = ...;`, with its leading comments' end excluded). */
    span: SourceSpan;
    /** 1-based line of the declaration. */
    line: number;
    /** The called function's name (`sweep`, `noise.simplex`), when the initializer is a call. */
    callee: string | null;
    /** The call's arguments as listed in the UI, in source order. */
    fields: StepArgumentField[];
    /** `const name = 1.55` (or -1.55): the literal's span. */
    valueLiteral: { span: SourceSpan; text: string } | null;
    /** By argument path ('0.radius', '0.harmonics.1.2', '1.0.1' for a nested call's argument). */
    args: Record<string, StepArgumentSource>;
}

/** A top-level function declaration (a helper): opaque to the UI. */
export interface ShapeHelperSource {
    name: string;
    span: SourceSpan;
    line: number;
}

export interface ShapeSourceAnalysis {
    /** Top-level const names in source order. */
    stepNames: string[];
    steps: Record<string, ShapeStepSource>;
    helpers: ShapeHelperSource[];
}

const analysisCache = new Map<string, ShapeSourceAnalysis>();

export function analyzeShapeSource(source: string, fileName: string): ShapeSourceAnalysis {
    const cached = analysisCache.get(source);
    if (cached) {
        return cached;
    }

    const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2020, true, ts.ScriptKind.TS);
    const stepNames: string[] = [];
    const steps: Record<string, ShapeStepSource> = {};
    const helpers: ShapeHelperSource[] = [];
    for (const statement of file.statements) {
        if (ts.isFunctionDeclaration(statement) && statement.name) {
            helpers.push({ name: statement.name.text, span: spanOf(statement, file), line: lineOf(statement, file) });
            continue;
        }
        if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) {
            continue;
        }
        for (const declaration of statement.declarationList.declarations) {
            if (!ts.isIdentifier(declaration.name)) {
                continue;
            }
            const name = declaration.name.text;
            stepNames.push(name);
            const step: ShapeStepSource = {
                name,
                span: statement.declarationList.declarations.length === 1
                    ? spanOf(statement, file)
                    : spanOf(declaration, file),
                line: lineOf(declaration, file),
                callee: null,
                fields: [],
                valueLiteral: null,
                args: {},
            };
            const initializer = declaration.initializer ? unwrap(declaration.initializer) : null;
            if (initializer && readNumberLiteral(initializer) !== null) {
                step.valueLiteral = { span: spanOf(initializer, file), text: initializer.getText(file) };
            } else if (initializer && ts.isCallExpression(initializer)) {
                step.callee = initializer.expression.getText(file);
                step.fields = listArgumentFields(initializer, file);
                recordCallArguments(initializer, '', step.args, file);
            }
            steps[name] = step;
        }
    }

    const analysis = { stepNames, steps, helpers };
    if (analysisCache.size > 64) {
        analysisCache.clear();
    }
    analysisCache.set(source, analysis);
    return analysis;
}

/**
 * The entry module's text as it is evaluated: the author's source plus one
 * statement exporting every top-level const, so the evaluator can tag IR
 * nodes with their step names. Appended at the end, so line numbers in
 * error messages stay the author's.
 */
export function appendStepTable(source: string, stepNames: string[]): string {
    if (stepNames.length === 0) {
        return source;
    }
    const entries = stepNames.map((name) => `[${JSON.stringify(name)}, ${name}]`).join(', ');
    return `${source}\n;exports.${STEP_TABLE_EXPORT} = [${entries}];\n`;
}

/** Reads the step table back out of the evaluated exports. */
export function readStepTable(exports: Record<string, unknown>): Array<[string, unknown]> {
    const table = exports[STEP_TABLE_EXPORT];
    if (!Array.isArray(table)) {
        return [];
    }
    return table.filter((entry): entry is [string, unknown] => Array.isArray(entry) && typeof entry[0] === 'string');
}

function recordCallArguments(
    call: ts.CallExpression,
    prefix: string,
    out: Record<string, StepArgumentSource>,
    file: ts.SourceFile,
): void {
    call.arguments.forEach((argument, index) => {
        recordValue(argument, joinPath(prefix, String(index)), out, file);
    });
}

function recordValue(expression: ts.Expression, path: string, out: Record<string, StepArgumentSource>, file: ts.SourceFile): void {
    const node = unwrap(expression);
    if (readNumberLiteral(node) !== null) {
        out[path] = { kind: 'literal', span: spanOf(node, file), text: node.getText(file) };
        return;
    }
    if (ts.isIdentifier(node)) {
        out[path] = { kind: 'ref', name: node.text, span: spanOf(node, file) };
        return;
    }
    if (ts.isCallExpression(node)) {
        recordCallArguments(node, path, out, file);
        return;
    }
    if (ts.isArrayLiteralExpression(node)) {
        node.elements.forEach((element, index) => {
            if (!ts.isSpreadElement(element) && !ts.isOmittedExpression(element)) {
                recordValue(element, joinPath(path, String(index)), out, file);
            }
        });
        return;
    }
    if (ts.isObjectLiteralExpression(node)) {
        for (const property of node.properties) {
            if (ts.isPropertyAssignment(property) && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))) {
                recordValue(property.initializer, joinPath(path, property.name.text), out, file);
            } else if (ts.isShorthandPropertyAssignment(property)) {
                out[joinPath(path, property.name.text)] = { kind: 'ref', name: property.name.text, span: spanOf(property.name, file) };
            }
        }
        return;
    }
    if (ts.isStringLiteral(node)) {
        return;
    }
    out[path] = { kind: 'expression', text: node.getText(file), span: spanOf(node, file) };
}

/**
 * The call's arguments as fields: each property of an options object
 * (nested option objects flattened to 'orbit.turns'), and each positional
 * argument as an unlabelled field.
 */
function listArgumentFields(call: ts.CallExpression, file: ts.SourceFile): StepArgumentField[] {
    const fields: StepArgumentField[] = [];
    const addObject = (object: ts.ObjectLiteralExpression, label: string, path: string): void => {
        for (const property of object.properties) {
            if (!(ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property))
                || !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))) {
                continue;
            }
            const name = property.name.text;
            const value = ts.isPropertyAssignment(property) ? unwrap(property.initializer) : property.name;
            const childLabel = label ? `${label}.${name}` : name;
            const childPath = joinPath(path, name);
            if (ts.isObjectLiteralExpression(value)) {
                addObject(value, childLabel, childPath);
            } else {
                fields.push({ label: childLabel, path: childPath, span: spanOf(value, file) });
            }
        }
    };
    call.arguments.forEach((argument, index) => {
        const value = unwrap(argument);
        if (ts.isObjectLiteralExpression(value)) {
            addObject(value, '', String(index));
        } else {
            fields.push({ label: '', path: String(index), span: spanOf(value, file) });
        }
    });
    return fields;
}

function lineOf(node: ts.Node, file: ts.SourceFile): number {
    return file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
}

function joinPath(prefix: string, segment: string): string {
    return prefix ? `${prefix}.${segment}` : segment;
}

function unwrap(expression: ts.Expression): ts.Expression {
    let current = expression;
    while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current)) {
        current = current.expression;
    }
    return current;
}

function readNumberLiteral(node: ts.Expression): number | null {
    if (ts.isNumericLiteral(node)) {
        return Number(node.text);
    }
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand)) {
        return -Number(node.operand.text);
    }
    return null;
}

function spanOf(node: ts.Node, file: ts.SourceFile): SourceSpan {
    return { start: node.getStart(file), end: node.getEnd() };
}
