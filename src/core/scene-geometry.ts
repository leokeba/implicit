/**
 * The scene side of the optics geometry contract (OPTICS-PLAN.md section
 * 4.2): turns the active scene and its resolved configuration into a
 * GeometryModule and pushes it to subscribers whenever the studio resolves
 * configuration again. This file is the only bridge between scenes and
 * src/optics/, which never imports the pipeline or the controller.
 */

import type {
    GeometryFeed,
    GeometryForm,
    GeometryLibrary,
    GeometryListener,
    GeometryModule,
    GeometrySubscription,
    PinnedGeometryRequest,
    ShapeGeometryRequest,
} from '../optics/geometry/contract';
import { geometryStructureKey } from '../optics/geometry/contract';
import type { FilamentProfile } from './filament-profiles';
import { isShape, isShapeNode } from '../shape-runtime';
import { packShapeSlots, SHAPE_SLOT_ARRAY, shapeSlotKey } from './gl/shape-slots';
import type { StepBands } from './gl/step-bands';
import type { PrinterModel } from './printer-models';
import type { SceneBoundMeter } from './scene-bound';
import { NO_SCENE_OVERRIDES, resolveSceneConfiguration } from './scene-configuration';
import { hashString } from './script-host';
import { evaluateShapeBound } from './shape/bounds';
import { compileShapeProgram, type ShapeProgramInput } from './shape/compile';
import {
    composeActiveSceneGeometrySource,
    composeShapeGeometryGlsl,
    composeSceneGeometrySource,
    getSceneManifestById,
    type SceneGeometrySource,
} from './shader-pipeline';
import type { VaseSlicerSettings } from './slicer';

/** How a scene is read by optics: the printed vase wall, or the filled solid. */
export type SceneGeometryForm = 'printed' | 'solid';

interface SceneGeometryInputs {
    settings: VaseSlicerSettings;
    uniformValues: Record<string, number>;
    manifestError: string | null;
    /** A shape program's analytic distance bound; null without one, and it is then measured. */
    lipschitz: number | null;
    /** A shape program's analytic bound per height band, when it has one. */
    lipschitzBands: StepBands | null;
}

interface Subscriber {
    listener: GeometryListener;
    lastStructure: string | null;
}

/**
 * A feed over the active scene. `publish()` is called by the studio after
 * every configuration resolution; subscribers get `onModule` when the GLSL
 * or its uniform set changed and `onValues` otherwise.
 */
export class SceneGeometryFeed {
    private readonly subscribers = new Map<SceneGeometryForm, Set<Subscriber>>();
    private inputs: SceneGeometryInputs | null = null;

    public constructor(private readonly meter: SceneBoundMeter) {
        meter.subscribe(() => {
            if (this.inputs?.lipschitz === null) {
                this.publish(this.inputs);
            }
        });
    }

    public forForm(form: SceneGeometryForm): GeometryFeed {
        return {
            subscribe: (listener) => this.subscribe(form, listener),
        };
    }

    public publish(inputs: SceneGeometryInputs): void {
        this.inputs = inputs;
        for (const [form, subscribers] of this.subscribers) {
            for (const subscriber of subscribers) {
                this.deliver(form, subscriber);
            }
        }
    }

    private subscribe(form: SceneGeometryForm, listener: GeometryListener): GeometrySubscription {
        const subscriber: Subscriber = { listener, lastStructure: null };
        const set = this.subscribers.get(form) ?? new Set<Subscriber>();
        set.add(subscriber);
        this.subscribers.set(form, set);
        this.deliver(form, subscriber);
        return {
            close: () => {
                set.delete(subscriber);
            },
        };
    }

    private deliver(form: SceneGeometryForm, subscriber: Subscriber): void {
        if (!this.inputs) {
            return;
        }
        if (this.inputs.manifestError) {
            subscriber.listener.onError(`Scene manifest: ${this.inputs.manifestError}`);
            return;
        }

        let module: GeometryModule;
        try {
            module = buildSceneGeometryModule(form, composeActiveSceneGeometrySource(), this.inputs, this.meter);
        } catch (error) {
            subscriber.listener.onError(error instanceof Error ? error.message : String(error));
            return;
        }

        const structure = geometryStructureKey(module);
        if (structure !== subscriber.lastStructure) {
            subscriber.lastStructure = structure;
            subscriber.listener.onModule(module);
            return;
        }
        subscriber.listener.onValues({
            uniforms: module.uniforms,
            uniformArrays: module.uniformArrays,
            unitsToMm: module.unitsToMm,
            bounds: module.bounds,
            form: module.form,
            lipschitz: module.lipschitz,
            lipschitzBands: module.lipschitzBands,
            hash: module.hash,
        });
    }
}

/**
 * Scenes by id for studies that pin one (`pinnedScene()`): each is resolved
 * through the configuration ladder with its manifest's defaults, the
 * presets it names, and only the uniforms and bead width the study sets. The studio calls
 * `changed()` when scene sources or presets change.
 */
export class SceneGeometryLibrary implements GeometryLibrary {
    private readonly listeners = new Set<() => void>();

    public constructor(
        private readonly presets: () => { printerModels: PrinterModel[]; filamentProfiles: FilamentProfile[] },
        private readonly meter: SceneBoundMeter,
    ) {
        meter.subscribe(() => this.changed());
    }

    public resolve(request: PinnedGeometryRequest): GeometryModule {
        const scene = getSceneManifestById(request.sceneId);
        const source = composeSceneGeometrySource(request.sceneId);
        if (!scene || !source) {
            throw new Error(`There is no scene '${request.sceneId}'.`);
        }
        if (scene.manifestError) {
            throw new Error(`Scene '${request.sceneId}' manifest: ${scene.manifestError}`);
        }
        const known = new Set(scene.manifest.uniforms.map((spec) => spec.key));
        for (const key of Object.keys(request.uniforms)) {
            if (!known.has(key)) {
                throw new Error(`Scene '${request.sceneId}' has no uniform '${key}' (it has ${[...known].join(', ') || 'none'}).`);
            }
        }
        const { printerModels, filamentProfiles } = this.presets();
        const configuration = resolveSceneConfiguration({
            manifest: scene.manifest,
            printerModels,
            filamentProfiles,
            overrides: {
                ...NO_SCENE_OVERRIDES,
                uniforms: { ...request.uniforms },
                slicer: request.beadMm === null ? {} : { lineWidth: request.beadMm },
            },
        });
        if (configuration.preprocessError) {
            throw new Error(`Scene '${request.sceneId}' preprocess(): ${configuration.preprocessError}`);
        }
        const { lineWidth } = configuration.settings;
        if (request.beadMm !== null && lineWidth !== request.beadMm) {
            throw new Error(`beadMm: the slicer cannot print a ${request.beadMm} mm line (the nearest it takes is ${lineWidth} mm).`);
        }
        return buildSceneGeometryModule(request.form, source, {
            settings: configuration.settings,
            uniformValues: configuration.uniformValues,
            manifestError: null,
            lipschitz: configuration.shapeBound?.lipschitz ?? null,
            lipschitzBands: configuration.shapeBound?.bands ?? null,
        }, this.meter);
    }

    public compileShape(request: ShapeGeometryRequest): GeometryModule & { lipschitz: number } {
        return compileStudyShape(request);
    }

    public subscribe(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    public changed(): void {
        for (const listener of this.listeners) {
            listener();
        }
    }
}

/** The tracer's bound range (study/runtime.ts). */
const MAX_LIPSCHITZ = 64;

/**
 * A study's shape program as a solid module in mm: compiled like a scene's,
 * its numbers in slots, its bound computed over the box around `boundsMm`
 * (x and z within the largest |x| or |z| of the box, as the slicing box is
 * read), per height band too.
 */
function compileStudyShape(request: ShapeGeometryRequest): GeometryModule & { lipschitz: number } {
    if (!isShape(request.shape)) {
        throw new Error(isShapeNode(request.shape)
            ? `shape must be a 3D shape, not a ${request.shape.kind === 'field' ? 'field' : '2D section'} ('${request.shape.op}').`
            : 'shape must come from implicit/shape (sphere(), cylinder(), union(), ...).');
    }
    const uniform = findUniformNode(request.shape);
    if (uniform) {
        throw new Error('uniform() belongs to scenes; in a study, pass params into the shape as numbers.');
    }
    const input: ShapeProgramInput = { shape: request.shape, fields: [], steps: [], analysis: null };
    const program = compileShapeProgram(input);
    const values: Record<string, number> = {};
    for (const slot of program.slots) {
        values[shapeSlotKey(slot.index)] = slot.value;
    }
    const { min, max } = request.boundsMm;
    const bound = evaluateShapeBound(program, input, values, {
        minY: min[1],
        maxY: max[1],
        maxRadius: Math.max(Math.abs(min[0]), Math.abs(max[0]), Math.abs(min[2]), Math.abs(max[2])),
    });
    Object.assign(values, bound.derived);
    const declared = request.lipschitz;
    if (bound.lipschitz === null && declared === null) {
        throw new Error(`the shape has no analytic distance bound (${bound.unknown}); declare one with lipschitz.`);
    }
    const lipschitz = Math.max(declared ?? 1, bound.lipschitz ?? 1);
    if (lipschitz > MAX_LIPSCHITZ) {
        throw new Error(`the shape's distance bound is ${lipschitz.toFixed(1)} inside its bounds; the tracer takes at most ${MAX_LIPSCHITZ}.`);
    }
    const module: Omit<GeometryModule, 'hash'> & { lipschitz: number } = {
        id: `shape:${program.structureHash}`,
        title: 'Shape program',
        glsl: composeShapeGeometryGlsl(program.glsl, request.helpers),
        entry: 'mapScene',
        uniforms: {},
        uniformArrays: { [SHAPE_SLOT_ARRAY]: Array.from(packShapeSlots(program.slots.length, values)) },
        unitsToMm: 1,
        bounds: { min: [...min], max: [...max] },
        form: { kind: 'solid' },
        lipschitz,
        lipschitzBands: bound.bands && {
            ...bound.bands,
            lipschitz: bound.bands.lipschitz.map((value) => Math.max(declared ?? 1, value)),
        },
    };
    return { ...module, hash: hashString(JSON.stringify(module)) };
}

/** The first `uniform()` node in a shape's IR, if any. */
function findUniformNode(root: unknown): unknown {
    const seen = new Set<unknown>();
    const visit = (value: unknown): unknown => {
        if (!value || typeof value !== 'object' || seen.has(value)) {
            return null;
        }
        seen.add(value);
        if (isShapeNode(value) && value.op === 'uniform') {
            return value;
        }
        const children = isShapeNode(value) ? value.args : Array.isArray(value) ? value : Object.values(value);
        for (const child of children) {
            const found = visit(child);
            if (found) {
                return found;
            }
        }
        return null;
    };
    return visit(root);
}

function buildSceneGeometryModule(form: SceneGeometryForm, source: SceneGeometrySource, inputs: SceneGeometryInputs, meter: SceneBoundMeter): GeometryModule {
    const { settings } = inputs;

    // Engine uniforms a scene may read (SCENE_DOMAIN_UNIFORMS), with the
    // values the slicer would use. Frame state is pinned: optics is static.
    const uniforms: Record<string, number> = {
        uFrameModulo: 0,
        uFramePeriod: 1,
        uMinY: settings.minY,
        uMaxY: settings.maxY,
        uScale: settings.modelScale,
        uMaxRadius: settings.maxRadius,
        uNozzleDiameter: settings.nozzleDiameter,
        uFlowRate: settings.flowRate,
        uLayerHeight: settings.layerHeight,
        uLineWidth: settings.lineWidth,
        uFirstLayerLineWidth: settings.firstLayerLineWidth,
    };
    for (const key of source.sceneUniforms) {
        uniforms[key] = inputs.uniformValues[key] ?? 0;
    }
    const uniformArrays: Record<string, number[]> = source.slotCount === null
        ? {}
        : { [SHAPE_SLOT_ARRAY]: Array.from(packShapeSlots(source.slotCount, inputs.uniformValues)) };

    // Vase mode prints the contour wall with one bead and, when asked, solid
    // bottom layers; everything else in the field (caps, interiors) is not
    // material.
    const geometryForm: GeometryForm = form === 'printed'
        ? {
            kind: 'shell',
            thicknessMm: settings.lineWidth,
            floorMm: settings.bottomLayers * settings.layerHeight,
        }
        : { kind: 'solid' };

    const bounds = {
        min: [-settings.maxRadius, settings.minY, -settings.maxRadius] as [number, number, number],
        max: [settings.maxRadius, settings.maxY, settings.maxRadius] as [number, number, number],
    };

    const lipschitz = inputs.lipschitz ?? meter.boundFor({
        sceneId: source.id,
        settings,
        uniformValues: inputs.uniformValues,
        content: [source.glsl, uniforms, uniformArrays, bounds],
    });

    const module: Omit<GeometryModule, 'hash'> = {
        id: `scene:${source.id}`,
        title: source.title,
        glsl: source.glsl,
        entry: 'mapScene',
        uniforms,
        uniformArrays,
        unitsToMm: settings.modelScale,
        bounds,
        form: geometryForm,
        lipschitz: lipschitz === null ? null : Math.min(MAX_LIPSCHITZ, Math.max(1, lipschitz)),
        lipschitzBands: inputs.lipschitzBands,
    };
    return { ...module, hash: hashString(JSON.stringify(module)) };
}
