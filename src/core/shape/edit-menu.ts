/**
 * What the Shape tab offers for a value, a missing argument, the selected
 * steps and a new step (SHAPE-AUTHORING-PLAN.md Phase S4): menu items whose
 * actions are structural edits (`structure-edit.ts`), some waiting on a name
 * or a text the UI asks for. Pure: the vocabulary (`catalog.ts`) decides
 * what fits where, the feature list what exists.
 */

import {
    BUILDERS,
    BUILTIN_FIELDS,
    FIELD_SOURCES,
    PALETTE,
    SHAPE_WRAPS,
    VALUE_WRAPS,
    findBuilder,
    isOptionsType,
    newCallCode,
    wrapsInPlace,
    type ValueType,
} from './catalog';
import type { AddAction, ShapeFeature, ShapeFeatureList, ShapeFeatureToken } from './features';
import type { ShapeEdit } from './structure-edit';

export type ShapeMenuAction =
    | { kind: 'edit'; edit: ShapeEdit }
    /** Asks for a step name (suggested from `base`, or `initial` as is) and then edits. */
    | { kind: 'name'; title: string; base?: string; initial?: string; make: (name: string) => ShapeEdit }
    /** Asks for a text and then edits. */
    | { kind: 'text'; title: string; label: string; initial: string; make: (value: string) => ShapeEdit };

export interface ShapeMenuItem {
    group: string;
    label: string;
    detail?: string;
    action: ShapeMenuAction;
}

/**
 * The menu of one value: what may replace it (a number, a reference to an
 * earlier step, a new field or shape), what may wrap it, unwrapping a call,
 * extracting it into a step, removing it.
 */
export function valueMenu(list: ShapeFeatureList, owner: string, token: ShapeFeatureToken, label: string): ShapeMenuItem[] {
    const slot = 'slot' in token ? token.slot : null;
    if (!slot || typeof slot.type === 'object') {
        return [];
    }
    const replace = (code: string): ShapeMenuAction => ({
        kind: 'edit',
        edit: { kind: 'replace', span: slot.span, expected: slot.text, code, shorthand: slot.shorthand ?? undefined },
    });
    const items: ShapeMenuItem[] = [];

    if (slot.type === 'string') {
        items.push({
            group: 'Value',
            label: 'Edit text…',
            action: {
                kind: 'text',
                title: `Edit ${label || 'text'}`,
                label: label || 'Text',
                initial: token.kind === 'string' ? token.value : '',
                make: (value) => ({ kind: 'set-string', span: slot.span, expected: slot.text, value }),
            },
        });
    }
    items.push(...choices(list, owner, slot.type, token.kind === 'number' ? null : numberTemplate(slot.type), replace)
        .filter((item) => !(item.action.kind === 'edit' && item.action.edit.kind === 'replace' && item.action.edit.code === slot.text)));

    if (slot.type === 'num' || slot.type === 'handedness') {
        const isField = token.kind === 'call' || (token.kind === 'ref' && token.step
            && list.features.find((feature) => feature.name === token.name)?.role === 'field');
        for (const wrap of VALUE_WRAPS) {
            if (!wrap.fieldOnly || isField) {
                items.push({ group: 'Wrap in', label: wrap.name, detail: wrap.code('·'), action: replace(wrap.code(slot.text)) });
            }
        }
    } else if (slot.type === 'shape' || slot.type === 'section') {
        for (const wrap of wrapsInPlace(slot.type)) {
            items.push({ group: 'Wrap in', label: wrap.name, detail: wrap.description, action: replace(wrap.code([slot.text])) });
        }
    }

    if (token.kind === 'call') {
        for (const inner of token.unwraps) {
            items.push({ group: 'Unwrap', label: `Keep ${abbreviate(inner)}`, detail: `drop ${token.name}()`, action: replace(inner) });
        }
        for (const add of token.adds) {
            items.push(...addMenu(list, owner, add).map((item) => ({ ...item, group: `Add to ${token.name}` })));
        }
    }

    if (!(token.kind === 'ref' && token.step) && slot.type !== 'string') {
        items.push({
            group: 'Step',
            label: 'Extract into a step…',
            detail: 'name this value',
            action: {
                kind: 'name',
                title: 'Extract into a step',
                base: extractBase(token, label),
                make: (name) => ({ kind: 'extract', span: slot.span, expected: slot.text, name }),
            },
        });
    }
    if (slot.removable) {
        items.push({ group: 'Step', label: label ? `Remove ${label}` : 'Remove', action: { kind: 'edit', edit: { kind: 'remove-item', span: slot.span, expected: slot.text } } });
    }
    return items;
}

/** The values a missing option or another argument may start as. */
export function addMenu(list: ShapeFeatureList, owner: string, add: AddAction): ShapeMenuItem[] {
    const write = (code: string): ShapeMenuAction => ({
        kind: 'edit',
        edit: add.kind === 'option'
            ? { kind: 'add-option', object: add.target, expected: add.expected, name: add.name, code }
            : { kind: 'append-argument', call: add.target, expected: add.expected, code },
    });
    if (typeof add.type === 'object' || add.type === 'string' || add.type === 'vec2' || add.type === 'vec3' || add.type === 'points' || add.type === 'harmonics' || add.type === 'strings') {
        return [{ group: 'Value', label: add.name, detail: add.template, action: write(add.template) }];
    }
    return choices(list, owner, add.type, add.template || numberTemplate(add.type), write);
}

/** Replacements of a type: a number, the earlier steps that fit, new calls. */
function choices(
    list: ShapeFeatureList,
    owner: string,
    type: ValueType,
    number: string | null,
    write: (code: string) => ShapeMenuAction,
): ShapeMenuItem[] {
    const items: ShapeMenuItem[] = [];
    if (number !== null && (type === 'num' || type === 'number' || type === 'handedness')) {
        items.push({ group: 'Value', label: 'Number', detail: number, action: write(number) });
    }
    if (type === 'handedness') {
        items.push({ group: 'Value', label: "'right'", action: write("'right'") });
        items.push({ group: 'Value', label: "'left'", action: write("'left'") });
    }

    // Only steps declared before the owner: a const cannot be read earlier.
    const index = list.features.findIndex((feature) => feature.name === owner);
    const earlier = index < 0 ? [] : list.features.slice(0, index);
    const fits = (feature: ShapeFeature): boolean => type === 'shape' ? feature.role === 'shape'
        : type === 'section' ? feature.role === 'section'
            : type === 'num' || type === 'handedness' ? feature.role === 'value' || feature.role === 'uniform' || feature.role === 'field'
                : false;
    for (const feature of earlier.filter(fits)) {
        items.push({ group: 'Reference', label: feature.name, detail: feature.op ?? feature.role, action: write(feature.name) });
    }
    if (type === 'num') {
        for (const field of BUILTIN_FIELDS) {
            items.push({ group: 'Reference', label: field.name, detail: field.description, action: write(field.name) });
        }
        for (const name of FIELD_SOURCES) {
            const builder = findBuilder(name)!;
            items.push({ group: 'New', label: name, detail: builder.description, action: write(newCallCode(builder)) });
        }
    } else if (type === 'shape' || type === 'section') {
        const kind = type;
        for (const builder of BUILDERS.filter((candidate) => candidate.kind === kind && candidate.params.every((param) => param.template !== '' || isOptionsType(param.type)) && !candidate.variadic)) {
            items.push({ group: 'New', label: builder.name, detail: builder.description, action: write(newCallCode(builder)) });
        }
    }
    return items;
}

/** What the selected steps can do: rename, delete, move, wrap, inline, become the scene's shape. */
export function stepMenu(list: ShapeFeatureList, selected: string[]): ShapeMenuItem[] {
    const features = selected
        .map((name) => list.features.find((feature) => feature.name === name))
        .filter((feature): feature is ShapeFeature => Boolean(feature));
    if (features.length === 0) {
        return [];
    }
    const items: ShapeMenuItem[] = [];
    const single = features.length === 1 ? features[0] : null;
    if (single) {
        items.push({
            group: 'Step',
            label: 'Rename…',
            action: { kind: 'name', title: `Rename ${single.name}`, initial: single.name, make: (name) => ({ kind: 'rename', from: single.name, to: name }) },
        });
        items.push({ group: 'Step', label: 'Move up', action: { kind: 'edit', edit: { kind: 'move', name: single.name, direction: -1 } } });
        items.push({ group: 'Step', label: 'Move down', action: { kind: 'edit', edit: { kind: 'move', name: single.name, direction: 1 } } });
        if (single.usedBy.length === 1 && single.role !== 'uniform' && single.op !== 'function') {
            items.push({ group: 'Step', label: `Inline into ${single.usedBy[0]}`, action: { kind: 'edit', edit: { kind: 'inline', name: single.name } } });
        }
        if (single.role === 'shape' && !single.isRoot) {
            items.push({ group: 'Step', label: 'Use as the scene shape', action: { kind: 'edit', edit: { kind: 'set-root', name: single.name } } });
        }
        items.push({
            group: 'Step',
            label: 'Delete',
            detail: single.usedBy.length > 0 ? `used by ${single.usedBy.join(', ')}` : undefined,
            action: { kind: 'edit', edit: { kind: 'delete', name: single.name } },
        });
    }

    // Wrapping the step's own value keeps its name: `head = translate(cylinder(…), …)`.
    const initializer = single?.initializer;
    if (single && initializer && (single.role === 'shape' || single.role === 'section' || single.role === 'field' || single.role === 'value')) {
        const inPlace = (code: string): ShapeMenuAction => ({ kind: 'edit', edit: { kind: 'replace', span: initializer.span, expected: initializer.text, code } });
        if (single.role === 'shape' || single.role === 'section') {
            for (const wrap of wrapsInPlace(single.role)) {
                items.push({ group: 'Wrap in place', label: wrap.name, detail: wrap.description, action: inPlace(wrap.code([initializer.text])) });
            }
        } else {
            for (const wrap of VALUE_WRAPS.filter((candidate) => !candidate.fieldOnly || single.role === 'field')) {
                items.push({ group: 'Wrap in place', label: wrap.name, detail: wrap.code('·'), action: inPlace(wrap.code(initializer.text)) });
            }
        }
    }

    const names = features.map((feature) => feature.name);
    for (const wrap of SHAPE_WRAPS) {
        const role = wrap.kind;
        if (features.length < wrap.min || features.length > wrap.max || !features.every((feature) => feature.role === role)) {
            continue;
        }
        items.push({
            group: 'Wrap in',
            label: wrap.name,
            detail: wrap.description,
            action: { kind: 'name', title: `${wrap.name}: name the new step`, base: wrapBase(wrap.name, names), make: (name) => ({ kind: 'wrap', names, op: wrap.name, name }) },
        });
    }
    return items;
}

/**
 * New steps that take step `name` as their input (an output dropped on
 * the node canvas): a shape or section is wrapped (later readers then read
 * the wrapper), a number feeds a new field step after it.
 */
export function outputMenu(list: ShapeFeatureList, name: string): ShapeMenuItem[] {
    const feature = list.features.find((candidate) => candidate.name === name);
    if (!feature) {
        return [];
    }
    if (feature.role === 'shape' || feature.role === 'section') {
        const role = feature.role;
        return SHAPE_WRAPS
            .filter((wrap) => wrap.kind === role && wrap.min === 1)
            .map((wrap) => ({
                group: 'Wrap in',
                label: wrap.name,
                detail: wrap.description,
                action: { kind: 'name', title: `${wrap.name}: name the new step`, base: wrapBase(wrap.name, [name]), make: (step: string): ShapeEdit => ({ kind: 'wrap', names: [name], op: wrap.name, name: step }) },
            }));
    }
    if (feature.role === 'field' || feature.role === 'value' || feature.role === 'uniform') {
        return VALUE_WRAPS
            .filter((wrap) => !wrap.fieldOnly || feature.role === 'field')
            .map((wrap) => ({
                group: 'New field from it',
                label: wrap.name,
                detail: wrap.code(name),
                action: { kind: 'name', title: `${wrap.name}: name the new step`, base: `${name}${wrap.name[0].toUpperCase()}${wrap.name.slice(1)}`, make: (step: string): ShapeEdit => ({ kind: 'insert', after: name, name: step, code: wrap.code(name) }) },
            }));
    }
    return [];
}

/** New steps, inserted after `after` (or last). */
export function paletteMenu(after: string | null): ShapeMenuItem[] {
    return PALETTE.flatMap(({ group, entries }) => entries.map((entry) => ({
        group,
        label: entry.label,
        detail: entry.description,
        action: {
            kind: 'name' as const,
            title: `New ${entry.label}`,
            base: entry.base,
            make: (name: string): ShapeEdit => ({ kind: 'insert', after, name, code: entry.code(name) }),
        },
    })));
}

function numberTemplate(type: ValueType): string | null {
    return type === 'num' || type === 'number' || type === 'handedness' ? '0' : null;
}

function wrapBase(op: string, names: string[]): string {
    const first = names[0];
    switch (op.replace('flat.', '')) {
        case 'translate': return `${first}Moved`;
        case 'displace': return `${first}Displaced`;
        case 'clipY': return `${first}Clipped`;
        case 'offset': return `${first}Offset`;
        case 'elongate': return `${first}Elongated`;
        case 'subtract': return `${first}Cut`;
        case 'sweep': return 'swept';
        case 'extrude': return `${first}Extruded`;
        case 'revolve': return `${first}Revolved`;
        default: return 'joined';
    }
}

function extractBase(token: ShapeFeatureToken, label: string): string {
    if (token.kind === 'call') {
        return token.name.split('.').pop() ?? 'value';
    }
    return label.split('.').pop() || 'value';
}

function abbreviate(text: string): string {
    const flat = text.replace(/\s+/g, ' ');
    return flat.length > 28 ? `${flat.slice(0, 27)}…` : flat;
}
