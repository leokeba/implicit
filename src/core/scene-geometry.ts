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
    GeometryListener,
    GeometryModule,
    GeometrySubscription,
} from '../optics/geometry/contract';
import { geometryStructureKey } from '../optics/geometry/contract';
import { hashString } from './script-host';
import { composeActiveSceneGeometrySource } from './shader-pipeline';
import type { VaseSlicerSettings } from './slicer';

/** How a scene is read by optics: the printed vase wall, or the filled solid. */
export type SceneGeometryForm = 'printed' | 'solid';

interface SceneGeometryInputs {
    settings: VaseSlicerSettings;
    uniformValues: Record<string, number>;
    manifestError: string | null;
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
            module = buildSceneGeometryModule(form, this.inputs);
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
            unitsToMm: module.unitsToMm,
            bounds: module.bounds,
            form: module.form,
            hash: module.hash,
        });
    }
}

function buildSceneGeometryModule(form: SceneGeometryForm, inputs: SceneGeometryInputs): GeometryModule {
    const source = composeActiveSceneGeometrySource();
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
        unitsToMm: settings.modelScale,
        bounds,
        form: geometryForm,
        lipschitz: 1,
    };
    return { ...module, hash: hashString(JSON.stringify(module)) };
}
