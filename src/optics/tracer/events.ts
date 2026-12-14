/** Terminal event kinds written by the trace pass (trace.frag.glsl OPT_EVENT_*). */
export const EVENT_KINDS = [
    { key: 'sensor', label: 'On a sensor plane' },
    { key: 'body', label: 'Absorbed by the body' },
    { key: 'escaped', label: 'Escaped' },
    { key: 'emitter', label: 'Back on the source' },
    { key: 'bounces', label: 'Bounce limit' },
    { key: 'lost', label: 'March step limit' },
] as const;

export type EventKindKey = typeof EVENT_KINDS[number]['key'];

/** Width of the counter target; at least EVENT_KINDS.length. */
export const EVENT_COUNTER_SLOTS = 8;
/** Rows of the counter target; photon i counts in row i mod COUNTER_ROWS. */
export const COUNTER_ROWS = 64;
/**
 * An event packs its kind and its sensor into one float: kind + 16 · (sensor
 * index + 1), with 0 for "no sensor" (trace.frag.glsl optEventCode).
 */
export const EVENT_SENSOR_STRIDE = 16;
