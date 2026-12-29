import type Renderer from '../core/renderer';
import type { ShaderReloadResult } from '../core/renderer';
import { getActiveScenePickSteps } from '../core/shader-pipeline';

/**
 * Picking a shape program's steps in the viewport, and tinting the marked
 * ones, while the renderer draws the program's pick variant.
 */
export class ShapePicking {
    private enabled = false;
    /** The feature list's selection and hover, by step name. */
    private marks: { selected: string[]; hovered: string | null } = { selected: [], hovered: null };

    constructor(private readonly renderer: Renderer) {}

    async setEnabled(enabled: boolean): Promise<ShaderReloadResult> {
        this.enabled = enabled;
        const result = await this.renderer.setPickEnabled(enabled);
        this.pushMarks();
        return result;
    }

    setMarks(selected: string[], hovered: string | null): void {
        this.marks = { selected, hovered };
        this.pushMarks();
    }

    /** Forgets the marks without a push: the scene they belong to is being replaced. */
    clearMarks(): void {
        this.marks = { selected: [], hovered: null };
    }

    setHandler(onPick: ((step: string | null, hit: boolean) => void) | null): void {
        this.renderer.setClickHandler(onPick
            ? (x, y) => {
                const result = this.enabled ? this.renderer.pickAt(x, y) : null;
                if (!result) {
                    return;
                }
                const steps = getActiveScenePickSteps()?.steps ?? [];
                onPick(result.step >= 0 ? steps[result.step] ?? null : null, result.hit);
            }
            : null);
    }

    /** Sends the renderer its marks per pick index: a marked step and every named shape step below it. */
    pushMarks(): void {
        if (!this.enabled) {
            return;
        }
        let pick: ReturnType<typeof getActiveScenePickSteps>;
        try {
            pick = getActiveScenePickSteps();
        } catch (error) {
            console.error('[shape] The pick variant failed to compile.', error);
            return;
        }
        if (!pick) {
            return;
        }
        const marks = pick.steps.map(() => 0);
        const mark = (name: string | null, bit: number): void => {
            const index = name ? pick.steps.indexOf(name) : -1;
            for (const below of index >= 0 ? pick.descendants[index] : []) {
                marks[below] |= bit;
            }
        };
        mark(this.marks.hovered, 1);
        for (const name of this.marks.selected) {
            mark(name, 2);
        }
        this.renderer.setPickMarks(marks);
    }
}
