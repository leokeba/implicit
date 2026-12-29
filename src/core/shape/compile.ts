/**
 * The shape-program compiler (SHAPE-AUTHORING-PLAN.md, "Compiler").
 *
 * - One GLSL function per shape step (and per shape shared by several
 *   parents). Fields and 2D sections are inlined into the shape function
 *   that uses them, a named or shared one as a local (`float _core`) that is
 *   computed once per frame however often it is read. Names derive from steps.
 * - Every number becomes a slot (`uShapeSlots[i].c`), so the generated code
 *   depends only on structure and the structure hash is the hash of the
 *   code. A value edit uploads slots; a structural edit recompiles.
 * - Fields read the point of the shape that uses them, after every domain
 *   operation above it; `world()` reads the scene point. Every generated
 *   shape function takes both (`_p`, `_w`).
 * - The pick variant (`{ pick: true }`) is the same code with the winner of
 *   every `min`/`max` tracked: each shape step's function leaves in
 *   `_pickStep` the deepest named shape step whose surface won, and
 *   `int mapSceneStep(vec3 p)` returns it. Its slots are the normal
 *   program's, so both bind the same values.
 */

import { buildCurveFunctionGlsl, CURVE_GLSL_HELPERS, type CurveInterpolation } from '../curves';
import { hashString } from '../script-host';
import { shapeSlotExpression } from '../gl/shape-slots';
import { isShapeNode, type Field, type Shape, type ShapeNode, type UniformSpec } from '../../shape-runtime';
import type { ShapeSourceAnalysis, SourceSpan } from './steps';

export interface ShapeProgramInput {
    shape: Shape;
    /** Manifest fields that reference field steps, by field key. */
    fields: Array<{ key: string; field: Field }>;
    /** [const name, value] for every top-level const, in source order. */
    steps: Array<[string, unknown]>;
    analysis: ShapeSourceAnalysis | null;
}

/** Where a slot's number is written, for the UI: null when it comes from opaque code. */
export type ShapeSlotSource =
    | { kind: 'literal'; span: SourceSpan; text: string }
    | { kind: 'value'; name: string; span: SourceSpan; text: string };

export interface ShapeSlot {
    index: number;
    value: number;
    /** The step whose code holds the number, and its argument path there. */
    step: string;
    path: string;
    source: ShapeSlotSource | null;
}

export interface ShapeUniform {
    key: string;
    spec: UniformSpec;
}

/** The pick variant: the program's GLSL with winner tracking, plus `mapSceneStep`. */
export interface CompiledShapePickProgram {
    glsl: string;
    /** Named shape steps by the index `mapSceneStep` returns. */
    steps: string[];
    /** For each pick index, the pick indices of the named shape steps below it (itself included). */
    descendants: number[][];
}

/**
 * A slot whose value the program computes from the others (`bounds.ts`)
 * rather than reads from scene.ts: the smallest radius of an angle-dependent
 * radial or of a polar section with harmonics, below which its distance eases
 * off the axis or the section's centre (see "Distance bounds").
 */
export interface DerivedShapeSlot {
    index: number;
    /** The smallest radius of an angle-dependent `radial` or a `polar` section with harmonics. */
    kind: 'minRadius';
    node: ShapeNode;
}

export interface CompiledShapeProgram {
    /** Generated GLSL: step functions, `mapScene`, and one function per referenced field. */
    glsl: string;
    /** Hash of `glsl`: equal hashes need no recompile. */
    structureHash: string;
    uniforms: ShapeUniform[];
    slots: ShapeSlot[];
    /** For each node, the slot each of its number arguments reads, by argument path ('0.radius'). */
    nodeSlots: Map<ShapeNode, Map<string, number>>;
    derivedSlots: DerivedShapeSlot[];
    /** Manifest field key -> generated `float name(vec3 p)`. */
    fieldFunctions: Record<string, string>;
}

const TAU = '6.28318530718';
const DEGREES = '0.0174532925199';

const RESERVED_UNIFORM_NAMES = new Set([
    'mapScene', 'uShapeSlots', 'attribute', 'const', 'uniform', 'varying', 'layout', 'centroid', 'flat', 'smooth',
    'break', 'continue', 'do', 'for', 'while', 'switch', 'case', 'default', 'if', 'else', 'in', 'out', 'inout',
    'float', 'int', 'void', 'bool', 'true', 'false', 'invariant', 'discard', 'return', 'mat2', 'mat3', 'mat4',
    'vec2', 'vec3', 'vec4', 'ivec2', 'ivec3', 'ivec4', 'bvec2', 'bvec3', 'bvec4', 'uint', 'uvec2', 'uvec3', 'uvec4',
    'lowp', 'mediump', 'highp', 'precision', 'sampler2D', 'sampler3D', 'samplerCube', 'struct', 'input', 'output',
    'filter', 'sample', 'active', 'common', 'partition', 'interface', 'packed', 'superp', 'class', 'union', 'enum',
    'typedef', 'template', 'this', 'goto', 'inline', 'noinline', 'volatile', 'public', 'static', 'extern', 'external',
    'long', 'short', 'double', 'half', 'fixed', 'unsigned', 'namespace', 'using', 'sizeof', 'cast', 'asm', 'resource',
]);

interface Frame {
    /** The using shape's point (vec3 GLSL expression). */
    p: string;
    /** The scene point. */
    w: string;
}

interface Site {
    /** Step (or generated function) the code belongs to, for slot attribution. */
    owner: string;
    path: string;
}

/** One generated function's body: locals, and a cache so a node is evaluated once per frame. */
class Body {
    public readonly lines: string[] = [];
    private readonly cache = new Map<string, string>();
    private readonly names = new Set<string>();
    private counter = 0;

    /** Pick variant: the `_pickStep` value that goes with a shape distance local. */
    public readonly ids = new Map<string, string>();

    public local(type: 'float' | 'vec2' | 'vec3' | 'int', expression: string, prefix = '_l'): string {
        const name = `${prefix}${++this.counter}`;
        this.lines.push(`    ${type} ${name} = ${expression};`);
        return name;
    }

    /** A local named after a step (`_core`, then `_core2` in another frame). */
    public named(base: string, expression: string): string {
        let name = `_${base}`;
        for (let suffix = 2; this.names.has(name); suffix++) {
            name = `_${base}${suffix}`;
        }
        this.names.add(name);
        this.lines.push(`    float ${name} = ${expression};`);
        return name;
    }

    /** A simple expression is used as is; anything else gets a local so it is evaluated once. */
    public once(expression: string): string {
        return /^[A-Za-z_][A-Za-z0-9_]*(\[\d+\]\.[xyzw])?$|^-?\d/.test(expression) ? expression : this.local('float', expression);
    }

    public cached(key: string, make: () => string): string {
        const hit = this.cache.get(key);
        if (hit) {
            return hit;
        }
        const value = make();
        this.cache.set(key, value);
        return value;
    }
}

export function compileShapeProgram(input: ShapeProgramInput): CompiledShapeProgram {
    return new ShapeCompiler(input, false).compile();
}

/** The pick variant of `program` (compiled from the same input), for the viewport's picking. */
export function compileShapePickProgram(input: ShapeProgramInput, program: CompiledShapeProgram): CompiledShapePickProgram {
    const compiler = new ShapeCompiler(input, true);
    const pick = compiler.compile();
    const sameSlots = pick.slots.length === program.slots.length
        && pick.slots.every((slot, index) => slot.step === program.slots[index].step && slot.path === program.slots[index].path);
    if (!sameSlots) {
        throw new Error('The pick variant of the shape program allocated different slots (a compiler bug).');
    }
    return { glsl: pick.glsl, steps: compiler.pickStepNames(), descendants: compiler.pickDescendants() };
}

class ShapeCompiler {
    private readonly stepNames = new Map<ShapeNode, string>();
    private readonly refCounts = new Map<ShapeNode, number>();
    private readonly functionNames = new Map<ShapeNode, string>();
    private readonly nodeIds = new Map<ShapeNode, number>();
    private readonly curveNames = new Map<ShapeNode, string>();
    /** The polygon distance per number of points, GLSL arrays having a fixed length. */
    private readonly polygonNames = new Map<number, string>();
    private readonly usedNames = new Set<string>();
    private readonly output: string[] = [];
    private readonly slots: ShapeSlot[] = [];
    private readonly uniforms: ShapeUniform[] = [];
    private readonly nodeSlots = new Map<ShapeNode, Map<string, number>>();
    private readonly derivedSlots: DerivedShapeSlot[] = [];
    /** The nodes being emitted, innermost last: a number argument belongs to the last. */
    private readonly emitting: ShapeNode[] = [];
    /** Pick variant: named shape steps in pick-index order. */
    private readonly pickNodes: ShapeNode[] = [];

    public constructor(private readonly input: ShapeProgramInput, private readonly pick: boolean) {}

    public pickStepNames(): string[] {
        return this.pickNodes.map((node) => this.stepNames.get(node) as string);
    }

    public pickDescendants(): number[][] {
        const indexOf = new Map(this.pickNodes.map((node, index) => [node, index]));
        return this.pickNodes.map((root) => {
            const found = new Set<number>();
            const seen = new Set<ShapeNode>();
            const visit = (node: ShapeNode): void => {
                if (seen.has(node) || node.kind !== 'shape') {
                    return;
                }
                seen.add(node);
                const index = indexOf.get(node);
                if (index !== undefined) {
                    found.add(index);
                }
                forEachChild(node.args, visit);
            };
            visit(root);
            return [...found].sort((a, b) => a - b);
        });
    }

    public compile(): CompiledShapeProgram {
        this.nameSteps();
        this.countReferences(this.input.shape);
        for (const { field } of this.input.fields) {
            this.countReferences(field);
        }

        const mapBody = new Body();
        const distance = this.emit(this.input.shape, { p: '_p', w: '_p' }, mapBody, { owner: this.ownerOf(this.input.shape), path: '' });
        if (this.pick) {
            mapBody.lines.push(`    _pickStep = ${this.idOf(mapBody, distance)};`);
        }
        this.output.push(renderFunction('float mapScene(vec3 _p)', mapBody, distance));
        if (this.pick) {
            this.output.unshift('int _pickStep = -1;');
            this.output.push('int mapSceneStep(vec3 _p) {\n    mapScene(_p);\n    return _pickStep;\n}');
        }

        const fieldFunctions: Record<string, string> = {};
        for (const { key, field } of this.input.fields) {
            const name = this.uniqueName(`field_${sanitize(key)}`);
            const body = new Body();
            const value = this.emit(field, { p: '_p', w: '_p' }, body, { owner: this.ownerOf(field), path: '' });
            this.output.push(renderFunction(`float ${name}(vec3 _p)`, body, value));
            fieldFunctions[key] = name;
        }

        const parts = [...this.output];
        if (this.curveNames.size > 0) {
            parts.unshift(CURVE_GLSL_HELPERS);
        }
        const glsl = parts.join('\n\n');
        return {
            glsl,
            structureHash: hashString(glsl),
            uniforms: this.uniforms,
            slots: this.slots,
            nodeSlots: this.nodeSlots,
            derivedSlots: this.derivedSlots,
            fieldFunctions,
        };
    }

    // -----------------------------------------------------------------------
    // Steps, uniforms and the DAG.

    private nameSteps(): void {
        for (const [name, value] of this.input.steps) {
            if (!isShapeNode(value) || this.stepNames.has(value)) {
                continue;
            }
            this.stepNames.set(value, name);
            if (value.op === 'uniform') {
                assertUniformName(name);
                this.uniforms.push({ key: name, spec: value.args[0] as UniformSpec });
            }
        }
    }

    private countReferences(root: ShapeNode): void {
        const visit = (node: ShapeNode): void => {
            const count = (this.refCounts.get(node) ?? 0) + 1;
            this.refCounts.set(node, count);
            if (count > 1) {
                return;
            }
            if (node.op === 'uniform') {
                if (!this.stepNames.has(node)) {
                    throw new Error('uniform(...) must be assigned to a top-level const in scene.ts: its name is the uniform\'s name.');
                }
                return;
            }
            forEachChild(node.args, visit);
        };
        visit(root);
    }

    private isTrivial(node: ShapeNode): boolean {
        return node.op === 'uniform' || node.op === 'height' || node.op === 'angle';
    }

    /** Named, or read from several places: a shape gets a function, a field or section a local. */
    private isShared(node: ShapeNode): boolean {
        return !this.isTrivial(node) && (this.stepNames.has(node) || (this.refCounts.get(node) ?? 0) > 1);
    }

    private nodeId(node: ShapeNode): number {
        let id = this.nodeIds.get(node);
        if (id === undefined) {
            id = this.nodeIds.size;
            this.nodeIds.set(node, id);
        }
        return id;
    }

    private ownerOf(node: ShapeNode): string {
        return this.stepNames.get(node) ?? `(${node.op})`;
    }

    private uniqueName(base: string): string {
        let name = base.replace(/_+/g, '_');
        let suffix = 2;
        while (this.usedNames.has(name)) {
            name = `${base}${suffix++}`;
        }
        this.usedNames.add(name);
        return name;
    }

    // -----------------------------------------------------------------------
    // Emission.

    /** A node's value (a distance or a field) at `frame`, as a GLSL float expression. */
    private emit(node: ShapeNode, frame: Frame, body: Body, site: Site, q?: string): string {
        if (!this.isShared(node)) {
            return this.emitInline(node, frame, body, site, q);
        }
        if (node.kind === 'shape') {
            const call = `${this.ensureFunction(node)}(${frame.p}, ${frame.w})`;
            return body.cached(call, () => {
                const distance = body.local('float', call);
                if (this.pick) {
                    body.ids.set(distance, body.local('int', '_pickStep', '_k'));
                }
                return distance;
            });
        }
        const step = this.stepNames.get(node);
        const key = `${this.nodeId(node)}|${frame.p}|${frame.w}|${q ?? ''}`;
        return body.cached(key, () => {
            // A step's numbers belong to the step, wherever it is read from.
            const at = step ? { owner: step, path: '' } : site;
            const value = this.emitInline(node, frame, body, at, q);
            return step ? body.named(sanitize(step), value) : body.local('float', value);
        });
    }

    /** A shape's own function; `site` says where an unnamed one's numbers are written. */
    private ensureFunction(node: ShapeNode, site?: Site): string {
        const existing = this.functionNames.get(node);
        if (existing) {
            return existing;
        }
        const step = this.stepNames.get(node);
        const name = this.uniqueName(`s_${sanitize(step ?? node.op)}`);
        this.functionNames.set(node, name);

        // A named step's pick index is taken before its children's, so parents read first.
        const self = this.pick && step ? this.pickNodes.push(node) - 1 : null;
        const body = new Body();
        const value = this.emitInline(node, { p: '_p', w: '_w' }, body, step ? { owner: step, path: '' } : site ?? { owner: name, path: '' });
        if (this.pick) {
            const id = this.idOf(body, value);
            body.lines.push(self === null || id === '-1'
                ? `    _pickStep = ${self ?? id};`
                : `    _pickStep = ${id} >= 0 ? ${id} : ${self};`);
        }
        this.output.push(renderFunction(`float ${name}(vec3 _p, vec3 _w)`, body, value));
        return name;
    }

    /** Pick variant: a shape distance as a local carrying its winner's id; the normal variant returns it as is. */
    private tag(body: Body, distance: string, id: string): string {
        if (!this.pick) {
            return distance;
        }
        const local = body.ids.has(distance) ? distance : body.local('float', distance);
        body.ids.set(local, id);
        return local;
    }

    private idOf(body: Body, distance: string): string {
        return body.ids.get(distance) ?? '-1';
    }

    /** A number argument: a slot, or a field evaluated at `frame`. */
    private num(value: unknown, frame: Frame, body: Body, site: Site, path: string): string {
        const at = { owner: site.owner, path: joinPath(site.path, path) };
        if (typeof value === 'number') {
            return this.argumentSlot(value, at, path);
        }
        if (isShapeNode(value) && value.kind === 'field') {
            return this.emit(value, frame, body, at);
        }
        throw new Error(`Expected a number or a field at ${at.owner} ${at.path}.`);
    }

    private optionalNum(value: unknown, fallback: string, frame: Frame, body: Body, site: Site, path: string): string {
        return value === undefined ? fallback : this.num(value, frame, body, site, path);
    }

    private vec3(value: unknown, frame: Frame, body: Body, site: Site, path: string): string {
        const components = (value as unknown[]).map((component, index) => this.num(component, frame, body, site, `${path}.${index}`));
        return `vec3(${components.join(', ')})`;
    }

    /** A slot for a number argument of the node being emitted, recorded under its path in that node. */
    private argumentSlot(value: number, site: Site, path: string): string {
        const expression = this.slot(value, site);
        const node = this.emitting[this.emitting.length - 1];
        if (node) {
            const paths = this.nodeSlots.get(node) ?? new Map<string, number>();
            paths.set(path, this.slots.length - 1);
            this.nodeSlots.set(node, paths);
        }
        return expression;
    }

    private slot(value: number, site: Site): string {
        const index = this.slots.length;
        this.slots.push({ index, value, step: site.owner, path: site.path, source: this.slotSource(site) });
        return shapeSlotExpression(index);
    }

    private slotSource(site: Site): ShapeSlotSource | null {
        const step = this.input.analysis?.steps[site.owner];
        const argument = step?.args[site.path];
        if (!argument) {
            return null;
        }
        if (argument.kind === 'literal') {
            return { kind: 'literal', span: argument.span, text: argument.text };
        }
        if (argument.kind === 'ref') {
            const valueStep = this.input.analysis?.steps[argument.name]?.valueLiteral;
            return valueStep ? { kind: 'value', name: argument.name, span: valueStep.span, text: valueStep.text } : null;
        }
        return null;
    }

    private emitInline(node: ShapeNode, frame: Frame, body: Body, site: Site, q?: string): string {
        const value = this.emitOp(node, frame, body, site, q);
        return node.kind === 'shape' && !body.ids.has(value) ? this.tag(body, value, '-1') : value;
    }

    private emitOp(node: ShapeNode, frame: Frame, body: Body, site: Site, q?: string): string {
        this.emitting.push(node);
        try {
            return this.emitOpOf(node, frame, body, site, q);
        } finally {
            this.emitting.pop();
        }
    }

    private emitOpOf(node: ShapeNode, frame: Frame, body: Body, site: Site, q?: string): string {
        const a = node.args;
        const n = (value: unknown, path: string): string => this.num(value, frame, body, site, path);
        const options = (index: number): Record<string, unknown> => (a[index] ?? {}) as Record<string, unknown>;
        const { p } = frame;

        switch (node.op) {
            // Fields ---------------------------------------------------------
            case 'uniform':
                return this.stepNames.get(node) as string;
            case 'height':
                return `${p}.y`;
            case 'angle':
                return `atan(${p}.z, ${p}.x)`;
            case 'axisDistance':
                return `length(${p}.xz)`;
            case 'height01':
                return height01(p, body.once(n(options(0).halfHeight, '0.halfHeight')));
            case 'world':
                return this.emit(a[0] as ShapeNode, { p: frame.w, w: frame.w }, body, { owner: site.owner, path: joinPath(site.path, '0') });
            case 'add':
            case 'mul': {
                const operator = node.op === 'add' ? ' + ' : ' * ';
                return `(${a.map((value, index) => n(value, String(index))).join(operator)})`;
            }
            case 'sub':
                return `(${n(a[0], '0')} - ${n(a[1], '1')})`;
            case 'div':
                return `(${n(a[0], '0')} / ${n(a[1], '1')})`;
            case 'neg':
                return `(-${n(a[0], '0')})`;
            case 'mix':
            case 'clamp':
            case 'smoothstep':
            case 'pow':
            case 'sin':
            case 'cos':
            case 'abs':
                return `${node.op}(${a.map((value, index) => n(value, String(index))).join(', ')})`;
            case 'min':
            case 'max':
                return a.map((value, index) => n(value, String(index)))
                    .reduce((left, right) => `${node.op}(${left}, ${right})`);
            case 'remap': {
                const [value, inLow, inHigh, outLow, outHigh] = a.map((entry, index) => n(entry, String(index)));
                return `(${outLow} + (${value} - ${inLow}) / (${inHigh} - ${inLow}) * (${outHigh} - ${outLow}))`;
            }
            case 'noise.simplex': {
                const { scale, offset, period, rotation, around } = options(0);
                let point: string;
                let periodVector = period === undefined ? null : this.vec3(period, frame, body, site, '0.period');
                if (around !== undefined) {
                    // Around the y axis: θ runs over `around` noise units, tiled to close the seam.
                    const cells = body.once(n(around, '0.around'));
                    const factor = scale === undefined ? '1.0' : body.once(n(scale, '0.scale'));
                    point = `vec3(${cells} * atan(${p}.z, ${p}.x) / ${TAU}, ${p}.y * ${factor}, length(${p}.xz) * ${factor})`;
                    periodVector = periodVector === null ? `vec3(${cells}, 0.0, 0.0)` : `vec3(${cells}, (${periodVector}).yz)`;
                } else {
                    point = p;
                    if (Array.isArray(scale)) {
                        point = `${point} * ${this.vec3(scale, frame, body, site, '0.scale')}`;
                    } else if (scale !== undefined) {
                        point = `${point} * ${n(scale, '0.scale')}`;
                    }
                }
                if (offset !== undefined) {
                    point = `${point} + ${this.vec3(offset, frame, body, site, '0.offset')}`;
                }
                if (periodVector === null && rotation === undefined) {
                    return `simplexNoise(${point})`;
                }
                const alpha = rotation === undefined ? '0.0' : `radians(${n(rotation, '0.rotation')})`;
                return `simplexNoise(${point}, ${periodVector ?? 'vec3(0.0)'}, ${alpha})`;
            }
            case 'thread': {
                const { pitch, crest, handedness } = options(0);
                const sign = handedness === undefined || handedness === 'right'
                    ? '1.0'
                    : handedness === 'left'
                        ? '-1.0'
                        : `(${n(handedness, '0.handedness')} >= 0.5 ? -1.0 : 1.0)`;
                const phase = body.local('float', `${p}.y / max(${n(pitch, '0.pitch')}, 1e-4) - ${sign} * (atan(${p}.z, ${p}.x) / ${TAU})`);
                const wrapped = body.local('float', `abs(fract(${phase}) - 0.5) * 2.0`);
                return `pow(max(1.0 - ${wrapped}, 0.0), max(${this.optionalNum(crest, '1.0', frame, body, site, '0.crest')}, 1e-3))`;
            }
            case 'endFade': {
                const halfHeight = body.once(n(options(0).halfHeight, '0.halfHeight'));
                const length = n(options(0).length, '0.length');
                return `(1.0 - smoothstep(max(${halfHeight} - ${length}, 0.0), ${halfHeight}, abs(${p}.y)))`;
            }
            case 'curve.y': {
                const curve = options(0);
                const name = this.ensureCurve(node, curve, site);
                return `${name}(${height01(p, body.once(n(curve.halfHeight, '0.halfHeight')))})`;
            }
            case 'glsl.field': {
                const name = a[0] as string;
                const fieldOptions = options(1);
                if (fieldOptions.space !== 'surface') {
                    return `${name}(${p})`;
                }
                const halfHeight = n(fieldOptions.halfHeight, '1.halfHeight');
                return `${name}(vec2(fract(atan(${p}.z, ${p}.x) / ${TAU} + 1.0), ${height01(p, halfHeight)}))`;
            }

            // Shapes ---------------------------------------------------------
            case 'cylinder':
                return `sdCappedCylinder(${p}, ${n(options(0).halfHeight, '0.halfHeight')}, ${n(options(0).radius, '0.radius')})`;
            case 'roundCylinder': {
                const rounding = body.once(n(options(0).rounding, '0.rounding'));
                const d = body.local('vec2', `vec2(length(${p}.xz) - ${n(options(0).radius, '0.radius')} + ${rounding}, abs(${p}.y) - ${n(options(0).halfHeight, '0.halfHeight')} + ${rounding})`, '_d');
                return `(min(max(${d}.x, ${d}.y), 0.0) + length(max(${d}, 0.0)) - ${rounding})`;
            }
            case 'sphere':
                return `(length(${p}) - ${n(options(0).radius, '0.radius')})`;
            case 'box': {
                const box = options(0);
                const halfSize = this.vec3(box.halfSize, frame, body, site, '0.halfSize');
                if (box.rounding === undefined) {
                    return `sdBox(${p}, ${halfSize})`;
                }
                const rounding = body.once(n(box.rounding, '0.rounding'));
                return `sdRoundBox(${p}, ${halfSize} - ${rounding}, ${rounding})`;
            }
            case 'torus':
                return `sdTorus(${p}, vec2(${n(options(0).radius, '0.radius')}, ${n(options(0).thickness, '0.thickness')}))`;
            case 'cone': {
                const cone = options(0);
                return `sdCappedCone(${p}, ${n(cone.halfHeight, '0.halfHeight')}, ${n(cone.bottomRadius, '0.bottomRadius')}, ${n(cone.topRadius, '0.topRadius')})`;
            }
            case 'capsule': {
                const radius = body.once(n(options(0).radius, '0.radius'));
                const reach = body.local('float', `max(${n(options(0).halfHeight, '0.halfHeight')} - ${radius}, 0.0)`);
                return `sdVerticalCapsule(${p} + vec3(0.0, ${reach}, 0.0), 2.0 * ${reach}, ${radius})`;
            }
            case 'plane': {
                const normal = `normalize(${this.vec3(options(0).normal, frame, body, site, '0.normal')})`;
                return `(dot(${p}, ${normal}) - ${this.optionalNum(options(0).offset, '0.0', frame, body, site, '0.offset')})`;
            }
            case 'segment':
            case 'roundCone':
            case 'bezierTube': {
                const names = node.op === 'bezierTube' ? ['from', 'control', 'to'] : ['from', 'to'];
                const points = names.map((name) => this.vec3(options(0)[name], frame, body, site, `0.${name}`)).join(', ');
                switch (node.op) {
                    case 'segment':
                        return `sdCapsule(${p}, ${points}, ${n(options(0).radius, '0.radius')})`;
                    case 'roundCone':
                        return `sdRoundCone(${p}, ${points}, ${n(options(0).fromRadius, '0.fromRadius')}, ${n(options(0).toRadius, '0.toRadius')})`;
                    default:
                        return `sdBezierTube(${p}, ${points}, ${n(options(0).thickness, '0.thickness')})`;
                }
            }
            case 'boxFrame':
                return `sdBoxFrame(${p}, ${this.vec3(options(0).halfSize, frame, body, site, '0.halfSize')}, ${n(options(0).thickness, '0.thickness')})`;
            case 'octahedron':
                return `sdOctahedron(${p}, ${n(options(0).radius, '0.radius')})`;
            case 'pyramid':
                return `sdPyramid(${p}, ${n(options(0).halfHeight, '0.halfHeight')}, ${n(options(0).halfWidth, '0.halfWidth')})`;
            case 'arcTube': {
                // The distance to the arc in its plane and the height above it, at right angles.
                const half = body.local('float', `0.5 * ${DEGREES} * clamp(${n(options(0).angle, '0.angle')}, 0.0, 360.0)`);
                const inPlane = `sdArc(${p}.zx, vec2(sin(${half}), cos(${half})), ${n(options(0).radius, '0.radius')}, 0.0)`;
                return `(length(vec2(${inPlane}, ${p}.y)) - ${n(options(0).thickness, '0.thickness')})`;
            }
            case 'radial': {
                const radius = n(options(0).radius, '0.radius');
                const halfHeight = n(options(0).halfHeight, '0.halfHeight');
                if (!dependsOnAngle(options(0).radius)) {
                    return `max(length(${p}.xz) - ${radius}, abs(${p}.y) - ${halfHeight})`;
                }
                // A radius that turns with the angle stretches the distance by 1/ρ near the axis.
                // Inside the smallest radius rMin (a derived slot) the radius eases to rMin on the
                // axis, so the distance keeps a bound; the surface, at ρ ≥ rMin, is unchanged.
                const index = this.slots.length;
                this.slots.push({ index, value: 0, step: site.owner, path: joinPath(site.path, '~minRadius'), source: null });
                this.derivedSlots.push({ index, kind: 'minRadius', node });
                const rho = body.local('float', `length(${p}.xz)`);
                const r = body.local('float', radius);
                const rMin = shapeSlotExpression(index);
                const eased = body.local('float', `${rho} < ${rMin} ? ${rMin} + (${r} - ${rMin}) * ${rho} / ${rMin} : ${r}`);
                return `max(${rho} - ${eased}, abs(${p}.y) - ${halfHeight})`;
            }
            case 'sweep': {
                const sweep = options(1);
                const orbit = (sweep.orbit ?? null) as Record<string, unknown> | null;
                const t = body.local('float', height01(p, body.once(n(sweep.halfHeight, '1.halfHeight'))));
                const turns = orbit ? n(orbit.turns, '1.orbit.turns') : '0.0';
                const phase = body.local('float', `(${t} - 0.5) * ${TAU} * ${turns}`);
                const centre = orbit ? `${n(orbit.radius, '1.orbit.radius')} * vec2(cos(${phase}), sin(${phase}))` : 'vec2(0.0)';
                const section = body.local('vec2', `${p}.xz - ${centre}`, '_q');
                if (sweep.spin !== undefined) {
                    body.lines.push(`    ${section} *= rot2(${phase} * ${n(sweep.spin, '1.spin')});`);
                }
                return this.emit(a[0] as ShapeNode, frame, body, { owner: site.owner, path: joinPath(site.path, '0') }, section);
            }
            case 'extrude': {
                const section = body.local('vec2', `${p}.xz`, '_q');
                const distance = this.emit(a[0] as ShapeNode, frame, body, { owner: site.owner, path: joinPath(site.path, '0') }, section);
                const d = body.local('vec2', `vec2(${distance}, abs(${p}.y) - ${n(options(1).halfHeight, '1.halfHeight')})`, '_d');
                return `(min(max(${d}.x, ${d}.y), 0.0) + length(max(${d}, 0.0)))`;
            }
            case 'revolve': {
                const at = { owner: site.owner, path: joinPath(site.path, '0') };
                if (options(1).angle === undefined) {
                    const section = body.local('vec2', `vec2(length(${p}.xz), ${p}.y)`, '_q');
                    return this.emit(a[0] as ShapeNode, frame, body, at, section);
                }
                // Between the ends, the section at the point's own angle, or the nearer end if that
                // is closer. Past them, the nearest point is on an end: the section in that end's
                // plane and the distance from it. From 360 on, "past" is never reached.
                const angle = body.once(n(options(1).angle, '1.angle'));
                const half = body.local('float', `${angle} >= 360.0 ? 4.0 : 0.5 * ${DEGREES} * max(${angle}, 0.0)`);
                const rho = body.local('float', `length(${p}.xz)`);
                const past = body.local('float', `abs(atan(${p}.z, ${p}.x)) - ${half}`);
                const section = body.local('vec2', `vec2(${past} > 0.0 ? ${rho} * cos(${past}) : ${rho}, ${p}.y)`, '_q');
                const d = body.once(this.emit(a[0] as ShapeNode, frame, body, at, section));
                return `(${past} > 0.0 ? length(vec2(${rho} * sin(${past}), max(max(${d}, -${section}.x), 0.0))) : ${half} > 3.5 ? ${d} : max(${d}, -${rho} * sin(min(-${past}, 0.25 * ${TAU}))))`;
            }
            case 'translate': {
                const moved = body.local('vec3', `${p} - ${this.vec3(a[1], frame, body, site, '1')}`, '_p');
                return this.emit(a[0] as ShapeNode, { p: moved, w: frame.w }, body, { owner: site.owner, path: joinPath(site.path, '0') });
            }
            case 'union':
            case 'subtract':
            case 'intersect':
            case 'flat.union':
            case 'flat.subtract':
            case 'flat.intersect':
            case 'smoothUnion':
            case 'smoothSubtract':
            case 'smoothIntersect':
            case 'roundUnion':
            case 'roundSubtract':
            case 'roundIntersect': {
                const family = node.op.startsWith('smooth') ? 'smooth' : node.op.startsWith('round') ? 'round' : null;
                const first = family ? 1 : 0;
                const blend = family === 'smooth'
                    ? body.local('float', `max(${n(options(0).blend, '0.blend')}, 1e-5)`)
                    : family === 'round' ? body.local('float', `max(${n(options(0).radius, '0.radius')}, 0.0)`) : '';
                const distances = a.slice(first).map((shape, index) => this.emit(shape as ShapeNode, frame, body, { owner: site.owner, path: joinPath(site.path, String(first + index)) }, q));
                const kind = family ? node.op.slice(family.length).toLowerCase() : node.op.replace('flat.', '');
                const combine = (left: string, right: string): string => {
                    switch (kind) {
                        case 'union':
                            return family === 'smooth' ? `opSmoothUnion(${left}, ${right}, ${blend})` : family === 'round' ? `opRoundUnion(${left}, ${right}, ${blend})` : `min(${left}, ${right})`;
                        case 'subtract':
                            return family === 'smooth' ? `opSmoothSubtraction(${right}, ${left}, ${blend})` : family === 'round' ? `opRoundSubtraction(${left}, ${right}, ${blend})` : `max(${left}, -${right})`;
                        default:
                            return family === 'smooth' ? `opSmoothIntersection(${left}, ${right}, ${blend})` : family === 'round' ? `opRoundIntersection(${left}, ${right}, ${blend})` : `max(${left}, ${right})`;
                    }
                };
                if (!this.pick || node.kind === 'shape2d') {
                    return distances.reduce(combine);
                }
                // The winner: the nearer shape of a union, the cutter where it cuts, the farther of an intersection.
                let distance = distances[0];
                let id = this.idOf(body, distance);
                for (const next of distances.slice(1)) {
                    const wins = kind === 'union' ? `${next} < ${distance}` : kind === 'subtract' ? `-${next} > ${distance}` : `${next} > ${distance}`;
                    const nextId = body.local('int', `${wins} ? ${this.idOf(body, next)} : ${id}`, '_k');
                    distance = body.local('float', combine(distance, next));
                    id = nextId;
                }
                body.ids.set(distance, id);
                return distance;
            }
            case 'shell':
            case 'flat.shell': {
                const distance = this.emit(a[0] as ShapeNode, frame, body, { owner: site.owner, path: joinPath(site.path, '0') }, q);
                return this.tag(body, `(abs(${distance}) - ${n(options(1).thickness, '1.thickness')})`, this.idOf(body, distance));
            }
            case 'offset':
            case 'flat.offset': {
                const distance = this.emit(a[0] as ShapeNode, frame, body, { owner: site.owner, path: joinPath(site.path, '0') }, q);
                return this.tag(body, `(${distance} - ${n(options(1).distance, '1.distance')})`, this.idOf(body, distance));
            }
            case 'scale': {
                if (Array.isArray(a[1])) {
                    const factors = body.local('vec3', this.vec3(a[1], frame, body, site, '1'), '_s');
                    const scaled = body.local('vec3', `${p} / ${factors}`, '_p');
                    const distance = this.emit(a[0] as ShapeNode, { p: scaled, w: frame.w }, body, { owner: site.owner, path: joinPath(site.path, '0') });
                    return this.tag(body, `(${distance} * min(${factors}.x, min(${factors}.y, ${factors}.z)))`, this.idOf(body, distance));
                }
                const factor = body.once(n(a[1], '1'));
                const scaled = body.local('vec3', `${p} / ${factor}`, '_p');
                const distance = this.emit(a[0] as ShapeNode, { p: scaled, w: frame.w }, body, { owner: site.owner, path: joinPath(site.path, '0') });
                return this.tag(body, `(${distance} * ${factor})`, this.idOf(body, distance));
            }
            case 'rotate': {
                // The point turns back by each angle: z first, as the shape turned about x first.
                const angles = options(1);
                const rotated = body.local('vec3', p, '_p');
                for (const [axis, plane] of [['z', 'xy'], ['y', 'zx'], ['x', 'yz']] as const) {
                    if (angles[axis] !== undefined) {
                        body.lines.push(`    ${rotated}.${plane} = rot2(${n(angles[axis], `1.${axis}`)} * ${DEGREES}) * ${rotated}.${plane};`);
                    }
                }
                return this.emit(a[0] as ShapeNode, { p: rotated, w: frame.w }, body, { owner: site.owner, path: joinPath(site.path, '0') });
            }
            case 'twist': {
                // The point turns back by the angle at its height, as rotate's y does.
                const twisted = body.local('vec3', p, '_p');
                body.lines.push(`    ${twisted}.zx = rot2(${n(options(1).rate, '1.rate')} * ${DEGREES} * ${p}.y) * ${twisted}.zx;`);
                return this.emit(a[0] as ShapeNode, { p: twisted, w: frame.w }, body, { owner: site.owner, path: joinPath(site.path, '0') });
            }
            case 'mirror': {
                const axis = a[1] as string;
                const mirrored = body.local('vec3', p, '_p');
                body.lines.push(`    ${mirrored}.${axis} = abs(${mirrored}.${axis});`);
                return this.emit(a[0] as ShapeNode, { p: mirrored, w: frame.w }, body, { owner: site.owner, path: joinPath(site.path, '0') });
            }
            case 'mirrorAcross': {
                const normal = body.local('vec3', `normalize(${this.vec3(options(1).normal, frame, body, site, '1.normal')})`);
                const offset = this.optionalNum(options(1).offset, '0.0', frame, body, site, '1.offset');
                const mirrored = body.local('vec3', `${p} - 2.0 * min(dot(${p}, ${normal}) - ${offset}, 0.0) * ${normal}`, '_p');
                return this.emit(a[0] as ShapeNode, { p: mirrored, w: frame.w }, body, { owner: site.owner, path: joinPath(site.path, '0') });
            }
            case 'elongate': {
                const lengths = options(1);
                const drawn = body.local('vec3', p, '_p');
                for (const axis of ['x', 'y', 'z'] as const) {
                    if (lengths[axis] !== undefined) {
                        const half = body.local('float', `max(${n(lengths[axis], `1.${axis}`)}, 0.0)`);
                        body.lines.push(`    ${drawn}.${axis} -= clamp(${drawn}.${axis}, -${half}, ${half});`);
                    }
                }
                return this.emit(a[0] as ShapeNode, { p: drawn, w: frame.w }, body, { owner: site.owner, path: joinPath(site.path, '0') });
            }
            case 'repeatPolar': {
                // The copy in the point's sector and the one in the nearer neighbouring sector:
                // folding to one copy alone jumps at sector edges unless the shape is symmetric
                // there, and the nearer two keep the distance continuous.
                const sector = body.local('float', `${TAU} / max(${n(options(1).count, '1.count')}, 1.0)`);
                const rho = body.local('float', `length(${p}.xz)`);
                const turn = body.local('float', `atan(${p}.z, ${p}.x)`);
                const local = body.local('float', `${turn} - floor(${turn} / ${sector} + 0.5) * ${sector}`);
                const near = body.local('float', `${local} - (${local} < 0.0 ? -${sector} : ${sector})`);
                const first = body.local('vec3', `vec3(${rho} * cos(${local}), ${p}.y, ${rho} * sin(${local}))`, '_p');
                const second = body.local('vec3', `vec3(${rho} * cos(${near}), ${p}.y, ${rho} * sin(${near}))`, '_p');
                const at = { owner: site.owner, path: joinPath(site.path, '0') };
                const d1 = this.emit(a[0] as ShapeNode, { p: first, w: frame.w }, body, at);
                const d2 = this.emit(a[0] as ShapeNode, { p: second, w: frame.w }, body, at);
                if (!this.pick) {
                    return `min(${d1}, ${d2})`;
                }
                const id = body.local('int', `${d2} < ${d1} ? ${this.idOf(body, d2)} : ${this.idOf(body, d1)}`, '_k');
                return this.tag(body, `min(${d1}, ${d2})`, id);
            }
            case 'repeatLinear': {
                // The nearest copy and the next one over, as for repeatPolar.
                const axis = a[1] as string;
                const spacing = body.local('float', `max(${n(options(2).spacing, '2.spacing')}, 1e-6)`);
                const last = body.local('float', `0.5 * (max(floor(${n(options(2).count, '2.count')} + 0.5), 1.0) - 1.0)`);
                const nearest = body.local('float', `clamp(floor(${p}.${axis} / ${spacing} + ${last} + 0.5) - ${last}, -${last}, ${last})`);
                const next = body.local('float', `clamp(${nearest} + (${p}.${axis} < ${nearest} * ${spacing} ? -1.0 : 1.0), -${last}, ${last})`);
                const first = body.local('vec3', p, '_p');
                const second = body.local('vec3', p, '_p');
                body.lines.push(`    ${first}.${axis} -= ${nearest} * ${spacing};`, `    ${second}.${axis} -= ${next} * ${spacing};`);
                const at = { owner: site.owner, path: joinPath(site.path, '0') };
                const d1 = this.emit(a[0] as ShapeNode, { p: first, w: frame.w }, body, at);
                const d2 = this.emit(a[0] as ShapeNode, { p: second, w: frame.w }, body, at);
                if (!this.pick) {
                    return `min(${d1}, ${d2})`;
                }
                const id = body.local('int', `${d2} < ${d1} ? ${this.idOf(body, d2)} : ${this.idOf(body, d1)}`, '_k');
                return this.tag(body, `min(${d1}, ${d2})`, id);
            }
            case 'repeatGrid': {
                // As repeatLinear, on each axis: the nearest copy and the next one over, so up to
                // eight. Where an axis has no next one, the copies that differ only there are skipped.
                const spacing = body.local('vec3', `max(${this.vec3(options(1).spacing, frame, body, site, '1.spacing')}, 1e-6)`);
                const last = body.local('vec3', `0.5 * (max(floor(${this.vec3(options(1).count, frame, body, site, '1.count')} + 0.5), 1.0) - 1.0)`);
                const nearest = body.local('vec3', `clamp(floor(${p} / ${spacing} + ${last} + 0.5) - ${last}, -${last}, ${last})`);
                const next = body.local('vec3', `clamp(${nearest} + 2.0 * step(${nearest} * ${spacing}, ${p}) - 1.0, -${last}, ${last})`);
                const copy = this.ensureFunction(a[0] as ShapeNode, { owner: site.owner, path: joinPath(site.path, '0') });
                const distance = body.local('float', '1e20');
                const id = this.pick ? body.local('int', '-1', '_k') : null;
                body.lines.push(
                    '    for (int _i = 0; _i < 8; _i++) {',
                    '        bvec3 _far = bvec3((_i & 1) != 0, (_i & 2) != 0, (_i & 4) != 0);',
                    `        vec3 _cell = mix(${nearest}, ${next}, _far);`,
                    `        if ((_far.x && _cell.x == ${nearest}.x) || (_far.y && _cell.y == ${nearest}.y) || (_far.z && _cell.z == ${nearest}.z)) continue;`,
                    `        float _copy = ${copy}(${p} - _cell * ${spacing}, ${frame.w});`,
                    `        if (_copy < ${distance}) {`,
                    `            ${distance} = _copy;`,
                    ...(id ? [`            ${id} = _pickStep;`] : []),
                    '        }',
                    '    }',
                );
                return id ? this.tag(body, distance, id) : distance;
            }
            case 'displace': {
                const distance = this.emit(a[0] as ShapeNode, frame, body, { owner: site.owner, path: joinPath(site.path, '0') });
                return this.tag(body, `(${distance} + ${n(a[1], '1')})`, this.idOf(body, distance));
            }
            case 'clipY': {
                const distance = this.emit(a[0] as ShapeNode, frame, body, { owner: site.owner, path: joinPath(site.path, '0') });
                const clip = options(1);
                const plane = 'halfHeight' in clip
                    ? `abs(${p}.y) - ${n(clip.halfHeight, '1.halfHeight')}`
                    : `max(${n(clip.min, '1.min')} - ${p}.y, ${p}.y - ${n(clip.max, '1.max')})`;
                if (!this.pick) {
                    return `max(${distance}, ${plane})`;
                }
                // The cut faces belong to the step that clips.
                const planeLocal = body.local('float', plane);
                const id = body.local('int', `${distance} >= ${planeLocal} ? ${this.idOf(body, distance)} : -1`, '_k');
                return this.tag(body, `max(${distance}, ${planeLocal})`, id);
            }

            // 2D shapes ------------------------------------------------------
            case 'circle':
                return `(length(${sectionPoint(q)}) - ${n(options(0).radius, '0.radius')})`;
            case 'ellipse': {
                const [halfX, halfY] = (options(0).halfSize as unknown[]).map((value, index) => n(value, `0.halfSize.${index}`));
                return `sdEllipse(${sectionPoint(q)}, vec2(${halfX}, ${halfY}))`;
            }
            case 'regularPolygon': {
                // A star whose valleys lie on the edges between its tips.
                const sides = body.local('float', `max(floor(${n(options(0).sides, '0.sides')} + 0.5), 3.0)`);
                const radius = body.once(n(options(0).radius, '0.radius'));
                return `sdStarTips(${sectionPoint(q)}, ${sides}, ${radius}, ${radius} * cos(0.5 * ${TAU} / ${sides}))`;
            }
            case 'star':
                return `sdStarTips(${sectionPoint(q)}, max(floor(${n(options(0).points, '0.points')} + 0.5), 2.0), ${n(options(0).radius, '0.radius')}, ${n(options(0).innerRadius, '0.innerRadius')})`;
            case 'ring':
                return `(abs(length(${sectionPoint(q)}) - ${n(options(0).radius, '0.radius')}) - ${n(options(0).thickness, '0.thickness')})`;
            case 'arc': {
                const half = body.local('float', `0.5 * ${DEGREES} * clamp(${n(options(0).angle, '0.angle')}, 0.0, 360.0)`);
                return `sdArc(${sectionPoint(q)}.yx, vec2(sin(${half}), cos(${half})), ${n(options(0).radius, '0.radius')}, ${n(options(0).thickness, '0.thickness')})`;
            }
            case 'trapezoid': {
                const shape = options(0);
                return `sdTrapezoid(${sectionPoint(q)}, ${n(shape.bottomHalfWidth, '0.bottomHalfWidth')}, ${n(shape.topHalfWidth, '0.topHalfWidth')}, ${n(shape.halfHeight, '0.halfHeight')})`;
            }
            case 'flat.translate': {
                const [x, y] = (a[1] as unknown[]).map((value, index) => n(value, `1.${index}`));
                const moved = body.local('vec2', `${sectionPoint(q)} - vec2(${x}, ${y})`, '_q');
                return this.emit(a[0] as ShapeNode, frame, body, { owner: site.owner, path: joinPath(site.path, '0') }, moved);
            }
            case 'flat.rotate': {
                const turned = body.local('vec2', `rot2(${n(options(1).angle, '1.angle')} * ${DEGREES}) * ${sectionPoint(q)}`, '_q');
                return this.emit(a[0] as ShapeNode, frame, body, { owner: site.owner, path: joinPath(site.path, '0') }, turned);
            }
            case 'rect': {
                const at = sectionPoint(q);
                const rect = options(0);
                const [halfX, halfY] = (rect.halfSize as unknown[]).map((value, index) => n(value, `0.halfSize.${index}`));
                const rounding = rect.rounding === undefined ? null : body.once(n(rect.rounding, '0.rounding'));
                const d = body.local('vec2', `abs(${at}) - vec2(${halfX}, ${halfY})${rounding ? ` + ${rounding}` : ''}`, '_d');
                return `(min(max(${d}.x, ${d}.y), 0.0) + length(max(${d}, 0.0))${rounding ? ` - ${rounding}` : ''})`;
            }
            case 'polygon': {
                const at = sectionPoint(q);
                const points = options(0).points as unknown[][];
                const corners = points.map((point, index) => `vec2(${point.map((value, axis) => n(value, `0.points.${index}.${axis}`)).join(', ')})`);
                return `${this.ensurePolygon(points.length)}(${at}, vec2[${points.length}](${corners.join(', ')}))`;
            }
            case 'polar': {
                sectionPoint(q);
                const polar = options(0);
                const harmonics = (polar.harmonics ?? []) as unknown[][];
                const radius = n(polar.radius, '0.radius');
                if (harmonics.length === 0) {
                    return `(length(${q}) - ${radius})`;
                }
                const sectionAngle = body.local('float', `atan(${q}.y, ${q}.x)`);
                const terms = harmonics.map((harmonic, index) => {
                    const at = `0.harmonics.${index}`;
                    return `${n(harmonic[1], `${at}.1`)} * cos(${n(harmonic[0], `${at}.0`)} * ${sectionAngle} + ${n(harmonic[2], `${at}.2`)})`;
                });
                // As in radial: inside the section's smallest radius (a derived slot) the
                // harmonics ease off towards the centre, so the angular slope stays bounded
                // there; the outline, at |q| ≥ that radius, is unchanged.
                const index = this.slots.length;
                this.slots.push({ index, value: 0, step: site.owner, path: joinPath(site.path, '~minRadius'), source: null });
                this.derivedSlots.push({ index, kind: 'minRadius', node });
                const length = body.local('float', `length(${q})`);
                const r = body.local('float', `${radius} * (1.0 + ${terms.join(' + ')})`);
                const rMin = shapeSlotExpression(index);
                return `(${length} - (${length} < ${rMin} ? ${rMin} + (${r} - ${rMin}) * ${length} / ${rMin} : ${r}))`;
            }
            default:
                throw new Error(`The shape compiler does not know '${node.op}'.`);
        }
    }

    /** The exact distance to a polygon of `count` corners: the nearest edge, negative inside by crossings. */
    private ensurePolygon(count: number): string {
        const existing = this.polygonNames.get(count);
        if (existing) {
            return existing;
        }
        const name = this.uniqueName(`c_polygon${count}`);
        this.polygonNames.set(count, name);
        this.output.push([
            `float ${name}(vec2 _q, vec2 _v[${count}]) {`,
            '    float _d = 1e20;',
            '    float _s = 1.0;',
            `    for (int _i = 0, _j = ${count - 1}; _i < ${count}; _j = _i, _i++) {`,
            '        vec2 _e = _v[_j] - _v[_i];',
            '        vec2 _w = _q - _v[_i];',
            '        vec2 _b = _w - _e * clamp(dot(_w, _e) / max(dot(_e, _e), 1e-12), 0.0, 1.0);',
            '        _d = min(_d, dot(_b, _b));',
            '        bvec3 _c = bvec3(_q.y >= _v[_i].y, _q.y < _v[_j].y, _e.x * _w.y > _e.y * _w.x);',
            '        if (all(_c) || !any(_c)) _s = -_s;',
            '    }',
            '    return _s * sqrt(_d);',
            '}',
        ].join('\n'));
        return name;
    }

    private ensureCurve(node: ShapeNode, curve: Record<string, unknown>, site: Site): string {
        const existing = this.curveNames.get(node);
        if (existing) {
            return existing;
        }
        const name = this.uniqueName(`c_${sanitize(this.stepNames.get(node) ?? site.owner)}`);
        this.curveNames.set(node, name);
        const points = curve.points as Array<[number, number]>;
        const tExpressions = points.map(([t], index) => this.argumentSlot(t, { owner: site.owner, path: joinPath(site.path, `0.points.${index}.0`) }, `0.points.${index}.0`));
        const valueExpressions = points.map(([, value], index) => this.argumentSlot(value, { owner: site.owner, path: joinPath(site.path, `0.points.${index}.1`) }, `0.points.${index}.1`));
        const interpolation = (curve.interpolation ?? 'smooth') as CurveInterpolation;
        this.output.push(buildCurveFunctionGlsl(name, tExpressions, valueExpressions, interpolation));
        return name;
    }
}

/** A section's own point, which the shape that carries it provides. */
function sectionPoint(q: string | undefined): string {
    if (!q) {
        throw new Error('A 2D section can only be used inside sweep(...), extrude(...) or revolve(...).');
    }
    return q;
}

/** Whether a value reads the angle about its frame's axis (`world()` reads another frame). */
function dependsOnAngle(value: unknown): boolean {
    if (!isShapeNode(value)) {
        if (Array.isArray(value)) {
            return value.some(dependsOnAngle);
        }
        return Boolean(value && typeof value === 'object') && Object.values(value as object).some(dependsOnAngle);
    }
    switch (value.op) {
        case 'angle':
        case 'thread':
            return true;
        case 'noise.simplex':
            return (value.args[0] as Record<string, unknown> | undefined)?.around !== undefined || value.args.some(dependsOnAngle);
        case 'glsl.field':
            return (value.args[1] as Record<string, unknown> | undefined)?.space === 'surface';
        case 'world':
        case 'uniform':
            return false;
        default:
            return value.args.some(dependsOnAngle);
    }
}

function height01(p: string, halfHeight: string): string {
    return `clamp(${p}.y / (2.0 * ${halfHeight}) + 0.5, 0.0, 1.0)`;
}

function renderFunction(signature: string, body: Body, value: string): string {
    return [`${signature} {`, ...body.lines, `    return ${value};`, '}'].join('\n');
}

function forEachChild(value: unknown, visit: (node: ShapeNode) => void): void {
    if (isShapeNode(value)) {
        visit(value);
        return;
    }
    if (Array.isArray(value)) {
        value.forEach((entry) => forEachChild(entry, visit));
        return;
    }
    if (value && typeof value === 'object') {
        Object.values(value).forEach((entry) => forEachChild(entry, visit));
    }
}

function joinPath(prefix: string, segment: string): string {
    return prefix ? `${prefix}.${segment}` : segment;
}

function sanitize(name: string): string {
    const cleaned = name.replace(/[^A-Za-z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
    return cleaned || 'node';
}

function assertUniformName(name: string): void {
    const problem = describeUniformNameProblem(name);
    if (problem) {
        throw new Error(problem);
    }
}

/** Why `name` cannot name a uniform (it is also its GLSL name), or null. */
export function describeUniformNameProblem(name: string): string | null {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name) || name.includes('__') || name.startsWith('gl_') || RESERVED_UNIFORM_NAMES.has(name)) {
        return `'${name}' cannot be a uniform name: it is reserved in GLSL or not a GLSL identifier.`;
    }
    if (/^(s|c|field)_/.test(name)) {
        return `'${name}' cannot be a uniform name: the prefixes s_, c_ and field_ are kept for generated functions.`;
    }
    return null;
}
