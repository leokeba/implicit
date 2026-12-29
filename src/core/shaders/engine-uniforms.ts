/**
 * Single registry for engine-owned uniforms (everything not declared by a
 * scene manifest). Each program's GLSL declaration block is generated from
 * these tables, so adding an engine uniform means: add it here, then bind it
 * where the program draws. The fragment templates carry an
 * `__ENGINE_UNIFORMS_GLSL__` placeholder that the shader pipeline fills in.
 */

import { STEP_BAND_COUNT } from '../gl/step-bands';

export type EngineUniformType = 'float' | 'int' | 'vec2' | 'vec3' | 'vec4';

export interface EngineUniform {
    name: string;
    type: EngineUniformType;
    /** An array's length; absent for a single value. */
    length?: number;
}

function u(type: EngineUniformType, name: string, length?: number): EngineUniform {
    return length === undefined ? { name, type } : { name, type, length };
}

/** Print-domain state shared by every program that evaluates the scene SDF. */
const SCENE_DOMAIN_UNIFORMS: EngineUniform[] = [
    u('float', 'uFrameModulo'),
    u('float', 'uFramePeriod'),
    u('float', 'uMinY'),
    u('float', 'uMaxY'),
    u('float', 'uScale'),
    u('float', 'uMaxRadius'),
    u('float', 'uNozzleDiameter'),
    u('float', 'uFlowRate'),
    u('float', 'uLayerHeight'),
    u('float', 'uLineWidth'),
    u('float', 'uFirstLayerLineWidth'),
];

export const RENDERER_ENGINE_UNIFORMS: EngineUniform[] = [
    u('vec2', 'uResolution'),
    u('float', 'uTime'),
    ...SCENE_DOMAIN_UNIFORMS,
    u('vec3', 'uCameraPos'),
    u('vec3', 'uCameraTarget'),
    u('int', 'uViewMode'),
    u('int', 'uMaxSteps'),
    u('float', 'uHitEpsilon'),
    u('float', 'uMaxDistance'),
    u('float', 'uFocalLength'),
    u('float', 'uStepScale'),
    // Per height band of the slicing box: gl/step-bands.ts.
    u('vec2', 'uStepBandRange'),
    u('vec4', 'uStepBands', STEP_BAND_COUNT),
    u('float', 'uMinStep'),
    u('float', 'uNormalEpsilon'),
    u('int', 'uRefineSteps'),
    u('float', 'uUiLightTheme'),
    u('vec3', 'uLightDir'),
];

export const SLICER_ENGINE_UNIFORMS: EngineUniform[] = [
    ...SCENE_DOMAIN_UNIFORMS,
    u('vec2', 'uSliceMin'),
    u('vec2', 'uSliceMax'),
    u('float', 'uSliceY'),
    u('float', 'uSliceYStep'),
    u('float', 'uSliceGridSize'),
    u('float', 'uIsoSnapEpsilon'),
];

/** The point sampler evaluates the scene at arbitrary positions (transform feedback). */
export const SCENE_POINT_SAMPLER_ENGINE_UNIFORMS: EngineUniform[] = [
    ...SCENE_DOMAIN_UNIFORMS,
];

export function buildEngineUniformBlock(uniforms: EngineUniform[]): string {
    const block = uniforms.map(({ type, name, length }) => `uniform ${type} ${name}${length === undefined ? '' : `[${length}]`};`);
    return [`#define STEP_BAND_COUNT ${STEP_BAND_COUNT}`, ...block].join('\n');
}
