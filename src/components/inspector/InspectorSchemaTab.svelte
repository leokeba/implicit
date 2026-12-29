<script lang="ts">
    import CurveEditor from './CurveEditor.svelte';
    import SliceDebugView from './SliceDebugView.svelte';
    import { scrub, type ScrubOptions } from '../../ui/scrub';
    import {
        canCommitFieldToSource,
        canResetField,
        commitFieldToSource,
        commitFieldValue,
        formatNumberFieldValue,
        isFieldDisabled,
        isFieldOverridden,
        normalizeNumberFieldValue,
        readFieldOptions,
        readFieldValue,
        resetFieldOverride,
        triggerInspectorAction,
        type InspectorSchemaHandlers,
        type InspectorSchemaState,
        type InspectorFieldSchema,
        type InspectorTabSchema,
    } from '../../ui/inspector-schema';

    interface Props {
        tab: InspectorTabSchema;
        state: InspectorSchemaState;
        handlers: InspectorSchemaHandlers;
    }

    let {
        tab,
        state,
        handlers,
    }: Props = $props();

    /** Dragging a number field's label steps its value, through the same commit as its slider. */
    function scrubOptions(field: InspectorFieldSchema, current: InspectorSchemaState): ScrubOptions {
        if (field.kind !== 'number' || field.target === 'command') {
            return { enabled: false, step: 1, read: () => 0, commit: () => undefined };
        }
        const step = Number(field.step);
        return {
            enabled: !isFieldDisabled(field, current),
            step: Number.isFinite(step) && step > 0 ? step : 0.01,
            read: () => formatNumberFieldValue(field, readFieldValue(field, current)),
            commit: (value) => commitFieldValue(field, normalizeNumberFieldValue(field, String(formatNumberFieldValue(field, value))), handlers),
        };
    }

    // Curves sit in the section they name; a section no control uses gets a group of its own.
    const sceneCurves = $derived(tab.id === 'scene' ? state.curves : []);
    const curveOnlySections = $derived([...new Set(sceneCurves.map((curve) => curve.section))]
        .filter((title) => !tab.sections.some((section) => section.title === title))
        .map((title) => ({ title, curves: sceneCurves.filter((curve) => curve.section === title) })));
</script>

<section class="tab-panel">
    {#if tab.summary.length > 0}
        <section class="inspector-summary" aria-label={`${tab.label} summary`}>
            {#each tab.summary as item}
                <article class="summary-chip" class:summary-chip-warn={item.warn?.(state)}>
                    <span class="summary-chip-label">{item.label}</span>
                    <strong class="summary-chip-value" title={item.read(state)}>{item.read(state)}</strong>
                </article>
            {/each}
        </section>
    {/if}

    {#each tab.sections as section}
        <section class="inspector-group">
            <h3>{section.title}</h3>
            <p class="group-caption">{section.caption}</p>
            <div class="field-grid">
                {#each section.fields as field}
                    {@const overridden = isFieldOverridden(field, state)}
                    {@const sliderCapable = field.kind === 'number'
                        && field.target !== 'command'
                        && Number.isFinite(Number(field.min))
                        && Number.isFinite(Number(field.max))
                        && Number(field.min) < Number(field.max)}
                    <div class:field-row-textarea={field.kind === 'textarea'} class:field-row-slider={sliderCapable} class:field-row-overridden={overridden} class="field-row">
                        <label for={field.id} use:scrub={scrubOptions(field, state)}>
                            {field.label}
                            {#if overridden && canResetField(field)}
                                <button
                                    class="field-override-reset"
                                    type="button"
                                    title="Override active. Reset to scene-defined value."
                                    aria-label={`Reset ${field.label} override to scene-defined value`}
                                    onclick={() => resetFieldOverride(field, handlers)}
                                >&#8634;</button>
                            {/if}
                            {#if overridden && canCommitFieldToSource(field)}
                                <button
                                    class="field-override-reset"
                                    type="button"
                                    title="Write this value into scene.ts as the scene's default."
                                    aria-label={`Commit ${field.label} to scene.ts`}
                                    onclick={() => commitFieldToSource(field, handlers)}
                                >&#8615;</button>
                            {/if}
                        </label>

                        {#if field.kind === 'select'}
                            <select
                                id={field.id}
                                value={String(readFieldValue(field, state))}
                                disabled={isFieldDisabled(field, state)}
                                onchange={(event) => commitFieldValue(field, (event.currentTarget as HTMLSelectElement).value, handlers)}
                            >
                                {#each readFieldOptions(field, state) as option}
                                    <option value={option.value}>{option.label}</option>
                                {/each}
                            </select>
                        {:else if field.kind === 'text'}
                            <input
                                id={field.id}
                                type={field.inputType ?? 'text'}
                                placeholder={field.placeholder ?? ''}
                                value={String(readFieldValue(field, state))}
                                disabled={isFieldDisabled(field, state)}
                                onchange={(event) => commitFieldValue(field, (event.currentTarget as HTMLInputElement).value, handlers)}
                            >
                        {:else if field.kind === 'textarea'}
                            <textarea
                                id={field.id}
                                rows={field.rows}
                                value={String(readFieldValue(field, state))}
                                disabled={isFieldDisabled(field, state)}
                                onchange={(event) => commitFieldValue(field, (event.currentTarget as HTMLTextAreaElement).value, handlers)}
                            ></textarea>
                        {:else}
                            {#if sliderCapable}
                                <input
                                    id={`${field.id}-slider`}
                                    class="field-slider"
                                    type="range"
                                    step={field.step}
                                    min={field.min}
                                    max={field.max}
                                    value={formatNumberFieldValue(field, readFieldValue(field, state))}
                                    disabled={isFieldDisabled(field, state)}
                                    aria-label={`${field.label} slider`}
                                    oninput={(event) => commitFieldValue(field, (event.currentTarget as HTMLInputElement).value, handlers)}
                                >
                            {/if}
                            <input
                                id={field.id}
                                class:action-input={field.target === 'command'}
                                type="number"
                                step={field.step}
                                min={field.min}
                                max={field.max}
                                value={formatNumberFieldValue(field, readFieldValue(field, state))}
                                disabled={isFieldDisabled(field, state)}
                                onchange={(event) => {
                                    const input = event.currentTarget as HTMLInputElement;
                                    const attemptedValue = input.value;
                                    const normalizedValue = normalizeNumberFieldValue(field, attemptedValue);
                                    input.value = normalizedValue;
                                    commitFieldValue(field, attemptedValue, handlers);
                                }}
                            >
                        {/if}
                    </div>
                {/each}
            </div>
            {#each sceneCurves.filter((curve) => curve.section === section.title) as curve (curve.key)}
                <CurveEditor
                    {curve}
                    onPreview={(points) => handlers.previewCurve(curve.key, points)}
                    onCommit={(points) => handlers.commitCurve(curve.key, points)}
                    onCancel={() => handlers.cancelCurveDraft(curve.key)}
                />
            {/each}
        </section>
    {/each}

    {#each curveOnlySections as section (section.title)}
        <section class="inspector-group">
            <h3>{section.title}</h3>
            {#each section.curves as curve (curve.key)}
                <CurveEditor
                    {curve}
                    onPreview={(points) => handlers.previewCurve(curve.key, points)}
                    onCommit={(points) => handlers.commitCurve(curve.key, points)}
                    onCancel={() => handlers.cancelCurveDraft(curve.key)}
                />
            {/each}
        </section>
    {/each}

    {#if tab.note}
        <p class="group-caption">{tab.note}</p>
    {/if}

    {#if tab.actions}
        <div class="action-row">
            {#each tab.actions as action}
                <button
                    class:action-button-secondary={action.tone === 'secondary'}
                    class="action-button"
                    type="button"
                    disabled={Boolean(action.disabledWhenPending && state.actionPending)}
                    onclick={() => triggerInspectorAction(action, handlers)}
                >
                    {action.label}
                </button>
            {/each}
        </div>
    {/if}

    {#if tab.consoleSource === 'outputStatus'}
        <div class="output-console">{state.outputStatus}</div>
        {#if state.sliceDebugSnapshot}
            <SliceDebugView snapshot={state.sliceDebugSnapshot} />
        {/if}
    {/if}
</section>
