import type { SceneDistanceBound } from '../studio/types';
import type { LiteralEditTarget } from '../app/commit-to-source';
import type { ShapeMenuAction } from '../core/shape/edit-menu';
import type { CurvePoint } from '../core/curves';
import type { ShapeFeatureList, ShapeFeatureRole } from '../core/shape/features';
import type { ShapeCurveStep } from '../core/shape/handles';
import type { SceneSilhouette } from '../core/shape/silhouette';
import type { SceneControlDefinition } from '../core/shader-pipeline';

/** What the Shape tab (the feature list) shows. */
export interface ShapePanelState {
    features: ShapeFeatureList;
    /** Selected steps, in the order they were selected (a subtract's base first). */
    selected: string[];
    hovered: string | null;
    uniformControls: SceneControlDefinition[];
    uniformValues: Record<string, number>;
    overriddenUniformKeys: string[];
    /** The program's `curve.y` steps, for the curve editor. */
    curves: ShapeCurveStep[];
    /** The model's outer radius by height, behind the curve editor; null until measured. */
    silhouette: SceneSilhouette | null;
    /** How far mapScene can overestimate distance, and the step scale that follows. */
    distanceBound: SceneDistanceBound | null;
}

export interface ShapePanelHandlers {
    /**
     * Selects a step (null clears); `extend` adds it to the selection or takes
     * it out. `reveal` also shows its line in the code editor when it is open.
     */
    select: (name: string | null, options?: { extend?: boolean; reveal?: boolean }) => void;
    hover: (name: string | null) => void;
    /** A literal being dragged: live slot values, nothing written. */
    previewLiteral: (slots: number[], value: number) => void;
    /** A finished literal edit, written into scene.ts. */
    commitLiteral: (target: LiteralEditTarget, value: number, step?: number) => void | Promise<void>;
    cancelPreview: () => void;
    /** A structural edit from a menu, asking for a name or text first when it needs one. */
    run: (action: ShapeMenuAction) => void | Promise<void>;
    /** A curve point being dragged: live slot values, nothing written. */
    previewCurve: (curve: ShapeCurveStep, points: CurvePoint[]) => void;
    /** A finished curve edit, written into scene.ts. */
    commitCurve: (curve: ShapeCurveStep, points: CurvePoint[]) => void | Promise<void>;
    /** Opens the code editor on a step's declaration. */
    showCode: (name: string) => void | Promise<void>;
    resetUniform: (key: string) => void;
    commitUniform: (key: string) => void | Promise<void>;
}

/** How the Shape tab and the node canvas name each step role. */
export const SHAPE_ROLE_LABELS: Record<ShapeFeatureRole, string> = {
    shape: 'shape',
    section: '2D',
    field: 'field',
    uniform: 'uniform',
    value: 'value',
    opaque: 'code',
};
