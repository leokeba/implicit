/**
 * Shape-program slots (SHAPE-AUTHORING-PLAN.md, "Compiler"): every number of
 * a shape program reaches GLSL as one component of a packed vec4 array, so
 * editing a number uploads new values instead of recompiling. Packing
 * matters: ANGLE counts every float uniform, and every float[] element, as a
 * whole vector against MAX_FRAGMENT_UNIFORM_VECTORS.
 *
 * In value maps (control values, configuration uniforms) a slot travels as
 * the scalar `uShapeSlots.<index>`, a key no GLSL uniform can collide with.
 */

export const SHAPE_SLOT_ARRAY = 'uShapeSlots';

const COMPONENTS = 'xyzw';

export function shapeSlotKey(index: number): string {
    return `${SHAPE_SLOT_ARRAY}.${index}`;
}

/** The GLSL expression that reads slot `index`. */
export function shapeSlotExpression(index: number): string {
    return `${SHAPE_SLOT_ARRAY}[${index >> 2}].${COMPONENTS[index & 3]}`;
}

/** vec4 elements needed for `slotCount` slots (at least one, so the array is declarable). */
export function shapeSlotVectorCount(slotCount: number): number {
    return Math.max(1, Math.ceil(slotCount / 4));
}

/** `uniform vec4 uShapeSlots[N];` for a program with `slotCount` slots. */
export function shapeSlotDeclaration(slotCount: number, name: string = SHAPE_SLOT_ARRAY): string {
    return `uniform vec4 ${name}[${shapeSlotVectorCount(slotCount)}];`;
}

/** The flat vec4 data for a program's slots, read from a scalar value map. */
export function packShapeSlots(slotCount: number, values: Record<string, number>): Float32Array {
    const data = new Float32Array(shapeSlotVectorCount(slotCount) * 4);
    for (let index = 0; index < slotCount; index++) {
        data[index] = values[shapeSlotKey(index)] ?? 0;
    }
    return data;
}
