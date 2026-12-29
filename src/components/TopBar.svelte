<script lang="ts">
    import Icon from './Icon.svelte';
    import type { FilamentProfile } from '../core/filament-profiles';
    import type { PrinterModel } from '../core/printer-models';
    import type { SceneOption } from '../core/shader-pipeline';
    import type { Workbench } from '../app/layout-mode';

    interface Props {
        sceneOptions: SceneOption[];
        sceneId: string;
        /** Workspace scenes laid over a bundled scene of the same id. */
        overriddenSceneIds: ReadonlyMap<string, unknown>;
        /** The scene's variants (scene.ts) and the one in use; no selector without any. */
        variantNames: string[];
        variantName: string | null;
        onSelectVariant: (name: string | null) => void;
        printerModels: PrinterModel[];
        filamentProfiles: FilamentProfile[];
        printerModelId: string;
        filamentProfileId: string;
        actionPending: boolean;
        generateActionLabel: string;
        showDownloadButton: boolean;
        showPrintButton: boolean;
        /** "Print" for Moonraker; Bambu hands off to Connect rather than starting. */
        printActionLabel: string;
        onCommitScene: (sceneId: string) => void;
        onCommitPrinterModel: (printerModelId: string) => void;
        onCommitFilamentProfile: (filamentProfileId: string) => void;
        onGenerateVaseGcode: () => void | Promise<void>;
        onDownloadGeneratedGcode: () => void | Promise<void>;
        onSendVaseGcodeToPrinter: () => void | Promise<void>;
        /** Slice makes G-code; Light traces the same scene with light sources; Sun stands it outdoors at real size. */
        workbench: Workbench;
        onSelectWorkbench: (workbench: Workbench) => void;
    }

    let {
        sceneOptions,
        sceneId,
        overriddenSceneIds,
        variantNames,
        variantName,
        onSelectVariant,
        printerModels,
        filamentProfiles,
        printerModelId,
        filamentProfileId,
        actionPending,
        generateActionLabel,
        showDownloadButton,
        showPrintButton,
        printActionLabel,
        onCommitScene,
        onCommitPrinterModel,
        onCommitFilamentProfile,
        onGenerateVaseGcode,
        onDownloadGeneratedGcode,
        onSendVaseGcodeToPrinter,
        workbench,
        onSelectWorkbench,
    }: Props = $props();


    const printerName = $derived(printerModels.find((model) => model.id === printerModelId)?.name ?? printerModelId);
    const filamentName = $derived(filamentProfiles.find((profile) => profile.id === filamentProfileId)?.name ?? filamentProfileId);
    let printButton: HTMLButtonElement;
    let printSettings: HTMLDivElement;

    /** Popovers sit in the top layer, outside the bar's layout: put this one under its button. */
    function placePrintSettings(event: ToggleEvent): void {
        if (event.newState !== 'open') {
            return;
        }
        const left = Math.min(printButton.getBoundingClientRect().left, window.innerWidth - printSettings.offsetWidth - 8);
        printSettings.style.left = `${Math.max(8, left)}px`;
    }
</script>

<header class="app-topbar">
    <div class="app-brand">
        <img class="app-brand-logo" src="{import.meta.env.BASE_URL}branding/implicit-logo-primary.svg" alt="">
        <h1>Implicit</h1>
    </div>

    <div class="segmented topbar-workbench" role="group" aria-label="Workbench">
        <button type="button" aria-pressed={workbench === 'slice'} onclick={() => onSelectWorkbench('slice')}>Slice</button>
        <button type="button" aria-pressed={workbench === 'light'} onclick={() => onSelectWorkbench('light')}>Light</button>
        <button type="button" aria-pressed={workbench === 'sun'} onclick={() => onSelectWorkbench('sun')}>Sun</button>
    </div>

    <div class="topbar-selectors" aria-label="Workspace selectors">
        <label class="topbar-field" class:topbar-field-scene={variantNames.length === 0}>
            <span>Scene</span>
            <select id="topbar-scene" name="scene" value={sceneId} onchange={(event) => onCommitScene((event.currentTarget as HTMLSelectElement).value)}>
                {#each sceneOptions as scene}
                    <option value={scene.id}>{scene.name}{overriddenSceneIds.has(scene.id) ? ' · override' : ''}</option>
                {/each}
            </select>
        </label>

        {#if variantNames.length > 0}
            <label class="topbar-field topbar-field-scene">
                <span>Variant</span>
                <select id="topbar-variant" name="variant" value={variantName ?? ''} onchange={(event) => onSelectVariant((event.currentTarget as HTMLSelectElement).value || null)}>
                    <option value="">Defaults</option>
                    {#each variantNames as name}
                        <option value={name}>{name}</option>
                    {/each}
                </select>
            </label>
        {/if}

        <!-- Also in the Printer tab; on narrow screens the top bar drops it rather than wrapping. -->
        <button class="chrome-button chrome-button-ghost topbar-print" type="button" bind:this={printButton} popovertarget="topbar-print-settings" title={`Printer: ${printerName}\nMaterial: ${filamentName}`}>
            <span class="topbar-print-label">{printerName} · {filamentName.replace(/^Generic /, '')}</span>
        </button>
        <div id="topbar-print-settings" class="topbar-popover" popover ontoggle={placePrintSettings} bind:this={printSettings}>
            <label for="topbar-machine">Printer</label>
            <select id="topbar-machine" name="machine" value={printerModelId} onchange={(event) => onCommitPrinterModel((event.currentTarget as HTMLSelectElement).value)}>
                {#each printerModels as model}
                    <option value={model.id}>{model.name}</option>
                {/each}
            </select>
            <label for="topbar-material">Material</label>
            <select id="topbar-material" name="material" value={filamentProfileId} onchange={(event) => onCommitFilamentProfile((event.currentTarget as HTMLSelectElement).value)}>
                {#each filamentProfiles as profile}
                    <option value={profile.id}>{profile.name}</option>
                {/each}
            </select>
        </div>
    </div>

    {#if workbench === 'slice'}
        <div class="topbar-actions">
            <button class="chrome-button chrome-button-primary" type="button" disabled={actionPending} onclick={onGenerateVaseGcode}>{generateActionLabel}</button>
            {#if showDownloadButton}
                <button class="chrome-button" type="button" aria-label="Download G-code" title="Download G-code" disabled={actionPending} onclick={onDownloadGeneratedGcode}>
                    <Icon name="download" />
                    <span class="button-label">Download</span>
                </button>
            {/if}
            {#if showPrintButton}
                <button class="chrome-button" type="button" aria-label={printActionLabel} title={printActionLabel} disabled={actionPending} onclick={onSendVaseGcodeToPrinter}>
                    <Icon name="send" />
                    <span class="button-label">{printActionLabel}</span>
                </button>
            {/if}
        </div>
    {/if}
</header>
