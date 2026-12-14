<script lang="ts">
    import { untrack } from 'svelte';
    import type { ShapeFeatureToken } from '../../core/shape/features';

    type NumberToken = Extract<ShapeFeatureToken, { kind: 'number' }>;

    interface Props {
        token: NumberToken;
        /** For the input's accessible name, e.g. 'nose halfHeight'. */
        label: string;
        /** A drag or arrow-key change in progress: live values, nothing written. */
        onPreview: (value: number) => void;
        /** A finished edit; `step` is the resolution it was made at. */
        onCommit: (value: number, step?: number) => void | Promise<void>;
        /** An edit that ended where it started. */
        onCancel: () => void;
    }

    let { token, label, onPreview, onCommit, onCancel }: Props = $props();

    /** Pixels of horizontal drag per unit. */
    const PIXELS_PER_UNIT = 3;

    let input: HTMLInputElement | undefined = $state();
    /** Text shown instead of the literal while editing, and after a commit until scene.ts echoes it back. */
    let draft: string | null = $state(null);
    let focused = $state(false);
    let scrub: { pointerId: number; startX: number; startValue: number; moved: boolean; unit: number } | null = null;
    let previewFrame: number | null = null;
    let pendingPreview: number | null = null;

    const text = $derived(draft ?? token.text);

    // A new token (the file changed) ends any echo of the last commit.
    $effect(() => {
        void token.text;
        void token.span.start;
        untrack(() => {
            if (!focused && !scrub) {
                draft = null;
            }
        });
    });

    /** The drag resolution: the literal's last decimal, at least hundredths for small values. */
    function baseUnit(literal: string, value: number): number {
        const decimals = /\.(\d+)/.exec(literal)?.[1].length ?? 0;
        if (decimals === 0) {
            return Math.abs(value) >= 2 ? 1 : 0.01;
        }
        return Math.min(Math.pow(10, -decimals), 0.01);
    }

    function unitFor(event: { shiftKey: boolean; altKey: boolean }): number {
        const base = baseUnit(token.text, token.value);
        return event.shiftKey ? base * 10 : event.altKey ? base / 10 : base;
    }

    function format(value: number, unit: number): string {
        const decimals = Math.max(0, Math.ceil(-Math.log10(unit) - 1e-9));
        return String(Number(value.toFixed(Math.min(decimals, 12))));
    }

    function preview(value: number): void {
        pendingPreview = value;
        if (previewFrame !== null) {
            return;
        }
        previewFrame = requestAnimationFrame(() => {
            previewFrame = null;
            if (pendingPreview !== null) {
                onPreview(pendingPreview);
            }
        });
    }

    function flushPreview(): void {
        if (previewFrame !== null) {
            cancelAnimationFrame(previewFrame);
            previewFrame = null;
        }
        pendingPreview = null;
    }

    function commit(value: number, step?: number): void {
        flushPreview();
        if (!Number.isFinite(value) || value === token.value) {
            draft = null;
            onCancel();
            return;
        }
        void onCommit(value, step);
    }

    function handlePointerDown(event: PointerEvent): void {
        if (focused || event.button !== 0) {
            return;
        }
        // Dragging scrubs; a click without movement starts typing.
        event.preventDefault();
        event.stopPropagation();
        try {
            input?.setPointerCapture(event.pointerId);
        } catch {
            // The pointer is already gone; the drag still follows its events.
        }
        scrub = { pointerId: event.pointerId, startX: event.clientX, startValue: token.value, moved: false, unit: unitFor(event) };
    }

    function handlePointerMove(event: PointerEvent): void {
        if (!scrub || scrub.pointerId !== event.pointerId) {
            return;
        }
        const dx = event.clientX - scrub.startX;
        if (!scrub.moved && Math.abs(dx) < 3) {
            return;
        }
        scrub.moved = true;
        scrub.unit = unitFor(event);
        const value = scrub.startValue + Math.round(dx / PIXELS_PER_UNIT) * scrub.unit;
        draft = format(value, scrub.unit);
        preview(Number(draft));
    }

    function handlePointerUp(event: PointerEvent): void {
        if (!scrub || scrub.pointerId !== event.pointerId) {
            return;
        }
        const { moved, unit } = scrub;
        scrub = null;
        if (moved && draft !== null) {
            commit(Number(draft), unit);
            return;
        }
        input?.focus();
        input?.select();
    }

    function handleKeydown(event: KeyboardEvent): void {
        if (event.key === 'Enter') {
            event.preventDefault();
            input?.blur();
        } else if (event.key === 'Escape') {
            event.preventDefault();
            draft = null;
            flushPreview();
            onCancel();
            focused = false;
            input?.blur();
        } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
            event.preventDefault();
            const unit = unitFor(event);
            const current = Number(draft ?? token.text);
            const value = (Number.isFinite(current) ? current : token.value) + (event.key === 'ArrowUp' ? unit : -unit);
            draft = format(value, unit);
            preview(Number(draft));
        }
    }

    function handleBlur(): void {
        if (!focused) {
            return;
        }
        focused = false;
        if (draft === null) {
            return;
        }
        const value = Number(draft.trim().replace(/_/g, ''));
        if (draft.trim() === '' || !Number.isFinite(value)) {
            draft = null;
            onCancel();
            return;
        }
        commit(value);
    }
</script>

<input
    bind:this={input}
    class="shape-literal"
    class:is-draft={draft !== null}
    type="text"
    inputmode="decimal"
    spellcheck="false"
    autocomplete="off"
    aria-label={label}
    title="Drag to change (Shift ×10, Alt ÷10), click to type"
    style={`width: ${Math.max(2, text.length) + 1.2}ch`}
    value={text}
    onpointerdown={handlePointerDown}
    onpointermove={handlePointerMove}
    onpointerup={handlePointerUp}
    onpointercancel={handlePointerUp}
    onfocus={() => { focused = true; }}
    onblur={handleBlur}
    oninput={(event) => { draft = (event.currentTarget as HTMLInputElement).value; }}
    onkeydown={handleKeydown}
    onclick={(event) => event.stopPropagation()}
>
