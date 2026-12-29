/**
 * Analytic distance bounds of a shape program (SHAPE-AUTHORING-PLAN.md,
 * "Distance bounds", Phase S6).
 *
 * `mapScene` of a shape program is a distance only for exact primitives;
 * fields and domain operations stretch it. Its Lipschitz bound L (the
 * largest |∇ mapScene|) lets a sphere tracer step by d / L safely. L is
 * computed here from the program's IR and its current values (slots with
 * their drafts, uniforms), so it follows every slider without a recompile.
 *
 * - Every field gets a value range and a gradient bound by interval
 *   arithmetic. The gradient is kept in cylindrical parts about the
 *   frame's y axis, |∂f/∂ρ| (gr), |∂f/∂y| (gy), |∂f/∂θ| per radian (ga),
 *   plus a Cartesian part (gc), so |∇f| ≤ √(gr² + gy² + (ga/ρ)²) + gc. The
 *   angular part only becomes a gradient through 1/ρ, which is where the
 *   radial step needs it.
 * - Every shape gets L in its own frame; unions take the largest, frames
 *   that keep distances (translate, rotate, scale, mirror, repeatPolar)
 *   pass it through, and value-driven terms add their fields' gradients.
 * - The bound holds inside the slicing box (x, z within ±maxRadius, y from
 *   minY to maxY), the box `height` ranges over. The viewport also marches
 *   outside it, where its sign-change test catches an overshoot.
 * - The same pass over each horizontal band of the box gives L per band
 *   (gl/step-bands.ts), so a loose feature only shrinks the steps near its
 *   own height. Interval ops that saturate (smoothstep, clamp, min, max)
 *   return constants where a band lies beyond their edges, which is what
 *   makes the bands differ.
 * - `angle` is taken as smooth: a field that uses it non-periodically
 *   (anything but whole multiples inside sin and cos) jumps at θ = ±π, and
 *   the measured bound, which checks this one, shows it.
 *
 * A step without a bound (`glsl.field`, a power with an exponent below 1
 * near 0, a division by a range that holds 0, …) makes L unknown, with a
 * reason; the scene then falls back to its measured bound.
 *
 * The pass also computes the program's derived slots: the smallest radius of
 * each angle-dependent `radial` and each `polar` section with harmonics,
 * inside which the distance eases off the axis or the section's centre (see
 * compile.ts), so that the 1/ρ term stays finite.
 */

import { evaluateCurve, type CurveInterpolation, type CurvePoint } from '../curves';
import { shapeSlotKey } from '../gl/shape-slots';
import { STEP_BAND_COUNT, type StepBands } from '../gl/step-bands';
import { isShapeNode, type ShapeNode } from '../../shape-runtime';
import type { CompiledShapeProgram, ShapeProgramInput } from './compile';

export interface ShapeBound {
    /** L for mapScene inside the slicing box, or null when a step has none. */
    lipschitz: number | null;
    /** Why `lipschitz` is null: the first step found without a bound. */
    unknown: string | null;
    /** L per height band of the slicing box, each at most `lipschitz`; null with it. */
    bands: StepBands | null;
    /** Values of the program's derived slots, by slot key. */
    derived: Record<string, number>;
}

export interface BoundDomain {
    minY: number;
    maxY: number;
    maxRadius: number;
}

/**
 * `simplexNoise` (psrdnoise, utils.glsl): its largest |∇|, |n| and
 * |∂n/∂alpha| (per radian of rotation), over every rotation, found by
 * hill-climbing a JS port of it from the best of 6·10⁵ random points and
 * angles (6.268, 1.043 and 1.040; the port's derivatives match finite
 * differences to 1e-8, and tiling changes neither), rounded up. The noise is
 * continuous, so these hold everywhere.
 */
const NOISE_GRADIENT = 6.3;
const NOISE_RANGE = 1.05;
const NOISE_ROTATION_GRADIENT = 1.05;

type Interval = [number, number];

/** A field over a frame: its range and its gradient bound in parts (see the module comment). */
interface FieldBound {
    lo: number;
    hi: number;
    gr: number;
    gy: number;
    ga: number;
    gc: number;
}

interface Box {
    x: Interval;
    y: Interval;
    z: Interval;
}

/** Half-lengths of an elongate, for the axes it draws out. */
type Elongation = Partial<Record<'x' | 'y' | 'z', FieldBound>>;

/** Where a shape or field is evaluated: its frame's box, and scene units per frame unit. */
interface Context {
    box: Box;
    scale: number;
}

/** The radii along the shapes that follow a curve. */
const CURVE_WIDTHS: Record<string, string[]> = { segment: ['radius'], roundCone: ['fromRadius', 'toRadius'], bezierTube: ['thickness'] };

class NoBound extends Error {}

export function evaluateShapeBound(
    program: CompiledShapeProgram,
    input: ShapeProgramInput,
    values: Record<string, number>,
    domain: BoundDomain,
): ShapeBound {
    const world: Context = {
        box: { x: [-domain.maxRadius, domain.maxRadius], y: [domain.minY, domain.maxY], z: [-domain.maxRadius, domain.maxRadius] },
        scale: 1,
    };
    const names = new Map<ShapeNode, string>();
    for (const [name, value] of input.steps) {
        if (isShapeNode(value) && !names.has(value)) {
            names.set(value, name);
        }
    }

    // Pass one: each eased radial's and polar section's smallest radius, over every frame it is read in.
    const collector = new BoundPass(program, names, values, world, null);
    collector.collectMinRadii(input.shape);
    const minRadii = collector.minRadii;
    const derived: Record<string, number> = {};
    for (const slot of program.derivedSlots) {
        const radius = minRadii.get(slot.node);
        derived[shapeSlotKey(slot.index)] = radius !== undefined && radius > 0 ? radius : 0;
    }

    // Pass two: L, with the easing radii as the derived slots set them.
    let lipschitz: number;
    try {
        lipschitz = new BoundPass(program, names, values, world, minRadii).shape(input.shape, world);
    } catch (error) {
        if (error instanceof NoBound) {
            return { lipschitz: null, unknown: error.message, bands: null, derived };
        }
        throw error;
    }

    // Pass three: the same over each height band.
    const height = (domain.maxY - domain.minY) / STEP_BAND_COUNT;
    const bands: number[] = [];
    for (let index = 0; index < STEP_BAND_COUNT; index++) {
        const band: Context = { ...world, box: { ...world.box, y: [domain.minY + index * height, domain.minY + (index + 1) * height] } };
        try {
            bands.push(Math.min(lipschitz, new BoundPass(program, names, values, band, minRadii).shape(input.shape, band)));
        } catch (error) {
            if (!(error instanceof NoBound)) {
                throw error;
            }
            bands.push(lipschitz);
        }
    }
    // Each band's bound holds over its band, so the largest holds over the box (and is often tighter).
    return { lipschitz: Math.max(...bands), unknown: null, bands: { minY: domain.minY, maxY: domain.maxY, lipschitz: bands }, derived };
}

class BoundPass {
    public readonly minRadii = new Map<ShapeNode, number>();
    private readonly derivedNodes: Set<ShapeNode>;
    private readonly memo = new Map<string, number>();
    private readonly angularMemo = new Map<string, number>();
    private readonly nodeIds = new Map<ShapeNode, number>();
    /** Pass one keeps going past a step without a bound, to reach every radial. */
    private collecting = false;

    public constructor(
        private readonly program: CompiledShapeProgram,
        private readonly names: Map<ShapeNode, string>,
        private readonly values: Record<string, number>,
        private readonly world: Context,
        private readonly fixedMinRadii: Map<ShapeNode, number> | null,
    ) {
        this.derivedNodes = new Set(program.derivedSlots.map((slot) => slot.node));
    }

    public collectMinRadii(root: ShapeNode): void {
        this.collecting = true;
        try {
            this.shape(root, this.world);
        } catch (error) {
            if (!(error instanceof NoBound)) {
                throw error;
            }
        }
    }

    // -----------------------------------------------------------------------
    // Shapes: L in the shape's frame.

    public shape(node: ShapeNode, context: Context): number {
        const key = `${this.idOf(node)}|${JSON.stringify(context)}`;
        const known = this.memo.get(key);
        if (known !== undefined) {
            return known;
        }
        const bound = this.shapeOf(node, context);
        this.memo.set(key, bound);
        return bound;
    }

    private shapeOf(node: ShapeNode, context: Context): number {
        const a = node.args;
        const options = (index: number): Record<string, unknown> => (a[index] ?? {}) as Record<string, unknown>;
        const field = (value: unknown, path: string): FieldBound => this.field(value, node, path, context);
        /** 1 + Σ k·|∇param| for a primitive whose sizes may be fields. */
        const primitive = (params: Array<[unknown, string, number]>): number => 1 + params.reduce(
            (sum, [value, path, weight]) => sum + weight * this.magnitude(field(value, path), null, node),
            0,
        );

        switch (node.op) {
            case 'cylinder':
                return primitive([[options(0).radius, '0.radius', 1], [options(0).halfHeight, '0.halfHeight', 1]]);
            case 'roundCylinder':
                return primitive([[options(0).radius, '0.radius', 1], [options(0).halfHeight, '0.halfHeight', 1], [options(0).rounding, '0.rounding', 2]]);
            case 'sphere':
                return primitive([[options(0).radius, '0.radius', 1]]);
            case 'box': {
                const box = options(0);
                const halfSize = box.halfSize as unknown[];
                const params: Array<[unknown, string, number]> = halfSize.map((value, index) => [value, `0.halfSize.${index}`, 1]);
                if (box.rounding !== undefined) {
                    params.push([box.rounding, '0.rounding', 2]);
                }
                return primitive(params);
            }
            case 'torus':
                return primitive([[options(0).radius, '0.radius', 1], [options(0).thickness, '0.thickness', 1]]);
            case 'cone':
                return primitive([[options(0).halfHeight, '0.halfHeight', 1], [options(0).bottomRadius, '0.bottomRadius', 1], [options(0).topRadius, '0.topRadius', 1]]);
            case 'capsule':
                return primitive([[options(0).radius, '0.radius', 2], [options(0).halfHeight, '0.halfHeight', 1]]);
            case 'plane': {
                this.normal(node, options(0).normal, '0.normal', context);
                return options(0).offset === undefined ? 1 : primitive([[options(0).offset, '0.offset', 1]]);
            }
            case 'segment':
            case 'roundCone':
            case 'bezierTube': {
                // A point of the curve is a weighted mean of its control points, so it moves no more than one of them.
                const moves = this.curvePoints(node, context).map((point) => Math.hypot(...point.map((value) => this.magnitude(value, null, node))));
                const widths = CURVE_WIDTHS[node.op].map((width) => this.magnitude(field(options(0)[width], `0.${width}`), null, node));
                return 1 + Math.max(...widths) + Math.max(...moves);
            }
            case 'boxFrame': {
                const halfSize = options(0).halfSize as unknown[];
                // The bars' inner edges move by twice the thickness, along two axes.
                return primitive([
                    ...halfSize.map((value, index): [unknown, string, number] => [value, `0.halfSize.${index}`, 1]),
                    [options(0).thickness, '0.thickness', 2 * Math.SQRT2],
                ]);
            }
            case 'octahedron':
                return primitive([[options(0).radius, '0.radius', 1]]);
            case 'pyramid':
                return primitive([[options(0).halfHeight, '0.halfHeight', 1], [options(0).halfWidth, '0.halfWidth', Math.SQRT2]]);
            case 'arcTube': {
                const ends = 0.5 * (Math.PI / 180) * maxAbs(field(options(0).radius, '0.radius'));
                return primitive([[options(0).radius, '0.radius', 1], [options(0).thickness, '0.thickness', 1], [options(0).angle, '0.angle', ends]]);
            }
            case 'radial':
                return this.radial(node, context);
            case 'sweep':
                return this.sweep(node, context);

            case 'extrude': {
                // d = (d2, |y| − h) as a box's: outside both, (d2·∇d2 + w·∇w) / |(d2, w)|, a unit
                // mix of two gradients at right angles; elsewhere the larger's own.
                const section = this.section(a[0] as ShapeNode, context);
                return Math.max(section.lipschitz, 1) + section.parameters + this.magnitude(field(options(1).halfHeight, '1.halfHeight'), null, node);
            }
            case 'revolve': {
                // (x, y, z) → (ρ, y) moves no point faster than itself.
                const section = this.section(a[0] as ShapeNode, context);
                if (this.closedRevolve(node, context)) {
                    return section.lipschitz + section.parameters;
                }
                // Past an end the distance is |(w, d2)|, as an extrude's; opening the angle swings the end's plane about y.
                const swing = 0.5 * (Math.PI / 180) * this.magnitude(field(options(1).angle, '1.angle'), null, node) * maxRho(context.box);
                return Math.max(section.lipschitz, 1) * (1 + swing) + section.parameters;
            }

            case 'translate': {
                const offset = (a[1] as unknown[]).map((value, index) => field(value, `1.${index}`));
                const stretch = 1 + offset.reduce((sum, component) => sum + this.magnitude(component, null, node), 0);
                const { box } = context;
                const moved: Box = {
                    x: [box.x[0] - offset[0].hi, box.x[1] - offset[0].lo],
                    y: [box.y[0] - offset[1].hi, box.y[1] - offset[1].lo],
                    z: [box.z[0] - offset[2].hi, box.z[1] - offset[2].lo],
                };
                return stretch * this.child(a[0], { ...context, box: moved });
            }
            case 'rotate': {
                const angles = options(1);
                const parts = (['x', 'y', 'z'] as const).filter((axis) => angles[axis] !== undefined).map((axis) => [axis, field(angles[axis], `1.${axis}`)] as const);
                const turning = parts.some(([, angle]) => !isConstant(angle));
                if (!turning) {
                    // The child's point is the scene's turned back: z first, then y, then x.
                    const inverse = (['z', 'y', 'x'] as const).reduce<Mat3>((matrix, axis) => {
                        const angle = parts.find(([candidate]) => candidate === axis)?.[1];
                        return angle ? multiply(axisRotation(axis, -angle.lo), matrix) : matrix;
                    }, IDENTITY3);
                    return this.child(a[0], { ...context, box: rotateBox(context.box, inverse) });
                }
                const reach = maxNorm(context.box);
                const stretch = 1 + parts.reduce((sum, [, angle]) => sum + reach * (Math.PI / 180) * this.magnitude(angle, null, node), 0);
                return stretch * this.child(a[0], { ...context, box: { x: [-reach, reach], y: [-reach, reach], z: [-reach, reach] } });
            }
            case 'scale': {
                // Per axis, the distance is multiplied by the smallest factor m: its gradient is
                // m · diag(1/s) · ∇child, no longer than the child's. A world() field inside
                // reads the scene stretched by up to the largest factor.
                const factors = Array.isArray(a[1]) ? (a[1] as unknown[]).map((value, index) => field(value, `1.${index}`)) : [field(a[1], '1')];
                if (factors.some((factor) => !isConstant(factor) || factor.lo <= 0)) {
                    throw this.noBound(node, 'a scale factor that is not a positive constant');
                }
                const [sx, sy, sz] = factors.length === 3 ? factors.map((factor) => factor.lo) : [factors[0].lo, factors[0].lo, factors[0].lo];
                const { box } = context;
                return this.child(a[0], {
                    box: { x: [box.x[0] / sx, box.x[1] / sx], y: [box.y[0] / sy, box.y[1] / sy], z: [box.z[0] / sz, box.z[1] / sz] },
                    scale: context.scale * Math.max(sx, sy, sz),
                });
            }
            case 'twist': {
                // With g the child's gradient at the turned point, the twist's is
                // (R g_xz, g_y + k·∂d/∂θ), k in radians per unit: |g| ≤ Lc, and ∂d/∂θ is at
                // most ρ·|g_xz| and at most the child's angular bound A. By ρ alone the
                // bound is Lc times the Jacobian's largest singular value (t + √(t² + 4)) / 2,
                // t = |k|·ρ; A caps |g_xz| where it matters (twistStretch). The inverse
                // Jacobian stretches as much, which is how far a world() field inside is read.
                const rate = field(options(1).rate, '1.rate');
                if (!isConstant(rate)) {
                    throw this.noBound(node, 'a twist rate that varies in space');
                }
                const reach = maxRho(context.box);
                const k = Math.abs(rate.lo) * (Math.PI / 180);
                const stretch = twistStretch(k * reach, 1);
                const inner: Context = { box: { ...context.box, x: [-reach, reach], z: [-reach, reach] }, scale: context.scale * stretch };
                const lipschitz = this.child(a[0], inner);
                const share = reach > 0 && lipschitz > 0 ? this.angular(a[0] as ShapeNode, inner) / (lipschitz * reach) : 1;
                return lipschitz * twistStretch(k * reach, share);
            }
            case 'mirror': {
                const axis = a[1] as 'x' | 'y' | 'z';
                return this.child(a[0], { ...context, box: { ...context.box, [axis]: absInterval(context.box[axis]) } });
            }
            case 'mirrorAcross': {
                const normal = this.normal(node, options(1).normal, '1.normal', context);
                const offset = options(1).offset === undefined ? constant(0) : field(options(1).offset, '1.offset');
                return (1 + 2 * this.magnitude(offset, null, node)) * this.child(a[0], { ...context, box: mirroredBox(context.box, normal, offset) });
            }
            case 'elongate': {
                // Each coordinate moves towards 0 by at most the half-length, no faster than itself.
                const lengths = this.elongation(node, context);
                const stretch = 1 + Object.values(lengths).reduce((sum, length) => sum + this.magnitude(length, null, node), 0);
                return stretch * this.child(a[0], { ...context, box: elongatedBox(context.box, lengths) });
            }
            case 'repeatPolar': {
                const count = field(options(1).count, '1.count');
                if (!isConstant(count)) {
                    throw this.noBound(node, 'a repeat count that varies in space');
                }
                const reach = maxRho(context.box);
                return this.child(a[0], { ...context, box: { ...context.box, x: [-reach, reach], z: [-reach, reach] } });
            }
            case 'repeatLinear': {
                const spacing = field(options(2).spacing, '2.spacing');
                const count = field(options(2).count, '2.count');
                if (!isConstant(spacing) || !isConstant(count)) {
                    throw this.noBound(node, 'a repeat spacing or count that varies in space');
                }
                const axis = a[1] as 'x' | 'y' | 'z';
                return this.child(a[0], { ...context, box: { ...context.box, [axis]: rowInterval(context.box[axis], spacing.lo, count.lo) } });
            }
            case 'repeatGrid': {
                const box = { ...context.box };
                (['x', 'y', 'z'] as const).forEach((axis, index) => {
                    const spacing = field((options(1).spacing as unknown[])[index], `1.spacing.${index}`);
                    const count = field((options(1).count as unknown[])[index], `1.count.${index}`);
                    if (!isConstant(spacing) || !isConstant(count)) {
                        throw this.noBound(node, 'a repeat spacing or count that varies in space');
                    }
                    // One copy: the coordinate is the point's own.
                    if (Math.round(count.lo) > 1) {
                        box[axis] = rowInterval(box[axis], spacing.lo, count.lo);
                    }
                });
                return this.child(a[0], { ...context, box });
            }

            case 'union':
            case 'subtract':
            case 'intersect':
                return this.largest(a, 0, context);
            case 'smoothUnion':
            case 'smoothSubtract':
            case 'smoothIntersect': {
                // The polynomial smooth min mixes its inputs' gradients; the blend enters at most ¼·|∇k|.
                const blend = this.magnitude(field(options(0).blend, '0.blend'), null, node);
                return this.largest(a, 1, context) + 0.25 * blend;
            }
            case 'roundUnion':
            case 'roundSubtract':
            case 'roundIntersect': {
                // Inside the fillet the distance is |u| with u = max(r ± d1, r ± d2, 0): its gradient
                // (u1·∇d1 ± u2·∇d2) / |u| is at most √2 times the larger (when the two oppose);
                // r enters through ±r and |u|, at most (1 + √2)·|∇r|.
                const radius = this.magnitude(field(options(0).radius, '0.radius'), null, node);
                return Math.SQRT2 * this.largest(a, 1, context) + (1 + Math.SQRT2) * radius;
            }
            case 'displace':
                return this.child(a[0], context) + this.magnitude(field(a[1], '1'), null, node);
            case 'offset':
                return this.child(a[0], context) + this.magnitude(field(options(1).distance, '1.distance'), null, node);
            case 'shell':
                return this.child(a[0], context) + this.magnitude(field(options(1).thickness, '1.thickness'), null, node);
            case 'clipY': {
                const clip = options(1);
                const plane = 'halfHeight' in clip
                    ? 1 + this.magnitude(field(clip.halfHeight, '1.halfHeight'), null, node)
                    : 1 + Math.max(this.magnitude(field(clip.min, '1.min'), null, node), this.magnitude(field(clip.max, '1.max'), null, node));
                return Math.max(this.child(a[0], context), plane);
            }
            default:
                throw this.noBound(node, `no bound for '${node.op}'`);
        }
    }

    /**
     * A bound on |∂d/∂θ| over the context's box, θ the angle about the frame's y
     * axis, for a shape's field d: how much a twist turns into distance. Never above
     * L·ρ (∂d/∂θ = ∇d · (−z, 0, x)), and tighter where the shape tells more: a solid of
     * revolution about the axis has only its parameters' angular slopes; an exact
     * distance has at most its surface's reach from the axis (turning the point by δ
     * moves it relative to the surface by at most δ times that reach, and an exact
     * distance changes by at most as much); frames that turn with the axis pass the
     * bound through, and combinations take their inputs' largest, as for L.
     */
    private angular(node: ShapeNode, context: Context): number {
        const key = `${this.idOf(node)}|${JSON.stringify(context)}`;
        const known = this.angularMemo.get(key);
        if (known !== undefined) {
            return known;
        }
        const ceiling = this.shape(node, context) * maxRho(context.box);
        let bound = ceiling;
        try {
            bound = Math.min(ceiling, this.angularOf(node, context));
        } catch (error) {
            if (!(error instanceof NoBound)) {
                throw error;
            }
        }
        this.angularMemo.set(key, bound);
        return bound;
    }

    private angularOf(node: ShapeNode, context: Context): number {
        const a = node.args;
        const options = (index: number): Record<string, unknown> => (a[index] ?? {}) as Record<string, unknown>;
        const field = (value: unknown, path: string): FieldBound => this.field(value, node, path, context);
        /** |∂f/∂θ| of a field: its angular part, and its Cartesian part times ρ. */
        const turning = (value: unknown, path: string): number => {
            const f = field(value, path);
            return f.ga + f.gc * maxRho(context.box);
        };
        /** Σ k·|∂param/∂θ| for a solid of revolution about the axis. */
        const revolution = (params: Array<[unknown, string, number]>): number => params.reduce((sum, [value, path, weight]) => sum + weight * turning(value, path), 0);
        const child = (index: number, inner: Context): number => {
            const value = a[index];
            if (!isShapeNode(value) || value.kind !== 'shape') {
                throw new NoBound('a shape argument that is not a shape');
            }
            return this.angular(value, inner);
        };
        const largest = (first: number): number => Math.max(...a.slice(first).map((_, index) => child(first + index, context)));

        switch (node.op) {
            case 'cylinder':
                return revolution([[options(0).radius, '0.radius', 1], [options(0).halfHeight, '0.halfHeight', 1]]);
            case 'roundCylinder':
                return revolution([[options(0).radius, '0.radius', 1], [options(0).halfHeight, '0.halfHeight', 1], [options(0).rounding, '0.rounding', 2]]);
            case 'sphere':
                return revolution([[options(0).radius, '0.radius', 1]]);
            case 'torus':
                return revolution([[options(0).radius, '0.radius', 1], [options(0).thickness, '0.thickness', 1]]);
            case 'cone':
                return revolution([[options(0).halfHeight, '0.halfHeight', 1], [options(0).bottomRadius, '0.bottomRadius', 1], [options(0).topRadius, '0.topRadius', 1]]);
            case 'capsule':
                return revolution([[options(0).radius, '0.radius', 2], [options(0).halfHeight, '0.halfHeight', 1]]);
            case 'plane': {
                const [x, , z] = this.normal(node, options(0).normal, '0.normal', context);
                return Math.hypot(x, z) * maxRho(context.box) + (options(0).offset === undefined ? 0 : turning(options(0).offset, '0.offset'));
            }
            case 'segment':
            case 'roundCone':
            case 'bezierTube': {
                // ∇d points from the curve's nearest point, which bounds its moment about the axis.
                const points = this.curvePoints(node, context);
                if (!points.every((point) => point.every(isConstant))) {
                    break;
                }
                return Math.max(...points.map((point) => Math.hypot(maxAbs(point[0]), maxAbs(point[2])))) + Math.max(...CURVE_WIDTHS[node.op].map((width) => turning(options(0)[width], `0.${width}`)));
            }
            case 'octahedron':
            case 'pyramid':
            case 'boxFrame': {
                // Exact distances: their corners' reach in xz.
                const values = Object.entries(options(0)).flatMap(([name, value]) => (
                    Array.isArray(value) ? value.map((entry, index) => field(entry, `0.${name}.${index}`)) : [field(value, `0.${name}`)]
                ));
                if (!values.every(isConstant)) {
                    break;
                }
                if (node.op === 'boxFrame') {
                    const [x, , z] = (options(0).halfSize as unknown[]).map((value, index) => maxAbs(field(value, `0.halfSize.${index}`)));
                    return Math.hypot(x, z);
                }
                return node.op === 'octahedron'
                    ? maxAbs(field(options(0).radius, '0.radius'))
                    : Math.SQRT2 * maxAbs(field(options(0).halfWidth, '0.halfWidth'));
            }
            case 'arcTube': {
                const radius = field(options(0).radius, '0.radius');
                if (!isConstant(radius) || !isConstant(field(options(0).angle, '0.angle'))) {
                    break;
                }
                return maxAbs(radius) + turning(options(0).thickness, '0.thickness');
            }
            case 'radial':
                // max(ρ − r, |y| − h): −∂r/∂θ, or −∂h/∂θ. Inside the eased radius the
                // angular part is ρ/rMin of the radius's, so no larger.
                return Math.max(turning(options(0).radius, '0.radius'), turning(options(0).halfHeight, '0.halfHeight'));
            case 'extrude': {
                // Turning about y turns the section, and moves nothing along y.
                const section = this.section(a[0] as ShapeNode, context);
                return section.turning + section.parameters * maxRho(context.box) + turning(options(1).halfHeight, '1.halfHeight');
            }
            case 'revolve':
                if (!this.closedRevolve(node, context)) {
                    break;
                }
                return this.section(a[0] as ShapeNode, context).parameters * maxRho(context.box);
            case 'box': {
                // An exact distance: its surface's reach from the axis, the corners' in xz.
                const halfSize = (options(0).halfSize as unknown[]).map((value, index) => field(value, `0.halfSize.${index}`));
                if (!halfSize.every(isConstant)) {
                    break;
                }
                return Math.hypot(halfSize[0].lo, halfSize[2].lo);
            }
            case 'rotate': {
                const reach = this.surfaceReach(node, context);
                // A constant turn about y alone keeps the axis: the child's own bound holds.
                const angles = options(1);
                const aboutY = angles.x === undefined && angles.z === undefined;
                const turn = aboutY ? (angles.y === undefined ? constant(0) : field(angles.y, '1.y')) : null;
                if (turn && isConstant(turn)) {
                    const own = child(0, { ...context, box: rotateBox(context.box, axisRotation('y', -turn.lo)) });
                    return reach === null ? own : Math.min(own, reach);
                }
                if (reach === null) {
                    break;
                }
                return reach;
            }
            case 'translate': {
                const offset = (a[1] as unknown[]).map((value, index) => field(value, `1.${index}`));
                if (!offset.every(isConstant)) {
                    break;
                }
                // ∂/∂θ of d(p − c) is ∇d · (−z, 0, x) at p: the child's own, about its axis,
                // plus ∇d · (−c_z, 0, c_x).
                const [cx, cy, cz] = offset.map((component) => component.lo);
                const { box } = context;
                const moved: Context = { ...context, box: { x: [box.x[0] - cx, box.x[1] - cx], y: [box.y[0] - cy, box.y[1] - cy], z: [box.z[0] - cz, box.z[1] - cz] } };
                const own = child(0, moved) + this.shape(a[0] as ShapeNode, moved) * Math.hypot(cx, cz);
                const reach = this.surfaceReach(node, context);
                return reach === null ? own : Math.min(own, reach);
            }
            case 'scale': {
                // m·d(p / s) with s_x = s_z turns with the axis: m times the child's.
                const factors = Array.isArray(a[1]) ? (a[1] as unknown[]).map((value, index) => field(value, `1.${index}`)) : [field(a[1], '1')];
                if (factors.some((factor) => !isConstant(factor) || factor.lo <= 0)) {
                    break;
                }
                const [sx, sy, sz] = factors.length === 3 ? factors.map((factor) => factor.lo) : [factors[0].lo, factors[0].lo, factors[0].lo];
                if (sx !== sz) {
                    break;
                }
                const { box } = context;
                return Math.min(sx, sy, sz) * child(0, {
                    box: { x: [box.x[0] / sx, box.x[1] / sx], y: [box.y[0] / sy, box.y[1] / sy], z: [box.z[0] / sz, box.z[1] / sz] },
                    scale: context.scale * Math.max(sx, sy, sz),
                });
            }
            case 'twist':
            case 'repeatPolar': {
                // Both turn the point about the axis, which commutes with turning it further.
                const reach = maxRho(context.box);
                const options1 = options(1);
                const value = node.op === 'twist' ? field(options1.rate, '1.rate') : field(options1.count, '1.count');
                if (!isConstant(value)) {
                    break;
                }
                const box: Box = { ...context.box, x: [-reach, reach], z: [-reach, reach] };
                const scale = node.op === 'twist' ? context.scale * twistStretch(Math.abs(value.lo) * (Math.PI / 180) * reach, 1) : context.scale;
                return child(0, { box, scale });
            }
            case 'elongate': {
                // Drawn out along the axis alone, it turns as the child does.
                const lengths = this.elongation(node, context);
                if (lengths.x || lengths.z || !Object.values(lengths).every(isConstant)) {
                    break;
                }
                return child(0, { ...context, box: elongatedBox(context.box, lengths) });
            }
            case 'mirror': {
                // A mirror through a plane holding the axis turns θ backwards; one across y keeps it.
                const axis = a[1] as 'x' | 'y' | 'z';
                return child(0, { ...context, box: { ...context.box, [axis]: absInterval(context.box[axis]) } });
            }
            case 'mirrorAcross': {
                const offset = options(1).offset === undefined ? constant(0) : field(options(1).offset, '1.offset');
                const normal = this.normal(node, options(1).normal, '1.normal', context);
                const across = normal[0] === 0 && normal[2] === 0;
                const holdsAxis = normal[1] === 0 && offset.lo === 0;
                if (!isConstant(offset) || !(across || holdsAxis)) {
                    break;
                }
                return child(0, { ...context, box: mirroredBox(context.box, normal, offset) });
            }
            case 'union':
            case 'subtract':
            case 'intersect':
                return largest(0);
            case 'smoothUnion':
            case 'smoothSubtract':
            case 'smoothIntersect':
                // The gradient is a convex mix of the inputs', plus the blend's quarter.
                return largest(1) + 0.25 * turning(options(0).blend, '0.blend');
            case 'roundUnion':
            case 'roundSubtract':
            case 'roundIntersect':
                return Math.SQRT2 * largest(1) + (1 + Math.SQRT2) * turning(options(0).radius, '0.radius');
            case 'displace':
                return child(0, context) + turning(a[1], '1');
            case 'offset':
                return child(0, context) + turning(options(1).distance, '1.distance');
            case 'shell':
                return child(0, context) + turning(options(1).thickness, '1.thickness');
            case 'clipY': {
                const clip = options(1);
                const plane = 'halfHeight' in clip
                    ? turning(clip.halfHeight, '1.halfHeight')
                    : Math.max(turning(clip.min, '1.min'), turning(clip.max, '1.max'));
                return Math.max(child(0, context), plane);
            }
        }
        throw new NoBound('no angular bound');
    }

    /** An elongate's half-lengths, for the axes it draws out. */
    private elongation(node: ShapeNode, context: Context): Elongation {
        const lengths = node.args[1] as Record<string, unknown>;
        const result: Elongation = {};
        for (const axis of ['x', 'y', 'z'] as const) {
            if (lengths[axis] !== undefined) {
                result[axis] = this.field(lengths[axis], node, `1.${axis}`, context);
            }
        }
        return result;
    }

    /**
     * How far from the frame's origin an exact distance's surface reaches, for
     * primitives of constant size and constant moves and turns of them; null for
     * anything else (whose field need not be an exact distance).
     */
    private surfaceReach(node: ShapeNode, context: Context): number | null {
        const a = node.args;
        const options = (a[0] ?? {}) as Record<string, unknown>;
        const sizes = (values: unknown[], path: (index: number) => string): number[] | null => {
            const bounds = values.map((value, index) => this.field(value, node, path(index), context));
            return bounds.every(isConstant) ? bounds.map((bound) => Math.abs(bound.lo)) : null;
        };
        const named = (...names: string[]): number[] | null => sizes(names.map((name) => options[name]), (index) => `0.${names[index]}`);
        switch (node.op) {
            case 'sphere':
                return named('radius')?.[0] ?? null;
            case 'cylinder':
            case 'roundCylinder': {
                const size = named('radius', 'halfHeight');
                return size ? Math.hypot(size[0], size[1]) : null;
            }
            case 'segment':
            case 'roundCone':
            case 'bezierTube': {
                const points = this.curvePoints(node, context);
                const widths = named(...CURVE_WIDTHS[node.op]);
                return widths && points.every((point) => point.every(isConstant))
                    ? Math.max(...points.map((point) => Math.hypot(...point.map(maxAbs)))) + Math.max(...widths)
                    : null;
            }
            case 'octahedron':
                return named('radius')?.[0] ?? null;
            case 'pyramid': {
                const size = named('halfHeight', 'halfWidth');
                return size ? Math.hypot(size[0], Math.SQRT2 * size[1]) : null;
            }
            case 'arcTube':
            case 'torus': {
                const size = node.op === 'arcTube' && !named('angle') ? null : named('radius', 'thickness');
                return size ? size[0] + size[1] : null;
            }
            case 'capsule': {
                const size = named('radius', 'halfHeight');
                return size ? Math.max(size[0], size[1]) : null;
            }
            case 'cone': {
                const size = named('halfHeight', 'bottomRadius', 'topRadius');
                return size ? Math.hypot(size[0], Math.max(size[1], size[2])) : null;
            }
            case 'boxFrame':
            case 'box': {
                const size = node.op === 'boxFrame' && !named('thickness') ? null : sizes(options.halfSize as unknown[], (index) => `0.halfSize.${index}`);
                return size ? Math.hypot(size[0], size[1], size[2]) : null;
            }
            case 'translate': {
                const offset = sizes(a[1] as unknown[], (index) => `1.${index}`);
                const child = a[0];
                if (!offset || !isShapeNode(child)) {
                    return null;
                }
                const reach = this.surfaceReach(child, context);
                return reach === null ? null : reach + Math.hypot(offset[0], offset[1], offset[2]);
            }
            case 'rotate': {
                const angles = (a[1] ?? {}) as Record<string, unknown>;
                const child = a[0];
                const axes = (['x', 'y', 'z'] as const).filter((axis) => angles[axis] !== undefined);
                if (!isShapeNode(child) || !sizes(axes.map((axis) => angles[axis]), (index) => `1.${axes[index]}`)) {
                    return null;
                }
                return this.surfaceReach(child, context);
            }
            default:
                return null;
        }
    }

    /** Whether a `revolve` goes all the way round. */
    private closedRevolve(node: ShapeNode, context: Context): boolean {
        const angle = (node.args[1] as Record<string, unknown> | undefined)?.angle;
        return angle === undefined || this.field(angle, node, '1.angle', context).lo >= 360;
    }

    /** A plane's unit normal, which must be the same everywhere. */
    private normal(node: ShapeNode, value: unknown, path: string, context: Context): number[] {
        const normal = (value as unknown[]).map((component, index) => this.field(component, node, `${path}.${index}`, context));
        const length = Math.hypot(...normal.map((value) => value.lo));
        if (!normal.every(isConstant) || length === 0) {
            throw this.noBound(node, 'a normal that varies in space or is zero');
        }
        return normal.map((value) => value.lo / length);
    }

    /** The control points of a `segment`, `roundCone` or `bezierTube`. */
    private curvePoints(node: ShapeNode, context: Context): FieldBound[][] {
        const options = node.args[0] as Record<string, unknown>;
        return ['from', 'control', 'to'].filter((name) => options[name] !== undefined).map((name) => (
            (options[name] as unknown[]).map((value, index) => this.field(value, node, `0.${name}.${index}`, context))
        ));
    }

    private child(value: unknown, context: Context): number {
        if (!isShapeNode(value) || value.kind !== 'shape') {
            throw new NoBound('a shape argument that is not a shape');
        }
        return this.shape(value, context);
    }

    /** The largest L of the shape arguments from `first` on. */
    private largest(args: readonly unknown[], first: number, context: Context): number {
        let bound = 0;
        let failure: NoBound | null = null;
        for (const value of args.slice(first)) {
            try {
                bound = Math.max(bound, this.child(value, context));
            } catch (error) {
                if (!(error instanceof NoBound) || !this.collecting) {
                    throw error;
                }
                failure ??= error;
            }
        }
        if (failure) {
            throw failure;
        }
        return bound;
    }

    /**
     * max(ρ - r, |y| - h), with r eased toward rMin inside it when r turns
     * with the angle (compile.ts): outside, |∇| ≤ √((1 + gr)² + gy² + (ga/rMin)²) + gc;
     * inside, the ρ part grows by (r - rMin)/rMin and the angular part stays ga/rMin.
     */
    private radial(node: ShapeNode, context: Context): number {
        const options = node.args[0] as Record<string, unknown>;
        const radius = this.field(options.radius, node, '0.radius', context);
        const halfHeight = 1 + this.magnitude(this.field(options.halfHeight, node, '0.halfHeight', context), null, node);
        if (!this.derivedNodes.has(node)) {
            return Math.max(this.magnitudeWith(radius, 1, null, node), halfHeight);
        }
        const seen = this.minRadii.get(node);
        this.minRadii.set(node, seen === undefined ? radius.lo : Math.min(seen, radius.lo));
        const rMin = this.fixedMinRadii?.get(node) ?? radius.lo;
        if (!(rMin > 0)) {
            throw this.noBound(node, 'a radius that turns with the angle and reaches the axis');
        }
        const outside = Math.hypot(1 + radius.gr, radius.gy, radius.ga / rMin) + radius.gc;
        const inside = Math.hypot(Math.max(1, (radius.hi - rMin) / rMin - 1) + radius.gr, radius.gy, radius.ga / rMin) + radius.gc;
        return Math.max(outside, inside, halfHeight);
    }

    /**
     * A section carried up y: q = rot(spin·φ) · (xz − c(y)). The xz columns of
     * ∂q/∂p are a rotation, so they give |∇_q d| ≤ Ls. Along y, q turns by
     * spin·φ' (a motion along the section's angle, so it changes d by
     * ∂d/∂a·spin·φ') and moves by −c'(y) (at most Ls·|c'|):
     * |∇| ≤ √(Ls² + (Ls·|c'| + |∂d/∂a|·|spin·φ'|)²) plus the section's own
     * parameter gradient.
     */
    private sweep(node: ShapeNode, context: Context): number {
        const section = node.args[0] as ShapeNode;
        const options = node.args[1] as Record<string, unknown>;
        const halfHeight = this.field(options.halfHeight, node, '1.halfHeight', context);
        if (!isConstant(halfHeight) || halfHeight.lo <= 0) {
            throw this.noBound(node, 'a half-height that is not a positive constant');
        }
        const orbit = (options.orbit ?? null) as Record<string, unknown> | null;
        const turns = orbit ? this.field(orbit.turns, node, '1.orbit.turns', context) : constant(0);
        const orbitRadius = orbit ? this.field(orbit.radius, node, '1.orbit.radius', context) : constant(0);
        const spin = options.spin === undefined ? constant(0) : this.field(options.spin, node, '1.spin', context);
        if (!isConstant(turns) || !isConstant(spin)) {
            throw this.noBound(node, 'turns or spin that vary in space');
        }
        if (orbitRadius.gr > 0 || orbitRadius.ga > 0 || orbitRadius.gc > 0) {
            throw this.noBound(node, 'an orbit radius that varies other than with height');
        }
        const phaseRate = (Math.PI * Math.abs(turns.lo)) / halfHeight.lo;
        const orbitReach = Math.max(Math.abs(orbitRadius.lo), Math.abs(orbitRadius.hi));
        const { lipschitz, turning, parameters } = this.section(section, context);
        const yTerm = lipschitz * (orbitRadius.gy + orbitReach * phaseRate) + turning * Math.abs(spin.lo) * phaseRate;
        return Math.hypot(lipschitz, yTerm) + parameters;
    }

    /**
     * A 2D section's L in its plane, its largest |∂d/∂a| along its own angle
     * (`turning`), and the gradient its parameters add.
     *
     * `polar`: |q| − R with R = r·(1 + Σ A·cos(k·a + φ)), eased to R_min inside
     * R_min with harmonics (compile.ts). With R′ = max|r|·Σ|A|·k the largest
     * angular slope: outside, |∇| ≤ √(1 + (R′/R_min)²); inside, the |q| part
     * grows by (R − R_min)/R_min as for radial. |∂d/∂a| ≤ R′ on both sides
     * (inside, R′·|q|/R_min). The radius field adds (1 + Σ|A|)·|∇r|.
     *
     * `rect` and `polygon` are exact distances, so L is 1 and turning the
     * section moves its outline, at most as far as its farthest corner
     * reaches from the centre.
     */
    private section(node: ShapeNode, context: Context): { lipschitz: number; turning: number; parameters: number } {
        if (node.op.startsWith('flat.')) {
            return this.flatOperation(node, context);
        }
        const options = node.args[0] as Record<string, unknown>;
        const option = (name: string): FieldBound => this.field(options[name], node, `0.${name}`, context);
        const change = (value: FieldBound): number => this.magnitude(value, null, node);
        // Below, `turning` of an exact section is the farthest any normal of its outline passes from the origin.
        switch (node.op) {
            case 'circle':
                return { lipschitz: 1, turning: 0, parameters: change(option('radius')) };
            case 'ring':
                return { lipschitz: 1, turning: 0, parameters: change(option('radius')) + change(option('thickness')) };
            case 'ellipse': {
                const [x, y] = (options.halfSize as unknown[]).map((value, index) => this.field(value, node, `0.halfSize.${index}`, context));
                return { lipschitz: 1, turning: maxAbs(add(x, neg(y))), parameters: Math.max(change(x), change(y)) };
            }
            case 'regularPolygon':
            case 'star': {
                const count = option(node.op === 'star' ? 'points' : 'sides');
                if (!isConstant(count)) {
                    throw this.noBound(node, 'a number of corners that varies in space');
                }
                const radius = option('radius');
                if (node.op === 'regularPolygon') {
                    return { lipschitz: 1, turning: maxAbs(radius) * Math.sin(Math.PI / Math.max(Math.round(count.lo), 3)), parameters: change(radius) };
                }
                const inner = option('innerRadius');
                return { lipschitz: 1, turning: Math.max(maxAbs(radius), maxAbs(inner)), parameters: Math.max(change(radius), change(inner)) };
            }
            case 'arc': {
                const radius = option('radius');
                const ends = 0.5 * (Math.PI / 180) * change(option('angle')) * maxAbs(radius);
                return { lipschitz: 1, turning: maxAbs(radius), parameters: change(radius) + change(option('thickness')) + ends };
            }
            case 'trapezoid': {
                const [half, bottom, top] = [option('halfHeight'), option('bottomHalfWidth'), option('topHalfWidth')];
                return {
                    lipschitz: 1,
                    turning: Math.hypot(maxAbs(half), Math.max(maxAbs(bottom), maxAbs(top))),
                    parameters: change(half) + Math.max(change(bottom), change(top)),
                };
            }
        }
        if (node.op === 'rect') {
            const halfSize = (options.halfSize as unknown[]).map((value, index) => this.field(value, node, `0.halfSize.${index}`, context));
            const rounding = options.rounding === undefined ? 0 : 2 * this.magnitude(this.field(options.rounding, node, '0.rounding', context), null, node);
            return {
                lipschitz: 1,
                turning: Math.hypot(...halfSize.map(maxAbs)),
                parameters: halfSize.reduce((sum, half) => sum + this.magnitude(half, null, node), rounding),
            };
        }
        if (node.op === 'polygon') {
            // A point of the outline moves no more than the corners it lies between.
            const corners = (options.points as unknown[][]).map((point, index) => (
                point.map((value, axis) => this.field(value, node, `0.points.${index}.${axis}`, context))
            ));
            return {
                lipschitz: 1,
                turning: Math.max(...corners.map((corner) => Math.hypot(...corner.map(maxAbs)))),
                parameters: Math.max(...corners.map((corner) => corner.reduce((sum, value) => sum + this.magnitude(value, null, node), 0))),
            };
        }
        if (node.op !== 'polar') {
            throw this.noBound(node, `no bound for the section '${node.op}'`);
        }
        const radius = this.field(options.radius, node, '0.radius', context);
        const harmonics = (options.harmonics ?? []) as unknown[][];
        let amplitudes = 0;
        let slope = 0;
        harmonics.forEach((harmonic, index) => {
            const amplitude = this.field(harmonic[1], node, `0.harmonics.${index}.1`, context);
            const phase = this.field(harmonic[2], node, `0.harmonics.${index}.2`, context);
            const k = this.field(harmonic[0], node, `0.harmonics.${index}.0`, context);
            if (!isConstant(amplitude) || !isConstant(phase) || !isConstant(k)) {
                throw this.noBound(node, 'polar harmonics whose amplitude, phase or order varies in space');
            }
            amplitudes += Math.abs(amplitude.lo);
            slope += Math.abs(amplitude.lo * k.lo);
        });
        const parameters = (1 + amplitudes) * this.magnitude(radius, null, node);
        if (!this.derivedNodes.has(node)) {
            return { lipschitz: 1, turning: 0, parameters };
        }
        const smallest = radius.lo * (1 - amplitudes);
        const seen = this.minRadii.get(node);
        this.minRadii.set(node, seen === undefined ? smallest : Math.min(seen, smallest));
        const rMin = this.fixedMinRadii?.get(node) ?? smallest;
        if (!(rMin > 0)) {
            throw this.noBound(node, 'polar harmonics deep enough to reach the section\'s centre');
        }
        const reach = Math.max(Math.abs(radius.lo), Math.abs(radius.hi));
        const angular = (reach * slope) / rMin;
        const largest = reach * (1 + amplitudes);
        const outside = Math.hypot(1, angular);
        const inside = Math.hypot(Math.max(1, (largest - rMin) / rMin - 1), angular);
        return { lipschitz: Math.max(outside, inside), turning: reach * slope, parameters };
    }

    /** An operation on sections: distances kept, `turning` measured about the operation's own origin. */
    private flatOperation(node: ShapeNode, context: Context): { lipschitz: number; turning: number; parameters: number } {
        const a = node.args;
        const field = (value: unknown, path: string): FieldBound => this.field(value, node, path, context);
        const change = (value: FieldBound): number => this.magnitude(value, null, node);
        const options = (a[1] ?? {}) as Record<string, unknown>;
        switch (node.op) {
            case 'flat.union':
            case 'flat.subtract':
            case 'flat.intersect': {
                const parts = a.map((section) => this.section(section as ShapeNode, context));
                return {
                    lipschitz: Math.max(...parts.map((part) => part.lipschitz)),
                    turning: Math.max(...parts.map((part) => part.turning)),
                    parameters: Math.max(...parts.map((part) => part.parameters)),
                };
            }
            case 'flat.translate': {
                const inner = this.section(a[0] as ShapeNode, context);
                const offset = (a[1] as unknown[]).map((value, index) => field(value, `1.${index}`));
                return {
                    lipschitz: inner.lipschitz,
                    turning: inner.turning + inner.lipschitz * Math.hypot(...offset.map(maxAbs)),
                    parameters: inner.parameters + inner.lipschitz * Math.hypot(...offset.map(change)),
                };
            }
            case 'flat.rotate': {
                const inner = this.section(a[0] as ShapeNode, context);
                return { ...inner, parameters: inner.parameters + inner.turning * (Math.PI / 180) * change(field(options.angle, '1.angle')) };
            }
            case 'flat.offset':
            case 'flat.shell': {
                const inner = this.section(a[0] as ShapeNode, context);
                const name = node.op === 'flat.offset' ? 'distance' : 'thickness';
                return { ...inner, parameters: inner.parameters + change(field(options[name], `1.${name}`)) };
            }
            default:
                throw this.noBound(node, `no bound for '${node.op}'`);
        }
    }

    // -----------------------------------------------------------------------
    // Fields.

    /** A value argument of `owner` at `path`, evaluated over `context`. */
    private field(value: unknown, owner: ShapeNode, path: string, context: Context): FieldBound {
        if (typeof value === 'number') {
            const slot = this.program.nodeSlots.get(owner)?.get(path);
            const current = slot === undefined ? value : this.values[shapeSlotKey(slot)];
            return constant(typeof current === 'number' && Number.isFinite(current) ? current : value);
        }
        if (isShapeNode(value) && value.kind === 'field') {
            return this.fieldOf(value, context);
        }
        throw new NoBound(`a value that is not a number or a field (${String(value)})`);
    }

    private fieldOf(node: ShapeNode, context: Context): FieldBound {
        const a = node.args;
        const f = (index: number): FieldBound => this.field(a[index], node, String(index), context);
        const all = (): FieldBound[] => a.map((_, index) => f(index));
        const options = (index: number): Record<string, unknown> => (a[index] ?? {}) as Record<string, unknown>;
        const option = (name: string, index = 0): FieldBound => this.field(options(index)[name], node, `${index}.${name}`, context);

        switch (node.op) {
            case 'uniform': {
                const name = this.names.get(node);
                const current = name === undefined ? undefined : this.values[name];
                const spec = a[0] as { default: number };
                return constant(typeof current === 'number' && Number.isFinite(current) ? current : spec.default);
            }
            case 'height':
                return { lo: context.box.y[0], hi: context.box.y[1], gr: 0, gy: 1, ga: 0, gc: 0 };
            case 'angle':
                return { lo: -Math.PI, hi: Math.PI, gr: 0, gy: 0, ga: 1, gc: 0 };
            case 'axisDistance':
                return { lo: Math.hypot(absInterval(context.box.x)[0], absInterval(context.box.z)[0]), hi: maxRho(context.box), gr: 1, gy: 0, ga: 0, gc: 0 };
            case 'height01':
                return height01(this.fieldOf(HEIGHT, context), option('halfHeight'));
            case 'world': {
                const inner = this.fieldOf(a[0] as ShapeNode, this.world);
                if (inner.ga > 0) {
                    throw this.noBound(node, 'world() of a field that turns with the scene\'s angle');
                }
                return { lo: inner.lo, hi: inner.hi, gr: 0, gy: 0, ga: 0, gc: context.scale * (Math.hypot(inner.gr, inner.gy) + inner.gc) };
            }

            case 'add':
                return all().reduce(add);
            case 'mul':
                return all().reduce(mul);
            case 'sub':
                return add(f(0), neg(f(1)));
            case 'div':
                return this.div(f(0), f(1), node);
            case 'neg':
                return neg(f(0));
            case 'mix': {
                const [from, to, t] = all();
                return add(from, mul(add(to, neg(from)), t));
            }
            case 'clamp': {
                const [value, low, high] = all();
                return clampBound(value, low, high);
            }
            case 'smoothstep': {
                const [edge0, edge1, value] = all();
                return this.smoothstep(edge0, edge1, value, node);
            }
            case 'pow':
                return this.pow(f(0), f(1), node);
            case 'sin':
            case 'cos':
                return chain([-1, 1], [[f(0), 1]]);
            case 'abs': {
                const value = f(0);
                return chain(absInterval([value.lo, value.hi]), [[value, 1]]);
            }
            case 'min':
                return all().reduce((left, right) => pick(left, right, Math.min));
            case 'max':
                return all().reduce((left, right) => pick(left, right, Math.max));
            case 'remap': {
                const [value, inLow, inHigh, outLow, outHigh] = all();
                const ratio = this.div(add(outHigh, neg(outLow)), add(inHigh, neg(inLow)), node);
                return add(outLow, mul(add(value, neg(inLow)), ratio));
            }

            case 'noise.simplex': {
                const noise = options(0);
                const constantOption = (name: string, path: string, value: unknown): FieldBound => {
                    const bound = this.field(value, node, path, context);
                    if (!isConstant(bound)) {
                        throw this.noBound(node, `a noise ${name} that varies in space`);
                    }
                    return bound;
                };
                const whole = (name: string, path: string, value: unknown): void => {
                    const bound = constantOption(name, path, value);
                    if (!Number.isInteger(bound.lo) || bound.lo < 0) {
                        throw this.noBound(node, `a noise ${name} of ${bound.lo}, not a whole number (the noise seams there)`);
                    }
                };
                if (Array.isArray(noise.period)) {
                    noise.period.forEach((value, index) => whole('period', `0.period.${index}`, value));
                }
                let result: FieldBound;
                if (noise.around !== undefined) {
                    // Sampled at (N·θ/2π, s·y, s·ρ): each partial is the noise's gradient times its factor.
                    whole('around', '0.around', noise.around);
                    const cells = constantOption('around', '0.around', noise.around).lo;
                    const factor = noise.scale === undefined ? 1 : Math.abs(constantOption('scale', '0.scale', noise.scale).lo);
                    result = {
                        lo: -NOISE_RANGE,
                        hi: NOISE_RANGE,
                        gr: NOISE_GRADIENT * factor,
                        gy: NOISE_GRADIENT * factor,
                        ga: NOISE_GRADIENT * cells / (2 * Math.PI),
                        gc: 0,
                    };
                } else {
                    let stretch = 1;
                    if (Array.isArray(noise.scale)) {
                        stretch = Math.max(...noise.scale.map((value, index) => Math.abs(constantOption('scale', `0.scale.${index}`, value).lo)));
                    } else if (noise.scale !== undefined) {
                        stretch = Math.abs(constantOption('scale', '0.scale', noise.scale).lo);
                    }
                    result = { lo: -NOISE_RANGE, hi: NOISE_RANGE, gr: 0, gy: 0, ga: 0, gc: NOISE_GRADIENT * stretch };
                }
                if (noise.rotation !== undefined) {
                    // A rotation that varies in space adds |∂n/∂α|·|∇α| (α in degrees here).
                    const rotation = this.field(noise.rotation, node, '0.rotation', context);
                    result = chain([result.lo, result.hi], [[result, 1], [rotation, NOISE_ROTATION_GRADIENT * Math.PI / 180]]);
                }
                return result;
            }
            case 'thread': {
                // pow(1 − |fract(φ) − ½|·2, crest), φ = y/pitch ∓ θ/2π: slope 2·crest per unit of φ.
                const pitch = option('pitch');
                const crest = options(0).crest === undefined ? constant(1) : option('crest');
                if (!isConstant(pitch) || !isConstant(crest)) {
                    throw this.noBound(node, 'a thread pitch or crest that varies in space');
                }
                if (crest.lo < 1) {
                    throw this.noBound(node, 'a thread crest below 1 (its profile is vertical at the root)');
                }
                const slope = 2 * crest.lo;
                return { lo: 0, hi: 1, gr: 0, gy: slope / Math.max(pitch.lo, 1e-4), ga: slope / (2 * Math.PI), gc: 0 };
            }
            case 'endFade': {
                const halfHeight = option('halfHeight');
                const length = option('length');
                const start = pick(add(halfHeight, neg(length)), constant(0), Math.max);
                const height = this.fieldOf(HEIGHT, context);
                const fade = this.smoothstep(start, halfHeight, chain(absInterval([height.lo, height.hi]), [[height, 1]]), node);
                return add(constant(1), neg(fade));
            }
            case 'curve.y':
                return this.curve(node, context);
            case 'glsl.field':
                throw this.noBound(node, `glsl.field('${String(a[0])}') has no bound`);
            default:
                throw this.noBound(node, `no bound for '${node.op}'`);
        }
    }

    private div(a: FieldBound, b: FieldBound, node: ShapeNode): FieldBound {
        if (b.lo <= 0 && b.hi >= 0) {
            throw this.noBound(node, 'a division by a value that can be 0');
        }
        const nearest = Math.min(Math.abs(b.lo), Math.abs(b.hi));
        const reciprocal: Interval = [1 / b.hi, 1 / b.lo];
        const range = multiplyIntervals([a.lo, a.hi], reciprocal);
        return chain(range, [[a, 1 / nearest], [b, maxAbs(a) / (nearest * nearest)]]);
    }

    private smoothstep(edge0: FieldBound, edge1: FieldBound, value: FieldBound, node: ShapeNode): FieldBound {
        const width = add(edge1, neg(edge0));
        if (width.lo <= 0 && width.hi >= 0) {
            throw this.noBound(node, 'a smoothstep whose edges can meet');
        }
        if (isConstant(edge0) && isConstant(edge1)) {
            // t = clamp((v − e0) / w, 0, 1) over v's range; the cubic's slope 6t(1 − t) over t's.
            const w = edge1.lo - edge0.lo;
            const ends = [(value.lo - edge0.lo) / w, (value.hi - edge0.lo) / w].map((t) => Math.min(1, Math.max(0, t)));
            const t0 = Math.min(...ends);
            const t1 = Math.max(...ends);
            const cubic = (t: number): number => t * t * (3 - 2 * t);
            if (t0 === t1) {
                return constant(cubic(t0));
            }
            const peak = t0 <= 0.5 && t1 >= 0.5 ? 1.5 : Math.max(6 * t0 * (1 - t0), 6 * t1 * (1 - t1));
            return chain([cubic(t0), cubic(t1)], [[value, peak / Math.abs(w)]]);
        }
        // The cubic's slope peaks at 1.5 over the width; each of the three moves it at most that much.
        const slope = 1.5 / Math.min(Math.abs(width.lo), Math.abs(width.hi));
        return chain([0, 1], [[value, slope], [edge0, slope], [edge1, slope]]);
    }

    private pow(base: FieldBound, exponent: FieldBound, node: ShapeNode): FieldBound {
        if (!isConstant(exponent)) {
            throw this.noBound(node, 'a power whose exponent varies in space');
        }
        const e = exponent.lo;
        if (e === 0) {
            return constant(1);
        }
        // GLSL's pow is undefined below 0: the program only meets bases from 0 up.
        const lo = Math.max(base.lo, 0);
        const hi = Math.max(base.hi, 0);
        if (e < 1 && lo <= 0) {
            throw this.noBound(node, `pow(…, ${e}) near 0 (its slope is unbounded there)`);
        }
        const ends = [Math.pow(lo, e), Math.pow(hi, e)];
        const slopes = [Math.abs(e) * Math.pow(lo, e - 1), Math.abs(e) * Math.pow(hi, e - 1)];
        return chain([Math.min(...ends), Math.max(...ends)], [[base, Math.max(...slopes)]]);
    }

    private curve(node: ShapeNode, context: Context): FieldBound {
        const options = node.args[0] as Record<string, unknown>;
        const raw = options.points as Array<[number, number]>;
        const slots = this.program.nodeSlots.get(node);
        const read = (value: number, path: string): number => {
            const slot = slots?.get(path);
            const current = slot === undefined ? undefined : this.values[shapeSlotKey(slot)];
            return typeof current === 'number' && Number.isFinite(current) ? current : value;
        };
        const points: CurvePoint[] = raw.map(([t, value], index) => [read(t, `0.points.${index}.0`), read(value, `0.points.${index}.1`)]);
        const interpolation = (options.interpolation ?? 'smooth') as CurveInterpolation;
        const t = height01(this.fieldOf(HEIGHT, context), this.field(options.halfHeight, node, '0.halfHeight', context));
        // Sampled densely: the curve's range and steepest slope over t's range, with a margin.
        const samples = 1024;
        let lo = Infinity;
        let hi = -Infinity;
        let slope = 0;
        let previous = evaluateCurve(points, interpolation, 0);
        for (let index = 0; index <= samples; index++) {
            const at = index / samples;
            const value = evaluateCurve(points, interpolation, at);
            if (at >= t.lo - 1 / samples && at <= t.hi + 1 / samples) {
                lo = Math.min(lo, value);
                hi = Math.max(hi, value);
            }
            if (index > 0 && at >= t.lo - 1 / samples && at - 1 / samples <= t.hi + 1 / samples) {
                slope = Math.max(slope, Math.abs(value - previous) * samples);
            }
            previous = value;
        }
        if (lo > hi) {
            lo = hi = evaluateCurve(points, interpolation, Math.min(Math.max(t.lo, 0), 1));
        }
        return chain([lo, hi], [[t, slope * 1.05]]);
    }

    // -----------------------------------------------------------------------

    /** |∇f| where it matters: the angular part needs ρ, which only a radial knows. */
    private magnitude(f: FieldBound, rhoMin: number | null, owner: ShapeNode): number {
        return this.magnitudeWith(f, 0, rhoMin, owner);
    }

    /** |∇(radialPart · e_ρ − f)| style magnitude: `radial` is added to the ρ part. */
    private magnitudeWith(f: FieldBound, radial: number, rhoMin: number | null, owner: ShapeNode): number {
        if (f.ga > 0) {
            if (rhoMin === null || !(rhoMin > 0)) {
                throw this.noBound(owner, 'a value that turns with the angle, read where the axis is near');
            }
            return Math.hypot(radial + f.gr, f.gy, f.ga / rhoMin) + f.gc;
        }
        return Math.hypot(radial + f.gr, f.gy) + f.gc;
    }

    private noBound(node: ShapeNode, why: string): NoBound {
        const name = this.names.get(node);
        return new NoBound(name ? `${name}: ${why}` : `${node.op}: ${why}`);
    }

    private idOf(node: ShapeNode): number {
        let id = this.nodeIds.get(node);
        if (id === undefined) {
            id = this.nodeIds.size;
            this.nodeIds.set(node, id);
        }
        return id;
    }
}

const HEIGHT = { __implicitShapeNode: true, kind: 'field', op: 'height', args: [] } as unknown as ShapeNode;

function constant(value: number): FieldBound {
    return { lo: value, hi: value, gr: 0, gy: 0, ga: 0, gc: 0 };
}

function isConstant(f: FieldBound): boolean {
    return f.lo === f.hi && f.gr === 0 && f.gy === 0 && f.ga === 0 && f.gc === 0;
}

/** A function of several fields with range `range`, each partial bounded by its weight. */
function chain(range: Interval, parts: Array<[FieldBound, number]>): FieldBound {
    const result: FieldBound = { lo: range[0], hi: range[1], gr: 0, gy: 0, ga: 0, gc: 0 };
    for (const [part, weight] of parts) {
        result.gr += weight * part.gr;
        result.gy += weight * part.gy;
        result.ga += weight * part.ga;
        result.gc += weight * part.gc;
    }
    return result;
}

function add(a: FieldBound, b: FieldBound): FieldBound {
    return chain([a.lo + b.lo, a.hi + b.hi], [[a, 1], [b, 1]]);
}

function neg(a: FieldBound): FieldBound {
    return chain([-a.hi, -a.lo], [[a, 1]]);
}

function mul(a: FieldBound, b: FieldBound): FieldBound {
    return chain(multiplyIntervals([a.lo, a.hi], [b.lo, b.hi]), [[a, maxAbs(b)], [b, maxAbs(a)]]);
}

/**
 * min or max: the result is one of its inputs at every point, so each part is
 * the larger of theirs, unless the ranges do not overlap and one always wins.
 */
function pick(a: FieldBound, b: FieldBound, choose: (x: number, y: number) => number): FieldBound {
    if (a.lo >= b.hi || b.lo >= a.hi) {
        const aAbove = a.lo >= b.hi;
        return choose(1, 0) === 1 ? (aAbove ? a : b) : (aAbove ? b : a);
    }
    return {
        lo: choose(a.lo, b.lo),
        hi: choose(a.hi, b.hi),
        gr: Math.max(a.gr, b.gr),
        gy: Math.max(a.gy, b.gy),
        ga: Math.max(a.ga, b.ga),
        gc: Math.max(a.gc, b.gc),
    };
}

/** clamp(v, low, high) = min(max(v, low), high). */
function clampBound(value: FieldBound, low: FieldBound, high: FieldBound): FieldBound {
    return pick(pick(value, low, Math.max), high, Math.min);
}

/** clamp(y / 2h + ½, 0, 1), as compile.ts writes it. */
function height01(height: FieldBound, halfHeight: FieldBound): FieldBound {
    if (halfHeight.lo <= 0) {
        throw new NoBound('height01 with a half-height that can be 0');
    }
    const scaled = add(mul(height, chain([1 / (2 * halfHeight.hi), 1 / (2 * halfHeight.lo)], [[halfHeight, 1 / (2 * halfHeight.lo * halfHeight.lo)]])), constant(0.5));
    return clampBound(scaled, constant(0), constant(1));
}

function maxAbs(f: FieldBound): number {
    return Math.max(Math.abs(f.lo), Math.abs(f.hi));
}

function multiplyIntervals(a: Interval, b: Interval): Interval {
    const products = [a[0] * b[0], a[0] * b[1], a[1] * b[0], a[1] * b[1]];
    return [Math.min(...products), Math.max(...products)];
}

/** Where a row's copies are read, each from its own middle: the nearest two, within the row and past its ends. */
function rowInterval([low, high]: Interval, spacing: number, count: number): Interval {
    const past = Math.max(0, Math.max(-low, high) - (0.5 * (Math.max(1, Math.round(count)) - 1)) * spacing);
    const reach = Math.max(spacing / 2, past) + spacing;
    return [-reach, reach];
}

/** A box around `box` and its mirror image in the plane, over every offset in its range. */
function mirroredBox(box: Box, normal: number[], offset: FieldBound): Box {
    const result: Box = { x: [...box.x], y: [...box.y], z: [...box.z] };
    for (const x of box.x) {
        for (const y of box.y) {
            for (const z of box.z) {
                for (const at of [offset.lo, offset.hi]) {
                    const point = [x, y, z];
                    const beyond = x * normal[0] + y * normal[1] + z * normal[2] - at;
                    (['x', 'y', 'z'] as const).forEach((axis, index) => {
                        const image = point[index] - 2 * Math.min(beyond, 0) * normal[index];
                        result[axis] = [Math.min(result[axis][0], image), Math.max(result[axis][1], image)];
                    });
                }
            }
        }
    }
    return result;
}

/** The box of an elongated shape's own points: p − clamp(p, −h, h) per axis, over every h in its range. */
function elongatedBox(box: Box, lengths: Elongation): Box {
    const result: Box = { ...box };
    for (const axis of ['x', 'y', 'z'] as const) {
        const length = lengths[axis];
        if (length) {
            const [lo, hi] = box[axis];
            const least = Math.max(0, length.lo);
            const most = Math.max(0, length.hi);
            result[axis] = [
                lo > 0 ? Math.max(0, lo - most) : Math.min(0, lo + least),
                hi > 0 ? Math.max(0, hi - least) : Math.min(0, hi + most),
            ];
        }
    }
    return result;
}

function absInterval([lo, hi]: Interval): Interval {
    if (lo >= 0) {
        return [lo, hi];
    }
    if (hi <= 0) {
        return [-hi, -lo];
    }
    return [0, Math.max(-lo, hi)];
}

/**
 * The twist's stretch: the largest |(g_xz, g_y + t·a)| over unit g with
 * a ≤ |g_xz|, |g_xz| at most `share` (the child's angular bound over L·ρ;
 * t = |k|·ρ). The quadratic form [[1 + t², t], [t, 1]] on the unit circle
 * peaks at (t + √(t² + 4)) / 2 with |g_xz| = (λ − 1) / √((λ − 1)² + t²), λ its
 * square, and grows toward that peak, so a smaller share caps it there.
 */
function twistStretch(t: number, share: number): number {
    const peak = (t + Math.sqrt(t * t + 4)) / 2;
    const lambda = peak * peak;
    const across = t > 0 ? (lambda - 1) / Math.hypot(lambda - 1, t) : 1;
    if (share >= across) {
        return peak;
    }
    const u = Math.max(share, 0);
    return Math.hypot(u, Math.sqrt(1 - u * u) + t * u);
}

function maxRho(box: Box): number {
    return Math.hypot(Math.max(Math.abs(box.x[0]), Math.abs(box.x[1])), Math.max(Math.abs(box.z[0]), Math.abs(box.z[1])));
}

function maxNorm(box: Box): number {
    return Math.hypot(maxRho(box), Math.max(Math.abs(box.y[0]), Math.abs(box.y[1])));
}

/** Row-major 3×3. */
type Mat3 = number[];

const IDENTITY3: Mat3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];

function multiply(a: Mat3, b: Mat3): Mat3 {
    const out: Mat3 = new Array(9).fill(0);
    for (let row = 0; row < 3; row++) {
        for (let column = 0; column < 3; column++) {
            out[row * 3 + column] = a[row * 3] * b[column] + a[row * 3 + 1] * b[3 + column] + a[row * 3 + 2] * b[6 + column];
        }
    }
    return out;
}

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

/** The box around a box's corners turned by `m`. */
function rotateBox(box: Box, m: Mat3): Box {
    const result: Box = { x: [Infinity, -Infinity], y: [Infinity, -Infinity], z: [Infinity, -Infinity] };
    for (const x of box.x) {
        for (const y of box.y) {
            for (const z of box.z) {
                const point = [m[0] * x + m[1] * y + m[2] * z, m[3] * x + m[4] * y + m[5] * z, m[6] * x + m[7] * y + m[8] * z];
                (['x', 'y', 'z'] as const).forEach((axis, index) => {
                    result[axis] = [Math.min(result[axis][0], point[index]), Math.max(result[axis][1], point[index])];
                });
            }
        }
    }
    return result;
}
