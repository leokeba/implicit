<script lang="ts">
    import { onMount } from 'svelte';

    export let title: string;
    export let label: string;
    export let initial: string;
    export let hint: string = '';
    export let confirmLabel: string = 'Create';
    /** Optional kinds to pick from (the first is preselected); the pick is passed to onSubmit. */
    export let choices: Array<{ value: string; label: string; hint: string }> = [];
    export let onSubmit: (value: string, choice: string) => void;
    export let onCancel: () => void;

    let dialogElement: HTMLDialogElement;
    let inputElement: HTMLInputElement;
    let value = initial;
    let choice = choices[0]?.value ?? '';
    // The close event comes after submit, as a task: it must not cancel too
    // (by then a following dialog may be open).
    let submitted = false;

    onMount(() => {
        dialogElement.showModal();
        inputElement.select();
    });

    function handleClose(): void {
        // Fires for Escape and any close; treat as cancel unless submit already ran.
        if (!submitted) {
            onCancel();
        }
    }

    function handleSubmit(event: SubmitEvent): void {
        event.preventDefault();
        const trimmed = value.trim();
        if (!trimmed) {
            return;
        }
        submitted = true;
        dialogElement.close();
        onSubmit(trimmed, choice);
    }
</script>

<dialog class="name-dialog" bind:this={dialogElement} on:close={handleClose}>
    <form on:submit={handleSubmit}>
        <h2>{title}</h2>
        <label class="name-dialog-field">
            <span>{label}</span>
            <input type="text" bind:this={inputElement} bind:value name="name" autocomplete="off" spellcheck="false">
        </label>
        {#if choices.length > 0}
            <fieldset class="name-dialog-choices">
                {#each choices as option (option.value)}
                    <label class="name-dialog-choice">
                        <input type="radio" name="kind" value={option.value} bind:group={choice}>
                        <span><strong>{option.label}</strong> {option.hint}</span>
                    </label>
                {/each}
            </fieldset>
        {/if}
        {#if hint}
            <p class="name-dialog-hint">{hint}</p>
        {/if}
        <div class="name-dialog-actions">
            <button class="chrome-button chrome-button-ghost" type="button" on:click={() => dialogElement.close()}>Cancel</button>
            <button class="chrome-button chrome-button-primary" type="submit" disabled={!value.trim()}>{confirmLabel}</button>
        </div>
    </form>
</dialog>
