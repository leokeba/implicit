/**
 * The shape language's vocabulary as the UI edits it: what each builder
 * takes, where a value of which kind fits, and the code a new call starts
 * from. The runtime (`src/shape-runtime`) checks values; this describes
 * them, so the palette, the argument menus and wraps write valid code.
 */

export interface OptionsType {
    options: ParamSpec[];
}

/**
 * - num: a number literal, or anything numeric (a value step, a uniform, a field)
 * - number: a number literal only (a uniform's spec)
 * - shape, section: a 3D shape or a 2D section
 * - vec2, vec3: `[num, num]`, `[num, num, num]`
 * - string: a string literal
 * - handedness: 'right', 'left', or num
 * - points, harmonics: arrays of number pairs or `[k, amplitude, phase]` triples
 * - strings: an array of string literals (a uniform's options)
 * - opaque: written by hand only
 */
export type ValueType = 'num' | 'number' | 'shape' | 'section' | 'vec2' | 'vec3' | 'string' | 'handedness' | 'points' | 'harmonics' | 'strings' | 'opaque' | OptionsType;

export interface ParamSpec {
    name: string;
    type: ValueType;
    optional?: boolean;
    /** The code a new value starts as. */
    template: string;
}

export type BuilderKind = 'shape' | 'section' | 'field' | 'uniform';

export interface BuilderSpec {
    /** As called: 'radial', 'noise.simplex'. */
    name: string;
    /** The binding imported from 'implicit/shape': 'radial', 'noise'. */
    importName: string;
    kind: BuilderKind;
    description: string;
    /** Positional parameters; an options object is one parameter of type OptionsType. */
    params: ParamSpec[];
    /** The last parameter repeats, with at least `min` arguments in all. */
    variadic?: { type: ValueType; min: number; template: string };
}

const num = (name: string, template: string, optional = false): ParamSpec => ({ name, type: 'num', template, optional });
const options = (params: ParamSpec[]): ParamSpec => ({ name: 'options', type: { options: params }, template: '' });
const SHAPE: ParamSpec = { name: 'shape', type: 'shape', template: '' };
const SECTION: ParamSpec = { name: 'section', type: 'section', template: '' };

export const BUILDERS: BuilderSpec[] = [
    // Uniforms -------------------------------------------------------------
    {
        name: 'uniform',
        importName: 'uniform',
        kind: 'uniform',
        description: 'A scene uniform: a slider in the inspector, named after its const.',
        params: [options([
            { name: 'default', type: 'number', template: '0.5' },
            { name: 'min', type: 'number', template: '0', optional: true },
            { name: 'max', type: 'number', template: '1', optional: true },
            { name: 'step', type: 'number', template: '0.01', optional: true },
            { name: 'label', type: 'string', template: "''", optional: true },
            { name: 'section', type: 'string', template: "''", optional: true },
            { name: 'description', type: 'string', template: "''", optional: true },
            { name: 'options', type: 'strings', template: "['Off', 'On']", optional: true },
        ])],
    },

    // Shapes ---------------------------------------------------------------
    {
        name: 'cylinder',
        importName: 'cylinder',
        kind: 'shape',
        description: 'A capped cylinder around the y axis.',
        params: [options([num('radius', '0.5'), num('halfHeight', '1')])],
    },
    {
        name: 'roundCylinder',
        importName: 'roundCylinder',
        kind: 'shape',
        description: 'A cylinder with rounded edges (outer radius and half-height).',
        params: [options([num('radius', '0.5'), num('halfHeight', '1'), num('rounding', '0.05')])],
    },
    {
        name: 'radial',
        importName: 'radial',
        kind: 'shape',
        description: 'A solid of revolution: radius may be a field of height and angle.',
        params: [options([num('radius', '0.5'), num('halfHeight', '1')])],
    },
    {
        name: 'sphere',
        importName: 'sphere',
        kind: 'shape',
        description: 'A sphere at the origin.',
        params: [options([num('radius', '0.5')])],
    },
    {
        name: 'box',
        importName: 'box',
        kind: 'shape',
        description: 'A box, ±halfSize on each axis, optionally with rounded edges.',
        params: [options([
            { name: 'halfSize', type: 'vec3', template: '[0.5, 0.5, 0.5]' },
            num('rounding', '0.05', true),
        ])],
    },
    {
        name: 'torus',
        importName: 'torus',
        kind: 'shape',
        description: 'A ring around the y axis: radius to the tube\'s centre, thickness the tube\'s radius.',
        params: [options([num('radius', '0.5'), num('thickness', '0.1')])],
    },
    {
        name: 'cone',
        importName: 'cone',
        kind: 'shape',
        description: 'A capped cone around the y axis, from bottomRadius to topRadius.',
        params: [options([num('halfHeight', '0.5'), num('bottomRadius', '0.5'), num('topRadius', '0.2')])],
    },
    {
        name: 'capsule',
        importName: 'capsule',
        kind: 'shape',
        description: 'A capsule along the y axis (halfHeight includes the round ends).',
        params: [options([num('radius', '0.2'), num('halfHeight', '0.5')])],
    },
    {
        name: 'segment',
        importName: 'segment',
        kind: 'shape',
        description: 'A rod between two points, with round ends.',
        params: [options([
            { name: 'from', type: 'vec3', template: '[-0.4, 0, 0]' },
            { name: 'to', type: 'vec3', template: '[0.4, 0, 0]' },
            num('radius', '0.05'),
        ])],
    },
    {
        name: 'roundCone',
        importName: 'roundCone',
        kind: 'shape',
        description: 'A tapered rod between two points, with round ends of their own radii.',
        params: [options([
            { name: 'from', type: 'vec3', template: '[0, -0.4, 0]' },
            { name: 'to', type: 'vec3', template: '[0, 0.4, 0]' },
            num('fromRadius', '0.2'),
            num('toRadius', '0.08'),
        ])],
    },
    {
        name: 'boxFrame',
        importName: 'boxFrame',
        kind: 'shape',
        description: 'The edges of a box as square bars, thickness to each side of their middles.',
        params: [options([
            { name: 'halfSize', type: 'vec3', template: '[0.5, 0.5, 0.5]' },
            num('thickness', '0.04'),
        ])],
    },
    {
        name: 'octahedron',
        importName: 'octahedron',
        kind: 'shape',
        description: 'A regular octahedron, its corners on the axes at radius.',
        params: [options([
            num('radius', '0.5'),
        ])],
    },
    {
        name: 'pyramid',
        importName: 'pyramid',
        kind: 'shape',
        description: 'A square pyramid over ±halfHeight, its base ±halfWidth.',
        params: [options([
            num('halfHeight', '0.4'),
            num('halfWidth', '0.4'),
        ])],
    },
    {
        name: 'arcTube',
        importName: 'arcTube',
        kind: 'shape',
        description: 'Part of a torus: a tube around the y axis over angle degrees, centred on +x, with round ends.',
        params: [options([
            num('radius', '0.5'),
            num('thickness', '0.05'),
            num('angle', '180'),
        ])],
    },
    {
        name: 'bezierTube',
        importName: 'bezierTube',
        kind: 'shape',
        description: 'A tube along a quadratic Bézier curve, with round ends.',
        params: [options([
            { name: 'from', type: 'vec3', template: '[-0.5, 0, 0]' },
            { name: 'control', type: 'vec3', template: '[0, 0.6, 0]' },
            { name: 'to', type: 'vec3', template: '[0.5, 0, 0]' },
            num('thickness', '0.05'),
        ])],
    },
    {
        name: 'plane',
        importName: 'plane',
        kind: 'shape',
        description: 'Everything on the side of a plane its normal points away from, without end: cut with it.',
        params: [options([
            { name: 'normal', type: 'vec3', template: '[0, 1, 0]' },
            num('offset', '0', true),
        ])],
    },
    {
        name: 'sweep',
        importName: 'sweep',
        kind: 'shape',
        description: 'Sweeps a 2D section up the y axis, optionally orbiting and spinning.',
        params: [
            SECTION,
            options([
                num('halfHeight', '1'),
                { name: 'orbit', type: { options: [num('radius', '0.2'), num('turns', '1')] }, template: '{ radius: 0.2, turns: 1 }', optional: true },
                num('spin', '0', true),
            ]),
        ],
    },
    {
        name: 'extrude',
        importName: 'extrude',
        kind: 'shape',
        description: 'Gives a 2D section height, cut flat at ±halfHeight.',
        params: [SECTION, options([num('halfHeight', '0.5')])],
    },
    {
        name: 'revolve',
        importName: 'revolve',
        kind: 'shape',
        description: 'Turns a 2D section around the y axis, or through angle degrees of it: its x is the distance from the axis, its y the height.',
        params: [SECTION, options([num('angle', '180', true)])],
    },
    {
        name: 'translate',
        importName: 'translate',
        kind: 'shape',
        description: 'Moves a shape.',
        params: [
            { name: 'shape', type: 'shape', template: '' },
            { name: 'offset', type: 'vec3', template: '[0, 0, 0]' },
        ],
    },
    {
        name: 'union',
        importName: 'union',
        kind: 'shape',
        description: 'Everything inside any of the shapes.',
        params: [],
        variadic: { type: 'shape', min: 2, template: '' },
    },
    {
        name: 'subtract',
        importName: 'subtract',
        kind: 'shape',
        description: 'The first shape minus the others.',
        params: [],
        variadic: { type: 'shape', min: 2, template: '' },
    },
    {
        name: 'intersect',
        importName: 'intersect',
        kind: 'shape',
        description: 'Only what is inside every shape.',
        params: [],
        variadic: { type: 'shape', min: 2, template: '' },
    },
    {
        name: 'smoothUnion',
        importName: 'smoothUnion',
        kind: 'shape',
        description: 'A union with its seams filleted over blend.',
        params: [options([num('blend', '0.05')])],
        variadic: { type: 'shape', min: 3, template: '' },
    },
    {
        name: 'smoothSubtract',
        importName: 'smoothSubtract',
        kind: 'shape',
        description: 'The first shape minus the others, the cut edges rounded over blend.',
        params: [options([num('blend', '0.05')])],
        variadic: { type: 'shape', min: 3, template: '' },
    },
    {
        name: 'smoothIntersect',
        importName: 'smoothIntersect',
        kind: 'shape',
        description: 'An intersection with its edges rounded over blend.',
        params: [options([num('blend', '0.05')])],
        variadic: { type: 'shape', min: 3, template: '' },
    },
    {
        name: 'roundUnion',
        importName: 'roundUnion',
        kind: 'shape',
        description: 'A union with its seams given a circular fillet of radius.',
        params: [options([num('radius', '0.05')])],
        variadic: { type: 'shape', min: 3, template: '' },
    },
    {
        name: 'roundSubtract',
        importName: 'roundSubtract',
        kind: 'shape',
        description: 'The first shape minus the others, the cut edges rounded to a circle of radius.',
        params: [options([num('radius', '0.05')])],
        variadic: { type: 'shape', min: 3, template: '' },
    },
    {
        name: 'roundIntersect',
        importName: 'roundIntersect',
        kind: 'shape',
        description: 'An intersection with its edges rounded to a circle of radius.',
        params: [options([num('radius', '0.05')])],
        variadic: { type: 'shape', min: 3, template: '' },
    },
    {
        name: 'shell',
        importName: 'shell',
        kind: 'shape',
        description: 'A hollow skin, thickness to each side of the surface.',
        params: [SHAPE, options([num('thickness', '0.02')])],
    },
    {
        name: 'offset',
        importName: 'offset',
        kind: 'shape',
        description: 'Moves the surface outwards by distance, rounding its outer edges (inwards when negative).',
        params: [SHAPE, options([num('distance', '0.02')])],
    },
    {
        name: 'rotate',
        importName: 'rotate',
        kind: 'shape',
        description: 'Turns a shape by degrees about x, then y, then z.',
        params: [SHAPE, options([num('x', '0', true), num('y', '0', true), num('z', '0', true)])],
    },
    {
        name: 'twist',
        importName: 'twist',
        kind: 'shape',
        description: 'Twists a shape about the y axis, by rate degrees per unit of height.',
        params: [SHAPE, options([num('rate', '30')])],
    },
    {
        name: 'scale',
        importName: 'scale',
        kind: 'shape',
        description: 'Scales a shape about the origin, by one factor or by [x, y, z].',
        params: [SHAPE, num('factor', '1')],
    },
    {
        name: 'elongate',
        importName: 'elongate',
        kind: 'shape',
        description: 'Cuts a shape at its middle and draws the halves apart, x, y and z to each side.',
        params: [SHAPE, options([num('x', '0', true), num('y', '0', true), num('z', '0', true)])],
    },
    {
        name: 'mirror',
        importName: 'mirror',
        kind: 'shape',
        description: 'Mirrors the positive side of an axis (\'x\', \'y\' or \'z\') onto the negative.',
        params: [SHAPE, { name: 'axis', type: 'string', template: "'x'" }],
    },
    {
        name: 'mirrorAcross',
        importName: 'mirrorAcross',
        kind: 'shape',
        description: 'Mirrors the side of a plane its normal points to onto the other.',
        params: [SHAPE, options([{ name: 'normal', type: 'vec3', template: '[1, 0, 0]' }, num('offset', '0', true)])],
    },
    {
        name: 'repeatPolar',
        importName: 'repeatPolar',
        kind: 'shape',
        description: 'Repeats a shape count times around the y axis (move it out along x first).',
        params: [SHAPE, options([num('count', '6')])],
    },
    {
        name: 'repeatLinear',
        importName: 'repeatLinear',
        kind: 'shape',
        description: 'A row of count copies along an axis (\'x\', \'y\' or \'z\'), spacing apart, centred on the origin.',
        params: [SHAPE, { name: 'axis', type: 'string', template: "'x'" }, options([num('spacing', '0.2'), num('count', '5')])],
    },
    {
        name: 'repeatGrid',
        importName: 'repeatGrid',
        kind: 'shape',
        description: 'A block of copies, count along each of x, y and z, spacing apart, centred on the origin.',
        params: [SHAPE, options([{ name: 'spacing', type: 'vec3', template: '[0.3, 0.3, 0.3]' }, { name: 'count', type: 'vec3', template: '[3, 1, 3]' }])],
    },
    {
        name: 'displace',
        importName: 'displace',
        kind: 'shape',
        description: 'Offsets a surface by a field (positive shrinks it).',
        params: [
            { name: 'shape', type: 'shape', template: '' },
            num('amount', '0'),
        ],
    },
    {
        name: 'clipY',
        importName: 'clipY',
        kind: 'shape',
        description: 'Cuts a shape flat at ±halfHeight (or between min and max).',
        params: [
            { name: 'shape', type: 'shape', template: '' },
            options([num('halfHeight', '1')]),
        ],
    },

    // 2D sections ----------------------------------------------------------
    {
        name: 'circle',
        importName: 'circle',
        kind: 'section',
        description: 'A 2D section: a circle.',
        params: [options([num('radius', '0.3')])],
    },
    {
        name: 'ellipse',
        importName: 'ellipse',
        kind: 'section',
        description: 'A 2D section: an ellipse, ±halfSize.',
        params: [options([{ name: 'halfSize', type: 'vec2', template: '[0.4, 0.2]' }])],
    },
    {
        name: 'regularPolygon',
        importName: 'regularPolygon',
        kind: 'section',
        description: 'A 2D section: a regular polygon, its corners at radius, the first on +x.',
        params: [options([num('sides', '6'), num('radius', '0.3')])],
    },
    {
        name: 'star',
        importName: 'star',
        kind: 'section',
        description: 'A 2D section: a star, its tips at radius (the first on +x) and its valleys at innerRadius.',
        params: [options([num('points', '5'), num('radius', '0.3'), num('innerRadius', '0.15')])],
    },
    {
        name: 'ring',
        importName: 'ring',
        kind: 'section',
        description: 'A 2D section: a circular band, thickness to each side of radius.',
        params: [options([num('radius', '0.3'), num('thickness', '0.05')])],
    },
    {
        name: 'arc',
        importName: 'arc',
        kind: 'section',
        description: 'A 2D section: a ring over angle degrees, centred on +x, with round ends.',
        params: [options([num('radius', '0.3'), num('thickness', '0.05'), num('angle', '120')])],
    },
    {
        name: 'trapezoid',
        importName: 'trapezoid',
        kind: 'section',
        description: 'A 2D section: a symmetric trapezoid, ±halfHeight tall.',
        params: [options([num('halfHeight', '0.2'), num('bottomHalfWidth', '0.3'), num('topHalfWidth', '0.15')])],
    },
    {
        name: 'polar',
        importName: 'polar',
        kind: 'section',
        description: 'A 2D section: a circle, optionally shaped by harmonics [k, amplitude, phase].',
        params: [options([
            num('radius', '0.3'),
            { name: 'harmonics', type: 'harmonics', template: '[[3, 0.1, 0]]', optional: true },
        ])],
    },
    {
        name: 'rect',
        importName: 'rect',
        kind: 'section',
        description: 'A 2D section: a rectangle, ±halfSize, optionally with rounded corners.',
        params: [options([
            { name: 'halfSize', type: 'vec2', template: '[0.4, 0.2]' },
            num('rounding', '0.05', true),
        ])],
    },
    {
        name: 'polygon',
        importName: 'polygon',
        kind: 'section',
        description: 'A 2D section: the outline through points [x, y], which must not cross itself.',
        params: [options([{ name: 'points', type: 'points', template: '[[0.4, -0.3], [0, 0.4], [-0.4, -0.3]]' }])],
    },

    // Operations on 2D sections --------------------------------------------
    {
        name: 'flat.translate',
        importName: 'flat',
        kind: 'section',
        description: 'Moves a section.',
        params: [SECTION, { name: 'offset', type: 'vec2', template: '[0, 0]' }],
    },
    {
        name: 'flat.rotate',
        importName: 'flat',
        kind: 'section',
        description: 'Turns a section by angle degrees, from +x towards +y.',
        params: [SECTION, options([num('angle', '0')])],
    },
    {
        name: 'flat.offset',
        importName: 'flat',
        kind: 'section',
        description: 'Moves an outline outwards by distance, rounding its outer corners (inwards when negative).',
        params: [SECTION, options([num('distance', '0.02')])],
    },
    {
        name: 'flat.shell',
        importName: 'flat',
        kind: 'section',
        description: 'The outline alone, thickness to each side of it.',
        params: [SECTION, options([num('thickness', '0.02')])],
    },
    {
        name: 'flat.union',
        importName: 'flat',
        kind: 'section',
        description: 'Everything inside any of the sections.',
        params: [],
        variadic: { type: 'section', min: 2, template: '' },
    },
    {
        name: 'flat.subtract',
        importName: 'flat',
        kind: 'section',
        description: 'The first section minus the others.',
        params: [],
        variadic: { type: 'section', min: 2, template: '' },
    },
    {
        name: 'flat.intersect',
        importName: 'flat',
        kind: 'section',
        description: 'Only what is inside every section.',
        params: [],
        variadic: { type: 'section', min: 2, template: '' },
    },

    // Fields ---------------------------------------------------------------
    {
        name: 'height01',
        importName: 'height01',
        kind: 'field',
        description: '0 at -halfHeight, 1 at +halfHeight.',
        params: [options([num('halfHeight', '1')])],
    },
    {
        name: 'thread',
        importName: 'thread',
        kind: 'field',
        description: 'A helical thread profile, 0 to 1.',
        params: [options([
            num('pitch', '0.2'),
            num('crest', '1', true),
            { name: 'handedness', type: 'handedness', template: "'left'", optional: true },
        ])],
    },
    {
        name: 'endFade',
        importName: 'endFade',
        kind: 'field',
        description: '1 in the middle, fading to 0 over `length` at both ends.',
        params: [options([num('halfHeight', '1'), num('length', '0.2')])],
    },
    {
        name: 'noise.simplex',
        importName: 'noise',
        kind: 'field',
        description: 'Simplex noise (psrdnoise), about -1 to 1.',
        params: [options([
            { name: 'scale', type: 'num', template: '1', optional: true },
            { name: 'offset', type: 'vec3', template: '[0, 0, 0]', optional: true },
            { name: 'period', type: 'vec3', template: '[4, 0, 0]', optional: true },
            { name: 'rotation', type: 'num', template: '0', optional: true },
            { name: 'around', type: 'num', template: '8', optional: true },
        ])],
    },
    {
        name: 'curve.y',
        importName: 'curve',
        kind: 'field',
        description: 'A profile curve over height: points are [t, value] with t from 0 (bottom) to 1 (top).',
        params: [options([
            { name: 'points', type: 'points', template: '[[0, 1], [0.5, 1], [1, 1]]' },
            num('halfHeight', '1'),
            { name: 'interpolation', type: 'string', template: "'linear'", optional: true },
        ])],
    },
    {
        name: 'glsl.field',
        importName: 'glsl',
        kind: 'field',
        description: 'Calls a GLSL function from scene.glsl.',
        params: [
            { name: 'name', type: 'string', template: "'myField'" },
            options([
                { name: 'space', type: 'string', template: "'surface'", optional: true },
                num('halfHeight', '1', true),
            ]),
        ],
    },
    {
        name: 'world',
        importName: 'world',
        kind: 'field',
        description: 'Reads a field at the scene point instead of the shape\'s.',
        params: [num('field', '')],
    },

    // Field maths ----------------------------------------------------------
    { name: 'add', importName: 'add', kind: 'field', description: 'a + b + …', params: [], variadic: { type: 'num', min: 2, template: '0' } },
    { name: 'mul', importName: 'mul', kind: 'field', description: 'a × b × …', params: [], variadic: { type: 'num', min: 2, template: '1' } },
    { name: 'sub', importName: 'sub', kind: 'field', description: 'a − b', params: [num('a', '0'), num('b', '0')] },
    { name: 'div', importName: 'div', kind: 'field', description: 'a ÷ b', params: [num('a', '0'), num('b', '1')] },
    { name: 'neg', importName: 'neg', kind: 'field', description: '−value', params: [num('value', '0')] },
    { name: 'mix', importName: 'mix', kind: 'field', description: 'a + (b − a) × t', params: [num('a', '0'), num('b', '1'), num('t', '0.5')] },
    { name: 'clamp', importName: 'clamp', kind: 'field', description: 'value limited to [low, high]', params: [num('value', '0'), num('low', '0'), num('high', '1')] },
    { name: 'smoothstep', importName: 'smoothstep', kind: 'field', description: '0 below edge0, 1 above edge1, smooth between', params: [num('edge0', '0'), num('edge1', '1'), num('value', '0')] },
    { name: 'pow', importName: 'pow', kind: 'field', description: 'base ^ exponent', params: [num('base', '0'), num('exponent', '1')] },
    { name: 'sin', importName: 'sin', kind: 'field', description: 'sin(value)', params: [num('value', '0')] },
    { name: 'cos', importName: 'cos', kind: 'field', description: 'cos(value)', params: [num('value', '0')] },
    { name: 'abs', importName: 'abs', kind: 'field', description: '|value|', params: [num('value', '0')] },
    { name: 'min', importName: 'min', kind: 'field', description: 'the smallest', params: [], variadic: { type: 'num', min: 2, template: '1' } },
    { name: 'max', importName: 'max', kind: 'field', description: 'the largest', params: [], variadic: { type: 'num', min: 2, template: '0' } },
    {
        name: 'remap',
        importName: 'remap',
        kind: 'field',
        description: 'value mapped from [inLow, inHigh] to [outLow, outHigh]',
        params: [num('value', '0'), num('inLow', '0'), num('inHigh', '1'), num('outLow', '0'), num('outHigh', '1')],
    },
];

/** Fields exported as values, not calls. */
export const BUILTIN_FIELDS: Array<{ name: string; description: string }> = [
    { name: 'height', description: 'The point\'s y.' },
    { name: 'angle', description: 'The point\'s angle around the y axis, -π to π.' },
    { name: 'axisDistance', description: 'The point\'s distance from the y axis.' },
];

const byName = new Map(BUILDERS.map((builder) => [builder.name, builder]));

export function findBuilder(name: string): BuilderSpec | null {
    return byName.get(name) ?? null;
}

/** Every binding 'implicit/shape' exports that the UI may write. */
export const SHAPE_IMPORT_NAMES = new Set([...BUILDERS.map((builder) => builder.importName), ...BUILTIN_FIELDS.map((field) => field.name)]);

/** The type of the argument at `index` of a call to `builder`. */
export function argumentType(builder: BuilderSpec, index: number): ValueType {
    if (index < builder.params.length) {
        return builder.params[index].type;
    }
    return builder.variadic?.type ?? 'opaque';
}

/** A new call with every required argument at its template: `radial({ radius: 0.5, halfHeight: 1 })`. */
export function newCallCode(builder: BuilderSpec, first?: string): string {
    const args: string[] = builder.params.map((param, index) => {
        if (index === 0 && first !== undefined) {
            return first;
        }
        return typeof param.type === 'object' ? optionsCode(param.type) : param.template;
    });
    if (builder.variadic) {
        const count = Math.max(builder.variadic.min - args.length, 0);
        for (let index = 0; index < count; index++) {
            args.push(args.length === 0 && first !== undefined ? first : builder.variadic.template);
        }
    }
    return `${builder.name}(${args.join(', ')})`;
}

function optionsCode(type: OptionsType): string {
    const required = type.options.filter((param) => !param.optional);
    return required.length === 0
        ? '{}'
        : `{ ${required.map((param) => `${param.name}: ${typeof param.type === 'object' ? optionsCode(param.type) : param.template}`).join(', ')} }`;
}

/**
 * Field operations that take an existing value as an argument, for "wrap
 * this value in…": the value goes where the operation reads its input.
 */
export const VALUE_WRAPS: Array<{ name: string; code: (value: string) => string; fieldOnly?: boolean }> = [
    { name: 'add', code: (value) => `add(${value}, 0)` },
    { name: 'sub', code: (value) => `sub(${value}, 0)` },
    { name: 'mul', code: (value) => `mul(${value}, 1)` },
    { name: 'div', code: (value) => `div(${value}, 1)` },
    { name: 'neg', code: (value) => `neg(${value})` },
    { name: 'mix', code: (value) => `mix(${value}, 1, 0.5)` },
    { name: 'clamp', code: (value) => `clamp(${value}, 0, 1)` },
    { name: 'smoothstep', code: (value) => `smoothstep(0, 1, ${value})` },
    { name: 'pow', code: (value) => `pow(${value}, 1)` },
    { name: 'sin', code: (value) => `sin(${value})` },
    { name: 'cos', code: (value) => `cos(${value})` },
    { name: 'abs', code: (value) => `abs(${value})` },
    { name: 'min', code: (value) => `min(${value}, 1)` },
    { name: 'max', code: (value) => `max(${value}, 0)` },
    { name: 'remap', code: (value) => `remap(${value}, 0, 1, 0, 1)` },
    { name: 'world', code: (value) => `world(${value})`, fieldOnly: true },
];

/** Fields that replace a value outright (they take no input). */
export const FIELD_SOURCES = ['height01', 'thread', 'endFade', 'noise.simplex'];

/** Operations that wrap a shape or a section, for steps and for arguments. */
export const SHAPE_WRAPS: Array<{ name: string; description: string; code: (shapes: string[]) => string; min: number; max: number; kind: 'shape' | 'section' }> = [
    { name: 'translate', description: 'Move it', code: ([shape]) => `translate(${shape}, [0, 0, 0])`, min: 1, max: 1, kind: 'shape' },
    { name: 'displace', description: 'Offset its surface by a field', code: ([shape]) => `displace(${shape}, 0)`, min: 1, max: 1, kind: 'shape' },
    { name: 'clipY', description: 'Cut it flat at ±halfHeight', code: ([shape]) => `clipY(${shape}, { halfHeight: 1 })`, min: 1, max: 1, kind: 'shape' },
    { name: 'union', description: 'Join the selected shapes', code: (shapes) => `union(${shapes.join(', ')})`, min: 2, max: Infinity, kind: 'shape' },
    { name: 'subtract', description: 'The first selected minus the others', code: (shapes) => `subtract(${shapes.join(', ')})`, min: 2, max: Infinity, kind: 'shape' },
    { name: 'rotate', description: 'Turn it', code: ([shape]) => `rotate(${shape}, { x: 0, y: 0, z: 0 })`, min: 1, max: 1, kind: 'shape' },
    { name: 'twist', description: 'Twist it about the y axis', code: ([shape]) => `twist(${shape}, { rate: 30 })`, min: 1, max: 1, kind: 'shape' },
    { name: 'scale', description: 'Scale it', code: ([shape]) => `scale(${shape}, 1)`, min: 1, max: 1, kind: 'shape' },
    { name: 'mirror', description: 'Mirror it across an axis', code: ([shape]) => `mirror(${shape}, 'x')`, min: 1, max: 1, kind: 'shape' },
    { name: 'mirrorAcross', description: 'Mirror it across any plane', code: ([shape]) => `mirrorAcross(${shape}, { normal: [1, 0, 0], offset: 0 })`, min: 1, max: 1, kind: 'shape' },
    { name: 'repeatPolar', description: 'Repeat it around the y axis', code: ([shape]) => `repeatPolar(${shape}, { count: 6 })`, min: 1, max: 1, kind: 'shape' },
    { name: 'repeatLinear', description: 'Repeat it in a row along an axis', code: ([shape]) => `repeatLinear(${shape}, 'x', { spacing: 0.2, count: 5 })`, min: 1, max: 1, kind: 'shape' },
    { name: 'repeatGrid', description: 'Repeat it in a block, along x, y and z', code: ([shape]) => `repeatGrid(${shape}, { spacing: [0.3, 0.3, 0.3], count: [3, 1, 3] })`, min: 1, max: 1, kind: 'shape' },
    { name: 'shell', description: 'Hollow it to a skin', code: ([shape]) => `shell(${shape}, { thickness: 0.02 })`, min: 1, max: 1, kind: 'shape' },
    { name: 'offset', description: 'Move its surface outwards, rounding the edges', code: ([shape]) => `offset(${shape}, { distance: 0.02 })`, min: 1, max: 1, kind: 'shape' },
    { name: 'elongate', description: 'Draw its halves apart', code: ([shape]) => `elongate(${shape}, { x: 0.1, y: 0, z: 0 })`, min: 1, max: 1, kind: 'shape' },
    { name: 'intersect', description: 'Keep what the selected shapes share', code: (shapes) => `intersect(${shapes.join(', ')})`, min: 2, max: Infinity, kind: 'shape' },
    { name: 'smoothUnion', description: 'Join the selected shapes with a fillet', code: (shapes) => `smoothUnion({ blend: 0.05 }, ${shapes.join(', ')})`, min: 2, max: Infinity, kind: 'shape' },
    { name: 'smoothSubtract', description: 'The first selected minus the others, rounded', code: (shapes) => `smoothSubtract({ blend: 0.05 }, ${shapes.join(', ')})`, min: 2, max: Infinity, kind: 'shape' },
    { name: 'smoothIntersect', description: 'Keep what the selected shapes share, rounded', code: (shapes) => `smoothIntersect({ blend: 0.05 }, ${shapes.join(', ')})`, min: 2, max: Infinity, kind: 'shape' },
    { name: 'roundUnion', description: 'Join the selected shapes with a round fillet', code: (shapes) => `roundUnion({ radius: 0.05 }, ${shapes.join(', ')})`, min: 2, max: Infinity, kind: 'shape' },
    { name: 'roundSubtract', description: 'The first selected minus the others, round edges', code: (shapes) => `roundSubtract({ radius: 0.05 }, ${shapes.join(', ')})`, min: 2, max: Infinity, kind: 'shape' },
    { name: 'roundIntersect', description: 'Keep what the selected shapes share, round edges', code: (shapes) => `roundIntersect({ radius: 0.05 }, ${shapes.join(', ')})`, min: 2, max: Infinity, kind: 'shape' },
    { name: 'sweep', description: 'Sweep the section up the y axis', code: ([section]) => `sweep(${section}, { halfHeight: 1 })`, min: 1, max: 1, kind: 'section' },
    { name: 'extrude', description: 'Give the section height', code: ([section]) => `extrude(${section}, { halfHeight: 0.5 })`, min: 1, max: 1, kind: 'section' },
    { name: 'revolve', description: 'Turn the section around the y axis', code: ([section]) => `revolve(${section}, { angle: 360 })`, min: 1, max: 1, kind: 'section' },
    { name: 'flat.translate', description: 'Move it', code: ([section]) => `flat.translate(${section}, [0, 0])`, min: 1, max: 1, kind: 'section' },
    { name: 'flat.rotate', description: 'Turn it', code: ([section]) => `flat.rotate(${section}, { angle: 0 })`, min: 1, max: 1, kind: 'section' },
    { name: 'flat.offset', description: 'Move its outline outwards, rounding the corners', code: ([section]) => `flat.offset(${section}, { distance: 0.02 })`, min: 1, max: 1, kind: 'section' },
    { name: 'flat.shell', description: 'Keep only its outline, as a band', code: ([section]) => `flat.shell(${section}, { thickness: 0.02 })`, min: 1, max: 1, kind: 'section' },
    { name: 'flat.union', description: 'Join the selected sections', code: (sections) => `flat.union(${sections.join(', ')})`, min: 2, max: Infinity, kind: 'section' },
    { name: 'flat.subtract', description: 'The first selected minus the others', code: (sections) => `flat.subtract(${sections.join(', ')})`, min: 2, max: Infinity, kind: 'section' },
    { name: 'flat.intersect', description: 'Keep what the selected sections share', code: (sections) => `flat.intersect(${sections.join(', ')})`, min: 2, max: Infinity, kind: 'section' },
];

/** The wraps of one value that give back its own kind, so they fit where the value stood. */
export function wrapsInPlace(kind: 'shape' | 'section'): typeof SHAPE_WRAPS {
    return SHAPE_WRAPS.filter((wrap) => wrap.max === 1 && wrap.kind === kind && findBuilder(wrap.name)?.kind === kind);
}

/** What the palette offers as new steps, in groups. */
export interface PaletteEntry {
    label: string;
    description: string;
    /** The name the dialog suggests. */
    base: string;
    /** The initializer, given the step's name. */
    code: (name: string) => string;
}

const builderEntry = (name: string, base: string): PaletteEntry => {
    const builder = findBuilder(name)!;
    return { label: name, description: builder.description, base, code: () => newCallCode(builder) };
};

export const PALETTE: Array<{ group: string; entries: PaletteEntry[] }> = [
    {
        group: 'Values',
        entries: [
            {
                label: 'uniform',
                description: 'A slider in the inspector; the const names the uniform.',
                base: 'amount',
                code: (name) => `uniform({ default: 0.5, min: 0, max: 1, step: 0.01, label: '${labelFromName(name).replace(/'/g, "\\'")}' })`,
            },
            { label: 'number', description: 'A plain number other steps can read.', base: 'size', code: () => '1' },
        ],
    },
    {
        group: 'Shapes',
        entries: [
            builderEntry('cylinder', 'cylinder'),
            builderEntry('roundCylinder', 'roundCylinder'),
            builderEntry('radial', 'body'),
            builderEntry('sphere', 'ball'),
            builderEntry('box', 'block'),
            builderEntry('torus', 'hoop'),
            builderEntry('cone', 'cone'),
            builderEntry('capsule', 'pill'),
            builderEntry('octahedron', 'gem'),
            builderEntry('pyramid', 'roof'),
            builderEntry('boxFrame', 'frame'),
            builderEntry('segment', 'rod'),
            builderEntry('roundCone', 'limb'),
            builderEntry('arcTube', 'handle'),
            builderEntry('bezierTube', 'spout'),
            builderEntry('plane', 'cut'),
        ],
    },
    {
        group: '2D sections',
        entries: [
            builderEntry('circle', 'section'),
            builderEntry('ellipse', 'section'),
            builderEntry('rect', 'section'),
            builderEntry('trapezoid', 'section'),
            builderEntry('regularPolygon', 'section'),
            builderEntry('star', 'section'),
            builderEntry('ring', 'section'),
            builderEntry('arc', 'section'),
            builderEntry('polar', 'section'),
            builderEntry('polygon', 'outline'),
        ],
    },
    {
        group: 'Fields',
        entries: [
            builderEntry('height01', 't'),
            builderEntry('thread', 'crest'),
            builderEntry('endFade', 'ends'),
            { ...builderEntry('noise.simplex', 'grain'), code: () => 'noise.simplex({ scale: 1 })' },
            builderEntry('curve.y', 'profile'),
            builderEntry('add', 'sum'),
            builderEntry('mul', 'product'),
            builderEntry('mix', 'blend'),
        ],
    },
];

/** "Core radius" from "coreRadius", for a new uniform's label. */
export function labelFromName(name: string): string {
    const words = name.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/_+/g, ' ').trim().toLowerCase();
    return words.charAt(0).toUpperCase() + words.slice(1);
}

export function isOptionsType(type: ValueType): type is OptionsType {
    return typeof type === 'object';
}
