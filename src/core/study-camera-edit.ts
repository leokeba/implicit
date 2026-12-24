/**
 * Writes a camera into a study's `camera({...})` call: the picture's
 * *Save to study*. Like every edit from the UI it replaces literals in place
 * and touches nothing else; a value the study computes (from its params, or
 * a const) is never overwritten, so a move that would need it is refused.
 * Pure: sources in, one changed source (or a readable reason) out.
 */

import ts from 'typescript';

import { isScriptFileName } from './script-host';
import { formatNumberLiteral, isNumberLiteral, readObjectProperty, replaceSpan, type SourceSpan } from './source-edit';

type Triple = readonly [number, number, number];

/** A camera as a study writes it. */
export interface StudyCameraView {
    position: Triple;
    target: Triple;
    /** The picture's up, orthogonal to the view. */
    up: Triple;
    fovDeg: number;
}

export type StudyCameraEdit =
    | { ok: true; fileName: string; source: string }
    /** `code` is the camera to paste by hand. */
    | { ok: false; reason: string; code: string };

const AXES = [0, 1, 2] as const;
const AXIS_NAMES = ['x', 'y', 'z'];
const FOV_STEP = 0.1;
const UP_STEP = 0.0001;
const DEFAULT_UP: Triple = [0, 1, 0];

interface CameraCall {
    fileName: string;
    source: string;
    file: ts.SourceFile;
    options: ts.ObjectLiteralExpression;
}

/** `from` is the camera as the study's sources place it, `to` the one to save. */
export function saveStudyCamera(files: Record<string, string>, from: StudyCameraView, to: StudyCameraView): StudyCameraEdit {
    // A thousandth of the distance to the target moves the picture by about a pixel.
    const distance = Math.hypot(...AXES.map((axis) => to.target[axis] - to.position[axis]));
    const step = Math.min(1, 10 ** Math.floor(Math.log10(Math.max(1e-3, distance) / 1000)));
    const wantedUp = isLevel(to) ? DEFAULT_UP : to.up;
    const code = cameraCode(to, step, wantedUp);
    const refuse = (reason: string): StudyCameraEdit => ({ ok: false, reason, code });

    const calls = Object.entries(files)
        .filter(([fileName]) => isScriptFileName(fileName))
        .flatMap(([fileName, source]) => findCameraCalls(fileName, source));
    if (calls.length === 0) {
        return refuse('The study has no camera({...}) of its own to save into. Add this one to its sensors.');
    }
    const matching = calls.filter((call) => agrees(call, 'position', from.position)
        && agrees(call, 'target', from.target)
        && agreesNumber(readObjectProperty(call.options, 'fovDeg'), from.fovDeg));
    if (matching.length !== 1) {
        return refuse(matching.length === 0
            ? 'None of the study\'s camera({...}) calls reads like the camera it places; change it by hand.'
            : 'Several of the study\'s camera({...}) calls could be this camera; change the right one by hand.');
    }

    const [call] = matching;
    const edits: Array<{ span: SourceSpan; text: string }> = [];
    const setTriple = (name: string, current: Triple | null, wanted: Triple, tripleStep: number): string | null => {
        const changed = AXES.filter((axis) => current === null || Math.abs(wanted[axis] - current[axis]) >= tripleStep / 2);
        if (changed.length === 0) {
            return null;
        }
        const value = readObjectProperty(call.options, name);
        if (!value || !ts.isArrayLiteralExpression(value)) {
            return `The camera's ${name} is computed in ${call.fileName}${value ? ` (${value.getText(call.file)})` : ''}; change it by hand.`;
        }
        for (const axis of changed) {
            const element = value.elements[axis];
            if (!element || !isNumberLiteral(element)) {
                return `The ${AXIS_NAMES[axis]} of the camera's ${name} is computed in ${call.fileName}${element ? ` (${element.getText(call.file)})` : ''}; change it by hand.`;
            }
            edits.push({ span: spanOf(element, call.file), text: formatNumberLiteral(wanted[axis], '0', tripleStep) });
        }
        return null;
    };

    const problem = setTriple('position', from.position, to.position, step) ?? setTriple('target', from.target, to.target, step);
    if (problem) {
        return refuse(problem);
    }

    // Properties the call leaves at their default go after its last one.
    const added: string[] = [];
    const fov = readObjectProperty(call.options, 'fovDeg');
    if (Math.abs(to.fovDeg - from.fovDeg) >= FOV_STEP / 2) {
        const text = formatNumberLiteral(to.fovDeg, '0', FOV_STEP);
        if (!hasProperty(call.options, 'fovDeg')) {
            added.push(`fovDeg: ${text}`);
        } else if (fov && isNumberLiteral(fov)) {
            edits.push({ span: spanOf(fov, call.file), text });
        } else {
            return refuse(`The camera's fovDeg is computed in ${call.fileName}${fov ? ` (${fov.getText(call.file)})` : ''}; change it by hand.`);
        }
    }
    if (hasProperty(call.options, 'up')) {
        // Moving the camera levels it, which an `up` written for the old view may not.
        const turned = AXES.some((axis) => Math.abs(to.up[axis] - from.up[axis]) > UP_STEP);
        const upProblem = turned ? setTriple('up', null, wantedUp, UP_STEP) : null;
        if (upProblem) {
            return refuse(upProblem);
        }
    } else if (wantedUp !== DEFAULT_UP) {
        added.push(`up: ${formatTriple(wantedUp, UP_STEP)}`);
    }
    if (added.length > 0) {
        const last = call.options.properties[call.options.properties.length - 1];
        const end = last.getEnd();
        edits.push({ span: { start: end, end }, text: `, ${added.join(', ')}` });
    }

    const source = edits
        .sort((left, right) => right.span.start - left.span.start)
        .reduce((text, edit) => replaceSpan(text, edit.span, edit.text), call.source);
    return { ok: true, fileName: call.fileName, source };
}

function findCameraCalls(fileName: string, source: string): CameraCall[] {
    const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2020, true, ts.ScriptKind.TS);
    const calls: CameraCall[] = [];
    const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'camera'
            && node.arguments.length === 1 && ts.isObjectLiteralExpression(node.arguments[0])) {
            calls.push({ fileName, source, file, options: node.arguments[0] });
        }
        ts.forEachChild(node, visit);
    };
    visit(file);
    return calls;
}

/** Whether the numbers written for a vector are the ones it has; computed parts could be anything. */
function agrees(call: CameraCall, name: string, actual: Triple): boolean {
    const value = readObjectProperty(call.options, name);
    return !value || !ts.isArrayLiteralExpression(value)
        || AXES.every((axis) => agreesNumber(value.elements[axis] ?? null, actual[axis]));
}

function agreesNumber(expression: ts.Expression | null, actual: number): boolean {
    return !expression || !isNumberLiteral(expression)
        || Math.abs(Number(expression.getText().replace(/[_\s]/g, '')) - actual) <= 1e-6 * Math.max(1, Math.abs(actual));
}

/** Also true of a shorthand property, which readObjectProperty() does not read. */
function hasProperty(object: ts.ObjectLiteralExpression, name: string): boolean {
    return object.properties.some((property) => property.name !== undefined && ts.isIdentifier(property.name) && property.name.text === name);
}

function spanOf(node: ts.Node, file: ts.SourceFile): SourceSpan {
    return { start: node.getStart(file), end: node.getEnd() };
}

/** Whether a camera() without `up` gives this picture: +Y, the view and the picture's up in one plane, the right way round. */
function isLevel(view: StudyCameraView): boolean {
    const forward = AXES.map((axis) => view.target[axis] - view.position[axis]);
    // +Y's component across the view, which is the picture's up of a level camera.
    const along = forward[1] / (forward[0] ** 2 + forward[1] ** 2 + forward[2] ** 2);
    const level = AXES.map((axis) => DEFAULT_UP[axis] - forward[axis] * along);
    const length = Math.hypot(...level);
    return length > 1e-6 && AXES.reduce<number>((sum, axis) => sum + level[axis] * view.up[axis], 0) / length > 1 - 1e-6;
}

function formatTriple(values: Triple, step: number): string {
    return `[${values.map((value) => formatNumberLiteral(value, '0', step)).join(', ')}]`;
}

function cameraCode(view: StudyCameraView, step: number, up: Triple): string {
    return `camera({ position: ${formatTriple(view.position, step)}, target: ${formatTriple(view.target, step)}, ${up === DEFAULT_UP ? '' : `up: ${formatTriple(up, UP_STEP)}, `}fovDeg: ${formatNumberLiteral(view.fovDeg, '0', FOV_STEP)} })`;
}
