/**
 * Viewport handles and profile curves of a shape program
 * (SHAPE-AUTHORING-PLAN.md Phase S5).
 *
 * A handle is one quantity of a selected step that has a place in space: a
 * `translate` offset component (an axis arrow), a primitive's radius or
 * half-height (a dot on its rim or cap). Each is driven by the number that
 * moves it: the literal or uniform it traces back to through `add`, `sub`,
 * `mul`, `div` and `neg`, with the coefficient that maps the driver onto the
 * quantity. A quantity that depends on the point (a field of height) has no
 * handle. Handles sit where the step is in the scene: the frame of the first
 * path from the scene's shape down (its `translate`s, `rotate`s and
 * `scale`s) is applied. The mirrors and repeats keep the frame, so their
 * handles sit on the copy the code describes: the positive side, the
 * sector around +x, the middle of a row or grid. A `rotate` step gets a
 * ring per angle it sets.
 *
 * A curve step (`curve.y`) is described for the curve editor: its points,
 * the slots that feed them (for the live preview) and the array to rewrite.
 */

import ts from 'typescript';

import { isShapeNode, type ShapeNode } from '../../shape-runtime';
import type { CurveInterpolation, CurvePoint } from '../curves';
import type { ShapeProgramRecord } from '../scene-manifest';
import type { SourceSpan, StepArgumentSource } from './steps';

export type Vec3 = [number, number, number];

export type HandleDriver =
    /** A number literal: `slots` are the program slots it feeds. */
    | { kind: 'literal'; span: SourceSpan; text: string; value: number; slots: number[]; coefficient: number }
    /** A scene uniform (a `uniform()` step): moved like its slider, as a session value. */
    | { kind: 'uniform'; key: string; value: number; coefficient: number };

export interface ShapeHandle {
    /** Stable across rebuilds: `${step}:${path}`. */
    id: string;
    step: string;
    kind: 'axis' | 'radius' | 'height' | 'angle';
    /** 'head · offset.y', for labels and status messages. */
    label: string;
    /** Where the handle's guide starts: the shape's centre (or a translate's origin). */
    origin: Vec3;
    /** Where the handle is. */
    position: Vec3;
    /**
     * Direction in which the quantity grows, as long as one unit of it is
     * in the scene (longer than 1 inside a `scale`). For an angle: the
     * ring's unit normal; the angle grows anticlockwise seen from its tip.
     */
    axis: Vec3;
    /** The frame axis an arrow or ring belongs to, for its colour. */
    axisName: 'x' | 'y' | 'z' | null;
    /** The quantity (a radius, an offset component, an angle in degrees). */
    value: number;
    /** The quantity never goes below this (a radius stays positive). */
    min: number | null;
    driver: HandleDriver;
}

export interface ShapeCurveStep {
    name: string;
    points: CurvePoint[];
    interpolation: CurveInterpolation;
    /** The curve's half-height (t = 0 at -halfHeight, 1 at +halfHeight), when it is a constant. */
    halfHeight: number | null;
    /** The points array in the source; null when it is not written as literals. */
    array: { span: SourceSpan; text: string } | null;
    /** For each point, the slots of its t and its value. */
    slots: Array<[number | null, number | null]>;
}

/** Uniform values by key (the configuration's, overrides included). */
export type UniformValues = Record<string, number>;

const X: Vec3 = [1, 0, 0];
const Y: Vec3 = [0, 1, 0];
const Z: Vec3 = [0, 0, 1];
const ORIGIN: Vec3 = [0, 0, 0];
const AXIS_NAMES = ['x', 'y', 'z'];

/** Row-major 3×3. */
type Mat3 = [number, number, number, number, number, number, number, number, number];

/** A shape's frame in the scene: scene point = t + s · r · local point. */
interface Frame {
    t: Vec3;
    r: Mat3;
    s: number;
}

const IDENTITY: Frame = { t: [0, 0, 0], r: [1, 0, 0, 0, 1, 0, 0, 0, 1], s: 1 };

export function buildShapeHandles(record: ShapeProgramRecord, selected: string[], uniforms: UniformValues): ShapeHandle[] {
    const context = new HandleContext(record, uniforms);
    return selected.flatMap((name) => context.handlesOf(name));
}

export function describeCurveStep(record: ShapeProgramRecord, name: string, uniforms: UniformValues): ShapeCurveStep | null {
    const context = new HandleContext(record, uniforms);
    const node = context.stepValue(name);
    if (!node || node.op !== 'curve.y') {
        return null;
    }
    const options = node.args[0] as Record<string, unknown>;
    const points = options.points as Array<[number, number]>;
    const step = record.input.analysis?.steps[name];
    const literals = points.every((_, index) => (
        step?.args[`0.points.${index}.0`]?.kind === 'literal' && step?.args[`0.points.${index}.1`]?.kind === 'literal'
    ));
    const array = literals ? context.pointsArray(name) : null;
    return {
        name,
        points: points.map(([t, value]): CurvePoint => [t, value]),
        interpolation: (options.interpolation ?? 'smooth') as CurveInterpolation,
        halfHeight: context.constant(options.halfHeight),
        array,
        slots: points.map((_, index): [number | null, number | null] => [
            context.slotAt(name, `0.points.${index}.0`),
            context.slotAt(name, `0.points.${index}.1`),
        ]),
    };
}

class HandleContext {
    private readonly names = new Map<ShapeNode, string>();
    private readonly slotsByLiteral = new Map<number, number[]>();
    private readonly slotsByPath = new Map<string, number>();

    public constructor(private readonly record: ShapeProgramRecord, private readonly uniforms: UniformValues) {
        for (const [name, value] of record.input.steps) {
            if (isShapeNode(value) && !this.names.has(value)) {
                this.names.set(value, name);
            }
        }
        for (const slot of record.program.slots) {
            this.slotsByPath.set(`${slot.step}|${slot.path}`, slot.index);
            if (slot.source) {
                const list = this.slotsByLiteral.get(slot.source.span.start) ?? [];
                list.push(slot.index);
                this.slotsByLiteral.set(slot.source.span.start, list);
            }
        }
    }

    public stepValue(name: string): ShapeNode | null {
        const value = this.record.input.steps.find(([candidate]) => candidate === name)?.[1];
        return isShapeNode(value) ? value : null;
    }

    public slotAt(step: string, path: string): number | null {
        return this.slotsByPath.get(`${step}|${path}`) ?? null;
    }

    /** A curve step's `points` array, found in the source's AST. */
    public pointsArray(step: string): { span: SourceSpan; text: string } | null {
        const { source, fileName } = this.record;
        const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2020, true, ts.ScriptKind.TS);
        for (const statement of file.statements) {
            if (!ts.isVariableStatement(statement)) {
                continue;
            }
            for (const declaration of statement.declarationList.declarations) {
                if (!ts.isIdentifier(declaration.name) || declaration.name.text !== step || !declaration.initializer) {
                    continue;
                }
                const call = declaration.initializer;
                const options = ts.isCallExpression(call) ? call.arguments[0] : undefined;
                if (!options || !ts.isObjectLiteralExpression(options)) {
                    return null;
                }
                const property = options.properties.find((candidate) => (
                    ts.isPropertyAssignment(candidate) && ts.isIdentifier(candidate.name) && candidate.name.text === 'points'
                ));
                if (!property || !ts.isPropertyAssignment(property) || !ts.isArrayLiteralExpression(property.initializer)) {
                    return null;
                }
                const array = property.initializer;
                return { span: { start: array.getStart(file), end: array.getEnd() }, text: array.getText(file) };
            }
        }
        return null;
    }

    public handlesOf(name: string): ShapeHandle[] {
        const node = this.stepValue(name);
        if (!node || node.kind !== 'shape') {
            return [];
        }
        const frame = this.frameOf(node);
        if (!frame) {
            return [];
        }
        const handles: ShapeHandle[] = [];
        this.collect(node, name, '', frame, handles, true);
        return handles;
    }

    /** Where a shape's frame sits in the scene: the frames above it on the first path from the scene's shape. */
    private frameOf(target: ShapeNode): Frame | null {
        const seen = new Set<ShapeNode>();
        const visit = (node: ShapeNode, frame: Frame): Frame | null => {
            if (node === target) {
                return frame;
            }
            if (seen.has(node) || node.kind !== 'shape') {
                return null;
            }
            seen.add(node);
            const inner = this.childFrame(node, frame);
            if (inner === undefined) {
                return null;
            }
            for (const child of shapeChildren(node)) {
                const found = visit(child, inner ?? frame);
                if (found) {
                    return found;
                }
            }
            return null;
        };
        return visit(this.record.input.shape, IDENTITY);
    }

    /**
     * The frame a node's shape arguments live in: null when it is the
     * node's own, undefined when it cannot be placed (a frame operator
     * whose values depend on the point).
     */
    private childFrame(node: ShapeNode, frame: Frame): Frame | null | undefined {
        switch (node.op) {
            case 'translate': {
                const moved = this.vec3(node.args[1]);
                return moved ? { ...frame, t: apply(frame, moved) } : undefined;
            }
            case 'rotate': {
                const rotation = this.rotation(node.args[1] as Record<string, unknown>);
                return rotation ? { ...frame, r: multiply(frame.r, rotation) } : undefined;
            }
            case 'twist':
                // The frame turns with the height: nothing inside can be placed.
                return undefined;
            case 'scale': {
                // A frame carries one scale: no handles inside a per-axis one.
                const factor = Array.isArray(node.args[1]) ? null : this.constant(node.args[1]);
                return factor !== null && factor > 0 ? { ...frame, s: frame.s * factor } : undefined;
            }
            default:
                return null;
        }
    }

    /** Rz · Ry · Rx for a rotate's angles in degrees (missing ones are 0); null when one is not a constant. */
    private rotation(angles: Record<string, unknown>): Mat3 | null {
        let result = IDENTITY.r;
        for (const axis of ['z', 'y', 'x'] as const) {
            if (angles[axis] === undefined) {
                continue;
            }
            const degrees = this.constant(angles[axis]);
            if (degrees === null) {
                return null;
            }
            result = multiply(result, axisRotation(axis, degrees));
        }
        return result;
    }

    private collect(node: ShapeNode, step: string, path: string, frame: Frame, out: ShapeHandle[], root = false): void {
        // Another named step has its own handles, shown when it is selected.
        if (!root && this.names.has(node)) {
            return;
        }
        const args = node.args;
        const options = (index: number): Record<string, unknown> => (args[index] ?? {}) as Record<string, unknown>;
        const at = (suffix: string): string => joinPath(path, suffix);
        /** A handle for `value` at `origin` (in `frame`) along `axis` (a frame direction). */
        const push = (kind: ShapeHandle['kind'], argPath: string, label: string, value: unknown, origin: Vec3, axis: Vec3, min: number | null, axisName: ShapeHandle['axisName'] = null, inFrame: Frame = frame): void => {
            const quantity = this.constant(value);
            const driver = quantity === null ? null : this.driver(value, step, argPath);
            if (quantity === null || !driver) {
                return;
            }
            const worldOrigin = apply(inFrame, origin);
            const worldAxis = kind === 'angle' ? normalize(rotate(inFrame.r, axis)) : direction(inFrame, axis);
            out.push({
                id: `${step}:${argPath}`,
                step,
                kind,
                label: `${step} · ${label}`,
                origin: worldOrigin,
                position: kind === 'axis' || kind === 'angle' ? worldOrigin : add(worldOrigin, scale(worldAxis, quantity)),
                axis: worldAxis,
                axisName,
                value: quantity,
                min,
                driver,
            });
        };
        const children = (first = 0, inner: Frame = frame): void => {
            args.slice(first).forEach((child, index) => {
                if (isShapeNode(child) && child.kind === 'shape') {
                    this.collect(child, step, at(String(first + index)), inner, out);
                }
            });
        };

        switch (node.op) {
            case 'translate': {
                const inner = this.childFrame(node, frame);
                if (!inner) {
                    return;
                }
                const moved = this.vec3(args[1])!;
                const components = args[1] as unknown[];
                [X, Y, Z].forEach((axis, index) => push('axis', at(`1.${index}`), `offset.${AXIS_NAMES[index]}`, components[index], moved, axis, null, AXIS_NAMES[index] as 'x' | 'y' | 'z'));
                children(0, inner);
                return;
            }
            case 'rotate': {
                const angles = options(1);
                // Rotate applies x, then y, then z about the parent's axes: changing x turns about
                // the x axis as y and z carry it, changing y about the y axis as z carries it.
                let carried = IDENTITY.r;
                for (const axis of ['z', 'y', 'x'] as const) {
                    const local = axis === 'x' ? X : axis === 'y' ? Y : Z;
                    push('angle', at(`1.${axis}`), `${axis}°`, angles[axis], [0, 0, 0], rotate(carried, local), null, axis);
                    const degrees = angles[axis] === undefined ? 0 : this.constant(angles[axis]);
                    if (degrees === null) {
                        return;
                    }
                    carried = multiply(carried, axisRotation(axis, degrees));
                }
                const inner = this.childFrame(node, frame);
                if (inner) {
                    children(0, inner);
                }
                return;
            }
            case 'scale': {
                const inner = this.childFrame(node, frame);
                if (inner) {
                    children(0, inner);
                }
                return;
            }
            case 'octahedron':
                push('radius', at('0.radius'), 'radius', options(0).radius, ORIGIN, X, 0);
                return;
            case 'pyramid': {
                const halfHeight = this.constant(options(0).halfHeight);
                push('height', at('0.halfHeight'), 'halfHeight', options(0).halfHeight, ORIGIN, Y, 0);
                if (halfHeight !== null) {
                    push('radius', at('0.halfWidth'), 'halfWidth', options(0).halfWidth, scale(Y, -halfHeight), X, 0);
                }
                return;
            }
            case 'cylinder':
            case 'roundCylinder':
            case 'radial':
                push('radius', at('0.radius'), 'radius', options(0).radius, ORIGIN, X, 0);
                push('height', at('0.halfHeight'), 'halfHeight', options(0).halfHeight, ORIGIN, Y, 0);
                return;
            case 'sphere':
                push('radius', at('0.radius'), 'radius', options(0).radius, ORIGIN, X, 0);
                return;
            case 'capsule':
                push('radius', at('0.radius'), 'radius', options(0).radius, ORIGIN, X, 0);
                push('height', at('0.halfHeight'), 'halfHeight', options(0).halfHeight, ORIGIN, Y, 0);
                return;
            case 'arcTube':
            case 'torus': {
                const radius = this.constant(options(0).radius);
                push('radius', at('0.radius'), 'radius', options(0).radius, ORIGIN, X, 0);
                if (radius !== null) {
                    push('radius', at('0.thickness'), 'thickness', options(0).thickness, scale(X, radius), Y, 0);
                }
                return;
            }
            case 'segment':
            case 'roundCone':
            case 'bezierTube': {
                const points = ['from', 'control', 'to'].filter((name) => options(0)[name] !== undefined);
                for (const name of points) {
                    const point = this.vec3(options(0)[name]);
                    if (point) {
                        const components = options(0)[name] as unknown[];
                        [X, Y, Z].forEach((axis, index) => push('axis', at(`0.${name}.${index}`), `${name}.${AXIS_NAMES[index]}`, components[index], point, axis, null, AXIS_NAMES[index] as 'x' | 'y' | 'z'));
                    }
                }
                // A dot per width, square to the curve at its end.
                const ends = [options(0).from, options(0).to].map((point) => this.vec3(point));
                const next = [options(0)[points[1]], options(0)[points[points.length - 2]]].map((point) => this.vec3(point));
                const widths = node.op === 'roundCone' ? ['fromRadius', 'toRadius'] : [node.op === 'segment' ? 'radius' : 'thickness'];
                widths.forEach((width, index) => {
                    const end = ends[index];
                    const towards = next[index];
                    if (end && towards) {
                        push('radius', at(`0.${width}`), width, options(0)[width], end, squareTo(add(towards, scale(end, -1))), 0);
                    }
                });
                return;
            }
            case 'plane':
            case 'mirrorAcross': {
                const index = node.op === 'plane' ? 0 : 1;
                const normal = this.vec3(options(index).normal);
                if (normal && options(index).offset !== undefined) {
                    push('height', at(`${index}.offset`), 'plane offset', options(index).offset, ORIGIN, normalize(normal), null);
                }
                children(0);
                return;
            }
            case 'cone': {
                const halfHeight = this.constant(options(0).halfHeight);
                push('height', at('0.halfHeight'), 'halfHeight', options(0).halfHeight, ORIGIN, Y, 0);
                if (halfHeight !== null) {
                    push('radius', at('0.bottomRadius'), 'bottomRadius', options(0).bottomRadius, scale(Y, -halfHeight), X, 0);
                    push('radius', at('0.topRadius'), 'topRadius', options(0).topRadius, scale(Y, halfHeight), X, 0);
                }
                return;
            }
            case 'boxFrame':
            case 'box': {
                const halfSize = options(0).halfSize;
                if (Array.isArray(halfSize)) {
                    [X, Y, Z].forEach((axis, index) => push(index === 1 ? 'height' : 'radius', at(`0.halfSize.${index}`), `halfSize.${AXIS_NAMES[index]}`, halfSize[index], ORIGIN, axis, 0));
                }
                return;
            }
            case 'sweep':
            case 'extrude':
                push('height', at('1.halfHeight'), 'halfHeight', options(1).halfHeight, ORIGIN, Y, 0);
                return;
            case 'elongate':
                [X, Y, Z].forEach((axis, index) => {
                    const name = AXIS_NAMES[index];
                    if (options(1)[name] !== undefined) {
                        push(index === 1 ? 'height' : 'radius', at(`1.${name}`), `elongate ${name}`, options(1)[name], ORIGIN, axis, 0);
                    }
                });
                children(0);
                return;
            case 'clipY':
                if ('halfHeight' in options(1)) {
                    push('height', at('1.halfHeight'), 'clip halfHeight', options(1).halfHeight, ORIGIN, Y, 0);
                }
                children(0);
                return;
            case 'displace':
            case 'offset':
            case 'shell':
            case 'mirror':
            case 'repeatPolar':
            case 'repeatLinear':
            case 'repeatGrid':
            case 'union':
            case 'subtract':
            case 'intersect':
            case 'smoothUnion':
            case 'smoothSubtract':
            case 'smoothIntersect':
            case 'roundUnion':
            case 'roundSubtract':
            case 'roundIntersect':
                children(0);
                return;
            default:
                return;
        }
    }

    // -----------------------------------------------------------------------
    // Values.

    private vec3(value: unknown): Vec3 | null {
        if (!Array.isArray(value) || value.length !== 3) {
            return null;
        }
        const components = value.map((component) => this.constant(component));
        return components.every((component): component is number => component !== null) ? components as Vec3 : null;
    }

    /** A number argument's value when it does not depend on the point: literals, uniforms, maths of them. */
    public constant(value: unknown): number | null {
        if (typeof value === 'number') {
            return value;
        }
        if (!isShapeNode(value) || value.kind !== 'field') {
            return null;
        }
        const args = value.args.map((arg) => this.constant(arg));
        const all = args.every((arg): arg is number => arg !== null);
        switch (value.op) {
            case 'uniform': {
                const key = this.names.get(value);
                const spec = value.args[0] as { default: number };
                return key && key in this.uniforms ? this.uniforms[key] : spec.default;
            }
            case 'add': return all ? (args as number[]).reduce((sum, arg) => sum + arg, 0) : null;
            case 'mul': return all ? (args as number[]).reduce((product, arg) => product * arg, 1) : null;
            case 'sub': return all ? args[0]! - args[1]! : null;
            case 'div': return all && args[1] !== 0 ? args[0]! / args[1]! : null;
            case 'neg': return all ? -args[0]! : null;
            case 'min': return all ? Math.min(...(args as number[])) : null;
            case 'max': return all ? Math.max(...(args as number[])) : null;
            case 'abs': return all ? Math.abs(args[0]!) : null;
            case 'sin': return all ? Math.sin(args[0]!) : null;
            case 'cos': return all ? Math.cos(args[0]!) : null;
            case 'pow': return all ? Math.pow(args[0]!, args[1]!) : null;
            case 'mix': return all ? args[0]! + (args[1]! - args[0]!) * args[2]! : null;
            case 'clamp': return all ? Math.min(Math.max(args[0]!, args[1]!), args[2]!) : null;
            default: return null;
        }
    }

    /**
     * The number that moves the quantity at `path` of `step`, with the factor
     * from it to the quantity. Prefers a literal (an edit of the file) to a
     * uniform (a session value), and inside a product the factor that is not
     * a bare number (`mul(2, add(r, 0.02))` moves the 0.02).
     */
    private driver(value: unknown, step: string, path: string): HandleDriver | null {
        if (typeof value === 'number') {
            return this.literalDriver(this.record.input.analysis?.steps[step]?.args[path] ?? null);
        }
        if (!isShapeNode(value) || value.kind !== 'field') {
            return null;
        }
        const named = this.names.get(value);
        if (value.op === 'uniform') {
            return named ? { kind: 'uniform', key: named, value: this.constant(value) ?? 0, coefficient: 1 } : null;
        }
        // A field step read here: its numbers are written in its own statement.
        const [owner, base] = named && named !== step ? [named, ''] : [step, path];
        const child = (index: number) => ({ value: value.args[index], path: joinPath(base, String(index)) });
        const scaled = (driver: HandleDriver | null, factor: number | null): HandleDriver | null => (
            driver && factor !== null && factor !== 0 && Number.isFinite(factor) ? { ...driver, coefficient: driver.coefficient * factor } : null
        );
        const pick = (candidates: Array<HandleDriver | null>): HandleDriver | null => (
            candidates.find((candidate) => candidate?.kind === 'literal') ?? candidates.find((candidate) => candidate !== null) ?? null
        );

        switch (value.op) {
            case 'add':
                return pick(value.args.map((_, index) => this.driver(child(index).value, owner, child(index).path)));
            case 'sub':
                return pick([
                    this.driver(child(0).value, owner, child(0).path),
                    scaled(this.driver(child(1).value, owner, child(1).path), -1),
                ]);
            case 'neg':
                return scaled(this.driver(child(0).value, owner, child(0).path), -1);
            case 'div':
                return scaled(this.driver(child(0).value, owner, child(0).path), invert(this.constant(value.args[1])));
            case 'mul': {
                const order = value.args.map((_, index) => index)
                    .sort((left, right) => Number(typeof value.args[left] === 'number') - Number(typeof value.args[right] === 'number'));
                for (const index of order) {
                    const others = value.args.filter((_, other) => other !== index).map((arg) => this.constant(arg));
                    if (others.some((other) => other === null)) {
                        continue;
                    }
                    const factor = (others as number[]).reduce((product, other) => product * other, 1);
                    const found = scaled(this.driver(child(index).value, owner, child(index).path), factor);
                    if (found) {
                        return found;
                    }
                }
                return null;
            }
            default:
                return null;
        }
    }

    private literalDriver(source: StepArgumentSource | null): HandleDriver | null {
        if (!source) {
            return null;
        }
        if (source.kind === 'literal') {
            return this.literalAt(source.span, source.text);
        }
        if (source.kind === 'ref') {
            // A value step (`const wall = 0.12`): its literal.
            const value = this.record.input.analysis?.steps[source.name]?.valueLiteral;
            return value ? this.literalAt(value.span, value.text) : null;
        }
        return null;
    }

    private literalAt(span: SourceSpan, text: string): HandleDriver {
        return {
            kind: 'literal',
            span,
            text,
            value: Number(text.replace(/_/g, '')),
            slots: this.slotsByLiteral.get(span.start) ?? [],
            coefficient: 1,
        };
    }
}

function shapeChildren(node: ShapeNode): ShapeNode[] {
    const children: ShapeNode[] = [];
    const visit = (value: unknown): void => {
        if (isShapeNode(value)) {
            if (value.kind === 'shape') {
                children.push(value);
            }
            return;
        }
        if (Array.isArray(value)) {
            value.forEach(visit);
        } else if (value && typeof value === 'object') {
            Object.values(value).forEach(visit);
        }
    };
    node.args.forEach(visit);
    return children;
}

function invert(value: number | null): number | null {
    return value === null || value === 0 ? null : 1 / value;
}

function add(a: Vec3, b: Vec3): Vec3 {
    return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function scale(a: Vec3, factor: number): Vec3 {
    return [a[0] * factor, a[1] * factor, a[2] * factor];
}

function joinPath(prefix: string, segment: string): string {
    return prefix ? `${prefix}.${segment}` : segment;
}

function rotate(m: Mat3, v: Vec3): Vec3 {
    return [
        m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
        m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
        m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
    ];
}

function multiply(a: Mat3, b: Mat3): Mat3 {
    const out = new Array<number>(9) as Mat3;
    for (let row = 0; row < 3; row++) {
        for (let column = 0; column < 3; column++) {
            out[row * 3 + column] = a[row * 3] * b[column] + a[row * 3 + 1] * b[3 + column] + a[row * 3 + 2] * b[6 + column];
        }
    }
    return out;
}

/** A right-handed rotation about a frame axis, in degrees. */
function axisRotation(axis: 'x' | 'y' | 'z', degrees: number): Mat3 {
    const radians = (degrees * Math.PI) / 180;
    const c = Math.cos(radians);
    const s = Math.sin(radians);
    switch (axis) {
        case 'x': return [1, 0, 0, 0, c, -s, 0, s, c];
        case 'y': return [c, 0, s, 0, 1, 0, -s, 0, c];
        default: return [c, -s, 0, s, c, 0, 0, 0, 1];
    }
}

/** A frame point in the scene. */
function apply(frame: Frame, point: Vec3): Vec3 {
    return add(frame.t, scale(rotate(frame.r, point), frame.s));
}

/** A frame direction in the scene, one frame unit long. */
function direction(frame: Frame, v: Vec3): Vec3 {
    return scale(rotate(frame.r, v), frame.s);
}

/** A unit vector at right angles to `v`: horizontal, or x when `v` is vertical. */
function squareTo(v: Vec3): Vec3 {
    return Math.hypot(v[0], v[2]) < 1e-9 ? X : normalize([-v[2], 0, v[0]]);
}

function normalize(v: Vec3): Vec3 {
    const length = Math.hypot(v[0], v[1], v[2]) || 1;
    return [v[0] / length, v[1] / length, v[2] / length];
}
