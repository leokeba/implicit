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

/** Where a shape or field is evaluated: its frame's box, and scene units per frame unit. */
interface Context {
    box: Box;
    scale: number;
}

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
            case 'radial':
                return this.radial(node, context);
            case 'sweep':
                return this.sweep(node, context);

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
                // The twist's Jacobian is [R, k·R'q; 0, 1] with |q| = ρ: its largest singular
                // value is (t + √(t² + 4)) / 2 for t = |k|·ρ, k in radians per unit; its inverse
                // has the same, which is how far a world() field inside is stretched.
                const rate = field(options(1).rate, '1.rate');
                if (!isConstant(rate)) {
                    throw this.noBound(node, 'a twist rate that varies in space');
                }
                const reach = maxRho(context.box);
                const t = Math.abs(rate.lo) * (Math.PI / 180) * reach;
                const stretch = (t + Math.sqrt(t * t + 4)) / 2;
                return stretch * this.child(a[0], { box: { ...context.box, x: [-reach, reach], z: [-reach, reach] }, scale: context.scale * stretch });
            }
            case 'mirror': {
                const axis = a[1] as 'x' | 'y' | 'z';
                return this.child(a[0], { ...context, box: { ...context.box, [axis]: absInterval(context.box[axis]) } });
            }
            case 'repeatPolar': {
                const count = field(options(1).count, '1.count');
                if (!isConstant(count)) {
                    throw this.noBound(node, 'a repeat count that varies in space');
                }
                const reach = maxRho(context.box);
                return this.child(a[0], { ...context, box: { ...context.box, x: [-reach, reach], z: [-reach, reach] } });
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
     */
    private section(node: ShapeNode, context: Context): { lipschitz: number; turning: number; parameters: number } {
        if (node.op !== 'polar') {
            throw this.noBound(node, `no bound for the section '${node.op}'`);
        }
        const options = node.args[0] as Record<string, unknown>;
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

function absInterval([lo, hi]: Interval): Interval {
    if (lo >= 0) {
        return [lo, hi];
    }
    if (hi <= 0) {
        return [-hi, -lo];
    }
    return [0, Math.max(-lo, hi)];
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
