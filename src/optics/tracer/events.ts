/** Terminal event kinds written by the trace pass (trace.frag.glsl OPT_EVENT_*). */
export const EVENT_KINDS = [
    { key: 'sensor', label: 'On a sensor plane' },
    { key: 'body', label: 'Absorbed by the body' },
    { key: 'escaped', label: 'Escaped' },
    { key: 'emitter', label: 'Back on the source' },
    { key: 'bounces', label: 'Bounce limit' },
    { key: 'lost', label: 'March step limit' },
    { key: 'medium', label: 'Absorbed in a medium' },
] as const;

export type EventKindKey = typeof EVENT_KINDS[number]['key'];

/**
 * The counter slot of slice crossings (OPT_EVENT_CROSSING). They are not
 * terminal: a photon crosses any number of slices before its one terminal
 * event, so they stay out of the bookkeeping that must sum to N.
 */
export const CROSSING_SLOT = 7;

/** The counter slot of camera events (OPT_EVENT_CAMERA): not terminal either. */
export const CAMERA_SLOT = 8;

/** Width of the counter target; more than EVENT_KINDS.length, CROSSING_SLOT and CAMERA_SLOT. */
export const EVENT_COUNTER_SLOTS = 9;
/**
 * Rows of the counter target; photon i counts in row i mod COUNTER_ROWS. A
 * fold brings a row a few thousand photons, which float32 sums to about 1e-6;
 * with 64 rows the rounding reached 1e-4 of the total, past V5's error.
 */
export const COUNTER_ROWS = 1024;
/**
 * An event packs its kind and its sensor into one float: kind + 16 · (sensor
 * index + 1), with 0 for "no sensor", and -1 for no event (trace.frag.glsl
 * optPushEvent).
 */
export const EVENT_SENSOR_STRIDE = 16;
