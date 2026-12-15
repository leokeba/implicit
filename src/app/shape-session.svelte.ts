/**
 * The Shape tab of a shape program: the selected and hovered steps, the
 * viewport pick and handles, the menu actions and literal edits written back
 * into scene.ts, and the measurements that follow the model (the silhouette
 * behind the curve editor, the measured distance bound).
 */

import { planLiteralEdit, planShapeCurveEdit, planShapeEdit } from './commit-to-source';
import type { EditorSession } from './editor-session.svelte';
import type { NameDialogController } from './name-dialog.svelte';
import type { ShapeMenuAction } from '../core/shape/edit-menu';
import type { ShapeHandle } from '../core/shape/handles';
import type { SceneSilhouette } from '../core/shape/silhouette';
import { suggestStepName, type ShapeEdit } from '../core/shape/structure-edit';
import type { StudioController } from '../studio-controller';
import type { SceneConfigView } from '../studio/types';
import type { ShapePanelHandlers, ShapePanelState } from '../ui/shape-panel';
import type { createStatusModel } from '../ui/status-model';

type StatusModel = ReturnType<typeof createStatusModel>;

export interface ShapeSessionDeps {
    studio: StudioController;
    status: StatusModel;
    dialog: NameDialogController;
    editor: EditorSession;
    config: () => SceneConfigView;
    sceneId: () => string;
    /** Whether the Shape tab is on screen (the viewport draws the pick variant then). */
    panelOpen: () => boolean;
    /** Whether the code editor is on screen. */
    editorShowing: () => boolean;
    revealEditor: () => void;
    updateUniformValue: (key: string, value: number) => void;
    resetUniform: (key: string) => void;
    commitUniform: (key: string) => Promise<void>;
}

export function createShapeSession(deps: ShapeSessionDeps) {
    const { studio, status, editor } = deps;

    /** Feature-list selection and hover, by step name. */
    let selected = $state<string[]>([]);
    let hovered = $state<string | null>(null);
    let silhouette = $state<SceneSilhouette | null>(null);
    let silhouetteTimer: ReturnType<typeof setTimeout> | null = null;
    let boundTimer: ReturnType<typeof setTimeout> | null = null;
    let boundKey = '';

    // Curve steps, read again whenever the configuration changes (values, the file).
    const curves = $derived(deps.config().shapeFeatures ? studio.getShapeCurves() : []);
    const handleList = $derived(deps.panelOpen() && deps.config().shapeFeatures && selected.length > 0
        ? studio.getShapeHandles([...selected])
        : []);

    /** What the model looks like now, for the measurements that follow it. */
    function modelKey(): string {
        const config = deps.config();
        return `${deps.sceneId()}|${config.shapeFeatures?.source.length}|${JSON.stringify(config.uniformValues)}`;
    }

    // The silhouette behind the curve editor follows the model: re-measured a
    // moment after the values or the file stop changing, while a curve shows.
    $effect(() => {
        const key = deps.panelOpen() && curves.length > 0 ? modelKey() : '';
        if (silhouetteTimer !== null) {
            clearTimeout(silhouetteTimer);
            silhouetteTimer = null;
        }
        if (!key) {
            return;
        }
        silhouetteTimer = setTimeout(() => {
            silhouetteTimer = null;
            void studio.measureSilhouette().then((measured) => {
                silhouette = measured;
            }).catch((error) => {
                console.error('[shape] Silhouette failed.', error);
            });
        }, 250);
    });

    // The measured distance bound: the check of the analytic one while the Shape
    // tab shows it, and the bound itself when there is no analytic one.
    $effect(() => {
        const bound = deps.config().distanceBound;
        const wanted = bound !== null && (deps.panelOpen() || bound.analytic === null);
        const key = wanted ? modelKey() : '';
        // Publishing a measurement changes the config too: only new values measure again.
        if (key === boundKey) {
            return;
        }
        boundKey = key;
        if (boundTimer !== null) {
            clearTimeout(boundTimer);
            boundTimer = null;
        }
        if (!key) {
            return;
        }
        boundTimer = setTimeout(() => {
            boundTimer = null;
            void studio.measureShapeBound().catch((error) => {
                status.setShaderStatus('error', `Measuring the distance bound failed: ${error instanceof Error ? error.message : String(error)}`);
            });
        }, 400);
    });

    $effect(() => {
        void studio.setShapePicking(deps.panelOpen()).then((result) => {
            if (!result.ok && !result.superseded) {
                status.setShaderStatus('error', `Pick shader: ${result.message}`);
            }
        });
    });

    $effect(() => {
        studio.setShapeMarks([...selected], hovered);
    });

    // A selection the program no longer has (renamed, deleted, another scene) is dropped.
    $effect(() => {
        const features = deps.config().shapeFeatures?.features ?? [];
        if (selected.some((name) => !features.some((feature) => feature.name === name))) {
            selected = selected.filter((name) => features.some((feature) => feature.name === name));
        }
        if (hovered !== null && !features.some((feature) => feature.name === hovered)) {
            hovered = null;
        }
    });

    /**
     * Shows a step's declaration in the code editor: always when `open`,
     * otherwise only when the editor is already showing.
     */
    async function revealStep(name: string, open: boolean): Promise<void> {
        const features = deps.config().shapeFeatures;
        const feature = features?.features.find((candidate) => candidate.name === name);
        if (!features || !feature || (!open && !deps.editorShowing())) {
            return;
        }
        if (open) {
            deps.revealEditor();
        }
        await editor.reveal(features.fileName, feature.span.start, feature.span.end);
    }

    async function commitLiteral(...[target, value, step]: Parameters<ShapePanelHandlers['commitLiteral']>): Promise<void> {
        const planned = planLiteralEdit(editor.activeSceneBundle, deps.config().shapeFeatures, target, value, step);
        if (!planned.ok) {
            studio.clearSlotDrafts();
            status.setWorkspaceStatus(planned.reason);
            return;
        }
        await editor.applyManifestEdit(planned.plan, () => studio.clearSlotDrafts());
    }

    /**
     * Runs a Shape-tab menu action: asks for the name or text it needs, then
     * writes the edit into scene.ts. A refused name asks again, with the reason.
     */
    async function runAction(action: ShapeMenuAction): Promise<void> {
        const features = deps.config().shapeFeatures;
        if (!features) {
            return;
        }
        let hint: string | undefined;
        let initial = action.kind === 'name'
            ? action.initial ?? suggestStepName(features.source, features.fileName, action.base ?? 'step')
            : action.kind === 'text' ? action.initial : '';
        for (;;) {
            let edit: ShapeEdit;
            if (action.kind === 'edit') {
                edit = action.edit;
            } else {
                const value = await deps.dialog.requestName({
                    title: action.title,
                    label: action.kind === 'name' ? 'Name' : action.label,
                    initial,
                    hint,
                    confirmLabel: 'Apply',
                });
                if (value === null) {
                    return;
                }
                initial = value;
                edit = action.make(value);
            }
            const planned = planShapeEdit(editor.activeSceneBundle, deps.config().shapeFeatures, edit);
            if (!planned.ok) {
                if (action.kind === 'edit') {
                    status.setWorkspaceStatus(planned.reason);
                    return;
                }
                hint = planned.reason;
                continue;
            }
            await editor.applyManifestEdit(planned.plan, () => {});
            if (planned.select) {
                selected = planned.select;
            }
            return;
        }
    }

    function previewHandle(handle: ShapeHandle, value: number): void {
        const driver = handle.driver;
        if (driver.kind === 'literal') {
            studio.previewSlots(Object.fromEntries(driver.slots.map((slot) => [slot, value])));
        } else {
            deps.updateUniformValue(driver.key, value);
        }
    }

    async function commitHandle(handle: ShapeHandle, value: number, step: number): Promise<void> {
        const driver = handle.driver;
        if (driver.kind === 'literal') {
            await commitLiteral({ label: handle.label, span: driver.span, text: driver.text }, value, step);
            return;
        }
        // A uniform moves like its slider: a session value, committed from its row when wanted.
        deps.updateUniformValue(driver.key, value);
        status.setWorkspaceStatus(`${driver.key} = ${Number(value.toPrecision(6))} (session value; commit it from the uniform's row).`);
    }

    const panelState: ShapePanelState | null = $derived.by(() => {
        const config = deps.config();
        return config.shapeFeatures
            ? {
                features: config.shapeFeatures,
                selected,
                hovered,
                uniformControls: config.uniformControls,
                uniformValues: config.uniformValues,
                overriddenUniformKeys: config.overriddenUniformKeys,
                curves,
                silhouette,
                distanceBound: config.distanceBound,
            }
            : null;
    });

    const handleProps = $derived(handleList.length > 0
        ? {
            handles: handleList,
            camera: () => studio.getCameraState(),
            onPreview: previewHandle,
            onCommit: commitHandle,
            onCancel: (handle: ShapeHandle) => {
                if (handle.driver.kind === 'literal') {
                    studio.clearSlotDrafts();
                }
            },
        }
        : null);

    const handlers: ShapePanelHandlers = {
        select: (name, options) => {
            if (name === null) {
                selected = [];
                return;
            }
            if (options?.extend) {
                selected = selected.includes(name) ? selected.filter((candidate) => candidate !== name) : [...selected, name];
            } else {
                selected = [name];
            }
            if (options?.reveal) {
                void revealStep(name, false);
            }
        },
        hover: (name) => {
            hovered = name;
        },
        previewLiteral: (slots, value) => {
            if (slots.length > 0) {
                studio.previewSlots(Object.fromEntries(slots.map((slot) => [slot, value])));
            }
        },
        commitLiteral,
        cancelPreview: () => studio.clearSlotDrafts(),
        previewCurve: (curve, points) => {
            if (points.length !== curve.slots.length) {
                return;
            }
            const values: Record<number, number> = {};
            points.forEach(([t, value], index) => {
                const [tSlot, valueSlot] = curve.slots[index];
                if (tSlot !== null) {
                    values[tSlot] = t;
                }
                if (valueSlot !== null) {
                    values[valueSlot] = value;
                }
            });
            studio.previewSlots(values);
        },
        commitCurve: async (curve, points) => {
            const planned = planShapeCurveEdit(editor.activeSceneBundle, deps.config().shapeFeatures, curve, points);
            if (!planned.ok) {
                studio.clearSlotDrafts();
                status.setWorkspaceStatus(planned.reason);
                return;
            }
            await editor.applyManifestEdit(planned.plan, () => studio.clearSlotDrafts());
        },
        run: runAction,
        showCode: (name) => revealStep(name, true),
        resetUniform: deps.resetUniform,
        commitUniform: deps.commitUniform,
    };

    return {
        handlers,

        /** The Shape tab's state, null for a GLSL scene. */
        get panelState() {
            return panelState;
        },

        /** Viewport handles of the selected steps while the Shape tab is open. */
        get handleProps() {
            return handleProps;
        },

        /** A click on the model while the Shape tab is open selects the step that owns the surface there. */
        pick(step: string | null, hit: boolean): void {
            if (!deps.panelOpen()) {
                return;
            }
            selected = step ? [step] : [];
            if (step) {
                void revealStep(step, false);
            } else if (hit) {
                status.setWorkspaceStatus('That surface comes from code outside any named shape step.');
            }
        },

        dispose(): void {
            for (const timer of [silhouetteTimer, boundTimer]) {
                if (timer !== null) {
                    clearTimeout(timer);
                }
            }
        },
    };
}
