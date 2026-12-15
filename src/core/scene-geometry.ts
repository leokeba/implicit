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
} from '../optics/geometry/contract';
import { geometryStructureKey } from '../optics/geometry/contract';
import type { FilamentProfile } from './filament-profiles';
import { packShapeSlots, SHAPE_SLOT_ARRAY } from './gl/shape-slots';
import type { StepBands } from './gl/step-bands';
import type { PrinterModel } from './printer-models';
import { NO_SCENE_OVERRIDES, resolveSceneConfiguration } from './scene-configuration';
import { hashString } from './script-host';
import {
    composeActiveSceneGeometrySource,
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
    /** The scene's distance bound (a shape program's), else 1. */
    lipschitz: number;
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
            module = buildSceneGeometryModule(form, composeActiveSceneGeometrySource(), this.inputs);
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
 * presets it names, and only the uniforms the study sets. The studio calls
 * `changed()` when scene sources or presets change.
 */
export class SceneGeometryLibrary implements GeometryLibrary {
    private readonly listeners = new Set<() => void>();

    public constructor(private readonly presets: () => { printerModels: PrinterModel[]; filamentProfiles: FilamentProfile[] }) {}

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
            overrides: { ...NO_SCENE_OVERRIDES, uniforms: { ...request.uniforms } },
        });
        if (configuration.preprocessError) {
            throw new Error(`Scene '${request.sceneId}' preprocess(): ${configuration.preprocessError}`);
        }
        return buildSceneGeometryModule(request.form, source, {
            settings: configuration.settings,
            uniformValues: configuration.uniformValues,
            manifestError: null,
            // A pinned scene is not measured: its analytic bound, or 1 as for any GLSL scene.
            lipschitz: configuration.shapeBound?.lipschitz ?? 1,
            lipschitzBands: configuration.shapeBound?.bands ?? null,
        });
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

function buildSceneGeometryModule(form: SceneGeometryForm, source: SceneGeometrySource, inputs: SceneGeometryInputs): GeometryModule {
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
        // The tracer's range is 1 to 64 (study/runtime.ts).
        lipschitz: Math.min(64, Math.max(1, inputs.lipschitz)),
        lipschitzBands: inputs.lipschitzBands,
    };
    return { ...module, hash: hashString(JSON.stringify(module)) };
}
