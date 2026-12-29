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
export type Vec2 = readonly [Num, Num];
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

function sectionNode(op: string, args: unknown[]): Shape2D {
    return node('shape2d', op, args);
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

function checkNormal(value: unknown, where: string): void {
    checkVec3(value, where);
    if ((value as unknown[]).every((component) => component === 0)) {
        throw new Error(`${where} must not be [0, 0, 0].`);
    }
}

function checkVec2(value: unknown, where: string): void {
    if (!Array.isArray(value) || value.length !== 2) {
        throw new Error(`${where} must be [x, y], got ${describe(value)}.`);
    }
    value.forEach((component, index) => checkNum(component, `${where}[${index}]`));
}

function checkSection(value: unknown, where: string): void {
    if (!isShapeNode(value) || value.kind !== 'shape2d') {
        throw new Error(`${where} must be a 2D shape, got ${describe(value)}.`);
    }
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

/** Distance from the y axis, length(xz). */
export const axisDistance: Field = fieldNode('axisDistance', []);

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
    /**
     * Simplex noise (psrdnoise: continuous, |n| ≤ 1.043, |∇| ≤ 6.27), at
     * point * scale + offset.
     *
     * - `period`: tiles the noise along x, y, z (in noise units, after
     *   `scale`); 0 leaves an axis untiled. Whole numbers only, or it seams.
     * - `rotation`: turns every gradient of the noise by this many degrees,
     *   so the pattern flows continuously as it changes (a uniform animates
     *   it, a field such as `height` makes it evolve along the part).
     * - `around`: wraps the noise around the y axis, seamlessly, with this
     *   many cells per turn (a whole number): it is sampled at
     *   (around · θ / 2π, y · scale, ρ · scale) + offset with an x period of
     *   `around`, and `scale` must then be a single number. Inside a
     *   `radial` radius this is the way to texture a vase.
     */
    simplex(options: { scale?: Num | Vec3; offset?: Vec3; period?: Vec3; rotation?: Num; around?: Num } = {}): Field {
        const object = checkObject(options, 'noise.simplex(...)');
        if (Array.isArray(object.scale)) {
            if (object.around !== undefined) {
                throw new Error('noise.simplex: with `around`, scale must be one number (it scales height and radius).');
            }
            checkVec3(object.scale, 'noise.simplex: scale');
        } else {
            checkOptionalNum(object.scale, 'noise.simplex: scale');
        }
        if (object.offset !== undefined) {
            checkVec3(object.offset, 'noise.simplex: offset');
        }
        if (object.period !== undefined) {
            checkVec3(object.period, 'noise.simplex: period');
        }
        checkOptionalNum(object.rotation, 'noise.simplex: rotation');
        checkOptionalNum(object.around, 'noise.simplex: around');
        for (const [name, value] of [['around', object.around], ...(Array.isArray(object.period) ? object.period.map((entry, index) => [`period[${index}]`, entry]) : [])] as Array<[string, unknown]>) {
            if (typeof value === 'number' && (!Number.isInteger(value) || value < 0)) {
                throw new Error(`noise.simplex: ${name} must be a whole number (the noise would seam), not ${value}.`);
            }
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
    checkSection(section, 'sweep: the section');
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

/**
 * A 2D section given height: the section in the xz plane, cut flat at
 * ±halfHeight. An exact distance when the section's is; for a section that
 * moves or turns as it rises, use sweep.
 */
export function extrude(section: Shape2D, options: { halfHeight: Num }): Shape {
    checkSection(section, 'extrude: the section');
    const object = checkObject(options, 'extrude(section, options)');
    checkNum(object.halfHeight, 'extrude: halfHeight');
    return shapeNode('extrude', [section, options]);
}

/**
 * A 2D section turned around the y axis: its x is the distance from the
 * axis (only x ≥ 0 shows), its y the height. An exact distance when the
 * section's is and it stays on that side. `angle` turns it only that many
 * degrees, centred on +x, with flat ends; 360 or more closes it.
 */
export function revolve(section: Shape2D, options?: { angle?: Num }): Shape {
    checkSection(section, 'revolve: the section');
    if (options === undefined) {
        return shapeNode('revolve', [section]);
    }
    checkOptionalNum(checkObject(options, 'revolve(section, options)').angle, 'revolve: angle');
    return shapeNode('revolve', [section, options]);
}

/** A sphere at the origin. */
export function sphere(options: { radius: Num }): Shape {
    const object = checkObject(options, 'sphere(...)');
    checkNum(object.radius, 'sphere: radius');
    return shapeNode('sphere', [options]);
}

/** A box centred on the origin, ±halfSize on each axis; `rounding` rounds its edges inside those extents. */
export function box(options: { halfSize: Vec3; rounding?: Num }): Shape {
    const object = checkObject(options, 'box(...)');
    checkVec3(object.halfSize, 'box: halfSize');
    checkOptionalNum(object.rounding, 'box: rounding');
    return shapeNode('box', [options]);
}

/** A ring around the y axis: `radius` to the tube's centre, `thickness` the tube's radius. */
export function torus(options: { radius: Num; thickness: Num }): Shape {
    const object = checkObject(options, 'torus(...)');
    checkNum(object.radius, 'torus: radius');
    checkNum(object.thickness, 'torus: thickness');
    return shapeNode('torus', [options]);
}

/** A capped cone (or frustum) around the y axis, ±halfHeight, from bottomRadius to topRadius. */
export function cone(options: { halfHeight: Num; bottomRadius: Num; topRadius: Num }): Shape {
    const object = checkObject(options, 'cone(...)');
    checkNum(object.halfHeight, 'cone: halfHeight');
    checkNum(object.bottomRadius, 'cone: bottomRadius');
    checkNum(object.topRadius, 'cone: topRadius');
    return shapeNode('cone', [options]);
}

/** A capsule along the y axis; halfHeight is the outer extent, round ends included. */
export function capsule(options: { radius: Num; halfHeight: Num }): Shape {
    const object = checkObject(options, 'capsule(...)');
    checkNum(object.radius, 'capsule: radius');
    checkNum(object.halfHeight, 'capsule: halfHeight');
    return shapeNode('capsule', [options]);
}

/**
 * Everything on one side of a plane: the side `normal` points away from
 * (any length), the plane `offset` along it from the origin. It has no
 * end, so cut with it: subtract keeps the side the normal points to,
 * intersect the other.
 */
export function plane(options: { normal: Vec3; offset?: Num }): Shape {
    const object = checkObject(options, 'plane(...)');
    checkNormal(object.normal, 'plane: normal');
    checkOptionalNum(object.offset, 'plane: offset');
    return shapeNode('plane', [options]);
}

/** A rod of `radius` between two points, its round ends centred on them. */
export function segment(options: { from: Vec3; to: Vec3; radius: Num }): Shape {
    const object = checkObject(options, 'segment(...)');
    checkVec3(object.from, 'segment: from');
    checkVec3(object.to, 'segment: to');
    checkNum(object.radius, 'segment: radius');
    return shapeNode('segment', [options]);
}

/** A tapered rod between two points: a sphere of `fromRadius` around one, of `toRadius` around the other, and what lies between. */
export function roundCone(options: { from: Vec3; to: Vec3; fromRadius: Num; toRadius: Num }): Shape {
    const object = checkObject(options, 'roundCone(...)');
    checkVec3(object.from, 'roundCone: from');
    checkVec3(object.to, 'roundCone: to');
    checkNum(object.fromRadius, 'roundCone: fromRadius');
    checkNum(object.toRadius, 'roundCone: toRadius');
    return shapeNode('roundCone', [options]);
}

/** The twelve edges of a box, ±halfSize outside, as square bars `thickness` to each side of their middles. */
export function boxFrame(options: { halfSize: Vec3; thickness: Num }): Shape {
    const object = checkObject(options, 'boxFrame(...)');
    checkVec3(object.halfSize, 'boxFrame: halfSize');
    checkNum(object.thickness, 'boxFrame: thickness');
    return shapeNode('boxFrame', [options]);
}

/** A regular octahedron, its six corners on the axes at `radius`. */
export function octahedron(options: { radius: Num }): Shape {
    const object = checkObject(options, 'octahedron(...)');
    checkNum(object.radius, 'octahedron: radius');
    return shapeNode('octahedron', [options]);
}

/** A pyramid over y = ±halfHeight, on a square base ±halfWidth along x and z. */
export function pyramid(options: { halfHeight: Num; halfWidth: Num }): Shape {
    const object = checkObject(options, 'pyramid(...)');
    checkNum(object.halfHeight, 'pyramid: halfHeight');
    checkNum(object.halfWidth, 'pyramid: halfWidth');
    return shapeNode('pyramid', [options]);
}

/**
 * Part of a torus: a tube bent around the y axis over `angle` degrees (up
 * to 360), centred on +x, with round ends. `thickness` is the tube's radius.
 */
export function arcTube(options: { radius: Num; thickness: Num; angle: Num }): Shape {
    const object = checkObject(options, 'arcTube(...)');
    checkNum(object.radius, 'arcTube: radius');
    checkNum(object.thickness, 'arcTube: thickness');
    checkNum(object.angle, 'arcTube: angle');
    return shapeNode('arcTube', [options]);
}

/**
 * A tube along a quadratic Bézier curve: it leaves `from` towards `control`
 * and arrives at `to` from it, with round ends. `thickness` is the tube's radius.
 */
export function bezierTube(options: { from: Vec3; control: Vec3; to: Vec3; thickness: Num }): Shape {
    const object = checkObject(options, 'bezierTube(...)');
    checkVec3(object.from, 'bezierTube: from');
    checkVec3(object.control, 'bezierTube: control');
    checkVec3(object.to, 'bezierTube: to');
    checkNum(object.thickness, 'bezierTube: thickness');
    return shapeNode('bezierTube', [options]);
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

/** Everything inside all of the shapes. */
export function intersect(...shapes: Shape[]): Shape {
    if (shapes.length < 2) {
        throw new Error('intersect(...) needs at least two shapes.');
    }
    shapes.forEach((shape, index) => checkShape(shape, `intersect: shape ${index + 1}`));
    return shapeNode('intersect', shapes);
}

function blended(op: string, parameter: 'blend' | 'radius', options: unknown, shapes: Shape[], minimum: number): Shape {
    const object = checkObject(options, `${op}({ ${parameter} }, ...shapes)`);
    checkNum(object[parameter], `${op}: ${parameter}`);
    if (shapes.length < minimum) {
        throw new Error(`${op}({ ${parameter} }, ...shapes) needs at least ${minimum} shapes.`);
    }
    shapes.forEach((shape, index) => checkShape(shape, `${op}: shape ${index + 1}`));
    return shapeNode(op, [options, ...shapes]);
}

function smooth(op: string, options: unknown, shapes: Shape[], minimum: number): Shape {
    return blended(op, 'blend', options, shapes, minimum);
}

/** A union whose seams are filleted over `blend` (a distance). */
export function smoothUnion(options: { blend: Num }, ...shapes: Shape[]): Shape {
    return smooth('smoothUnion', options, shapes, 2);
}

/** The first shape minus the others, the cut edges rounded over `blend`. */
export function smoothSubtract(options: { blend: Num }, from: Shape, ...cutters: Shape[]): Shape {
    return smooth('smoothSubtract', options, [from, ...cutters], 2);
}

/** An intersection whose edges are rounded over `blend`. */
export function smoothIntersect(options: { blend: Num }, ...shapes: Shape[]): Shape {
    return smooth('smoothIntersect', options, shapes, 2);
}

/** A union whose seams get a circular fillet of `radius`; nearer a true distance than smoothUnion. */
export function roundUnion(options: { radius: Num }, ...shapes: Shape[]): Shape {
    return blended('roundUnion', 'radius', options, shapes, 2);
}

/** The first shape minus the others, the cut edges rounded to a circle of `radius`. */
export function roundSubtract(options: { radius: Num }, from: Shape, ...cutters: Shape[]): Shape {
    return blended('roundSubtract', 'radius', options, [from, ...cutters], 2);
}

/** An intersection whose edges are rounded to a circle of `radius`. */
export function roundIntersect(options: { radius: Num }, ...shapes: Shape[]): Shape {
    return blended('roundIntersect', 'radius', options, shapes, 2);
}

/** A hollow skin of the shape's surface, `thickness` to each side of it. */
export function shell(shape: Shape, options: { thickness: Num }): Shape {
    checkShape(shape, 'shell: shape');
    const object = checkObject(options, 'shell(shape, options)');
    checkNum(object.thickness, 'shell: thickness');
    return shapeNode('shell', [shape, options]);
}

/**
 * Moves a shape's surface outwards by `distance` (inwards when negative).
 * Outwards rounds the outer edges to that radius, where the shape's distance
 * is exact: offset(box, ...) of a box that much smaller is a rounded box.
 */
export function offset(shape: Shape, options: { distance: Num }): Shape {
    checkShape(shape, 'offset: shape');
    const object = checkObject(options, 'offset(shape, options)');
    checkNum(object.distance, 'offset: distance');
    return shapeNode('offset', [shape, options]);
}

/**
 * Rotates a shape by angles in degrees about the x, then y, then z axis
 * (right-handed); its fields read the rotated frame.
 */
export function rotate(shape: Shape, angles: { x?: Num; y?: Num; z?: Num }): Shape {
    checkShape(shape, 'rotate: shape');
    const object = checkObject(angles, 'rotate(shape, angles)');
    checkOptionalNum(object.x, 'rotate: x');
    checkOptionalNum(object.y, 'rotate: y');
    checkOptionalNum(object.z, 'rotate: z');
    return shapeNode('rotate', [shape, angles]);
}

/**
 * Twists a shape about the y axis: at height y it turns by `rate` · y
 * degrees, the way rotate's y turns it (counter-clockwise seen from above
 * for a positive rate). Its fields read the twisted frame.
 */
export function twist(shape: Shape, options: { rate: Num }): Shape {
    checkShape(shape, 'twist: shape');
    const object = checkObject(options, 'twist(shape, options)');
    checkNum(object.rate, 'twist: rate');
    return shapeNode('twist', [shape, options]);
}

/**
 * Scales a shape about the origin, by one factor or by [x, y, z]; its
 * fields read the scaled frame. Scaled per axis, the shape's distance is
 * multiplied by the smallest factor, so it stays a bound but is no longer
 * exact.
 */
export function scale(shape: Shape, factor: Num | Vec3): Shape {
    checkShape(shape, 'scale: shape');
    if (Array.isArray(factor)) {
        checkVec3(factor, 'scale: factor');
    } else {
        checkNum(factor, 'scale: factor');
    }
    return shapeNode('scale', [shape, factor]);
}

export type Axis = 'x' | 'y' | 'z';
const AXES: readonly string[] = ['x', 'y', 'z'];

/** Mirrors the shape's positive side of `axis` onto the negative side. */
export function mirror(shape: Shape, axis: Axis): Shape {
    checkShape(shape, 'mirror: shape');
    if (!AXES.includes(axis)) {
        throw new Error(`mirror: axis must be 'x', 'y' or 'z', got ${describe(axis)}.`);
    }
    return shapeNode('mirror', [shape, axis]);
}

/**
 * Mirrors a shape across any plane: the side `normal` points to (any
 * length) is kept and shown on the other side too. The plane lies `offset`
 * along the normal from the origin.
 */
export function mirrorAcross(shape: Shape, options: { normal: Vec3; offset?: Num }): Shape {
    checkShape(shape, 'mirrorAcross: shape');
    const object = checkObject(options, 'mirrorAcross(shape, options)');
    checkNormal(object.normal, 'mirrorAcross: normal');
    checkOptionalNum(object.offset, 'mirrorAcross: offset');
    return shapeNode('mirrorAcross', [shape, options]);
}

/**
 * Repeats a shape `count` times around the y axis: the copy shown is the
 * one in the sector around +x, so move the shape out along x first.
 */
export function repeatPolar(shape: Shape, options: { count: Num }): Shape {
    checkShape(shape, 'repeatPolar: shape');
    const object = checkObject(options, 'repeatPolar(shape, options)');
    checkNum(object.count, 'repeatPolar: count');
    return shapeNode('repeatPolar', [shape, options]);
}

/**
 * A row of `count` copies along an axis, `spacing` apart and centred on the
 * origin: slats, bars, battens. A copy may reach into its neighbours'
 * places, but no further.
 */
export function repeatLinear(shape: Shape, axis: Axis, options: { spacing: Num; count: Num }): Shape {
    checkShape(shape, 'repeatLinear: shape');
    if (!AXES.includes(axis)) {
        throw new Error(`repeatLinear: axis must be 'x', 'y' or 'z', got ${describe(axis)}.`);
    }
    const object = checkObject(options, 'repeatLinear(shape, axis, options)');
    checkNum(object.spacing, 'repeatLinear: spacing');
    checkNum(object.count, 'repeatLinear: count');
    return shapeNode('repeatLinear', [shape, axis, options]);
}

/**
 * A block of copies in rows along x, y and z: `count` of them on each axis,
 * `spacing` apart, centred on the origin. A copy may reach into its
 * neighbours' places, but no further. An axis with one copy costs nothing;
 * each other one doubles the work.
 */
export function repeatGrid(shape: Shape, options: { spacing: Vec3; count: Vec3 }): Shape {
    checkShape(shape, 'repeatGrid: shape');
    const object = checkObject(options, 'repeatGrid(shape, options)');
    checkVec3(object.spacing, 'repeatGrid: spacing');
    checkVec3(object.count, 'repeatGrid: count');
    return shapeNode('repeatGrid', [shape, options]);
}

/**
 * Cuts a shape at its middle and draws the halves apart, `x`, `y` and `z` to
 * each side, filling the gap with the section at the cut: a sphere becomes a
 * capsule, a torus a chain link. Unlike scale, its curves keep their radius.
 */
export function elongate(shape: Shape, lengths: { x?: Num; y?: Num; z?: Num }): Shape {
    checkShape(shape, 'elongate: shape');
    const object = checkObject(lengths, 'elongate(shape, lengths)');
    checkOptionalNum(object.x, 'elongate: x');
    checkOptionalNum(object.y, 'elongate: y');
    checkOptionalNum(object.z, 'elongate: z');
    return shapeNode('elongate', [shape, lengths]);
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
    return sectionNode('polar', [options]);
}

/** A circle around the origin. */
export function circle(options: { radius: Num }): Shape2D {
    const object = checkObject(options, 'circle(...)');
    checkNum(object.radius, 'circle: radius');
    return sectionNode('circle', [options]);
}

/** An ellipse centred on the origin, ±halfSize. Revolved, it is an exact spheroid. */
export function ellipse(options: { halfSize: Vec2 }): Shape2D {
    const object = checkObject(options, 'ellipse(...)');
    checkVec2(object.halfSize, 'ellipse: halfSize');
    return sectionNode('ellipse', [options]);
}

/** A regular polygon: `sides` corners (a whole number, at least 3) at `radius` from the origin, the first on +x. */
export function regularPolygon(options: { sides: Num; radius: Num }): Shape2D {
    const object = checkObject(options, 'regularPolygon(...)');
    checkNum(object.sides, 'regularPolygon: sides');
    checkNum(object.radius, 'regularPolygon: radius');
    return sectionNode('regularPolygon', [options]);
}

/** A star: `points` tips (a whole number, at least 2) at `radius`, the first on +x, and the valleys between them at `innerRadius`. */
export function star(options: { points: Num; radius: Num; innerRadius: Num }): Shape2D {
    const object = checkObject(options, 'star(...)');
    checkNum(object.points, 'star: points');
    checkNum(object.radius, 'star: radius');
    checkNum(object.innerRadius, 'star: innerRadius');
    return sectionNode('star', [options]);
}

/** A circular band: `radius` to its middle, `thickness` to each side of that (as in torus). */
export function ring(options: { radius: Num; thickness: Num }): Shape2D {
    const object = checkObject(options, 'ring(...)');
    checkNum(object.radius, 'ring: radius');
    checkNum(object.thickness, 'ring: thickness');
    return sectionNode('ring', [options]);
}

/** A ring that spans only `angle` degrees (up to 360), centred on +x, with round ends. */
export function arc(options: { radius: Num; thickness: Num; angle: Num }): Shape2D {
    const object = checkObject(options, 'arc(...)');
    checkNum(object.radius, 'arc: radius');
    checkNum(object.thickness, 'arc: thickness');
    checkNum(object.angle, 'arc: angle');
    return sectionNode('arc', [options]);
}

/** A symmetric trapezoid over y = ±halfHeight, ±bottomHalfWidth wide at the bottom and ±topHalfWidth at the top. */
export function trapezoid(options: { halfHeight: Num; bottomHalfWidth: Num; topHalfWidth: Num }): Shape2D {
    const object = checkObject(options, 'trapezoid(...)');
    checkNum(object.halfHeight, 'trapezoid: halfHeight');
    checkNum(object.bottomHalfWidth, 'trapezoid: bottomHalfWidth');
    checkNum(object.topHalfWidth, 'trapezoid: topHalfWidth');
    return sectionNode('trapezoid', [options]);
}

/** A rectangle centred on the origin, ±halfSize; `rounding` rounds its corners inside those extents. */
export function rect(options: { halfSize: Vec2; rounding?: Num }): Shape2D {
    const object = checkObject(options, 'rect(...)');
    checkVec2(object.halfSize, 'rect: halfSize');
    checkOptionalNum(object.rounding, 'rect: rounding');
    return sectionNode('rect', [options]);
}

/** The outline through `points` ([x, y], either way round, closed by itself); it must not cross itself. */
export function polygon(options: { points: Vec2[] }): Shape2D {
    const object = checkObject(options, 'polygon(...)');
    if (!Array.isArray(object.points) || object.points.length < 3) {
        throw new Error('polygon: points must be an array of at least three [x, y].');
    }
    object.points.forEach((point: unknown, index: number) => checkVec2(point, `polygon: points[${index}]`));
    return sectionNode('polygon', [options]);
}

function flatBoolean(op: string, sections: Shape2D[]): Shape2D {
    if (sections.length < 2) {
        throw new Error(`${op}(...) needs at least two sections.`);
    }
    sections.forEach((section, index) => checkSection(section, `${op}: section ${index + 1}`));
    return sectionNode(op, sections);
}

/**
 * Operations on 2D sections, named after the 3D ones. Combining sections
 * before `extrude` or `revolve` costs less than combining the solids, and
 * the result keeps their edges sharp or rounded where the section is.
 */
export const flat = {
    /** Moves a section by [x, y]. */
    translate(section: Shape2D, offset: Vec2): Shape2D {
        checkSection(section, 'flat.translate: section');
        checkVec2(offset, 'flat.translate: offset');
        return sectionNode('flat.translate', [section, offset]);
    },

    /** Turns a section about its origin by `angle` degrees, from +x towards +y. */
    rotate(section: Shape2D, options: { angle: Num }): Shape2D {
        checkSection(section, 'flat.rotate: section');
        const object = checkObject(options, 'flat.rotate(section, options)');
        checkNum(object.angle, 'flat.rotate: angle');
        return sectionNode('flat.rotate', [section, options]);
    },

    /** Moves the outline outwards by `distance` (inwards when negative), rounding its outer corners to that radius. */
    offset(section: Shape2D, options: { distance: Num }): Shape2D {
        checkSection(section, 'flat.offset: section');
        const object = checkObject(options, 'flat.offset(section, options)');
        checkNum(object.distance, 'flat.offset: distance');
        return sectionNode('flat.offset', [section, options]);
    },

    /** The outline alone, as a band `thickness` to each side of it. */
    shell(section: Shape2D, options: { thickness: Num }): Shape2D {
        checkSection(section, 'flat.shell: section');
        const object = checkObject(options, 'flat.shell(section, options)');
        checkNum(object.thickness, 'flat.shell: thickness');
        return sectionNode('flat.shell', [section, options]);
    },

    /** Everything inside any of the sections. */
    union(...sections: Shape2D[]): Shape2D {
        return flatBoolean('flat.union', sections);
    },

    /** The first section minus the others. */
    subtract(from: Shape2D, ...cutters: Shape2D[]): Shape2D {
        return flatBoolean('flat.subtract', [from, ...cutters]);
    },

    /** Only what is inside every section. */
    intersect(...sections: Shape2D[]): Shape2D {
        return flatBoolean('flat.intersect', sections);
    },
};
