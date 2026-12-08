/** Terminal event kinds written by the trace pass (trace.frag.glsl OPT_EVENT_*). */
export const EVENT_KINDS = [
    { key: 'sensor', label: 'On the receiver' },
    { key: 'body', label: 'Absorbed by the body' },
    { key: 'escaped', label: 'Escaped' },
    { key: 'emitter', label: 'Back on the source' },
    { key: 'bounces', label: 'Bounce limit' },
    { key: 'lost', label: 'March step limit' },
] as const;

export type EventKindKey = typeof EVENT_KINDS[number]['key'];

/** Width of the counter target; at least EVENT_KINDS.length. */
export const EVENT_COUNTER_SLOTS = 8;
