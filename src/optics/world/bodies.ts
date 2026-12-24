/**
 * Resolves a world's bodies into what the trace pass needs: the GLSL each
 * one contributes (structure, so the program key) and its placement,
 * material and bounds (values, so uniforms). Pure: no GL.
 */

import type { StepBands } from '../../core/gl/step-bands';
import type { GeometryBounds, GeometryLibrary, GeometryModule, Vec3 } from '../geometry/contract';
import { bodySurfaceMaterials, type BodyMaterial, type BodySpec, type SurfaceMaterial } from './types';

/** What resolving bodies needs from the geometry library (on the core side): pinned scenes and shape programs. */
export type BodyGeometryResolver = Pick<GeometryLibrary, 'resolve' | 'compileShape'>;

/** Form codes of trace.frag.glsl's optBodyField. */
export const BODY_FORM_SOLID = 0;
export const BODY_FORM_PRINTED = 1;
export const BODY_FORM_SHEET = 2;

/** What the shader source depends on for one body. */
export interface BodyProgram {
    label: string;
    glsl: string;
    entry: string;
    uniformNames: string[];
    /** vec4 array uniforms: name and element count. */
    uniformArrays: Array<{ name: string; length: number }>;
    /** The study's region function, when the body has several materials. */
    region: { glsl: string; entry: string; uniformNames: string[] } | null;
}

export interface TraceBody {
    id: string;
    /** The followed scene (drawn by the viewport) rather than study GLSL (outlined by the overlay). */
    followsScene: boolean;
    /** The scene's title for a followed or pinned scene, null for a study's own body. */
    sceneTitle: string | null;
    /** A study's shape program (`shapeBody()`), whose bound the panel shows. */
    fromShape: boolean;
    program: BodyProgram;
    /** Uniform values by the module's own (unprefixed) names. */
    uniforms: Record<string, number>;
    /** vec4 array values (flat) by the module's own names. */
    uniformArrays: Record<string, number[]>;
    unitsToMm: number;
    form: typeof BODY_FORM_SOLID | typeof BODY_FORM_PRINTED | typeof BODY_FORM_SHEET;
    halfThicknessMm: number;
    floorMm: number;
    /** The box the material is kept in, local mm. */
    localBounds: GeometryBounds;
    /** An axis-aligned box around the placed body, world mm. */
    worldBounds: GeometryBounds;
    translateMm: Vec3;
    /** World-to-local rotation, as rows. */
    rows: [Vec3, Vec3, Vec3];
    material: BodyMaterial;
    /** The surface materials in region order (one without regions). */
    materials: SurfaceMaterial[];
    /** The region function's uniform values by their own names. */
    regionUniforms: Record<string, number>;
    lipschitz: number;
    /** The bound per height band in module units (gl/step-bands.ts), or null to use `lipschitz` throughout. */
    lipschitzBands: StepBands | null;
    /** Where the body came from, for result headers: module id and hash. */
    provenance: string;
}

/** A small margin around every box, mm: hit points sit up to the hit tolerance outside. */
const BOX_MARGIN_MM = 0.01;

/**
 * Resolves every body; `scene` is the followed scene's module, needed when a
 * body follows it, and `library` resolves scenes named by id and compiles
 * shape programs. Null while a scene's distance bound is still measured.
 * Throws with a readable message when a scene is missing or broken, or a
 * shape does not compile.
 */
export function resolveBodies(bodies: BodySpec[], scene: GeometryModule | null, library: BodyGeometryResolver): TraceBody[] | null {
    const resolved = bodies.map((body) => resolveBody(body, scene, library));
    return resolved.every((body) => body !== null) ? resolved : null;
}

function resolveBody(body: BodySpec, scene: GeometryModule | null, library: BodyGeometryResolver): TraceBody | null {
    const { material } = body;
    const region = material.kind === 'regions'
        ? { glsl: material.glsl, entry: material.entry, uniformNames: Object.keys(material.uniforms).sort() }
        : null;
    const surfaces = {
        material,
        materials: bodySurfaceMaterials(material),
        regionUniforms: material.kind === 'regions' ? material.uniforms : {},
    };
    const rotation = rotationMatrix(body.transform.rotateDeg);
    const rows: [Vec3, Vec3, Vec3] = [
        [rotation[0][0], rotation[1][0], rotation[2][0]],
        [rotation[0][1], rotation[1][1], rotation[2][1]],
        [rotation[0][2], rotation[1][2], rotation[2][2]],
    ];
    const place = (localBounds: GeometryBounds): GeometryBounds => placedBounds(localBounds, rotation, body.transform.translateMm);

    if (body.source.kind === 'scene' || body.source.kind === 'pinnedScene') {
        const followsScene = body.source.kind === 'scene';
        if (followsScene && !scene) {
            throw new Error(`Body '${body.id}' follows the scene, but no scene geometry is available.`);
        }
        if (body.source.kind === 'pinnedScene') {
            try {
                scene = library.resolve(body.source);
            } catch (error) {
                throw new Error(`body '${body.id}': ${error instanceof Error ? error.message : String(error)}`);
            }
        }
        if (!scene) {
            throw new Error(`Body '${body.id}' has no geometry.`);
        }
        if (scene.lipschitz === null) {
            return null;
        }
        const localBounds = scaleBounds(scene.bounds, scene.unitsToMm);
        const printed = scene.form.kind === 'shell';
        return {
            id: body.id,
            followsScene,
            sceneTitle: scene.title,
            fromShape: false,
            program: {
                label: scene.id,
                glsl: scene.glsl,
                entry: scene.entry,
                uniformNames: Object.keys(scene.uniforms).sort(),
                uniformArrays: Object.entries(scene.uniformArrays)
                    .map(([name, values]) => ({ name, length: Math.max(1, Math.ceil(values.length / 4)) }))
                    .sort((left, right) => left.name.localeCompare(right.name)),
                region,
            },
            uniforms: scene.uniforms,
            uniformArrays: scene.uniformArrays,
            unitsToMm: scene.unitsToMm,
            form: printed ? BODY_FORM_PRINTED : BODY_FORM_SOLID,
            halfThicknessMm: scene.form.kind === 'shell' ? scene.form.thicknessMm / 2 : 0,
            floorMm: scene.form.kind === 'shell' ? scene.form.floorMm : 0,
            localBounds,
            worldBounds: place(localBounds),
            translateMm: body.transform.translateMm,
            rows,
            ...surfaces,
            // The study's bound and the scene's own (analytic or measured), whichever is larger.
            lipschitz: Math.max(body.lipschitz, scene.lipschitz),
            lipschitzBands: scene.lipschitzBands && {
                ...scene.lipschitzBands,
                lipschitz: scene.lipschitzBands.lipschitz.map((value) => Math.min(64, Math.max(body.lipschitz, value))),
            },
            provenance: `${scene.id} ${scene.hash} (${body.source.form}${followsScene ? ', followed' : ''}) uniforms ${JSON.stringify(scene.uniforms)}`,
        };
    }

    const { source } = body;
    if (source.kind === 'shape') {
        let module: ReturnType<BodyGeometryResolver['compileShape']>;
        try {
            module = library.compileShape({ shape: source.shape, helpers: source.helpers, boundsMm: source.boundsMm, lipschitz: source.lipschitz });
        } catch (error) {
            throw new Error(`body '${body.id}': ${error instanceof Error ? error.message : String(error)}`);
        }
        return {
            id: body.id,
            followsScene: false,
            sceneTitle: null,
            fromShape: true,
            program: {
                label: `study body '${body.id}' (shape)`,
                glsl: module.glsl,
                entry: module.entry,
                uniformNames: Object.keys(module.uniforms).sort(),
                uniformArrays: Object.entries(module.uniformArrays)
                    .map(([name, values]) => ({ name, length: Math.max(1, Math.ceil(values.length / 4)) }))
                    .sort((left, right) => left.name.localeCompare(right.name)),
                region,
            },
            uniforms: module.uniforms,
            uniformArrays: module.uniformArrays,
            unitsToMm: 1,
            form: source.shellMm === null ? BODY_FORM_SOLID : BODY_FORM_SHEET,
            halfThicknessMm: source.shellMm === null ? 0 : source.shellMm / 2,
            floorMm: 0,
            localBounds: source.boundsMm,
            worldBounds: place(source.boundsMm),
            translateMm: body.transform.translateMm,
            rows,
            ...surfaces,
            // The declared bound is already folded into the module's.
            lipschitz: module.lipschitz,
            lipschitzBands: module.lipschitzBands,
            provenance: `${module.id} ${module.hash}`,
        };
    }
    return {
        id: body.id,
        followsScene: false,
        sceneTitle: null,
        fromShape: false,
        program: { label: `study body '${body.id}'`, glsl: source.glsl, entry: source.entry, uniformNames: Object.keys(source.uniforms).sort(), uniformArrays: [], region },
        uniforms: source.uniforms,
        uniformArrays: {},
        unitsToMm: 1,
        form: source.shellMm === null ? BODY_FORM_SOLID : BODY_FORM_SHEET,
        halfThicknessMm: source.shellMm === null ? 0 : source.shellMm / 2,
        floorMm: 0,
        localBounds: source.boundsMm,
        worldBounds: place(source.boundsMm),
        translateMm: body.transform.translateMm,
        rows,
        ...surfaces,
        lipschitz: body.lipschitz,
        lipschitzBands: null,
        provenance: `glsl ${hashText(source.glsl)} ${JSON.stringify(source.uniforms)}`,
    };
}

/** The union of the bodies' world boxes, or null with no bodies. */
export function bodiesBounds(bodies: TraceBody[]): GeometryBounds | null {
    if (bodies.length === 0) {
        return null;
    }
    const min: Vec3 = [Infinity, Infinity, Infinity];
    const max: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (const body of bodies) {
        for (let axis = 0; axis < 3; axis++) {
            min[axis] = Math.min(min[axis], body.worldBounds.min[axis]);
            max[axis] = Math.max(max[axis], body.worldBounds.max[axis]);
        }
    }
    return { min, max };
}

/** The 8 corners of a body's local box, placed in the world (for outlines). */
export function bodyCorners(body: TraceBody): Vec3[] {
    const { min, max } = body.localBounds;
    const corners: Vec3[] = [];
    for (const x of [min[0], max[0]]) {
        for (const y of [min[1], max[1]]) {
            for (const z of [min[2], max[2]]) {
                corners.push(toWorld(body, [x, y, z]));
            }
        }
    }
    return corners;
}

function toWorld(body: TraceBody, local: Vec3): Vec3 {
    // rows are the inverse (transpose) rotation, so world = rowsᵀ · local + t.
    const [r0, r1, r2] = body.rows;
    return [
        r0[0] * local[0] + r1[0] * local[1] + r2[0] * local[2] + body.translateMm[0],
        r0[1] * local[0] + r1[1] * local[1] + r2[1] * local[2] + body.translateMm[1],
        r0[2] * local[0] + r1[2] * local[1] + r2[2] * local[2] + body.translateMm[2],
    ];
}

/** R = Rz · Ry · Rx, row-major: rotate about X first, then Y, then Z. */
function rotationMatrix(rotateDeg: Vec3): number[][] {
    const [ax, ay, az] = rotateDeg.map((degrees) => (degrees * Math.PI) / 180);
    const [cx, sx, cy, sy, cz, sz] = [Math.cos(ax), Math.sin(ax), Math.cos(ay), Math.sin(ay), Math.cos(az), Math.sin(az)];
    const rx = [[1, 0, 0], [0, cx, -sx], [0, sx, cx]];
    const ry = [[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]];
    const rz = [[cz, -sz, 0], [sz, cz, 0], [0, 0, 1]];
    return multiply(rz, multiply(ry, rx));
}

function multiply(a: number[][], b: number[][]): number[][] {
    return a.map((row) => [0, 1, 2].map((column) => row[0] * b[0][column] + row[1] * b[1][column] + row[2] * b[2][column]));
}

function placedBounds(local: GeometryBounds, rotation: number[][], translate: Vec3): GeometryBounds {
    const min: Vec3 = [Infinity, Infinity, Infinity];
    const max: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (const x of [local.min[0], local.max[0]]) {
        for (const y of [local.min[1], local.max[1]]) {
            for (const z of [local.min[2], local.max[2]]) {
                for (let axis = 0; axis < 3; axis++) {
                    const value = rotation[axis][0] * x + rotation[axis][1] * y + rotation[axis][2] * z + translate[axis];
                    min[axis] = Math.min(min[axis], value - BOX_MARGIN_MM);
                    max[axis] = Math.max(max[axis], value + BOX_MARGIN_MM);
                }
            }
        }
    }
    return { min, max };
}

export function scaleBounds(bounds: GeometryBounds, scale: number): GeometryBounds {
    return {
        min: [bounds.min[0] * scale, bounds.min[1] * scale, bounds.min[2] * scale],
        max: [bounds.max[0] * scale, bounds.max[1] * scale, bounds.max[2] * scale],
    };
}

/** FNV-1a, enough to tell two GLSL sources apart in a header. */
function hashText(text: string): string {
    let hash = 0x811c9dc5;
    for (let index = 0; index < text.length; index++) {
        hash ^= text.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
}
