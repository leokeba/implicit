/**
 * Structural edits to a shape program (SHAPE-AUTHORING-PLAN.md Phase S4):
 * add, delete, rename, move, wrap and inline steps, connect one to an
 * argument (the node canvas), and replace, add or
 * remove arguments. Each is a text edit of scene.ts found through the TS
 * AST: the statements it touches are rewritten, everything else is kept as
 * written. Every edit ends by bringing the `implicit/shape` import list in
 * line with what the file calls. Pure: source in, source (or a reason) out.
 */

import ts from 'typescript';

import { findDefineSceneObject, replaceSpan } from '../source-edit';
import { SHAPE_IMPORT_NAMES, SHAPE_WRAPS, findBuilder } from './catalog';
import { describeUniformNameProblem } from './compile';
import type { SourceSpan } from './steps';

const SHAPE_MODULE = 'implicit/shape';

export type ShapeEdit =
    /** A new `const name = code;` after step `after` (null: after the last step). */
    | { kind: 'insert'; after: string | null; name: string; code: string }
    | { kind: 'delete'; name: string }
    | { kind: 'rename'; from: string; to: string }
    | { kind: 'move'; name: string; direction: -1 | 1 }
    /** A new step applying a SHAPE_WRAPS operation to the named steps. */
    | { kind: 'wrap'; names: string[]; op: string; name: string }
    /** Replaces the one reference to a step with its code, and removes the step. */
    | { kind: 'inline'; name: string }
    | { kind: 'set-root'; name: string }
    /** Replaces the value at `span` (which must still read `expected`). */
    | { kind: 'replace'; span: SourceSpan; expected: string; code: string; shorthand?: string }
    /** Removes the argument, array element or option property whose value sits at `span`. */
    | { kind: 'remove-item'; span: SourceSpan; expected: string }
    | { kind: 'append-argument'; call: SourceSpan; expected: string; code: string }
    | { kind: 'add-option'; object: SourceSpan; expected: string; name: string; code: string }
    /** Moves the expression at `span` into a new step before the step that holds it. */
    | { kind: 'extract'; span: SourceSpan; expected: string; name: string }
    | { kind: 'set-string'; span: SourceSpan; expected: string; value: string }
    /**
     * Makes the value at `span` read step `name`: replaces it, or (`append`)
     * adds `name` as another argument of the call at `span`. When `name` is
     * declared below the step that will read it, it moves above that step
     * with the steps it reads.
     */
    | { kind: 'connect'; name: string; span: SourceSpan; expected: string; mode: 'replace' | 'append'; shorthand?: string };

export interface ShapeEditContext {
    source: string;
    fileName: string;
    /** scene.glsl, whose helpers may read uniforms by name. */
    glsl: string;
}

export type ShapeEditResult =
    | { ok: true; source: string; summary: string; select: string[] | null }
    | { ok: false; reason: string };

interface Step {
    name: string;
    statement: ts.Statement;
    /** The const's initializer; null for a function declaration. */
    initializer: ts.Expression | null;
}

class Program {
    public readonly file: ts.SourceFile;
    public readonly steps: Step[];

    public constructor(public readonly source: string, fileName: string) {
        this.file = ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2020, true, ts.ScriptKind.TS);
        this.steps = [];
        for (const statement of this.file.statements) {
            if (ts.isFunctionDeclaration(statement) && statement.name) {
                this.steps.push({ name: statement.name.text, statement, initializer: null });
            } else if (ts.isVariableStatement(statement)
                && statement.declarationList.flags & ts.NodeFlags.Const
                && statement.declarationList.declarations.length === 1) {
                const declaration = statement.declarationList.declarations[0];
                if (ts.isIdentifier(declaration.name)) {
                    this.steps.push({ name: declaration.name.text, statement, initializer: declaration.initializer ?? null });
                }
            }
        }
    }

    public step(name: string): Step | null {
        return this.steps.find((step) => step.name === name) ?? null;
    }

    /** Every name declared at the top level, imports included. */
    public topLevelNames(): Set<string> {
        const names = new Set<string>();
        for (const statement of this.file.statements) {
            if (ts.isImportDeclaration(statement)) {
                const clause = statement.importClause;
                if (clause?.name) {
                    names.add(clause.name.text);
                }
                const bindings = clause?.namedBindings;
                if (bindings && ts.isNamedImports(bindings)) {
                    bindings.elements.forEach((element) => names.add(element.name.text));
                } else if (bindings && ts.isNamespaceImport(bindings)) {
                    names.add(bindings.name.text);
                }
            } else if (ts.isVariableStatement(statement)) {
                statement.declarationList.declarations.forEach((declaration) => {
                    if (ts.isIdentifier(declaration.name)) {
                        names.add(declaration.name.text);
                    }
                });
            } else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name) {
                names.add(statement.name.text);
            }
        }
        return names;
    }

    /** Identifiers that read the top-level `name` (shorthand properties included). */
    public references(name: string): ts.Identifier[] {
        const found: ts.Identifier[] = [];
        const visit = (node: ts.Node): void => {
            if (ts.isImportDeclaration(node)) {
                return;
            }
            if (ts.isIdentifier(node) && node.text === name && isReference(node)) {
                found.push(node);
            }
            ts.forEachChild(node, visit);
        };
        visit(this.file);
        return found;
    }

    /** Whether `name` is also declared somewhere below the top level (so a rename could hit the wrong binding). */
    public isShadowed(name: string): boolean {
        let shadowed = false;
        const visit = (node: ts.Node, depth: number): void => {
            if (shadowed) {
                return;
            }
            const declared = (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)
                || ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isClassDeclaration(node))
                && node.name && ts.isIdentifier(node.name) && node.name.text === name;
            if (declared && depth > 0) {
                shadowed = true;
                return;
            }
            const nested = ts.isFunctionLike(node) || ts.isBlock(node) || ts.isClassLike(node);
            ts.forEachChild(node, (child) => visit(child, depth + (nested ? 1 : 0)));
        };
        this.file.statements.forEach((statement) => visit(statement, 0));
        return shadowed;
    }

    /** The step (or 'the scene' for the default export) whose statement holds `node`. */
    public ownerOf(node: ts.Node): string {
        let current: ts.Node = node;
        while (current.parent && current.parent !== this.file) {
            current = current.parent;
        }
        const step = this.steps.find((candidate) => candidate.statement === current);
        return step ? step.name : 'the scene';
    }

    /** The statement's full lines, with the comments directly above it. */
    public chunk(statement: ts.Statement): SourceSpan {
        let start = lineStart(this.source, statement.getStart(this.file));
        const comments = ts.getLeadingCommentRanges(this.source, statement.getFullStart()) ?? [];
        for (let index = comments.length - 1; index >= 0; index--) {
            const comment = comments[index];
            const between = this.source.slice(comment.end, start);
            if (/\n[ \t]*\n/.test(between)) {
                break;
            }
            start = lineStart(this.source, comment.pos);
        }
        const end = lineEnd(this.source, statement.getEnd());
        return { start, end };
    }

    /** The node whose span is exactly `span` (the outermost one). */
    public nodeAt(span: SourceSpan): ts.Node | null {
        let found: ts.Node | null = null;
        const visit = (node: ts.Node): void => {
            if (found) {
                return;
            }
            const start = node.getStart(this.file);
            if (start === span.start && node.getEnd() === span.end) {
                found = node;
                return;
            }
            if (start <= span.start && node.getEnd() >= span.end) {
                ts.forEachChild(node, visit);
            }
        };
        visit(this.file);
        return found;
    }

    public defaultExport(): ts.Statement | null {
        return this.file.statements.find((statement) => ts.isExportAssignment(statement)) ?? null;
    }
}

export function applyShapeEdit(context: ShapeEditContext, edit: ShapeEdit): ShapeEditResult {
    const program = new Program(context.source, context.fileName);
    let result: ShapeEditResult;
    try {
        result = runEdit(program, context, edit);
    } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
    if (!result.ok) {
        return result;
    }
    const code = 'code' in edit ? edit.code : edit.kind === 'wrap' ? `${edit.op}(` : '';
    const taken = program.steps.find((step) => step.initializer && calls(code, step.name) && SHAPE_IMPORT_NAMES.has(step.name));
    if (taken) {
        return { ok: false, reason: `The step '${taken.name}' has the name of the builder this needs; rename the step first.` };
    }
    return { ...result, source: syncShapeImports(result.source, context.fileName) };
}

/** Whether `code` calls `name(…)` or `name.method(…)`. */
function calls(code: string, name: string): boolean {
    return new RegExp(`(?<![\\w$.])${name}(\\.\\w+)?\\(`).test(code);
}

function runEdit(program: Program, context: ShapeEditContext, edit: ShapeEdit): ShapeEditResult {
    switch (edit.kind) {
        case 'insert':
            return insertStep(program, edit.after, edit.name, edit.code);
        case 'delete':
            return deleteStep(program, edit.name);
        case 'rename':
            return renameStep(program, context, edit.from, edit.to);
        case 'move':
            return moveStep(program, edit.name, edit.direction);
        case 'wrap':
            return wrapSteps(program, edit.names, edit.op, edit.name);
        case 'inline':
            return inlineStep(program, edit.name);
        case 'set-root':
            return setRoot(program, edit.name);
        case 'replace':
            return replaceValue(program, edit.span, edit.expected, edit.code, edit.shorthand);
        case 'remove-item':
            return removeItem(program, edit.span, edit.expected);
        case 'append-argument':
            return appendArgument(program, edit.call, edit.expected, edit.code);
        case 'add-option':
            return addOption(program, edit.object, edit.expected, edit.name, edit.code);
        case 'extract':
            return extractStep(program, edit.span, edit.expected, edit.name);
        case 'set-string':
            return setString(program, edit.span, edit.expected, edit.value);
        case 'connect':
            return connectStep(program, edit.name, edit.span, edit.expected, edit.mode, edit.shorthand);
    }
}

// ---------------------------------------------------------------------------
// Steps.

/** Why `name` cannot name a new step, or null. */
export function describeStepNameProblem(source: string, fileName: string, name: string, options: { uniform?: boolean } = {}): string | null {
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) || RESERVED_WORDS.has(name)) {
        return `'${name}' is not a valid name.`;
    }
    if (SHAPE_IMPORT_NAMES.has(name)) {
        return `'${name}' is a builder of implicit/shape; pick another name.`;
    }
    if (new Program(source, fileName).topLevelNames().has(name)) {
        return `'${name}' is already declared in ${fileName}.`;
    }
    return options.uniform ? describeUniformNameProblem(name) : null;
}

/** `base`, or `base2`, `base3`… whichever is free. */
export function suggestStepName(source: string, fileName: string, base: string): string {
    const taken = new Program(source, fileName).topLevelNames();
    const clean = base.replace(/[^A-Za-z0-9_$]/g, '') || 'step';
    if (!taken.has(clean) && !SHAPE_IMPORT_NAMES.has(clean) && !RESERVED_WORDS.has(clean)) {
        return clean;
    }
    for (let suffix = 2; ; suffix++) {
        if (!taken.has(`${clean}${suffix}`)) {
            return `${clean}${suffix}`;
        }
    }
}

function insertStep(program: Program, after: string | null, name: string, code: string): ShapeEditResult {
    const isUniform = /^uniform\(/.test(code.trim());
    const problem = describeStepNameProblem(program.source, program.file.fileName, name, { uniform: isUniform });
    if (problem) {
        return { ok: false, reason: problem };
    }
    const statement = `const ${name} = ${code};\n`;
    const anchor = after ? program.step(after) : program.steps[program.steps.length - 1] ?? null;
    if (after && !anchor) {
        return { ok: false, reason: `There is no step '${after}'.` };
    }
    let source: string;
    if (anchor) {
        const position = program.chunk(anchor.statement).end;
        source = program.source.slice(0, position) + statement + program.source.slice(position);
    } else {
        const target = program.defaultExport();
        if (!target) {
            return { ok: false, reason: `${program.file.fileName} has no \`export default defineScene(...)\`.` };
        }
        const position = program.chunk(target).start;
        source = program.source.slice(0, position) + statement + '\n' + program.source.slice(position);
    }
    return { ok: true, source, summary: `Added ${name}`, select: [name] };
}

function deleteStep(program: Program, name: string): ShapeEditResult {
    const step = program.step(name);
    if (!step) {
        return { ok: false, reason: `There is no step '${name}'.` };
    }
    const users = usersOf(program, name, step.statement);
    if (users.length > 0) {
        return { ok: false, reason: `${name} is used by ${users.join(', ')}; change those first.` };
    }
    return { ok: true, source: removeChunk(program.source, program.chunk(step.statement)), summary: `Deleted ${name}`, select: [] };
}

function renameStep(program: Program, context: ShapeEditContext, from: string, to: string): ShapeEditResult {
    const step = program.step(from);
    if (!step) {
        return { ok: false, reason: `There is no step '${from}'.` };
    }
    if (from === to) {
        return { ok: false, reason: 'The name is unchanged.' };
    }
    const isUniform = isUniformStep(step);
    const problem = describeStepNameProblem(program.source, program.file.fileName, to, { uniform: isUniform });
    if (problem) {
        return { ok: false, reason: problem };
    }
    if (program.isShadowed(from)) {
        return { ok: false, reason: `'${from}' is also declared inside a function; rename it in the code editor.` };
    }
    if (isUniform && new RegExp(`\\b${from}\\b`).test(stripGlslComments(context.glsl))) {
        return { ok: false, reason: `scene.glsl reads the uniform '${from}'; rename it there too, in the code editor.` };
    }

    const edits: Array<{ span: SourceSpan; text: string }> = [];
    const declaration = ts.isVariableStatement(step.statement)
        ? step.statement.declarationList.declarations[0].name
        : (step.statement as ts.FunctionDeclaration).name!;
    edits.push({ span: spanOf(declaration, program.file), text: to });
    for (const reference of program.references(from)) {
        edits.push(referenceEdit(reference, program.file, to));
    }
    // A uniform's key also names it in preprocess(): `uniforms: { from: ... }`.
    if (isUniform) {
        const visit = (node: ts.Node): void => {
            if (ts.isPropertyAssignment(node) && propertyName(node) === 'uniforms' && ts.isObjectLiteralExpression(node.initializer)) {
                for (const property of node.initializer.properties) {
                    if (ts.isPropertyAssignment(property) && propertyName(property) === from) {
                        edits.push({ span: spanOf(property.name, program.file), text: to });
                    }
                }
            }
            ts.forEachChild(node, visit);
        };
        visit(program.file);
    }
    return { ok: true, source: applyEdits(program.source, edits), summary: `Renamed ${from} to ${to}`, select: [to] };
}

function moveStep(program: Program, name: string, direction: -1 | 1): ShapeEditResult {
    const index = program.steps.findIndex((step) => step.name === name);
    if (index < 0) {
        return { ok: false, reason: `There is no step '${name}'.` };
    }
    const neighbour = program.steps[index + direction];
    if (!neighbour) {
        return { ok: false, reason: `${name} is already ${direction < 0 ? 'first' : 'last'}.` };
    }
    const [upper, lower] = direction < 0 ? [neighbour, program.steps[index]] : [program.steps[index], neighbour];
    if (readsStep(program, lower.statement, upper.name) && !isFunctionStep(upper)) {
        return { ok: false, reason: `${lower.name} reads ${upper.name}, so it has to stay below it.` };
    }
    const upperChunk = program.chunk(upper.statement);
    const lowerChunk = program.chunk(lower.statement);
    const source = program.source;
    const swapped = source.slice(0, upperChunk.start)
        + source.slice(lowerChunk.start, lowerChunk.end)
        + source.slice(upperChunk.end, lowerChunk.start)
        + source.slice(upperChunk.start, upperChunk.end)
        + source.slice(lowerChunk.end);
    return { ok: true, source: swapped, summary: `Moved ${name} ${direction < 0 ? 'up' : 'down'}`, select: [name] };
}

function wrapSteps(program: Program, names: string[], op: string, name: string): ShapeEditResult {
    const wrap = SHAPE_WRAPS.find((candidate) => candidate.name === op);
    if (!wrap) {
        return { ok: false, reason: `Cannot wrap in '${op}'.` };
    }
    const steps = names.map((stepName) => program.step(stepName));
    if (steps.some((step) => !step)) {
        return { ok: false, reason: 'A selected step no longer exists.' };
    }
    if (names.length < wrap.min || names.length > wrap.max) {
        return { ok: false, reason: wrap.min === wrap.max ? `${op} wraps one step.` : `${op} needs at least ${wrap.min} steps selected.` };
    }
    const problem = describeStepNameProblem(program.source, program.file.fileName, name);
    if (problem) {
        return { ok: false, reason: problem };
    }
    // The arguments in selection order (subtract's first is the base); the
    // new step goes after the last of them in the file.
    const ordered = (steps as Step[]).slice().sort((a, b) => a.statement.getStart() - b.statement.getStart());
    const last = ordered[ordered.length - 1];
    const position = program.chunk(last.statement).end;
    const inserted = `const ${name} = ${wrap.code(names)};\n`;

    // The wrapper takes the place of what it wraps: the later readers of a
    // single step read the wrapper where it gives the same kind; a union or subtract takes over as the scene's shape.
    const edits: Array<{ span: SourceSpan; text: string }> = [];
    if (ordered.length === 1 && findBuilder(wrap.name)?.kind === wrap.kind) {
        for (const reference of program.references(ordered[0].name)) {
            if (reference.getStart(program.file) >= position) {
                edits.push(referenceEdit(reference, program.file, name));
            }
        }
    } else if (wrap.kind === 'shape') {
        const root = rootReference(program);
        if (root && ts.isIdentifier(root) && names.includes(root.text)) {
            edits.push(referenceEdit(root, program.file, name));
        }
    }
    edits.push({ span: { start: position, end: position }, text: inserted });
    return { ok: true, source: applyEdits(program.source, edits), summary: `Wrapped ${names.join(', ')} in ${op} as ${name}`, select: [name] };
}

function inlineStep(program: Program, name: string): ShapeEditResult {
    const step = program.step(name);
    if (!step || !step.initializer) {
        return { ok: false, reason: `${name} is not a const with a value.` };
    }
    if (isUniformStep(step)) {
        return { ok: false, reason: 'A uniform has to stay a step: its const names it.' };
    }
    const references = program.references(name);
    if (references.length !== 1) {
        return { ok: false, reason: references.length === 0 ? `${name} is not used anywhere.` : `${name} is used ${references.length} times; inline works on a step used once.` };
    }
    if (program.isShadowed(name)) {
        return { ok: false, reason: `'${name}' is also declared inside a function.` };
    }
    const initializer = step.initializer;
    const code = program.source.slice(initializer.getStart(program.file), initializer.getEnd());
    const simple = ts.isCallExpression(initializer) || ts.isIdentifier(initializer) || ts.isNumericLiteral(initializer)
        || ts.isArrayLiteralExpression(initializer) || ts.isPropertyAccessExpression(initializer) || ts.isParenthesizedExpression(initializer);
    const reference = references[0];
    const replaced = replaceSpan(program.source, ...referenceReplacement(reference, program.file, simple ? code : `(${code})`));
    // The step comes before its reader, so its chunk's offsets still hold.
    return { ok: true, source: removeChunk(replaced, program.chunk(step.statement)), summary: `Inlined ${name} into ${program.ownerOf(reference)}`, select: [program.ownerOf(reference)].filter((owner) => owner !== 'the scene') };
}

function setRoot(program: Program, name: string): ShapeEditResult {
    if (!program.step(name)) {
        return { ok: false, reason: `There is no step '${name}'.` };
    }
    const manifest = findDefineSceneObject(program.file);
    if (!manifest.ok) {
        return { ok: false, reason: manifest.reason };
    }
    const property = manifest.node.properties.find((candidate) => propertyName(candidate) === 'shape');
    if (!property) {
        return { ok: false, reason: 'defineScene({...}) has no `shape:` to point at the step.' };
    }
    const span = spanOf(property, program.file);
    return { ok: true, source: replaceSpan(program.source, span, `shape: ${name}`), summary: `${name} is the scene's shape`, select: [name] };
}

// ---------------------------------------------------------------------------
// Values and arguments.

function replaceValue(program: Program, span: SourceSpan, expected: string, code: string, shorthand?: string): ShapeEditResult {
    const stale = checkSpan(program, span, expected);
    if (stale) {
        return stale;
    }
    // `pitch: 0.2` set to the step `pitch` reads `pitch`, as it would be written.
    const node = program.nodeAt(span);
    const property = node?.parent;
    if (!shorthand && property && ts.isPropertyAssignment(property) && property.initializer === node && propertyName(property) === code) {
        return { ok: true, source: replaceSpan(program.source, spanOf(property, program.file), code), summary: `Set ${code}`, select: null };
    }
    if (shorthand === code) {
        return { ok: false, reason: `${code} already reads ${code}.` };
    }
    const text = shorthand ? `${shorthand}: ${code}` : code;
    return { ok: true, source: replaceSpan(program.source, span, text), summary: `Set ${expected} to ${code}`, select: null };
}

function removeItem(program: Program, span: SourceSpan, expected: string): ShapeEditResult {
    const stale = checkSpan(program, span, expected);
    if (stale) {
        return stale;
    }
    let node = program.nodeAt(span);
    if (node && (ts.isPropertyAssignment(node.parent) || ts.isShorthandPropertyAssignment(node.parent))) {
        node = node.parent;
    }
    const list = node ? listOf(node) : null;
    if (!node || !list) {
        return { ok: false, reason: `${expected} is not an argument, element or option that can be removed.` };
    }
    const index = list.indexOf(node);
    if (list.length === 1) {
        // The only item: the list prints empty, `f()`, `[]` or `{}`.
        const owner = node.parent;
        const span = ts.isObjectLiteralExpression(owner) || ts.isArrayLiteralExpression(owner)
            ? spanOf(owner, program.file)
            : spanOf(node, program.file);
        const text = ts.isObjectLiteralExpression(owner) ? '{}' : ts.isArrayLiteralExpression(owner) ? '[]' : '';
        return { ok: true, source: replaceSpan(program.source, span, text), summary: `Removed ${expected}`, select: null };
    }
    const removal = index < list.length - 1
        ? { start: node.getStart(program.file), end: list[index + 1].getStart(program.file) }
        : { start: list[index - 1].getEnd(), end: node.getEnd() };
    return { ok: true, source: replaceSpan(program.source, removal, ''), summary: `Removed ${expected}`, select: null };
}

function appendArgument(program: Program, callSpan: SourceSpan, expected: string, code: string): ShapeEditResult {
    const stale = checkSpan(program, callSpan, expected);
    if (stale) {
        return stale;
    }
    const call = program.nodeAt(callSpan);
    if (!call || !ts.isCallExpression(call)) {
        return { ok: false, reason: 'That is not a call.' };
    }
    const args = call.arguments;
    const last = args[args.length - 1];
    if (!last) {
        const open = program.source.indexOf('(', call.expression.getEnd());
        return { ok: true, source: replaceSpan(program.source, { start: open + 1, end: open + 1 }, code), summary: `Added ${code}`, select: null };
    }
    const separator = listSeparator(program, args);
    return { ok: true, source: replaceSpan(program.source, { start: last.getEnd(), end: last.getEnd() }, `${separator}${code}`), summary: `Added ${code}`, select: null };
}

function addOption(program: Program, objectSpan: SourceSpan, expected: string, name: string, code: string): ShapeEditResult {
    const stale = checkSpan(program, objectSpan, expected);
    if (stale) {
        return stale;
    }
    const object = program.nodeAt(objectSpan);
    if (!object || !ts.isObjectLiteralExpression(object)) {
        return { ok: false, reason: 'That is not an options object.' };
    }
    if (object.properties.some((property) => propertyName(property) === name)) {
        return { ok: false, reason: `${name} is already set.` };
    }
    const properties = object.properties;
    const last = properties[properties.length - 1];
    // A step of the option's own name is written shorthand.
    const property = code === name ? name : `${name}: ${code}`;
    if (!last) {
        return { ok: true, source: replaceSpan(program.source, objectSpan, `{ ${property} }`), summary: `Added ${name}`, select: null };
    }
    const separator = listSeparator(program, properties);
    return { ok: true, source: replaceSpan(program.source, { start: last.getEnd(), end: last.getEnd() }, `${separator}${property}`), summary: `Added ${name}`, select: null };
}

function extractStep(program: Program, span: SourceSpan, expected: string, name: string): ShapeEditResult {
    const stale = checkSpan(program, span, expected);
    if (stale) {
        return stale;
    }
    const problem = describeStepNameProblem(program.source, program.file.fileName, name);
    if (problem) {
        return { ok: false, reason: problem };
    }
    const node = program.nodeAt(span);
    if (!node) {
        return { ok: false, reason: 'Nothing to extract there.' };
    }
    let statement: ts.Node = node;
    while (statement.parent && statement.parent !== program.file) {
        statement = statement.parent;
    }
    const position = program.chunk(statement as ts.Statement).start;
    const shorthand = ts.isShorthandPropertyAssignment(node.parent) ? `${node.parent.name.text}: ` : '';
    const edits = [
        { span, text: `${shorthand}${name}` },
        { span: { start: position, end: position }, text: `const ${name} = ${expected};\n` },
    ];
    return { ok: true, source: applyEdits(program.source, edits), summary: `Extracted ${name}`, select: [name] };
}

function setString(program: Program, span: SourceSpan, expected: string, value: string): ShapeEditResult {
    const stale = checkSpan(program, span, expected);
    if (stale) {
        return stale;
    }
    // Keep the file's quote unless the value contains it and not the other.
    const own = expected.startsWith('"') ? '"' : "'";
    const other = own === '"' ? "'" : '"';
    const quote = value.includes(own) && !value.includes(other) ? other : own;
    const escaped = value.replace(/\\/g, '\\\\').replace(new RegExp(quote, 'g'), `\\${quote}`).replace(/\n/g, '\\n');
    return { ok: true, source: replaceSpan(program.source, span, `${quote}${escaped}${quote}`), summary: `Set ${value}`, select: null };
}

function connectStep(
    program: Program,
    name: string,
    span: SourceSpan,
    expected: string,
    mode: 'replace' | 'append',
    shorthand?: string,
): ShapeEditResult {
    const stale = checkSpan(program, span, expected);
    if (stale) {
        return stale;
    }
    if (!program.step(name)) {
        return { ok: false, reason: `There is no step '${name}'.` };
    }
    const node = program.nodeAt(span);
    if (!node) {
        return { ok: false, reason: 'Nothing to connect there.' };
    }
    const consumer = program.ownerOf(node);
    if (consumer === name) {
        return { ok: false, reason: `${name} cannot read itself.` };
    }
    const reads = stepReads(program);
    const cycle = readPath(reads, name, consumer);
    if (cycle) {
        return { ok: false, reason: `${consumer} cannot read ${name}: ${[...cycle, name].join(' reads ')}, a cycle.` };
    }

    const written = mode === 'replace'
        ? replaceValue(program, span, expected, name, shorthand)
        : appendArgument(program, span, expected, name);
    if (!written.ok) {
        return written;
    }
    const { source, moved } = hoistAbove(new Program(written.source, program.file.fileName), name, consumer);
    return {
        ok: true,
        source,
        summary: `${consumer} reads ${name}${moved.length > 0 ? `; moved ${moved.join(', ')} above ${consumer}` : ''}`,
        select: null,
    };
}

/**
 * Moves step `name`, and the steps below `consumer` that it reads, to just
 * above `consumer`, in their order: a const read before its declaration
 * throws at runtime.
 */
function hoistAbove(program: Program, name: string, consumer: string): { source: string; moved: string[] } {
    const index = (stepName: string): number => program.steps.findIndex((step) => step.name === stepName);
    const target = program.step(consumer);
    const source = program.step(name);
    if (!target || !source || isFunctionStep(source) || index(name) < index(consumer)) {
        return { source: program.source, moved: [] };
    }
    const reads = stepReads(program);
    const moving = new Set<string>();
    const stack = [name];
    while (stack.length > 0) {
        const next = stack.pop()!;
        const step = program.step(next);
        if (moving.has(next) || !step || isFunctionStep(step) || index(next) < index(consumer)) {
            continue;
        }
        moving.add(next);
        stack.push(...(reads.get(next) ?? []));
    }
    const steps = program.steps.filter((step) => moving.has(step.name));
    const chunks = steps.map((step) => program.chunk(step.statement));
    const text = chunks.map((chunk) => program.source.slice(chunk.start, chunk.end)).join('');
    // Every moved chunk lies below the consumer's, so removing them bottom-up keeps its offset.
    let next = program.source;
    for (const chunk of chunks.slice().reverse()) {
        next = removeChunk(next, chunk);
    }
    const position = program.chunk(target.statement).start;
    next = next.slice(0, position) + text + next.slice(position);
    return { source: next, moved: steps.map((step) => step.name) };
}

/** For each step, the steps it reads. */
function stepReads(program: Program): Map<string, string[]> {
    const names = new Set(program.steps.map((step) => step.name));
    const reads = new Map<string, string[]>();
    for (const step of program.steps) {
        const found = new Set<string>();
        const visit = (node: ts.Node): void => {
            if (ts.isIdentifier(node) && names.has(node.text) && node.text !== step.name && isReference(node)) {
                found.add(node.text);
            }
            ts.forEachChild(node, visit);
        };
        visit(step.statement);
        reads.set(step.name, [...found]);
    }
    return reads;
}

/** A chain `from`, …, `to` of steps each reading the next, or null. */
function readPath(reads: Map<string, string[]>, from: string, to: string): string[] | null {
    const seen = new Set<string>();
    const walk = (name: string): string[] | null => {
        if (name === to) {
            return [name];
        }
        if (seen.has(name)) {
            return null;
        }
        seen.add(name);
        for (const next of reads.get(name) ?? []) {
            const path = walk(next);
            if (path) {
                return [name, ...path];
            }
        }
        return null;
    };
    return walk(from);
}

// ---------------------------------------------------------------------------
// Imports.

/**
 * Makes the `implicit/shape` import name exactly the builders the file
 * uses: adds what an edit started calling, drops what it stopped calling.
 * Names are inserted and removed one at a time in place (a sorted list
 * stays sorted), so the author's line breaks survive.
 */
export function syncShapeImports(source: string, fileName: string): string {
    let next = source;
    // One change per pass, re-parsed each time; a file has a few dozen names at most.
    for (let pass = 0; pass < 200; pass++) {
        const changed = syncOneImport(next, fileName);
        if (changed === null) {
            return next;
        }
        next = changed;
    }
    return next;
}

function syncOneImport(source: string, fileName: string): string | null {
    const program = new Program(source, fileName);
    const declaration = program.file.statements.find((statement): statement is ts.ImportDeclaration => (
        ts.isImportDeclaration(statement)
        && ts.isStringLiteral(statement.moduleSpecifier)
        && statement.moduleSpecifier.text === SHAPE_MODULE
        && !statement.importClause?.isTypeOnly
        && Boolean(statement.importClause?.namedBindings && ts.isNamedImports(statement.importClause.namedBindings))
    ));

    const used = new Set<string>();
    const visit = (node: ts.Node): void => {
        if (ts.isImportDeclaration(node)) {
            return;
        }
        if (ts.isIdentifier(node) && isReference(node)) {
            used.add(node.text);
        }
        ts.forEachChild(node, visit);
    };
    visit(program.file);

    const elements = declaration ? (declaration.importClause!.namedBindings as ts.NamedImports).elements : null;
    const imported = new Set(elements?.map((element) => element.name.text) ?? []);
    const declaredElsewhere = new Set([...program.topLevelNames()].filter((name) => !imported.has(name)));

    const unused = elements?.find((element) => !used.has(element.name.text));
    if (declaration && elements && unused) {
        if (elements.length === 1) {
            const span = spanOf(declaration, program.file);
            return removeChunk(source, { start: lineStart(source, span.start), end: lineEnd(source, span.end) });
        }
        return replaceSpan(source, importRemovalSpan(source, program.file, elements, elements.indexOf(unused)), '');
    }

    const missing = [...used]
        .filter((name) => SHAPE_IMPORT_NAMES.has(name) && !imported.has(name) && !declaredElsewhere.has(name) && !program.isShadowed(name))
        .sort()[0];
    if (!missing) {
        return null;
    }
    if (!declaration || !elements) {
        const imports = program.file.statements.filter(ts.isImportDeclaration);
        const position = imports.length > 0 ? lineEnd(source, imports[imports.length - 1].getEnd()) : 0;
        return replaceSpan(source, { start: position, end: position }, `import { ${missing} } from '${SHAPE_MODULE}';\n`);
    }
    const texts = elements.map((element) => element.name.text);
    const sorted = texts.every((text, index) => index === 0 || texts[index - 1].localeCompare(text) <= 0);
    const before = sorted ? elements.find((element) => element.name.text.localeCompare(missing) > 0) : undefined;
    if (before) {
        const position = before.getStart(program.file);
        return replaceSpan(source, { start: position, end: position }, `${missing}, `);
    }
    const last = elements[elements.length - 1];
    return replaceSpan(source, { start: last.getEnd(), end: last.getEnd() }, `, ${missing}`);
}

/** An import name with one separator: the one before it when it ends its line, else the one after. */
function importRemovalSpan(source: string, file: ts.SourceFile, elements: readonly ts.ImportSpecifier[], index: number): SourceSpan {
    const element = elements[index];
    const previous = elements[index - 1];
    const next = elements[index + 1];
    const endsLine = !next || source.slice(element.getEnd(), next.getStart(file)).includes('\n');
    const startsLine = !previous || source.slice(previous.getEnd(), element.getStart(file)).includes('\n');
    if (previous && (endsLine && !startsLine || !next)) {
        return { start: previous.getEnd(), end: element.getEnd() };
    }
    return { start: element.getStart(file), end: next.getStart(file) };
}

// ---------------------------------------------------------------------------
// Helpers.

function isReference(node: ts.Identifier): boolean {
    const parent = node.parent;
    if (!parent) {
        return false;
    }
    if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
        return false;
    }
    if ((ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent)
        || ts.isPropertySignature(parent) || ts.isGetAccessor(parent) || ts.isSetAccessor(parent)) && parent.name === node) {
        return false;
    }
    if ((ts.isVariableDeclaration(parent) || ts.isFunctionDeclaration(parent) || ts.isParameter(parent)
        || ts.isBindingElement(parent) || ts.isClassDeclaration(parent) || ts.isFunctionExpression(parent)) && parent.name === node) {
        return false;
    }
    if (ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent)) {
        return false;
    }
    if (ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) {
        return false;
    }
    return true;
}

function isUniformStep(step: Step): boolean {
    const initializer = step.initializer;
    return Boolean(initializer && ts.isCallExpression(initializer) && ts.isIdentifier(initializer.expression) && initializer.expression.text === 'uniform');
}

function isFunctionStep(step: Step): boolean {
    return ts.isFunctionDeclaration(step.statement);
}

function readsStep(program: Program, statement: ts.Statement, name: string): boolean {
    return program.references(name).some((reference) => {
        const start = reference.getStart(program.file);
        return start >= statement.getStart(program.file) && start < statement.getEnd();
    });
}

/** The steps (or 'the scene') that read `name`, outside its own statement. */
function usersOf(program: Program, name: string, own: ts.Statement): string[] {
    const users = program.references(name)
        .filter((reference) => {
            const start = reference.getStart(program.file);
            return start < own.getStart(program.file) || start >= own.getEnd();
        })
        .map((reference) => program.ownerOf(reference));
    return [...new Set(users)];
}

/** The defineScene `shape:` value. */
function rootReference(program: Program): ts.Expression | null {
    const manifest = findDefineSceneObject(program.file);
    if (!manifest.ok) {
        return null;
    }
    for (const property of manifest.node.properties) {
        if (ts.isPropertyAssignment(property) && propertyName(property) === 'shape') {
            return property.initializer;
        }
        if (ts.isShorthandPropertyAssignment(property) && property.name.text === 'shape') {
            return property.name;
        }
    }
    return null;
}

/** The text that makes a reference read `text` (a shorthand `{ a }` becomes `{ a: text }`). */
function referenceEdit(reference: ts.Identifier, file: ts.SourceFile, text: string): { span: SourceSpan; text: string } {
    const [span, replacement] = referenceReplacement(reference, file, text);
    return { span, text: replacement };
}

function referenceReplacement(reference: ts.Identifier, file: ts.SourceFile, text: string): [SourceSpan, string] {
    const shorthand = ts.isShorthandPropertyAssignment(reference.parent) && reference.parent.name === reference;
    return [spanOf(reference, file), shorthand ? `${reference.text}: ${text}` : text];
}

function listOf(node: ts.Node): readonly ts.Node[] | null {
    const parent = node.parent;
    if (ts.isCallExpression(parent) && parent.arguments.includes(node as ts.Expression)) {
        return parent.arguments;
    }
    if (ts.isArrayLiteralExpression(parent)) {
        return parent.elements;
    }
    if (ts.isObjectLiteralExpression(parent)) {
        return parent.properties;
    }
    return null;
}

/** ', ' or, for a list written one item per line, a comma, a newline and the item indent. */
function listSeparator(program: Program, items: readonly ts.Node[]): string {
    const last = items[items.length - 1];
    if (items.length >= 2) {
        const between = program.source.slice(items[items.length - 2].getEnd(), last.getStart(program.file));
        const newline = between.lastIndexOf('\n');
        if (newline >= 0) {
            return `,${between.slice(newline)}`;
        }
    }
    return ', ';
}

function checkSpan(program: Program, span: SourceSpan, expected: string): ShapeEditResult | null {
    return program.source.slice(span.start, span.end) === expected
        ? null
        : { ok: false, reason: `${program.file.fileName} changed since this was read; try again.` };
}

function propertyName(property: ts.ObjectLiteralElementLike): string | null {
    const name = property.name;
    return name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : null;
}

function applyEdits(source: string, edits: Array<{ span: SourceSpan; text: string }>): string {
    return edits
        .slice()
        .sort((a, b) => b.span.start - a.span.start)
        .reduce((text, edit) => replaceSpan(text, edit.span, edit.text), source);
}

/** Removes whole lines, then the blank line below if one is left above too. */
function removeChunk(source: string, chunk: SourceSpan): string {
    let next = source.slice(0, chunk.start) + source.slice(chunk.end);
    const position = chunk.start;
    const blankAbove = position === 0 || (next[position - 1] === '\n' && (position === 1 || next[position - 2] === '\n'));
    while (blankAbove && next[position] === '\n') {
        next = next.slice(0, position) + next.slice(position + 1);
    }
    return next;
}

function lineStart(source: string, position: number): number {
    return source.lastIndexOf('\n', position - 1) + 1;
}

function lineEnd(source: string, position: number): number {
    const newline = source.indexOf('\n', position);
    return newline < 0 ? source.length : newline + 1;
}

function spanOf(node: ts.Node, file: ts.SourceFile): SourceSpan {
    return { start: node.getStart(file), end: node.getEnd() };
}

function stripGlslComments(glsl: string): string {
    return glsl.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

const RESERVED_WORDS = new Set([
    'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do', 'else', 'enum', 'export',
    'extends', 'false', 'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof', 'new', 'null', 'return', 'super',
    'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'let', 'static', 'yield', 'await',
    'implements', 'interface', 'package', 'private', 'protected', 'public', 'undefined', 'NaN', 'Infinity', 'Math',
]);
