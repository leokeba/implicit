import { get, type Readable } from 'svelte/store';
import { DEFAULT_STACK_PERCENT, type WorkspaceState } from '../ui/workspace-store';

interface WorkspaceLayoutStore extends Readable<WorkspaceState> {
    setInspectorWidth(width: number): void;
    resetInspectorWidth(): void;
    setInspectorResizing(active: boolean): void;
    setStackPercent(percent: number): void;
    setEditorWidth(width: number): void;
    resetEditorWidth(): void;
    setEditorResizing(active: boolean): void;
}

export interface LayoutResizeOptions {
    workspace: WorkspaceLayoutStore;
    /** Live viewport resize while dragging. */
    resizeViewport: () => void;
    /** Final viewport resize after the layout settles. */
    resizeViewportAfterLayout: () => void;
}

/** The handlers of one divider: drag, arrow keys (Home resets), double click. */
export interface ResizeHandle {
    start(event: PointerEvent): void;
    keydown(event: KeyboardEvent): void;
    reset(): void;
}

export interface LayoutResizeController {
    /** Between the editor column and the viewport. */
    editor: ResizeHandle;
    /** Between the viewport and the side panel beside it. */
    dock: ResizeHandle;
    /** Between the viewport and the side panel under it (narrow layout). */
    stack: ResizeHandle;
    /** Removes any in-flight drag listeners; call on component teardown. */
    cleanup(): void;
}

const KEY_STEP_PX = 16;

interface HandleSpec {
    axis: 'x' | 'y';
    /** The size a drag starts from; `apply` gets how far the pointer moved since. */
    read: () => number;
    apply: (start: number, deltaPx: number, handle: HTMLElement) => void;
    reset: () => void;
    setActive: (active: boolean) => void;
}

/**
 * Pointer and keyboard resizing of the panels around the viewport. Owns the
 * transient window listeners of an active drag so the component only wires
 * events to handlers.
 */
export function createLayoutResizeController(options: LayoutResizeOptions): LayoutResizeController {
    const { workspace, resizeViewport, resizeViewportAfterLayout } = options;
    let endDrag: (() => void) | null = null;

    function createHandle(spec: HandleSpec): ResizeHandle {
        const position = (event: PointerEvent): number => (spec.axis === 'x' ? event.clientX : event.clientY);
        const reset = (): void => {
            spec.reset();
            resizeViewportAfterLayout();
        };
        return {
            start(event) {
                event.preventDefault();
                endDrag?.();

                const handle = event.currentTarget as HTMLElement;
                const from = position(event);
                const start = spec.read();
                const handleMove = (moveEvent: PointerEvent): void => {
                    spec.apply(start, position(moveEvent) - from, handle);
                    resizeViewport();
                };
                const handleUp = (): void => {
                    endDrag?.();
                    resizeViewportAfterLayout();
                };
                window.addEventListener('pointermove', handleMove);
                window.addEventListener('pointerup', handleUp);
                window.addEventListener('pointercancel', handleUp);
                spec.setActive(true);
                endDrag = () => {
                    endDrag = null;
                    window.removeEventListener('pointermove', handleMove);
                    window.removeEventListener('pointerup', handleUp);
                    window.removeEventListener('pointercancel', handleUp);
                    spec.setActive(false);
                };
            },
            keydown(event) {
                const [back, forward] = spec.axis === 'x' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
                if (event.key === back || event.key === forward) {
                    event.preventDefault();
                    spec.apply(spec.read(), event.key === forward ? KEY_STEP_PX : -KEY_STEP_PX, event.currentTarget as HTMLElement);
                    resizeViewportAfterLayout();
                } else if (event.key === 'Home') {
                    event.preventDefault();
                    reset();
                }
            },
            reset,
        };
    }

    return {
        editor: createHandle({
            axis: 'x',
            read: () => get(workspace).editorWidth,
            apply: (start, delta) => workspace.setEditorWidth(start + delta),
            reset: () => workspace.resetEditorWidth(),
            setActive: (active) => workspace.setEditorResizing(active),
        }),
        dock: createHandle({
            axis: 'x',
            read: () => get(workspace).inspectorWidth,
            apply: (start, delta) => workspace.setInspectorWidth(start - delta),
            reset: () => workspace.resetInspectorWidth(),
            setActive: (active) => workspace.setInspectorResizing(active),
        }),
        stack: createHandle({
            axis: 'y',
            read: () => get(workspace).stackPercent,
            apply: (start, delta, handle) => {
                const height = handle.parentElement?.clientHeight ?? 0;
                if (height > 0) {
                    workspace.setStackPercent(start - (delta / height) * 100);
                }
            },
            reset: () => workspace.setStackPercent(DEFAULT_STACK_PERCENT),
            setActive: (active) => workspace.setInspectorResizing(active),
        }),
        cleanup: () => endDrag?.(),
    };
}
