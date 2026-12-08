/**
 * Composes the trace shader for one world: the followed geometry module (or
 * none) spliced into the trace template. Only structure lives in the
 * source; every value (placement, emitter, sensor, uniforms) is a uniform,
 * so editing a value never recompiles.
 */

import { geometryStructureKey, type GeometryModule } from '../geometry/contract';
import traceFragmentTemplate from '../shaders/trace.frag.glsl?raw';

const GEOMETRY_TOKEN = '__GEOMETRY_GLSL__';

export function composeTraceFragmentSource(module: GeometryModule | null): string {
    const index = traceFragmentTemplate.indexOf(GEOMETRY_TOKEN);
    if (index === -1) {
        throw new Error(`The trace template is missing ${GEOMETRY_TOKEN}.`);
    }
    return traceFragmentTemplate.slice(0, index)
        + composeGeometryBlock(module)
        + traceFragmentTemplate.slice(index + GEOMETRY_TOKEN.length);
}

/** The program cache key: what the source depends on. */
export function traceProgramKey(module: GeometryModule | null): string {
    return module ? geometryStructureKey(module) : 'empty';
}

function composeGeometryBlock(module: GeometryModule | null): string {
    if (!module) {
        return [
            '#define OPT_HAS_BODY 0',
            'float optModuleField(vec3 p) { return 1e30; }',
        ].join('\n');
    }
    const uniforms = Object.keys(module.uniforms)
        .sort()
        .map((name) => `uniform float ${name};`)
        .join('\n');
    return [
        `// Geometry module ${module.id}`,
        uniforms,
        '',
        module.glsl,
        '',
        `float optModuleField(vec3 p) { return ${module.entry}(p); }`,
        '#define OPT_HAS_BODY 1',
    ].join('\n');
}
