<script lang="ts">
    import { onDestroy, onMount } from 'svelte';

    import { cpp } from '@codemirror/lang-cpp';
    import { javascript } from '@codemirror/lang-javascript';
    import { oneDark } from '@codemirror/theme-one-dark';
    import { EditorView } from '@codemirror/view';
    import CodeMirror from 'svelte-codemirror-editor';

    import Icon from './Icon.svelte';

    interface Props {
        panelLabel: string;
        documentMode: 'scene' | 'postprocess';
        storageLabel: string;
        dirty: boolean;
        dirtyLabel?: string;
        savePending: boolean;
        statusText: string;
        documentName: string | null;
        documentFileName: string | null;
        source: string | null;
        createLabel: string;
        saveLabel: string;
        language: 'glsl' | 'javascript' | 'typescript';
        fileOptions?: Array<{ value: string; label: string }>;
        activeFileOption?: string | null;
        onSelectFileOption?: ((value: string) => void) | null;
        addFileLabel?: string | null;
        onAddFile?: (() => void | Promise<void>) | null;
        onChangeSource: (value: string) => void;
        onCreate: () => void | Promise<void>;
        onSave: () => void | Promise<void>;
        onRevert: () => void;
        onSwitchDocument: () => void | Promise<void>;
        /** Switches the column to a shape program's node graph; null hides the Code | Graph switch. */
        onShowGraph?: (() => void) | null;
        /** Null where the surrounding panel owns closing (the shared side panel). */
        onClose?: (() => void) | null;
        /** Selects and scrolls to a span of `documentFileName`; a new nonce repeats it. */
        reveal?: { fileName: string; start: number; end: number; nonce: number } | null;
        /** A line under the header about the open document, with one action (a scene that overrides a bundled one). */
        notice?: { text: string; title: string; actionLabel: string; onAction: () => void | Promise<void> } | null;
    }

    let {
        panelLabel,
        documentMode,
        storageLabel,
        dirty,
        dirtyLabel = 'Unsaved',
        savePending,
        statusText,
        documentName,
        documentFileName,
        source,
        createLabel,
        saveLabel,
        language,
        fileOptions = [],
        activeFileOption = null,
        onSelectFileOption = null,
        addFileLabel = null,
        onAddFile = null,
        onChangeSource,
        onCreate,
        onSave,
        onRevert,
        onSwitchDocument,
        onShowGraph = null,
        onClose = null,
        reveal = null,
        notice = null,
    }: Props = $props();

    let view = $state.raw<EditorView | null>(null);
    let revealedNonce = 0;

    $effect(() => applyReveal(view, reveal, documentFileName));

    function applyReveal(editor: EditorView | null, request: typeof reveal, fileName: string | null): void {
        if (!editor || !request || request.nonce === revealedNonce || request.fileName !== fileName) {
            return;
        }
        revealedNonce = request.nonce;
        const length = editor.state.doc.length;
        const start = Math.min(request.start, length);
        const end = Math.min(request.end, length);
        editor.dispatch({
            selection: { anchor: start, head: end },
            effects: EditorView.scrollIntoView(start, { y: 'center' }),
        });
    }

    /**
     * The editor reports edits only once typing pauses. A save shortcut
     * reaches it before the window's handler that saves: report what has been
     * typed so far, or the save would miss it.
     */
    function flushBeforeSave(event: KeyboardEvent): void {
        if (!view || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 's') {
            return;
        }
        const typed = view.state.doc.toString();
        if (typed !== source) {
            onChangeSource(typed);
        }
    }

    const editorThemeStyles = {
        '&': {
            height: '100%',
            width: '100%',
            fontSize: '13px',
        },
        '.cm-scroller': {
            fontFamily: '"IBM Plex Mono", "SFMono-Regular", Consolas, monospace',
        },
    };

    const lightEditorTheme = EditorView.theme(
        {
            '&': {
                backgroundColor: '#f8fbff',
                color: '#102238',
            },
            '.cm-gutters': {
                backgroundColor: '#eef3f9',
                color: '#4b5b70',
                borderRight: '1px solid #c4d2e0',
            },
            '.cm-activeLine': {
                backgroundColor: 'rgba(0, 92, 200, 0.08)',
            },
            '.cm-activeLineGutter': {
                backgroundColor: 'rgba(0, 92, 200, 0.12)',
            },
            '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection': {
                backgroundColor: 'rgba(0, 92, 200, 0.18)',
            },
            '&.cm-focused': {
                outline: 'none',
            },
            '.cm-cursor, .cm-dropCursor': {
                borderLeftColor: '#005cc8',
            },
        },
        { dark: false }
    );

    let editorTheme = $state.raw(oneDark);
    let themeMediaQuery: MediaQueryList | null = null;
    let handleThemeChange: ((event: MediaQueryListEvent) => void) | null = null;

    function syncEditorTheme(matchesDark: boolean): void {
        editorTheme = matchesDark ? oneDark : lightEditorTheme;
    }

    onMount(() => {
        if (typeof window === 'undefined') {
            return;
        }

        themeMediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
        syncEditorTheme(themeMediaQuery.matches);

        handleThemeChange = (event: MediaQueryListEvent) => {
            syncEditorTheme(event.matches);
        };

        if (typeof themeMediaQuery.addEventListener === 'function') {
            themeMediaQuery.addEventListener('change', handleThemeChange);
        } else {
            themeMediaQuery.addListener(handleThemeChange);
        }
    });

    onDestroy(() => {
        if (!themeMediaQuery || !handleThemeChange) {
            return;
        }

        if (typeof themeMediaQuery.removeEventListener === 'function') {
            themeMediaQuery.removeEventListener('change', handleThemeChange);
        } else {
            themeMediaQuery.removeListener(handleThemeChange);
        }
    });

    const languageExtension = $derived(language === 'glsl'
        ? cpp()
        : javascript({ typescript: language === 'typescript' }));
</script>

<section class="scene-editor-shell" aria-label={panelLabel}>
    <header class="scene-editor-header">
        {#if onShowGraph}
            <div class="segmented" role="group" aria-label="Editor view">
                <button type="button" aria-pressed="true">Code</button>
                <button type="button" aria-pressed="false" onclick={onShowGraph}>Graph</button>
            </div>
        {/if}
        <div class="segmented" role="group" aria-label="Document type">
            <button type="button" aria-pressed={documentMode === 'scene'} onclick={() => documentMode !== 'scene' && onSwitchDocument()}>Scene</button>
            <button type="button" aria-pressed={documentMode === 'postprocess'} onclick={() => documentMode !== 'postprocess' && onSwitchDocument()}>Scripts</button>
        </div>

        <div class="scene-editor-file">
            {#if fileOptions.length > 0 && onSelectFileOption}
                <select
                    id="scene-editor-file-select"
                    name="editor-file"
                    class="scene-editor-file-select"
                    aria-label="Active editor file"
                    title={documentName ?? undefined}
                    value={activeFileOption ?? ''}
                    onchange={(event) => onSelectFileOption?.((event.currentTarget as HTMLSelectElement).value)}
                >
                    {#each fileOptions as option}
                        <option value={option.value}>{option.label}</option>
                    {/each}
                </select>
            {:else}
                <span class="scene-editor-file-name">{documentFileName ?? 'No file selected'}</span>
            {/if}
            {#if dirty}
                <span class="scene-editor-dirty-dot" role="img" aria-label={dirtyLabel} title={dirtyLabel}></span>
            {/if}
        </div>

        <div class="scene-editor-actions">
            {#if addFileLabel && onAddFile}
                <button class="icon-button" type="button" aria-label={addFileLabel} title={addFileLabel} onclick={onAddFile}>
                    <Icon name="file-plus" />
                </button>
            {/if}
            <button class="icon-button" type="button" aria-label={createLabel} title={createLabel} onclick={onCreate}>
                <Icon name={documentMode === 'scene' ? 'folder-plus' : 'file-plus'} />
            </button>
            <button class="icon-button" type="button" aria-label="Revert unsaved changes" title="Revert unsaved changes" disabled={!dirty || savePending || !source} onclick={onRevert}>
                <Icon name="revert" />
            </button>
            <button class="chrome-button chrome-button-primary" type="button" title={`${saveLabel} (⌘S)`} disabled={!dirty || savePending || !source} onclick={onSave}>
                {savePending ? 'Saving…' : 'Save'}
            </button>
            {#if onClose}
                <button class="icon-button" type="button" aria-label="Hide editor" title="Hide editor" onclick={onClose}>
                    <Icon name="close" />
                </button>
            {/if}
        </div>
    </header>

    {#if notice}
        <div class="scene-editor-notice">
            <span class="scene-editor-notice-text" title={notice.title}>{notice.text}</span>
            <button class="chrome-button chrome-button-ghost" type="button" onclick={notice.onAction}>{notice.actionLabel}</button>
        </div>
    {/if}

    {#if source !== null}
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div class="scene-editor-body" onkeydowncapture={flushBeforeSave}>
            <CodeMirror
                class="scene-editor-codemirror"
                value={source}
                lang={languageExtension}
                theme={editorTheme}
                lineWrapping={false}
                tabSize={4}
                styles={editorThemeStyles}
                onchange={onChangeSource}
                onready={(editor) => { view = editor; }}
            />
        </div>
    {:else}
        <div class="scene-editor-empty">No {panelLabel.toLowerCase()} file is open.</div>
    {/if}

    <footer class="scene-editor-statusbar">
        <span class="scene-editor-status-text" title={statusText}>{statusText}</span>
        <span class="scene-editor-storage">{storageLabel}</span>
    </footer>
</section>
