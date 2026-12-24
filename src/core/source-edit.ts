/**
 * Precise text edits to scene manifests (SHAPE-AUTHORING-PLAN.md Phase S1).
 *
 * The UI changes code only by replacing the span of one node, never by
 * reprinting the file, so the author's formatting, comments and number style
 * survive. Everything here is pure: source text in, source text (or a
 * readable reason) out.
 */

import ts from 'typescript';

export interface SourceSpan {
    start: number;
    end: number;
}

export type SourceEditResult =
    | { ok: true; source: string }
    | { ok: false; reason: string };

export type ManifestScalarScope = 'uniforms' | 'params';

/** Replaces one span of `source`. */
export function replaceSpan(source: string, span: SourceSpan, text: string): string {
    return source.slice(0, span.start) + text + source.slice(span.end);
}

/**
 * Writes `value` as the default of one manifest uniform or param, in any of
 * the spellings `ScalarSpecInput` allows: a bare number, a `[default, min,
 * max, step?]` tuple, or an object with `default:`.
 */
export function setManifestScalarDefault(options: {
    source: string;
    fileName: string;
    scope: ManifestScalarScope;
    key: string;
    value: number;
    /** The control's step; sets how many decimals the literal gets. */
    step?: number;
}): SourceEditResult {
    const { source, fileName, scope, key, value } = options;
    if (!Number.isFinite(value)) {
        return { ok: false, reason: `${key}: ${value} is not a finite number.` };
    }

    const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2020, true, ts.ScriptKind.TS);

    // A shape program declares its uniforms as `const key = uniform({ default: ... })` steps.
    const step = scope === 'uniforms' ? findUniformStepSpec(sourceFile, key) : null;
    if (step) {
        const literal = findDefaultLiteral(step);
        if (!literal) {
            return { ok: false, reason: `${fileName}: the default of uniform step '${key}' is not a number literal, so it cannot be edited from the UI.` };
        }
        const span = { start: literal.getStart(sourceFile), end: literal.getEnd() };
        return { ok: true, source: replaceSpan(source, span, formatNumberLiteral(value, source.slice(span.start, span.end), options.step)) };
    }

    const manifest = findDefineSceneObject(sourceFile);
    if (!manifest.ok) {
        return { ok: false, reason: `${fileName}: ${manifest.reason}` };
    }

    const block = readObjectProperty(manifest.node, scope);
    if (!block) {
        return { ok: false, reason: `${fileName} has no inline '${scope}' block.` };
    }
    if (!ts.isObjectLiteralExpression(block)) {
        return { ok: false, reason: `${fileName}: '${scope}' is not written inline, so its values cannot be edited from the UI.` };
    }

    const spec = readObjectProperty(block, key);
    if (!spec) {
        return { ok: false, reason: `${fileName}: '${scope}.${key}' is not declared inline.` };
    }

    const literal = findDefaultLiteral(spec);
    if (!literal) {
        return {
            ok: false,
            reason: `${fileName}: the default of '${scope}.${key}' is not a number literal, so it cannot be edited from the UI.`,
        };
    }

    const span = { start: literal.getStart(sourceFile), end: literal.getEnd() };
    const previous = source.slice(span.start, span.end);
    return { ok: true, source: replaceSpan(source, span, formatNumberLiteral(value, previous, options.step)) };
}

/**
 * Writes the points of one manifest curve (`curves.<key>.points`).
 *
 * With the same point count, each number literal is replaced in place, so
 * the array's layout and comments survive. A different count reprints the
 * array in its original shape: one line, or one point per line.
 */
export function setManifestCurvePoints(options: {
    source: string;
    fileName: string;
    key: string;
    points: Array<[number, number]>;
    /** Resolution of t and of values; sets how many decimals literals get. */
    tStep?: number;
    valueStep?: number;
}): SourceEditResult {
    const { source, fileName, key, points } = options;
    if (points.some((point) => !point.every((value) => Number.isFinite(value)))) {
        return { ok: false, reason: `Curve '${key}': points must be finite numbers.` };
    }

    const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2020, true, ts.ScriptKind.TS);
    const manifest = findDefineSceneObject(sourceFile);
    if (!manifest.ok) {
        return { ok: false, reason: `${fileName}: ${manifest.reason}` };
    }

    const curves = readObjectProperty(manifest.node, 'curves');
    if (!curves || !ts.isObjectLiteralExpression(curves)) {
        return { ok: false, reason: `${fileName} has no inline 'curves' block.` };
    }
    const curve = readObjectProperty(curves, key);
    if (!curve || !ts.isObjectLiteralExpression(curve)) {
        return { ok: false, reason: `${fileName}: curve '${key}' is not declared inline.` };
    }
    const array = readObjectProperty(curve, 'points');
    if (!array || !ts.isArrayLiteralExpression(array)) {
        return { ok: false, reason: `${fileName}: the points of curve '${key}' are not written as an inline array.` };
    }

    return { ok: true, source: writePointsArray(source, sourceFile, array, points, options.tStep, options.valueStep) };
}

/**
 * Writes a shape program's curve points (a `curve.y` step) into the array
 * literal at `span`, refusing when the text there is no longer `expected`.
 */
export function setPointsArray(options: {
    source: string;
    fileName: string;
    span: SourceSpan;
    expected: string;
    points: Array<[number, number]>;
    tStep?: number;
    valueStep?: number;
}): SourceEditResult {
    const { source, fileName, span, expected, points } = options;
    if (points.some((point) => !point.every((value) => Number.isFinite(value)))) {
        return { ok: false, reason: 'Curve points must be finite numbers.' };
    }
    if (source.slice(span.start, span.end) !== expected) {
        return { ok: false, reason: `${fileName} changed since this curve was read; try again.` };
    }
    const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2020, true, ts.ScriptKind.TS);
    let array: ts.ArrayLiteralExpression | null = null;
    const visit = (node: ts.Node): void => {
        if (!array && ts.isArrayLiteralExpression(node) && node.getStart(sourceFile) === span.start && node.getEnd() === span.end) {
            array = node;
        }
        if (!array && node.getStart(sourceFile) <= span.start && node.getEnd() >= span.end) {
            ts.forEachChild(node, visit);
        }
    };
    visit(sourceFile);
    if (!array) {
        return { ok: false, reason: `${fileName}: no points array at the expected place.` };
    }
    return { ok: true, source: writePointsArray(source, sourceFile, array, points, options.tStep, options.valueStep) };
}

/**
 * Points into an array literal: each literal replaced in place when the
 * count is unchanged and every point is a pair of literals, else the array
 * reprinted in its original layout (one line, or one point per line).
 */
function writePointsArray(
    source: string,
    sourceFile: ts.SourceFile,
    array: ts.ArrayLiteralExpression,
    points: Array<[number, number]>,
    tStep: number | undefined,
    valueStep: number | undefined,
): string {
    const pairs = array.elements.map((element) => (
        ts.isArrayLiteralExpression(element)
            && element.elements.length === 2
            && element.elements.every((value) => isNumberLiteral(value))
            ? element.elements
            : null
    ));
    if (pairs.length === points.length && pairs.every((pair) => pair !== null)) {
        const replacements: Array<{ span: SourceSpan; text: string }> = [];
        pairs.forEach((pair, index) => {
            pair!.forEach((literal, axis) => {
                const span = { start: literal.getStart(sourceFile), end: literal.getEnd() };
                const step = axis === 0 ? tStep : valueStep;
                replacements.push({ span, text: formatNumberLiteral(points[index][axis], source.slice(span.start, span.end), step) });
            });
        });
        // Back to front, so earlier spans stay valid.
        let next = source;
        for (const { span, text } of replacements.reverse()) {
            next = replaceSpan(next, span, text);
        }
        return next;
    }

    const span = { start: array.getStart(sourceFile), end: array.getEnd() };
    const formatted = points.map(([t, value]) => (
        `[${formatNumberLiteral(t, '', tStep)}, ${formatNumberLiteral(value, '', valueStep)}]`
    ));
    const original = source.slice(span.start, span.end);
    let text: string;
    if (original.includes('\n')) {
        const firstElement = array.elements[0];
        const elementIndent = firstElement ? readLineIndent(source, firstElement.getStart(sourceFile)) : '    ';
        const closingIndent = readLineIndent(source, span.end - 1);
        const trailingComma = array.elements.hasTrailingComma ? ',' : '';
        text = `[\n${formatted.map((point) => `${elementIndent}${point}`).join(',\n')}${trailingComma}\n${closingIndent}]`;
    } else {
        text = `[${formatted.join(', ')}]`;
    }
    return replaceSpan(source, span, text);
}

/**
 * Replaces one number literal at a known span (from the shape program's
 * source analysis), refusing when the text there is no longer `expected`:
 * the file changed since the span was read.
 */
export function setNumberLiteral(options: {
    source: string;
    fileName: string;
    span: SourceSpan;
    expected: string;
    value: number;
    /**
     * Resolution of a dragged edit: the literal keeps at least its decimals
     * and gets as many as the step needs. Without one (a typed value) the
     * number is written in its shortest form.
     */
    step?: number;
}): SourceEditResult {
    const { source, fileName, span, expected, value } = options;
    if (!Number.isFinite(value)) {
        return { ok: false, reason: `${value} is not a finite number.` };
    }
    if (source.slice(span.start, span.end) !== expected) {
        return { ok: false, reason: `${fileName} changed since this value was read; try again.` };
    }
    const text = options.step === undefined ? formatNumberLiteral(value, '0') : formatNumberLiteral(value, expected, options.step);
    return { ok: true, source: replaceSpan(source, span, text) };
}

/**
 * Formats a number for a literal that replaces `previous`, keeping the
 * author's style: at least as many decimals as `previous` had (`0.10` stays
 * two decimals), and no more than the step needs.
 */
export function formatNumberLiteral(value: number, previous: string, step?: number): string {
    const previousDecimals = countLiteralDecimals(previous);
    const stepDecimals = typeof step === 'number' && Number.isFinite(step) && step > 0
        ? countNumberDecimals(step)
        : null;

    let text: string;
    if (stepDecimals === null) {
        // No step: the shortest form that survives float noise.
        text = String(Number(value.toPrecision(12)));
        if (/e/i.test(text)) {
            return text;
        }
    } else {
        text = value.toFixed(Math.min(20, Math.max(stepDecimals, previousDecimals)));
    }

    text = trimDecimals(text, previousDecimals);
    return /^-0(\.0*)?$/.test(text) ? text.slice(1) : text;
}

export function findDefineSceneObject(sourceFile: ts.SourceFile):
    | { ok: true; node: ts.ObjectLiteralExpression }
    | { ok: false; reason: string } {
    const calls: ts.CallExpression[] = [];
    const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'defineScene') {
            calls.push(node);
        }
        ts.forEachChild(node, visit);
    };
    visit(sourceFile);

    if (calls.length !== 1) {
        return {
            ok: false,
            reason: calls.length === 0 ? 'no defineScene({...}) call found.' : 'more than one defineScene() call.',
        };
    }
    const argument = calls[0].arguments[0];
    if (!argument || !ts.isObjectLiteralExpression(argument)) {
        return { ok: false, reason: 'defineScene() is not called with an inline object.' };
    }
    return { ok: true, node: argument };
}

/** The spec argument of a top-level `const key = uniform({...})` step, or null. */
function findUniformStepSpec(sourceFile: ts.SourceFile, key: string): ts.Expression | null {
    for (const statement of sourceFile.statements) {
        if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) {
            continue;
        }
        for (const declaration of statement.declarationList.declarations) {
            const initializer = declaration.initializer;
            if (ts.isIdentifier(declaration.name) && declaration.name.text === key && initializer
                && ts.isCallExpression(initializer) && ts.isIdentifier(initializer.expression)
                && initializer.expression.text === 'uniform' && initializer.arguments[0]) {
                return initializer.arguments[0];
            }
        }
    }
    return null;
}

/** The initializer of `name: value` in an object literal, or null. */
export function readObjectProperty(object: ts.ObjectLiteralExpression, name: string): ts.Expression | null {
    for (const property of object.properties) {
        if (!ts.isPropertyAssignment(property)) {
            continue;
        }
        const propertyName = property.name;
        const text = ts.isIdentifier(propertyName) || ts.isStringLiteral(propertyName) || ts.isNumericLiteral(propertyName)
            ? propertyName.text
            : null;
        if (text === name) {
            return property.initializer;
        }
    }
    return null;
}

/** The literal holding the default of a ScalarSpecInput, or null. */
function findDefaultLiteral(spec: ts.Expression): ts.Expression | null {
    const expression = unwrapParentheses(spec);
    if (isNumberLiteral(expression)) {
        return expression;
    }
    if (ts.isArrayLiteralExpression(expression)) {
        const first = expression.elements[0];
        return first && isNumberLiteral(first) ? first : null;
    }
    if (ts.isObjectLiteralExpression(expression)) {
        const defaultValue = readObjectProperty(expression, 'default');
        return defaultValue && isNumberLiteral(defaultValue) ? defaultValue : null;
    }
    return null;
}

function unwrapParentheses(expression: ts.Expression): ts.Expression {
    let current = expression;
    while (ts.isParenthesizedExpression(current)) {
        current = current.expression;
    }
    return current;
}

/** `1.5`, `-0.25` or `+2`. */
export function isNumberLiteral(expression: ts.Expression): boolean {
    if (ts.isNumericLiteral(expression)) {
        return true;
    }
    return ts.isPrefixUnaryExpression(expression)
        && (expression.operator === ts.SyntaxKind.MinusToken || expression.operator === ts.SyntaxKind.PlusToken)
        && ts.isNumericLiteral(expression.operand);
}

/** The whitespace that starts the line containing `position`. */
function readLineIndent(source: string, position: number): string {
    const lineStart = source.lastIndexOf('\n', position - 1) + 1;
    return /^[ \t]*/.exec(source.slice(lineStart))?.[0] ?? '';
}

function countLiteralDecimals(literal: string): number {
    const match = /\.(\d*)/.exec(literal.replace(/_/g, ''));
    if (!match || /e/i.test(literal)) {
        return 0;
    }
    return match[1].length;
}

function countNumberDecimals(value: number): number {
    const [mantissa, exponent] = value.toExponential().split('e');
    const mantissaDecimals = (mantissa.split('.')[1] ?? '').length;
    return Math.max(0, mantissaDecimals - Number(exponent));
}

/** Drops trailing zeros, but keeps at least `minDecimals` decimals. */
function trimDecimals(text: string, minDecimals: number): string {
    const dot = text.indexOf('.');
    if (dot < 0) {
        return minDecimals > 0 ? `${text}.${'0'.repeat(minDecimals)}` : text;
    }
    let end = text.length;
    while (end > dot + 1 + minDecimals && text[end - 1] === '0') {
        end--;
    }
    if (end === dot + 1) {
        end = dot;
    }
    const trimmed = text.slice(0, end);
    const decimals = trimmed.includes('.') ? trimmed.length - dot - 1 : 0;
    return decimals < minDecimals
        ? `${trimmed}${trimmed.includes('.') ? '' : '.'}${'0'.repeat(minDecimals - decimals)}`
        : trimmed;
}
