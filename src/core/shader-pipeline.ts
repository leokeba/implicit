import type { SceneManifest } from '../scene-runtime';
import { buildCurveGlsl, CURVE_GLSL_HELPERS, curveUniformName, curveUniformNames } from './curves';
import { evaluateSceneManifest, getShapePickProgram, getShapeProgram } from './scene-manifest';
import { SHAPE_SLOT_ARRAY, shapeSlotDeclaration, shapeSlotKey } from './gl/shape-slots';
import {
    buildEngineUniformBlock,
    RENDERER_ENGINE_UNIFORMS,
    SCENE_POINT_SAMPLER_ENGINE_UNIFORMS,
    SLICER_ENGINE_UNIFORMS,
} from './shaders/engine-uniforms';
import type {
    SceneControlDefinition,
    SceneFieldDefinition,
    SceneOption,
} from './shaders/types';

import environmentSource from '../shaders/lib/environment.glsl?raw';
import materialsSource from '../shaders/lib/materials.glsl?raw';
import raymarchSource from '../shaders/lib/raymarch.glsl?raw';
import rendererFragmentTemplateSource from '../shaders/renderer.frag.glsl?raw';
import rendererVertexSource from '../shaders/renderer.vert.glsl?raw';
import scenePointSampleFragmentSource from '../shaders/scene-point-sample.frag.glsl?raw';
import scenePointSampleVertexTemplateSource from '../shaders/scene-point-sample.vert.glsl?raw';
import sdfPrimitivesSource from '../shaders/lib/sdf-primitives.glsl?raw';
import slicerFragmentTemplateSource from '../shaders/slicer.frag.glsl?raw';
import slicerVertexSource from '../shaders/slicer.vert.glsl?raw';
import utilsSource from '../shaders/lib/utils.glsl?raw';

export type {
    SceneControlDefinition,
    SceneControlValueMap,
    SceneFieldDefinition,
    SceneFieldType,
    SceneFieldValue,
    SceneOption,
} from './shaders/types';

export const SCENE_GLSL_FILE = 'scene.glsl';

/** All sources of one scene folder, keyed by file name (scene.glsl, scene.ts, helpers...). */
export type SceneFiles = Record<string, string>;

export interface SceneBundle {
    id: string;
    name: string;
    files: SceneFiles;
}

interface SceneEntry {
    id: string;
    name: string;
    files: SceneFiles;
    manifest: SceneManifest;
    manifestError: string | null;
}

const ACTIVE_SCENE_STORAGE_KEY = 'implicit.activeScene.v1';

const bundledSceneModules = import.meta.glob('../scenes/*/*', {
    eager: true,
    query: '?raw',
    import: 'default',
}) as Record<string, string>;

export interface ShaderSourceUpdates {
    rendererVertex?: string;
    rendererFragmentTemplate?: string;
    slicerVertex?: string;
    slicerFragmentTemplate?: string;
    raymarch?: string;
    sdfPrimitives?: string;
    environment?: string;
    materials?: string;
    utils?: string;
}

interface ShaderSources {
    rendererVertex: string;
    rendererFragmentTemplate: string;
    slicerVertex: string;
    slicerFragmentTemplate: string;
    raymarch: string;
    sdfPrimitives: string;
    environment: string;
    materials: string;
    utils: string;
}

/** Scene files shipped with the app; always available, overlaid by workspace scenes. */
const bundledSceneFiles: ReadonlyMap<string, SceneFiles> = collectSceneFilesFromModules(bundledSceneModules);

const sceneEntries: SceneEntry[] = sortSceneEntries(
    Array.from(bundledSceneFiles.entries()).map(([sceneId, files]) => buildSceneEntry(sceneId, files))
);

let activeSceneId: string = resolveInitialActiveSceneId();

/** Bumped whenever any scene's files or the shared GLSL libraries change. */
let sceneRegistryVersion = 0;

let activeSources: ShaderSources = {
    rendererVertex: rendererVertexSource,
    rendererFragmentTemplate: rendererFragmentTemplateSource,
    slicerVertex: slicerVertexSource,
    slicerFragmentTemplate: slicerFragmentTemplateSource,
    raymarch: raymarchSource,
    sdfPrimitives: sdfPrimitivesSource,
    environment: environmentSource,
    materials: materialsSource,
    utils: utilsSource,
};

export function getAvailableScenes(): SceneOption[] {
    return sceneEntries.map((scene) => ({ id: scene.id, name: scene.name }));
}

export function getSceneBundles(): SceneBundle[] {
    return sceneEntries.map(toSceneBundle);
}

export function getActiveSceneId(): string {
    return activeSceneId;
}

export function getActiveSceneManifest(): SceneManifest {
    return requireActiveEntry().manifest;
}

export function getActiveSceneManifestError(): string | null {
    return requireActiveEntry().manifestError;
}

export function getActiveSceneFiles(): SceneFiles {
    return { ...requireActiveEntry().files };
}

/** A scene's manifest by id (any scene, not only the active one), or null when there is no such scene. */
export function getSceneManifestById(sceneId: string): { manifest: SceneManifest; manifestError: string | null } | null {
    const entry = resolveSceneEntryById(sceneId);
    return entry ? { manifest: entry.manifest, manifestError: entry.manifestError } : null;
}

export function getSceneRegistryVersion(): number {
    return sceneRegistryVersion;
}

export function getSceneControlDefinitions(sceneId: string = activeSceneId): SceneControlDefinition[] {
    const entry = resolveSceneEntryById(sceneId);
    if (!entry) {
        return [];
    }

    const controls: SceneControlDefinition[] = entry.manifest.uniforms.map((spec) => ({
        key: spec.key,
        label: spec.label,
        uniform: spec.key,
        min: spec.min,
        max: spec.max,
        step: spec.step,
        defaultValue: spec.defaultValue,
        section: spec.section,
        description: spec.description,
        options: spec.options,
        hasControl: spec.hasControl,
    }));

    // Curve points ride along as hidden controls, so every engine binds them
    // like any other scene uniform; the curve editor sets their values.
    for (const curve of entry.manifest.curves) {
        curve.points.forEach(([t, value], index) => {
            for (const [axis, defaultValue] of [['t', t], ['v', value]] as const) {
                const name = curveUniformName(curve.key, axis, index);
                controls.push({
                    key: name,
                    label: `${curve.label} ${axis}${index}`,
                    uniform: name,
                    min: defaultValue,
                    max: defaultValue,
                    step: 1,
                    defaultValue,
                    section: curve.section,
                    hasControl: false,
                });
            }
        });
    }

    // Shape-program numbers likewise, bound as one packed vec4 array.
    for (const slot of getShapeProgram(entry.manifest)?.slots ?? []) {
        const key = shapeSlotKey(slot.index);
        controls.push({
            key,
            label: `${slot.step} ${slot.path}`,
            uniform: SHAPE_SLOT_ARRAY,
            min: slot.value,
            max: slot.value,
            step: 1,
            defaultValue: slot.value,
            section: 'Shape',
            hasControl: false,
            slot: slot.index,
        });
    }
    return controls;
}

export function getSceneFieldDefinitions(sceneId: string = activeSceneId): SceneFieldDefinition[] {
    const entry = resolveSceneEntryById(sceneId);
    return entry?.manifest.fields.map((field) => ({ ...field })) ?? [];
}

/**
 * Cross-checks the manifest's uniform declarations against scene.glsl.
 * A declared-but-unreferenced uniform is otherwise silently dropped by the
 * GLSL compiler (its location resolves to null), so the author gets no
 * signal that a control does nothing.
 */
export function getSceneUniformContractWarnings(sceneId: string = activeSceneId): string[] {
    const entry = resolveSceneEntryById(sceneId);
    if (!entry) {
        return [];
    }

    const glsl = entry.files[SCENE_GLSL_FILE] ?? '';
    const program = getShapeProgram(entry.manifest);
    const warnings: string[] = [];
    for (const spec of entry.manifest.uniforms) {
        const usage = new RegExp(`\\b${spec.key}\\b`);
        if (program && !usage.test(program.glsl) && !usage.test(glsl)) {
            warnings.push(`Uniform '${spec.key}' is declared in scene.ts but neither the shape nor scene.glsl reads it; its control has no effect.`);
        } else if (!program && !usage.test(glsl)) {
            warnings.push(`Uniform '${spec.key}' is declared in scene.ts but never referenced in scene.glsl; its control has no effect.`);
        }
    }
    for (const curve of entry.manifest.curves) {
        if (!new RegExp(`\\b${curve.key}\\s*\\(`).test(glsl)) {
            warnings.push(`Curve '${curve.key}' is declared in scene.ts but scene.glsl never calls ${curve.key}(); editing it has no effect.`);
        }
    }

    return warnings;
}

/**
 * Lays workspace scenes over the bundled ones. The overlay is per file: a
 * workspace folder that holds only scene.glsl for a bundled scene id keeps
 * the bundled scene.ts, so saving one file of a bundled scene into the
 * workspace does not strip the rest of it.
 */
export function mergeWithBundledScenes(workspace: SceneBundle[]): SceneBundle[] {
    const byId = new Map<string, SceneBundle>();
    for (const [sceneId, files] of bundledSceneFiles) {
        byId.set(sceneId, { id: sceneId, name: sceneId, files: { ...files } });
    }
    for (const bundle of workspace) {
        byId.set(bundle.id, overlayBundledScene(bundle));
    }
    return Array.from(byId.values()).sort((left, right) => left.id.localeCompare(right.id));
}

/**
 * The files of a workspace scene that replace bundled ones: those whose
 * source differs from the bundled file of the same name, plus files the
 * bundled scene does not have. Null when the id is not a bundled scene.
 */
export function sceneOverrideFiles(bundle: SceneBundle): string[] | null {
    const bundledFiles = bundledSceneFiles.get(bundle.id);
    if (!bundledFiles) {
        return null;
    }
    return Object.keys(bundle.files)
        .filter((fileName) => bundledFiles[fileName] !== bundle.files[fileName])
        .sort();
}

/** One workspace scene with the bundled files of the same id underneath it. */
export function overlayBundledScene(bundle: SceneBundle): SceneBundle {
    const bundledFiles = bundledSceneFiles.get(bundle.id);
    return bundledFiles ? { ...bundle, files: { ...bundledFiles, ...bundle.files } } : bundle;
}

export function replaceSceneBundles(bundles: SceneBundle[]): SceneBundle[] {
    const nextEntries = bundles
        .filter((bundle) => bundle.id.trim().length > 0)
        .map((bundle) => buildSceneEntry(bundle.id, bundle.files));

    if (nextEntries.length === 0) {
        return getSceneBundles();
    }

    sceneEntries.length = 0;
    sceneEntries.push(...sortSceneEntries(nextEntries));
    sceneRegistryVersion++;

    const resolvedActive = resolveSceneEntryById(activeSceneId) ?? sceneEntries[0];
    activeSceneId = resolvedActive?.id ?? activeSceneId;

    return getSceneBundles();
}

export function upsertSceneFile(sceneId: string, fileName: string, source: string): SceneBundle {
    const existing = resolveSceneEntryById(sceneId);
    const files: SceneFiles = existing ? { ...existing.files, [fileName]: source } : { [fileName]: source };
    const nextEntry = buildSceneEntry(existing?.id ?? sceneId.trim(), files);

    if (existing) {
        const index = sceneEntries.indexOf(existing);
        sceneEntries[index] = nextEntry;
    } else {
        sceneEntries.push(nextEntry);
        sortSceneEntriesInPlace();
    }
    sceneRegistryVersion++;

    return toSceneBundle(nextEntry);
}

export function setActiveSceneById(sceneId: string): boolean {
    const nextEntry = resolveSceneEntryById(sceneId);
    if (!nextEntry) {
        return false;
    }

    activeSceneId = nextEntry.id;
    storeActiveSceneId(nextEntry.id);
    return true;
}

export function applyShaderSourceUpdates(updates: ShaderSourceUpdates): void {
    sceneRegistryVersion++;
    activeSources = {
        rendererVertex: updates.rendererVertex ?? activeSources.rendererVertex,
        rendererFragmentTemplate: updates.rendererFragmentTemplate ?? activeSources.rendererFragmentTemplate,
        slicerVertex: updates.slicerVertex ?? activeSources.slicerVertex,
        slicerFragmentTemplate: updates.slicerFragmentTemplate ?? activeSources.slicerFragmentTemplate,
        raymarch: updates.raymarch ?? activeSources.raymarch,
        sdfPrimitives: updates.sdfPrimitives ?? activeSources.sdfPrimitives,
        environment: updates.environment ?? activeSources.environment,
        materials: updates.materials ?? activeSources.materials,
        utils: updates.utils ?? activeSources.utils,
    };
}

export function getRendererVertexSource(): string {
    return activeSources.rendererVertex;
}

/**
 * The viewport's fragment shader. With `pick` and a shape-program scene, the
 * scene code is the program's pick variant and the shader defines
 * IMPLICIT_PICK: it tints marked steps and can read back the step under a
 * pixel (see Renderer.pickStepAt).
 */
export function composeRendererFragmentSource(options: { pick?: boolean } = {}): string {
    const entry = requireActiveEntry();
    const pick = options.pick ? getShapePickProgram(entry.manifest) : null;
    // The Modifier Values view visualizes exactly one field; by convention it
    // is the manifest's first. All declared fields are still sampled for
    // postprocess scripts — this choice only affects the debug view.
    const activeField = entry.manifest.fields[0] ?? null;
    return substituteTokens(activeSources.rendererFragmentTemplate, {
        __ENGINE_UNIFORMS_GLSL__: buildEngineUniformBlock(RENDERER_ENGINE_UNIFORMS),
        __SDF_PRIMITIVES_GLSL__: activeSources.sdfPrimitives,
        __UTILS_GLSL__: activeSources.utils,
        __SCENE_GLSL__: composeSceneGlsl(entry, pick?.glsl),
        __PICK_GLSL__: pick ? buildPickDeclarations(pick.steps.length) : '',
        __RAYMARCH_GLSL__: activeSources.raymarch,
        __ENVIRONMENT_GLSL__: activeSources.environment,
        __MATERIALS_GLSL__: activeSources.materials,
        __MODIFIER_VIEW_GLSL__: buildModifierViewSource(activeField),
    });
}

/** The active scene's pick steps (names by pick index, and what lies below each), or null. */
export function getActiveScenePickSteps(): { steps: string[]; descendants: number[][] } | null {
    const pick = getShapePickProgram(requireActiveEntry().manifest);
    return pick ? { steps: pick.steps, descendants: pick.descendants } : null;
}

/** Packed marks per pick step (1 hover, 2 selection), bound as `uPickMarks`. */
export const PICK_MARKS_UNIFORM = 'uPickMarks';

function buildPickDeclarations(stepCount: number): string {
    return [
        '#define IMPLICIT_PICK 1',
        'uniform int uPickMode;',
        'uniform vec2 uPickPixel;',
        `uniform vec4 ${PICK_MARKS_UNIFORM}[${Math.max(1, Math.ceil(stepCount / 4))}];`,
        'float pickMark(int index) {',
        `    return index < 0 || index >= ${stepCount} ? 0.0 : ${PICK_MARKS_UNIFORM}[index >> 2][index & 3];`,
        '}',
    ].join('\n');
}

export function getSlicerVertexSource(): string {
    return activeSources.slicerVertex;
}

/** The slicer's grid program for the active scene, or for any scene by id (the parity tool). */
export function composeSlicerFragmentSource(sceneId?: string): string {
    const entry = sceneId === undefined ? requireActiveEntry() : resolveSceneEntryById(sceneId);
    if (!entry) {
        throw new Error(`There is no scene '${sceneId}'.`);
    }
    return substituteTokens(activeSources.slicerFragmentTemplate, {
        __ENGINE_UNIFORMS_GLSL__: buildEngineUniformBlock(SLICER_ENGINE_UNIFORMS),
        __SDF_PRIMITIVES_GLSL__: activeSources.sdfPrimitives,
        __UTILS_GLSL__: activeSources.utils,
        __SCENE_GLSL__: composeSceneGlsl(entry),
    });
}

/**
 * A transform-feedback program that evaluates the scene at arbitrary points.
 * `varyings` are captured interleaved, in order, per point; `components` is
 * how many floats each one contributes.
 */
export interface ScenePointSamplerSources {
    vertex: string;
    fragment: string;
    varyings: string[];
    components: number[];
    signature: string;
}

/** `mapScene` at arbitrary points, for surface marching (one float per point). */
export function composeScenePointDistanceSources(): ScenePointSamplerSources {
    return composeScenePointSampler('scene:distance', [{ type: 'float', expression: 'mapScene(p)' }]);
}

/**
 * Every manifest field at arbitrary points in one pass (postprocess inputs):
 * a vecN field is captured as one vecN output, so a point costs one scene
 * evaluation per field rather than one draw per component.
 */
export function composeSceneFieldSources(fields: SceneFieldDefinition[]): ScenePointSamplerSources {
    return composeScenePointSampler(
        `scene:fields:${fields.map((field) => `${field.key}:${field.fn}:${field.type}`).join(',')}`,
        fields.map((field) => ({ type: field.type, expression: `${field.fn}(p)` })),
    );
}

function composeScenePointSampler(
    signature: string,
    outputs: Array<{ type: SceneFieldDefinition['type']; expression: string }>,
): ScenePointSamplerSources {
    const varyings = outputs.map((_, index) => `vPointOutput${index}`);
    const declarations = outputs.map((output, index) => `out ${output.type} ${varyings[index]};`);
    const assignments = outputs.map((output, index) => `    ${varyings[index]} = ${output.expression};`);
    const vertex = substituteTokens(scenePointSampleVertexTemplateSource, {
        __ENGINE_UNIFORMS_GLSL__: buildEngineUniformBlock(SCENE_POINT_SAMPLER_ENGINE_UNIFORMS),
        __SDF_PRIMITIVES_GLSL__: activeSources.sdfPrimitives,
        __UTILS_GLSL__: activeSources.utils,
        __SCENE_GLSL__: composeSceneGlsl(requireActiveEntry()),
        __POINT_OUTPUTS_GLSL__: [
            ...declarations,
            '',
            'void writePointOutputs(vec3 p) {',
            ...assignments,
            '}',
        ].join('\n'),
    });
    return {
        vertex,
        fragment: scenePointSampleFragmentSource,
        varyings,
        components: outputs.map((output) => fieldComponentCount(output.type)),
        signature,
    };
}

function fieldComponentCount(type: SceneFieldDefinition['type']): number {
    switch (type) {
        case 'vec2':
            return 2;
        case 'vec3':
            return 3;
        case 'vec4':
            return 4;
        default:
            return 1;
    }
}

export interface SceneGeometrySource {
    id: string;
    title: string;
    glsl: string;
    sceneUniforms: string[];
    /** Slots of a shape program (read from `uShapeSlots`), null for a GLSL scene. */
    slotCount: number | null;
}

/**
 * The active scene as a standalone GLSL unit for other engines (the optics
 * adapter): the SDF libraries plus scene.glsl, without uniform declarations
 * (the consumer declares `sceneUniforms` and the engine's domain uniforms).
 */
export function composeActiveSceneGeometrySource(): SceneGeometrySource {
    return composeGeometrySourceForEntry(requireActiveEntry());
}

/** Any scene as a standalone GLSL unit (pinned optics targets); null when there is no such scene. */
export function composeSceneGeometrySource(sceneId: string): SceneGeometrySource | null {
    const entry = resolveSceneEntryById(sceneId);
    return entry ? composeGeometrySourceForEntry(entry) : null;
}

function composeGeometrySourceForEntry(entry: SceneEntry): SceneGeometrySource {
    const program = getShapeProgram(entry.manifest);
    return {
        id: entry.id,
        title: entry.name,
        glsl: [
            activeSources.sdfPrimitives,
            activeSources.utils,
            buildSceneCurveGlsl(entry.manifest),
            `// __SCENE_GLSL_BEGIN__\n${entry.files[SCENE_GLSL_FILE] ?? ''}\n// __SCENE_GLSL_END__`,
            program?.glsl ?? '',
        ].filter((part) => part.length > 0).join('\n\n'),
        sceneUniforms: [
            ...entry.manifest.uniforms.map((spec) => spec.key),
            ...entry.manifest.curves.flatMap((curve) => curveUniformNames(curve.key, curve.points.length)),
        ],
        slotCount: program ? program.slots.length : null,
    };
}

/**
 * A study's compiled shape program as a standalone GLSL unit: the SDF
 * libraries, the study's helpers and the program. utils.glsl reads three of
 * the engine's print uniforms in helpers a shape program never calls; they
 * are consts here, so the unit declares no uniform but its slots.
 */
export function composeShapeGeometryGlsl(programGlsl: string, helpers: string): string {
    return [
        activeSources.sdfPrimitives,
        'const float uLineWidth = 0.4;\nconst float uLayerHeight = 0.2;\nconst float uScale = 1.0;',
        activeSources.utils,
        helpers,
        programGlsl,
    ].filter((part) => part.trim().length > 0).join('\n\n');
}

/**
 * The active scene's generated GLSL and its hash, for the reproducibility
 * header; null for a GLSL scene (its files are the whole record).
 */
export function getActiveSceneGeneratedGlsl(): { glsl: string; hash: string } | null {
    const program = getShapeProgram(requireActiveEntry().manifest);
    return program ? { glsl: program.glsl, hash: program.structureHash } : null;
}

export function getSlicerProgramSignature(): string {
    return `${activeSources.slicerVertex}::${composeSlicerFragmentSource()}`;
}

/**
 * Fills every placeholder token exactly once and fails loudly when a template
 * is missing one — a mangled template surfaces as a readable status message
 * instead of an opaque GLSL compile error about an unsubstituted token.
 */
function substituteTokens(template: string, replacements: Record<string, string>): string {
    let source = template;
    for (const [token, replacement] of Object.entries(replacements)) {
        const index = source.indexOf(token);
        if (index === -1) {
            throw new Error(`Shader template is missing the ${token} placeholder.`);
        }
        source = source.slice(0, index) + replacement + source.slice(index + token.length);
    }
    return source;
}

/** `programGlsl` replaces the shape program's code (the pick variant). */
function composeSceneGlsl(entry: SceneEntry, programGlsl?: string): string {
    const glsl = entry.files[SCENE_GLSL_FILE] ?? '';
    const program = getShapeProgram(entry.manifest);
    const uniformBlock = buildSceneUniformBlock(entry.manifest);
    // Marker comments delimit the author's scene.glsl inside the composed
    // source so compile errors can be reported with scene-relative line
    // numbers (see core/gl/program.ts). They travel with the source through
    // worker postMessage and hot reload, so no side-channel is needed.
    const markedGlsl = `// __SCENE_GLSL_BEGIN__\n${glsl}\n// __SCENE_GLSL_END__`;
    return [
        uniformBlock,
        program ? shapeSlotDeclaration(program.slots.length) : '',
        buildSceneCurveGlsl(entry.manifest),
        markedGlsl,
        // A shape program's mapScene comes after scene.glsl, whose helpers it calls.
        programGlsl ?? program?.glsl ?? '',
    ]
        .filter((part) => part.length > 0)
        .join('\n\n');
}

function buildSceneUniformBlock(manifest: SceneManifest): string {
    return [
        ...manifest.uniforms.map((spec) => spec.key),
        ...manifest.curves.flatMap((curve) => curveUniformNames(curve.key, curve.points.length)),
    ]
        .map((name) => `uniform float ${name};`)
        .join('\n');
}

/** The manifest's curve functions (their uniforms are declared elsewhere), or ''. */
function buildSceneCurveGlsl(manifest: SceneManifest): string {
    if (manifest.curves.length === 0) {
        return '';
    }
    return [
        CURVE_GLSL_HELPERS,
        ...manifest.curves.map((curve) => buildCurveGlsl(curve.key, curve.points.length, curve.interpolation)),
    ].join('\n\n');
}

function collectSceneFilesFromModules(modules: Record<string, string>): Map<string, SceneFiles> {
    const filesByScene = new Map<string, SceneFiles>();

    for (const [modulePath, source] of Object.entries(modules)) {
        const segments = modulePath.split('/');
        const fileName = segments.pop() ?? '';
        const sceneId = segments.pop() ?? '';
        if (!sceneId || !fileName) {
            continue;
        }

        const files = filesByScene.get(sceneId) ?? {};
        files[fileName] = typeof source === 'string' ? source : '';
        filesByScene.set(sceneId, files);
    }

    return filesByScene;
}

function buildSceneEntry(sceneId: string, files: SceneFiles): SceneEntry {
    const evaluation = evaluateSceneManifest(sceneId, files);
    return {
        id: sceneId,
        name: evaluation.manifest.title ?? toSceneLabel(sceneId),
        files,
        manifest: evaluation.manifest,
        manifestError: evaluation.error,
    };
}

function toSceneBundle(entry: SceneEntry): SceneBundle {
    return {
        id: entry.id,
        name: entry.name,
        files: { ...entry.files },
    };
}

function sortSceneEntries(entries: SceneEntry[]): SceneEntry[] {
    return entries.slice().sort((left, right) => left.name.localeCompare(right.name));
}

function sortSceneEntriesInPlace(): void {
    sceneEntries.sort((left, right) => left.name.localeCompare(right.name));
}

function requireActiveEntry(): SceneEntry {
    const entry = resolveSceneEntryById(activeSceneId) ?? sceneEntries[0];
    if (!entry) {
        throw new Error('No scenes are available. Add a folder under src/scenes/<id>/ with a scene.glsl.');
    }

    return entry;
}

function buildModifierViewSource(field: SceneFieldDefinition | null): string {
    if (!field) {
        return [
            'float sampleModifierViewValue(vec3 p) {',
            '    return 0.0;',
            '}',
            '',
            'float normalizeModifierViewValue(float value) {',
            '    return clamp(value, 0.0, 1.0);',
            '}',
        ].join('\n');
    }

    const valueExpr = buildFieldScalarExpression(field, 'p');
    const minValue = Number.isFinite(field.minValue) ? field.minValue : 0;
    const maxValue = Number.isFinite(field.maxValue) ? field.maxValue : 1;

    return [
        `float sampleModifierViewValue(vec3 p) {`,
        `    ${valueExpr}`,
        `}`,
        '',
        'float normalizeModifierViewValue(float value) {',
        `    float minValue = ${minValue.toFixed(6)};`,
        `    float maxValue = ${maxValue.toFixed(6)};`,
        '    float span = max(1e-6, maxValue - minValue);',
        '    return clamp((value - minValue) / span, 0.0, 1.0);',
        '}',
    ].join('\n');
}

function buildFieldScalarExpression(field: SceneFieldDefinition, argName: string): string {
    const fnCall = `${field.fn}(${argName})`;
    switch (field.type) {
        case 'vec2':
            return `vec2 value = ${fnCall}; return value.x;`;
        case 'vec3':
            return `vec3 value = ${fnCall}; return value.x;`;
        case 'vec4':
            return `vec4 value = ${fnCall}; return value.x;`;
        case 'float':
        default:
            return `return ${fnCall};`;
    }
}

function resolveSceneEntryById(sceneId: string): SceneEntry | undefined {
    const target = sceneId.trim();
    if (!target) {
        return undefined;
    }

    return sceneEntries.find((scene) => scene.id === target);
}

function toSceneLabel(sceneId: string): string {
    const withSpaces = sceneId
        .replace(/([a-z\d])([A-Z])/g, '$1 $2')
        .replace(/[_-]+/g, ' ')
        .trim();
    if (!withSpaces) {
        return 'Scene';
    }

    return withSpaces
        .split(/\s+/)
        .map((token) => token.charAt(0).toUpperCase() + token.slice(1))
        .join(' ');
}

function resolveInitialActiveSceneId(): string {
    // sessionStorage keeps the selection across reloads and across HMR
    // re-evaluations of this module.
    const fromSession = readStoredActiveSceneId();
    const fromDefault = sceneEntries[0]?.id;
    const candidate = fromSession ?? fromDefault ?? 'defaultScene';
    const entry = resolveSceneEntryById(candidate);
    return entry?.id ?? (sceneEntries[0]?.id ?? 'defaultScene');
}

function readStoredActiveSceneId(): string | undefined {
    if (typeof window === 'undefined') {
        return undefined;
    }

    try {
        const value = window.sessionStorage.getItem(ACTIVE_SCENE_STORAGE_KEY);
        return value ?? undefined;
    } catch {
        return undefined;
    }
}

function storeActiveSceneId(sceneId: string): void {
    if (typeof window === 'undefined') {
        return;
    }

    try {
        window.sessionStorage.setItem(ACTIVE_SCENE_STORAGE_KEY, sceneId);
    } catch {
        // Ignore storage write failures.
    }
}
