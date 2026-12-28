/**
 * A scene's place under the sun: the manifest's `site` block. The scene is
 * read as a structure standing on level ground: its slicing box's floor
 * (`minY`) is the ground, +Z points north and +X east before `bearingDeg`
 * turns it.
 */

export type SkyKind = 'clear' | 'partly-cloudy';
export type PersonPlace = 'beside' | 'middle';

export interface SunSite {
    /** Degrees, north positive. */
    latitude: number;
    /** Degrees, east positive. */
    longitude: number;
    /** IANA name; `date` and `time` are the clock's there. */
    timeZone: string;
    elevationM: number;
    /** Real height of the slicing box, minY to maxY; it sets the scale. */
    heightM: number;
    /** Compass bearing the scene's +Z faces, clockwise from north. */
    bearingDeg: number;
    /** 'YYYY-MM-DD'. */
    date: string;
    /** 'HH:MM', on a 24-hour clock. */
    time: string;
    sky: SkyKind;
    /** Share of light the ground reflects: about 0.55 for pale concrete, 0.2 for grass. */
    groundReflectance: number;
    /** Where the person drawn for scale stands: beside the structure, or in the middle of its floor. */
    person: PersonPlace;
}

export type SunSiteInput = Partial<SunSite>;

export const DEFAULT_SITE: Readonly<SunSite> = {
    latitude: 51.4779,
    longitude: 0,
    timeZone: 'Europe/London',
    elevationM: 0,
    heightM: 5,
    bearingDeg: 0,
    date: '2026-06-21',
    time: '12:00',
    sky: 'clear',
    groundReflectance: 0.55,
    person: 'beside',
};

const RANGES = {
    latitude: [-90, 90],
    longitude: [-180, 180],
    elevationM: [-450, 9000],
    heightM: [0.01, 2000],
    bearingDeg: [-360, 360],
    groundReflectance: [0, 1],
} as const;

/** The site with defaults filled in; throws a readable error on a bad value. */
export function normalizeSite(input: SunSiteInput): SunSite {
    if (!input || typeof input !== 'object') {
        throw new Error('`site` must be an object.');
    }
    for (const key of Object.keys(input)) {
        if (!(key in DEFAULT_SITE)) {
            throw new Error(`site: unknown setting '${key}' (it takes ${Object.keys(DEFAULT_SITE).join(', ')}).`);
        }
    }
    const site: SunSite = { ...DEFAULT_SITE, ...input };
    for (const [key, [min, max]] of Object.entries(RANGES)) {
        const value: unknown = site[key as keyof typeof RANGES];
        if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
            throw new Error(`site.${key} must be a number between ${min} and ${max} (got ${String(value)}).`);
        }
    }
    if (!isTimeZone(site.timeZone)) {
        throw new Error(`site.timeZone '${String(site.timeZone)}' is not a time zone name such as 'Europe/Paris'.`);
    }
    if (site.sky !== 'clear' && site.sky !== 'partly-cloudy') {
        throw new Error(`site.sky must be 'clear' or 'partly-cloudy' (got '${String(site.sky)}').`);
    }
    if (site.person !== 'beside' && site.person !== 'middle') {
        throw new Error(`site.person must be 'beside' or 'middle' (got '${String(site.person)}').`);
    }
    if (!parseDate(site.date)) {
        throw new Error(`site.date must be a date written 'YYYY-MM-DD' (got '${String(site.date)}').`);
    }
    if (typeof site.time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(site.time)) {
        throw new Error(`site.time must be written 'HH:MM' (got '${String(site.time)}').`);
    }
    return site;
}

function parseDate(date: unknown): [number, number, number] | null {
    const match = typeof date === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(date) : null;
    if (!match) {
        return null;
    }
    const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
    const check = new Date(Date.UTC(year, month - 1, day));
    return check.getUTCMonth() === month - 1 && check.getUTCDate() === day ? [year, month, day] : null;
}

function isTimeZone(name: unknown): name is string {
    try {
        return typeof name === 'string' && name.length > 0 && Boolean(zoneFormat(name));
    } catch {
        return false;
    }
}

const zoneFormats = new Map<string, Intl.DateTimeFormat>();

function zoneFormat(timeZone: string): Intl.DateTimeFormat {
    let format = zoneFormats.get(timeZone);
    if (!format) {
        format = new Intl.DateTimeFormat('en-GB', {
            timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
        });
        zoneFormats.set(timeZone, format);
    }
    return format;
}

/** The clock in a time zone at an instant. */
export function civilTime(timeMs: number, timeZone: string): { date: string; time: string; seconds: string } {
    const parts = Object.fromEntries(zoneFormat(timeZone).formatToParts(timeMs).map((part) => [part.type, part.value]));
    return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}`, seconds: parts.second };
}

/** The instant a clock in a time zone shows this date and time. An hour skipped in spring reads as the one after. */
export function instantOf(date: string, time: string, timeZone: string): number {
    const [year, month, day] = parseDate(date) ?? [1970, 1, 1];
    const [hour, minute] = time.split(':').map(Number);
    const wanted = Date.UTC(year, month - 1, day, hour, minute);
    const offsetAt = (instant: number): number => {
        const clock = civilTime(instant, timeZone);
        return Date.parse(`${clock.date}T${clock.time}:${clock.seconds}Z`) - Math.floor(instant / 1000) * 1000;
    };
    const first = wanted - offsetAt(wanted);
    return wanted - offsetAt(first);
}

/** The instants a local day starts and ends. */
export function dayBounds(date: string, timeZone: string): { startMs: number; endMs: number } {
    const [year, month, day] = parseDate(date) ?? [1970, 1, 1];
    const next = new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
    return { startMs: instantOf(date, '00:00', timeZone), endMs: instantOf(next, '00:00', timeZone) };
}
