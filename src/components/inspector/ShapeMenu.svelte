<script lang="ts">
    import { onMount, tick } from 'svelte';
    import type { ShapeMenuItem } from '../../core/shape/edit-menu';

    interface Props {
        title: string;
        items: ShapeMenuItem[];
        /** Where it opened, in viewport pixels. */
        x: number;
        y: number;
        onChoose: (item: ShapeMenuItem) => void;
        onClose: () => void;
    }

    let { title, items, x, y, onChoose, onClose }: Props = $props();

    let menuElement: HTMLElement | undefined = $state();
    let filterElement: HTMLInputElement | undefined = $state();
    let filter = $state('');
    let active = $state(0);
    let left = $state(0);
    let top = $state(0);

    const filtered = $derived(filter.trim()
        ? items.filter((item) => `${item.group} ${item.label} ${item.detail ?? ''}`.toLowerCase().includes(filter.trim().toLowerCase()))
        : items);
    const groups = $derived.by(() => {
        const list: Array<{ group: string; entries: Array<{ item: ShapeMenuItem; index: number }> }> = [];
        filtered.forEach((item, index) => {
            const last = list[list.length - 1];
            if (last?.group === item.group) {
                last.entries.push({ item, index });
            } else {
                list.push({ group: item.group, entries: [{ item, index }] });
            }
        });
        return list;
    });
    const searchable = $derived(items.length > 8);

    onMount(() => {
        // Opened by the event that would otherwise close it: listen from the next turn.
        const timer = setTimeout(() => {
            window.addEventListener('pointerdown', handleOutside, true);
        });
        void place();
        return () => {
            clearTimeout(timer);
            window.removeEventListener('pointerdown', handleOutside, true);
        };
    });

    async function place(): Promise<void> {
        await tick();
        if (!menuElement) {
            return;
        }
        const rect = menuElement.getBoundingClientRect();
        left = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8));
        top = Math.max(8, Math.min(y, window.innerHeight - rect.height - 8));
        (searchable ? filterElement : menuElement.querySelector<HTMLElement>('.shape-menu-item'))?.focus();
    }

    function handleOutside(event: PointerEvent): void {
        if (menuElement && !menuElement.contains(event.target as Node)) {
            onClose();
        }
    }

    function handleKey(event: KeyboardEvent): void {
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            onClose();
        } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const count = filtered.length;
            if (count > 0) {
                active = (active + (event.key === 'ArrowDown' ? 1 : count - 1)) % count;
                menuElement?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.focus();
            }
        } else if (event.key === 'Enter' && event.target === filterElement && filtered[0]) {
            event.preventDefault();
            onChoose(filtered[0]);
        }
    }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div
    class="shape-menu"
    role="menu"
    tabindex="-1"
    aria-label={title}
    bind:this={menuElement}
    style:left={`${left}px`}
    style:top={`${top}px`}
    onkeydown={handleKey}
>
    <div class="shape-menu-title">{title}</div>
    {#if searchable}
        <input
            class="shape-menu-filter"
            type="text"
            placeholder="Filter"
            spellcheck="false"
            bind:this={filterElement}
            bind:value={filter}
            oninput={() => { active = 0; }}
        >
    {/if}
    {#each groups as group (group.group)}
        <div class="shape-menu-group" role="group" aria-label={group.group}>
            <div class="shape-menu-group-label">{group.group}</div>
            {#each group.entries as { item, index } (index)}
                <button
                    class="shape-menu-item"
                    type="button"
                    role="menuitem"
                    data-index={index}
                    onfocus={() => { active = index; }}
                    onclick={() => onChoose(item)}
                >
                    <span class="shape-menu-label">{item.label}</span>
                    {#if item.detail}
                        <span class="shape-menu-detail">{item.detail}</span>
                    {/if}
                </button>
            {/each}
        </div>
    {:else}
        <div class="shape-menu-empty">Nothing fits here.</div>
    {/each}
</div>

<style>
    .shape-menu {
        position: fixed;
        z-index: 60;
        display: grid;
        gap: 2px;
        width: max-content;
        min-width: 200px;
        max-width: min(360px, calc(100vw - 16px));
        max-height: min(70vh, 560px);
        overflow-y: auto;
        padding: 6px;
        border: 1px solid var(--line-strong);
        border-radius: var(--radius-md, 8px);
        background: var(--panel-raised);
        box-shadow: 0 10px 30px rgb(0 0 0 / 28%);
        font-size: var(--text-sm);
    }

    .shape-menu:focus {
        outline: none;
    }

    .shape-menu-title {
        padding: 2px 6px 4px;
        color: var(--ink-faint);
        font: var(--text-xs) var(--font-mono);
    }

    .shape-menu-filter {
        margin: 0 2px 4px;
        padding: 3px 6px;
        border: 1px solid var(--line-strong);
        border-radius: var(--radius-sm);
        background: var(--input-bg);
        color: var(--ink);
        font: var(--text-sm) var(--font-mono);
    }

    .shape-menu-group + .shape-menu-group {
        margin-top: 4px;
        padding-top: 4px;
        border-top: 1px solid var(--line);
    }

    .shape-menu-group-label {
        padding: 0 6px 2px;
        color: var(--ink-faint);
        font-size: var(--text-xs);
        text-transform: uppercase;
        letter-spacing: 0.04em;
    }

    .shape-menu-item {
        display: flex;
        align-items: baseline;
        gap: 10px;
        width: 100%;
        padding: 3px 6px;
        border: 0;
        border-radius: var(--radius-sm);
        background: none;
        color: var(--ink);
        text-align: left;
        cursor: pointer;
    }

    .shape-menu-item:hover,
    .shape-menu-item:focus {
        background: var(--accent-soft);
        color: var(--accent);
        outline: none;
    }

    .shape-menu-label {
        font-family: var(--font-mono);
        white-space: nowrap;
    }

    .shape-menu-detail {
        overflow: hidden;
        color: var(--ink-faint);
        font-size: var(--text-xs);
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .shape-menu-empty {
        padding: 4px 6px;
        color: var(--ink-faint);
    }
</style>
