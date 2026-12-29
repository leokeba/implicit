import { SHAPE_SLOT_ARRAY } from '../core/gl/shape-slots';
import type { ResolvedPipelineStep } from '../core/postprocess-registry';
import { hashString } from '../core/script-host';
import type { VaseSlicerSettings } from '../core/slicer';
import { describeOverrides, formatHeaderNumber } from './overrides';
import type { SceneOverrides, SourceRevision } from './types';

export interface ReproducibilityRecord {
    sceneId: string;
    variant: string | null;
    /** The scene folder's files, by name. */
    files: Record<string, string>;
    /** Hash of a shape program's compiled GLSL, which also depends on the compiler; null for a GLSL scene. */
    generatedHash: string | null;
    /** The sources' git commits; empty when they could not be read. */
    revisions: SourceRevision[];
    /** The postprocess steps that ran. */
    steps: ResolvedPipelineStep[];
    overrides: SceneOverrides;
    settings: VaseSlicerSettings;
    uniformValues: Record<string, number>;
    paramValues: Record<string, number>;
}

/** Header lines that make the exported file traceable back to its sources. */
export function buildReproducibilityHeader(record: ReproducibilityRecord): string[] {
    const { sceneId, files } = record;
    const lines: string[] = ['IMPLICIT_BLOCK_START', `implicit_scene = ${sceneId}`];

    if (record.variant !== null) {
        lines.push(`implicit_variant = ${record.variant}`);
    }
    if (record.revisions.length === 0) {
        lines.push('implicit_commit = unknown');
    }
    for (const revision of record.revisions) {
        lines.push(`implicit_commit = ${revision.source} ${revision.commit}${revision.modified ? ' modified' : ''}`);
    }

    for (const fileName of Object.keys(files).sort()) {
        lines.push(`implicit_file = ${sceneId}/${fileName} fnv1a:${hashString(files[fileName] ?? '')}`);
    }
    if (record.generatedHash !== null) {
        lines.push(`implicit_generated = ${sceneId}/mapScene fnv1a:${record.generatedHash}`);
    }

    for (const step of record.steps) {
        const paramText = Object.entries(step.params)
            .map(([key, value]) => `${key}=${formatHeaderNumber(value)}`)
            .join(' ');
        lines.push(`implicit_postprocess = ${step.scriptId ?? step.name}${paramText ? ` ${paramText}` : ''}`);
    }

    const overrideLines = describeOverrides(record.overrides);
    if (overrideLines.length === 0) {
        lines.push('implicit_overrides = none');
    }
    lines.push(...overrideLines.map((line) => `implicit_override = ${line}`));

    lines.push(`implicit_settings = ${JSON.stringify(record.settings)}`);
    // Shape-program slots are scene.ts's own numbers, covered by its hash.
    const uniforms = Object.fromEntries(Object.entries(record.uniformValues).filter(([key]) => !key.startsWith(`${SHAPE_SLOT_ARRAY}.`)));
    lines.push(`implicit_uniforms = ${JSON.stringify(uniforms)}`);
    lines.push(`implicit_params = ${JSON.stringify(record.paramValues)}`);
    lines.push('IMPLICIT_BLOCK_END');
    return lines;
}
