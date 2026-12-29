/**
 * Composes the trace shader for one world: every body's geometry module,
 * its globals prefixed per body, spliced into the trace template with a
 * dispatcher `optModuleField(body, p)`. Only structure lives in the source;
 * every value (placement, material, emitter, sensors, module uniforms) is a
 * uniform, so editing a value never recompiles.
 */

import { STEP_BAND_COUNT } from '../../core/gl/step-bands';
import type { BodyProgram } from './bodies';
import { prefixGlslSymbols, prefixedName } from './glsl-rename';
import traceFragmentTemplate from '../shaders/trace.frag.glsl?raw';

const GEOMETRY_TOKEN = '__GEOMETRY_GLSL__';

/** The prefix of body `index`'s globals and uniforms. */
export function bodyPrefix(index: number): string {
    return `ob${index}`;
}

/** The name a body's module uniform has in the composed shader. */
export function bodyUniformName(index: number, name: string): string {
    return prefixedName(bodyPrefix(index), name);
}

/** The prefix of body `index`'s region function and its uniforms. */
function regionPrefix(index: number): string {
    return `or${index}`;
}

/** The name a body's region-function uniform has in the composed shader. */
export function regionUniformName(index: number, name: string): string {
    return prefixedName(regionPrefix(index), name);
}

/**
 * `eventOutputs`: events one pass writes per photon (the tracer's, set by the
 * GPU's draw buffers). `localBounds`: compile in the local-bound march and
 * bound pass (light-tracer.ts, LOCAL_BOUNDS_FROM). `glow`: compile in the
 * bodies' glow sensors.
 */
export function composeTraceFragmentSource(bodies: BodyProgram[], eventOutputs: number, localBounds: boolean, glow: boolean): string {
    const index = traceFragmentTemplate.indexOf(GEOMETRY_TOKEN);
    if (index === -1) {
        throw new Error(`The trace template is missing ${GEOMETRY_TOKEN}.`);
    }
    return traceFragmentTemplate.slice(0, index)
        + `#define OPT_EVENT_OUTPUTS ${eventOutputs}\n`
        + (localBounds ? '#define OPT_LOCAL_BOUNDS\n' : '')
        + (glow ? '#define OPT_GLOW\n' : '')
        + composeGeometryBlock(bodies)
        + traceFragmentTemplate.slice(index + GEOMETRY_TOKEN.length);
}

/** The program cache key: what the source depends on. */
export function traceProgramKey(bodies: BodyProgram[], eventOutputs: number, localBounds: boolean, glow: boolean): string {
    return `${eventOutputs}${localBounds ? ' local' : ''}${glow ? ' glow' : ''}\n` + bodies.map((body) => {
        const arrays = body.uniformArrays.map((array) => `${array.name}[${array.length}]`).join(',');
        const region = body.region ? `\n${body.region.entry}\n${body.region.uniformNames.join(',')}\n${body.region.glsl}` : '';
        return `${body.entry}\n${body.uniformNames.join(',')}\n${arrays}\n${body.glsl}${region}`;
    }).join('\n\u0000\n') || 'empty';
}

function composeGeometryBlock(bodies: BodyProgram[]): string {
    const lines = [`#define OPT_BODY_COUNT ${bodies.length}`, `#define STEP_BAND_COUNT ${STEP_BAND_COUNT}`];
    if (bodies.length === 0) {
        return lines.join('\n');
    }
    const dispatch: string[] = [];
    const regions: string[] = [];
    bodies.forEach((body, index) => {
        const prefix = bodyPrefix(index);
        const renamed = prefixGlslSymbols(body.glsl, prefix, [...body.uniformNames, ...body.uniformArrays.map((array) => array.name)]);
        lines.push(
            '',
            `// Body ${index}: ${body.label.replace(/\s+/g, ' ')}`,
            ...body.uniformNames.map((name) => `uniform float ${renamed.rename(name)};`),
            ...body.uniformArrays.map((array) => `uniform vec4 ${renamed.rename(array.name)}[${array.length}];`),
            renamed.source,
        );
        dispatch.push(`    if (body == ${index}) { return ${renamed.rename(body.entry)}(p); }`);
        if (body.region) {
            const region = prefixGlslSymbols(body.region.glsl, regionPrefix(index), body.region.uniformNames);
            lines.push(
                '',
                `// Body ${index}: its region function`,
                ...body.region.uniformNames.map((name) => `uniform float ${region.rename(name)};`),
                region.source,
            );
            regions.push(`    if (body == ${index}) { return int(${region.rename(body.region.entry)}(local)); }`);
        }
    });
    lines.push(
        '',
        'float optModuleField(int body, vec3 p) {',
        ...dispatch,
        '    return 1e30;',
        '}',
        '',
        '// The region of a surface point, local mm (0 for a body with one material).',
        'int optBodyRegion(int body, vec3 local) {',
        ...regions,
        '    return 0;',
        '}',
    );
    return lines.join('\n');
}
