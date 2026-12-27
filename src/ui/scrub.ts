/**
 * Dragging a number field's label changes its value, a field step per few
 * pixels: finer than its slider, whose whole range fits in some 90 pixels.
 */

export interface ScrubOptions {
    enabled: boolean;
    /** Value per unit of travel; 1 when the field has no usable step. */
    step: number;
    read(): number;
    /** Every change along the drag, unclamped. */
    commit(value: number): void;
}

const PIXELS_PER_STEP = 3;
/** Travel before a press counts as a drag, so clicking the label still focuses its field. */
const DRAG_THRESHOLD = 3;

/** Svelte action for the label. Shift moves ten times as far, Alt a tenth. */
export function scrub(node: HTMLElement, initial: ScrubOptions) {
    let options = initial;
    let drag: { pointerId: number; lastX: number; travelled: number; steps: number; startValue: number; moved: boolean } | null = null;
    let swallowClick = false;

    function applyState(): void {
        node.classList.toggle('is-scrubbable', options.enabled);
        node.title = options.enabled ? 'Drag to change (Shift ×10, Alt ÷10)' : '';
    }

    function handlePointerDown(event: PointerEvent): void {
        swallowClick = false;
        // Touch drags scroll the panel; the slider serves there.
        if (!options.enabled || event.button !== 0 || event.pointerType === 'touch' || (event.target as Element).closest('button')) {
            return;
        }
        drag = { pointerId: event.pointerId, lastX: event.clientX, travelled: 0, steps: 0, startValue: options.read(), moved: false };
    }

    function handlePointerMove(event: PointerEvent): void {
        if (!drag || drag.pointerId !== event.pointerId) {
            return;
        }
        const dx = event.clientX - drag.lastX;
        if (!drag.moved) {
            if (Math.abs(dx) < DRAG_THRESHOLD) {
                return;
            }
            drag.moved = true;
            node.setPointerCapture(event.pointerId);
        }
        drag.lastX = event.clientX;
        // Travel is weighted as it happens, so pressing Shift or Alt half way
        // changes the pace from there and never makes the value jump.
        drag.travelled += (dx / PIXELS_PER_STEP) * (event.shiftKey ? 10 : event.altKey ? 0.1 : 1);
        const steps = Math.round(drag.travelled);
        if (steps !== drag.steps) {
            drag.steps = steps;
            options.commit(drag.startValue + steps * options.step);
        }
    }

    function handlePointerEnd(event: PointerEvent): void {
        if (drag?.pointerId === event.pointerId) {
            swallowClick = drag.moved;
            drag = null;
        }
    }

    function handleClick(event: MouseEvent): void {
        if (swallowClick) {
            swallowClick = false;
            event.preventDefault();
        }
    }

    node.addEventListener('pointerdown', handlePointerDown);
    node.addEventListener('pointermove', handlePointerMove);
    node.addEventListener('pointerup', handlePointerEnd);
    node.addEventListener('pointercancel', handlePointerEnd);
    node.addEventListener('click', handleClick);
    applyState();

    return {
        update(next: ScrubOptions): void {
            options = next;
            applyState();
        },
        destroy(): void {
            node.removeEventListener('pointerdown', handlePointerDown);
            node.removeEventListener('pointermove', handlePointerMove);
            node.removeEventListener('pointerup', handlePointerEnd);
            node.removeEventListener('pointercancel', handlePointerEnd);
            node.removeEventListener('click', handleClick);
        },
    };
}
