/**
 * `implicit/shape`: the shape language (SHAPE-AUTHORING-PLAN.md).
 *
 * Builders are pure: each returns an IR node holding its arguments exactly
 * as they were passed, so a number's position in the IR (its argument path)
 * matches its position in the source call. `src/core/shape/compile.ts`
 * turns the DAG into GLSL. This module depends on nothing in `implicit/scene`,
 * so light studies can import it later.
 */

import { CURVE_INTERPOLATIONS, describeCurvePointsProblem, type CurveInterpolation, type CurvePoint } from '../core/curves';

const NODE_BRAND = '__implicitShapeNode';

export type ShapeNodeKind = 'shape' | 'shape2d' | 'field';

interface NodeBase<K extends ShapeNodeKind> {
    readonly [NODE_BRAND]: true;
    readonly kind: K;
    /** The builder that made the node, e.g. 'radial', 'add', 'uniform'. */
    readonly op: string;
    /** The builder's arguments as passed (numbers, nodes, plain objects and arrays of them). */
    readonly args: readonly unknown[];
}

/** A 3D signed distance function. */
export interface Shape extends NodeBase<'shape'> {}
/** A 2D signed distance function: a section for sweeps. */
export interface Shape2D extends NodeBase<'shape2d'> {}
/** A scalar function of position. */
export interface Field extends NodeBase<'field'> {}
/** A scene uniform with an inspector control; its const name is its GLSL name. */
export interface Uniform extends Field {
    readonly op: 'uniform';
}

export type ShapeNode = Shape | Shape2D | Field;

/** A number (constant, editable) or a field. */
export type Num = number | Field;
export type Vec3 = readonly [Num, Num, Num];

export interface UniformSpec {
    default: number;
    min?: number;
    max?: number;
    step?: number;
    label?: string;
    section?: string;
    description?: string;
    options?: Array<number | string | { value: number; label: string }>;
}

export function isShapeNode(value: unknown): value is ShapeNode {
    return Boolean(value && typeof value === 'object' && (value as Record<string, unknown>)[NODE_BRAND] === true);
}

export function isShape(value: unknown): value is Shape {
    return isShapeNode(value) && value.kind === 'shape';
}

export function isField(value: unknown): value is Field {
    return isShapeNode(value) && value.kind === 'field';
}

function node<K extends ShapeNodeKind>(kind: K, op: string, args: unknown[]): NodeBase<K> {
    return Object.freeze({ [NODE_BRAND]: true as const, kind, op, args: Object.freeze(args) });
}

function fieldNode(op: string, args: unknown[]): Field {
    return node('field', op, args);
}

function shapeNode(op: string, args: unknown[]): Shape {
    return node('shape', op, args);
}

// ---------------------------------------------------------------------------
// Argument checks: readable errors at the call that got it wrong.

function describe(value: unknown): string {
    if (isShapeNode(value)) {
        return `a ${value.kind === 'shape2d' ? '2D shape' : value.kind} (${value.op})`;
    }
    if (Array.isArray(value)) {
        return 'an array';
    }
    return value === null ? 'null' : typeof value;
}

function checkNum(value: unknown, where: string): void {
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
            throw new Error(`${where} must be a finite number, got ${value}.`);
        }
        return;
    }
    if (!isField(value)) {
        throw new Error(`${where} must be a number or a field, got ${describe(value)}.`);
    }
}

function checkOptionalNum(value: unknown, where: string): void {
    if (value !== undefined) {
        checkNum(value, where);
    }
}

function checkVec3(value: unknown, where: string): void {
    if (!Array.isArray(value) || value.length !== 3) {
        throw new Error(`${where} must be [x, y, z], got ${describe(value)}.`);
    }
    value.forEach((component, index) => checkNum(component, `${where}[${index}]`));
}

function checkShape(value: unknown, where: string): void {
    if (!isShape(value)) {
        throw new Error(`${where} must be a shape, got ${describe(value)}.`);
    }
}

function checkObject(value: unknown, where: string): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value) || isShapeNode(value)) {
        throw new Error(`${where} expects an options object, got ${describe(value)}.`);
    }
    return value as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Uniforms and position fields.

/**
 * Declares a scene uniform with an inspector control. Assign it to a
 * top-level const: the const's name is the uniform's key, the name
 * `preprocess()` returns it under, and the name GLSL helpers read.
 */
export function uniform(spec: UniformSpec): Uniform {
    const options = checkObject(spec, 'uniform(...)');
    if (typeof options.default !== 'number' || !Number.isFinite(options.default)) {
        throw new Error('uniform(...) needs a finite default.');
    }
    return fieldNode('uniform', [{ ...options }]) as Uniform;
}

/** Height (scene units) in the frame of the shape that uses it. */
export const height: Field = fieldNode('height', []);

/** Angle around the y axis, atan(z, x), in radians. */
export const angle: Field = fieldNode('angle', []);

/** 0 at y = -halfHeight, 1 at y = +halfHeight, clamped. */
export function height01(options: { halfHeight: Num }): Field {
    const object = checkObject(options, 'height01(...)');
    checkNum(object.halfHeight, 'height01: halfHeight');
    return fieldNode('height01', [options]);
}

/** Evaluates a field at the untransformed scene point instead of the using shape's point. */
export function world(field: Field): Field {
    if (!isField(field)) {
        throw new Error('world(field) expects a field.');
    }
    return fieldNode('world', [field]);
}

// ---------------------------------------------------------------------------
// Field maths: free functions, so the UI edits every call the same way.

function variadic(op: string, values: Num[], minimum: number): Field {
    if (values.length < minimum) {
        throw new Error(`${op}(...) needs at least ${minimum} arguments.`);
    }
    values.forEach((value, index) => checkNum(value, `${op}: argument ${index + 1}`));
    return fieldNode(op, values);
}

function fixed(op: string, values: unknown[], names: string[]): Field {
    if (values.length !== names.length) {
        throw new Error(`${op}(${names.join(', ')}) takes ${names.length} argument${names.length === 1 ? '' : 's'}, got ${values.length}.`);
    }
    values.forEach((value, index) => checkNum(value, `${op}: ${names[index]}`));
    return fieldNode(op, values);
}

export function add(...values: Num[]): Field {
    return variadic('add', values, 2);
}

export function sub(a: Num, b: Num): Field {
    return fixed('sub', [a, b], ['a', 'b']);
}

export function mul(...values: Num[]): Field {
    return variadic('mul', values, 2);
}

export function div(a: Num, b: Num): Field {
    return fixed('div', [a, b], ['a', 'b']);
}

export function neg(value: Num): Field {
    return fixed('neg', [value], ['value']);
}

export function mix(a: Num, b: Num, t: Num): Field {
    return fixed('mix', [a, b, t], ['a', 'b', 't']);
}

export function clamp(value: Num, low: Num, high: Num): Field {
    return fixed('clamp', [value, low, high], ['value', 'low', 'high']);
}

export function smoothstep(edge0: Num, edge1: Num, value: Num): Field {
    return fixed('smoothstep', [edge0, edge1, value], ['edge0', 'edge1', 'value']);
}

export function pow(base: Num, exponent: Num): Field {
    return fixed('pow', [base, exponent], ['base', 'exponent']);
}

export function sin(value: Num): Field {
    return fixed('sin', [value], ['value']);
}

export function cos(value: Num): Field {
    return fixed('cos', [value], ['value']);
}

export function abs(value: Num): Field {
    return fixed('abs', [value], ['value']);
}

export function min(...values: Num[]): Field {
    return variadic('min', values, 2);
}

export function max(...values: Num[]): Field {
    return variadic('max', values, 2);
}

/** Maps value from [inLow, inHigh] to [outLow, outHigh], unclamped. */
export function remap(value: Num, inLow: Num, inHigh: Num, outLow: Num, outHigh: Num): Field {
    return fixed('remap', [value, inLow, inHigh, outLow, outHigh], ['value', 'inLow', 'inHigh', 'outLow', 'outHigh']);
}

// ---------------------------------------------------------------------------
// Pattern and mask fields.

export const noise = {
    /** Simplex noise in [-1, 1] at point * scale + offset. */
    simplex(options: { scale?: Num | Vec3; offset?: Vec3 } = {}): Field {
        const object = checkObject(options, 'noise.simplex(...)');
        if (Array.isArray(object.scale)) {
            checkVec3(object.scale, 'noise.simplex: scale');
        } else {
            checkOptionalNum(object.scale, 'noise.simplex: scale');
        }
        if (object.offset !== undefined) {
            checkVec3(object.offset, 'noise.simplex: offset');
        }
        return fieldNode('noise.simplex', [options]);
    },
};

/**
 * A helical thread profile in [0, 1]: 1 on the crest, 0 in the root.
 * `pitch` is the axial advance per turn, `crest` sharpens the profile
 * (1 = triangular), `handedness` is 'right' / 'left', or a number
 * (an options uniform: below 0.5 right, else left).
 */
export function thread(options: { pitch: Num; crest?: Num; handedness?: Num | 'right' | 'left' }): Field {
    const object = checkObject(options, 'thread(...)');
    checkNum(object.pitch, 'thread: pitch');
    checkOptionalNum(object.crest, 'thread: crest');
    if (object.handedness !== 'right' && object.handedness !== 'left') {
        checkOptionalNum(object.handedness, 'thread: handedness');
    }
    return fieldNode('thread', [options]);
}

/** 1 in the middle, easing to 0 over `length` at both ends of ±halfHeight. */
export function endFade(options: { halfHeight: Num; length: Num }): Field {
    const object = checkObject(options, 'endFade(...)');
    checkNum(object.halfHeight, 'endFade: halfHeight');
    checkNum(object.length, 'endFade: length');
    return fieldNode('endFade', [options]);
}

export const curve = {
    /**
     * A profile over height: `points` are [t, value] pairs with t = 0 at
     * y = -halfHeight and 1 at +halfHeight, held constant outside them.
     * 'smooth' (default) is a monotone cubic that never overshoots.
     */
    y(options: { points: CurvePoint[]; halfHeight: Num; interpolation?: CurveInterpolation }): Field {
        const object = checkObject(options, 'curve.y(...)');
        const problem = describeCurvePointsProblem(object.points);
        if (problem) {
            throw new Error(`curve.y: points ${problem}.`);
        }
        checkNum(object.halfHeight, 'curve.y: halfHeight');
        if (object.interpolation !== undefined && !CURVE_INTERPOLATIONS.includes(object.interpolation as CurveInterpolation)) {
            throw new Error(`curve.y: interpolation must be ${CURVE_INTERPOLATIONS.map((name) => `'${name}'`).join(' or ')}.`);
        }
        return fieldNode('curve.y', [options]);
    },
};

const GLSL_FUNCTION_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;

export const glsl = {
    /**
     * Calls a function from the scene folder's GLSL. By default
     * `float name(vec3 p)` with the using shape's point; with
     * `space: 'surface'`, `float name(vec2 uv)` with
     * uv = (angle / 2π wrapped to [0, 1), height01 over ±halfHeight).
     */
    field(name: string, options: { space?: 'point' | 'surface'; halfHeight?: Num } = {}): Field {
        if (typeof name !== 'string' || !GLSL_FUNCTION_NAME.test(name) || name.includes('__')) {
            throw new Error(`glsl.field: '${String(name)}' is not a GLSL function name.`);
        }
        const object = checkObject(options, 'glsl.field(name, options)');
        const space = object.space ?? 'point';
        if (space !== 'point' && space !== 'surface') {
            throw new Error(`glsl.field: space must be 'point' or 'surface'.`);
        }
        if (space === 'surface') {
            checkNum(object.halfHeight, 'glsl.field: halfHeight (needed for space: \'surface\')');
        }
        return fieldNode('glsl.field', [name, options]);
    },
};

// ---------------------------------------------------------------------------
// Shapes.

/** An exact capped cylinder around the y axis, ±halfHeight. */
export function cylinder(options: { radius: Num; halfHeight: Num }): Shape {
    const object = checkObject(options, 'cylinder(...)');
    checkNum(object.radius, 'cylinder: radius');
    checkNum(object.halfHeight, 'cylinder: halfHeight');
    return shapeNode('cylinder', [options]);
}

/** A cylinder with its rim rounded by `rounding`; radius and halfHeight are the outer extents. */
export function roundCylinder(options: { radius: Num; halfHeight: Num; rounding: Num }): Shape {
    const object = checkObject(options, 'roundCylinder(...)');
    checkNum(object.radius, 'roundCylinder: radius');
    checkNum(object.halfHeight, 'roundCylinder: halfHeight');
    checkNum(object.rounding, 'roundCylinder: rounding');
    return shapeNode('roundCylinder', [options]);
}

/**
 * A body of revolution whose radius is a field over (angle, height),
 * cut flat at ±halfHeight: max(ρ - radius, |y| - halfHeight).
 */
export function radial(options: { radius: Num; halfHeight: Num }): Shape {
    const object = checkObject(options, 'radial(...)');
    checkNum(object.radius, 'radial: radius');
    checkNum(object.halfHeight, 'radial: halfHeight');
    return shapeNode('radial', [options]);
}

/**
 * Carries a 2D section up the y axis. At t = height01 over ±halfHeight the
 * section's centre orbits at `orbit.radius` with phase (t - 0.5)·2π·turns,
 * and the section turns by `spin` times that phase. Not capped: use clipY.
 */
export function sweep(section: Shape2D, options: { halfHeight: Num; orbit?: { radius: Num; turns: Num }; spin?: Num }): Shape {
    if (!isShapeNode(section) || section.kind !== 'shape2d') {
        throw new Error(`sweep: the section must be a 2D shape, got ${describe(section)}.`);
    }
    const object = checkObject(options, 'sweep(section, options)');
    checkNum(object.halfHeight, 'sweep: halfHeight');
    if (object.orbit !== undefined) {
        const orbit = checkObject(object.orbit, 'sweep: orbit');
        checkNum(orbit.radius, 'sweep: orbit.radius');
        checkNum(orbit.turns, 'sweep: orbit.turns');
    }
    checkOptionalNum(object.spin, 'sweep: spin');
    return shapeNode('sweep', [section, options]);
}

/** Moves a shape by `offset`; its fields read the moved frame. */
export function translate(shape: Shape, offset: Vec3): Shape {
    checkShape(shape, 'translate: shape');
    checkVec3(offset, 'translate: offset');
    return shapeNode('translate', [shape, offset]);
}

export function union(...shapes: Shape[]): Shape {
    if (shapes.length < 2) {
        throw new Error('union(...) needs at least two shapes.');
    }
    shapes.forEach((shape, index) => checkShape(shape, `union: shape ${index + 1}`));
    return shapeNode('union', shapes);
}

/** `from` minus every following shape. */
export function subtract(from: Shape, ...cutters: Shape[]): Shape {
    checkShape(from, 'subtract: first shape');
    if (cutters.length === 0) {
        throw new Error('subtract(from, ...cutters) needs at least one cutter.');
    }
    cutters.forEach((shape, index) => checkShape(shape, `subtract: cutter ${index + 1}`));
    return shapeNode('subtract', [from, ...cutters]);
}

/** Adds a field to a shape's distance: positive values shrink it. */
export function displace(shape: Shape, amount: Num): Shape {
    checkShape(shape, 'displace: shape');
    checkNum(amount, 'displace: amount');
    return shapeNode('displace', [shape, amount]);
}

/** Cuts a shape flat at ±halfHeight, or at min and max. */
export function clipY(shape: Shape, options: { halfHeight: Num } | { min: Num; max: Num }): Shape {
    checkShape(shape, 'clipY: shape');
    const object = checkObject(options, 'clipY(shape, options)');
    if ('halfHeight' in object) {
        checkNum(object.halfHeight, 'clipY: halfHeight');
    } else {
        checkNum(object.min, 'clipY: min');
        checkNum(object.max, 'clipY: max');
    }
    return shapeNode('clipY', [shape, options]);
}

// ---------------------------------------------------------------------------
// 2D shapes.

/** One harmonic of a polar section: [k, amplitude, phase]. */
export type Harmonic = readonly [number, Num, Num];

/**
 * A star-shaped section: length(q) - radius · (1 + Σ amplitude · cos(k·a + phase)),
 * with a the section angle (k is normally a whole number).
 */
export function polar(options: { radius: Num; harmonics?: Harmonic[] }): Shape2D {
    const object = checkObject(options, 'polar(...)');
    checkNum(object.radius, 'polar: radius');
    if (object.harmonics !== undefined) {
        if (!Array.isArray(object.harmonics)) {
            throw new Error('polar: harmonics must be an array of [k, amplitude, phase].');
        }
        object.harmonics.forEach((harmonic: unknown, index: number) => {
            if (!Array.isArray(harmonic) || harmonic.length !== 3) {
                throw new Error(`polar: harmonics[${index}] must be [k, amplitude, phase].`);
            }
            checkNum(harmonic[0], `polar: harmonics[${index}] k`);
            checkNum(harmonic[1], `polar: harmonics[${index}] amplitude`);
            checkNum(harmonic[2], `polar: harmonics[${index}] phase`);
        });
    }
    return node('shape2d', 'polar', [options]);
}
