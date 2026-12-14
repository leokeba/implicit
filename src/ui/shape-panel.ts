import type { LiteralEditTarget } from '../app/commit-to-source';
import type { ShapeFeatureList } from '../core/shape/features';
import type { SceneControlDefinition } from '../core/shader-pipeline';

/** What the Shape tab (the feature list) shows. */
export interface ShapePanelState {
    features: ShapeFeatureList;
    selected: string | null;
    hovered: string | null;
    uniformControls: SceneControlDefinition[];
    uniformValues: Record<string, number>;
    overriddenUniformKeys: string[];
}

export interface ShapePanelHandlers {
    /** Selects a step (null clears); `reveal` also shows its line in the code editor when it is open. */
    select: (name: string | null, reveal: boolean) => void;
    hover: (name: string | null) => void;
    /** A literal being dragged: live slot values, nothing written. */
    previewLiteral: (slots: number[], value: number) => void;
    /** A finished literal edit, written into scene.ts. */
    commitLiteral: (target: LiteralEditTarget, value: number, step?: number) => void | Promise<void>;
    cancelPreview: () => void;
    /** Opens the code editor on a step's declaration. */
    showCode: (name: string) => void | Promise<void>;
    resetUniform: (key: string) => void;
    commitUniform: (key: string) => void | Promise<void>;
}
