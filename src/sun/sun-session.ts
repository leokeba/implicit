/**
 * The Sun workbench: the open scene as a structure at its real size, on level
 * ground at a real place, under the sun of a real moment. Owns the clock and
 * its playback, the settings the session lays over the scene's `site` block,
 * and the overlay canvas.
 */

import { writable, type Readable } from 'svelte/store';
import type { GeometryFeed, GeometryModule, GeometrySubscription, GeometryValues, Vec3 } from '../optics/geometry/contract';
import type { CameraHome } from '../core/renderer/camera-controller';
import type { CameraState } from '../core/renderer/types';
import { daylight, type Daylight } from './daylight';
import { civilTime, DEFAULT_SITE, dayBounds, instantOf, normalizeSite, type SunSite } from './site';
import { daylightEvents, solarPosition, type DaylightEvents, type SolarPosition } from './solar-position';
import { SunRenderer, type SunLight, type SunLook, type SunView } from './sun-renderer';

const RAD = Math.PI / 180;
/** How far the sun may travel within one averaged picture: well inside its own width of 0.53°. */
const SUN_SMEAR_DEG = 0.08;
/** Samples after which a still picture is done. */
const STILL_SAMPLES = 1500;
/** GPU time per frame to fill with samples. */
const FRAME_BUDGET_MS = 11;
/** Samples per pixel a moving picture should average, by lowering its resolution when it must. */
const MOVING_SAMPLES = 12;
const RESOLUTIONS = [1, 0.75, 0.5, 0.35];

/**
 * Pitch, in widths of the blur, of the pattern the sun's disc leaves half the
 * contrast of. The limb-darkened disc's transform at x = πw/p is
 * (0.4·J₁(x)/x + 0.6·(sin x − x·cos x)/x³) / 0.4, a half at x = 2.346.
 */
export const HALF_CONTRAST_PITCH = Math.PI / 2.346;

export const PLAY_RATES = [
    { value: 1, label: 'Real time' },
    { value: 10, label: '10×' },
    { value: 60, label: '1 min/s' },
    { value: 300, label: '5 min/s' },
    { value: 900, label: '15 min/s' },
    { value: 3600, label: '1 h/s' },
];

export interface SunSessionHost {
    geometryFeed(form: 'solid'): GeometryFeed;
    camera(): CameraState | null;
    setCameraHome(home: CameraHome | null): void;
    viewportElement(): HTMLElement | null;
}

export interface SunReading {
    sun: SolarPosition;
    daylight: Daylight;
    /** Level ground, a shadow's edge from the structure's top, along the sun's direction and across it. */
    blurAlongM: number;
    blurAcrossM: number;
    /** Shadow of the structure's top: its distance from the foot, and how fast it moves. */
    shadowLengthM: number;
    shadowSpeedMmPerMin: number;
    /** A half-open pattern of this pitch (as the sun sees it) at the top reaches the ground with half its contrast. */
    finestPitchM: number;
}

export interface SunState {
    status: 'waiting' | 'ready' | 'error';
    message: string | null;
    site: SunSite;
    /** The session's settings differ from the scene's `site` block (or it has none). */
    siteChanged: boolean;
    timeMs: number;
    clock: { date: string; time: string; seconds: string };
    day: { startMs: number; endMs: number; events: DaylightEvents };
    playing: boolean;
    rate: number;
    reading: SunReading;
    plan: boolean;
    planWidthM: number;
    showStructure: boolean;
    showGrid: boolean;
    showFigure: boolean;
    illuminance: boolean;
}

type Preferences = Pick<SunState, 'plan' | 'planWidthM' | 'showStructure' | 'showGrid' | 'showFigure' | 'illuminance' | 'rate'>;

export class SunSession implements Readable<SunState> {
    public readonly subscribe: Readable<SunState>['subscribe'];
    private readonly store;
    private state: SunState;
    private sceneSite: SunSite | null = null;
    private sceneKey: string | null = null;
    private renderer: SunRenderer | null = null;
    private canvas: HTMLCanvasElement | null = null;
    private feed: GeometrySubscription | null = null;
    private module: GeometryModule | null = null;
    private homeKey = '';
    private frame = 0;
    private lastFrameMs = 0;
    private lastPublishMs = 0;
    private lastViewKey = '';
    private cameraMovedMs = -Infinity;
    private resolution = 1;
    private disposed = false;

    public constructor(private readonly host: SunSessionHost) {
        const site = { ...DEFAULT_SITE };
        const timeMs = instantOf(site.date, site.time, site.timeZone);
        this.state = {
            status: 'waiting',
            message: null,
            site,
            siteChanged: false,
            ...this.momentState(site, timeMs),
            day: this.dayState(site),
            playing: false,
            rate: 60,
            plan: false,
            planWidthM: site.heightM * 5,
            showStructure: true,
            showGrid: true,
            showFigure: true,
            illuminance: false,
        };
        this.store = writable(this.state);
        this.subscribe = this.store.subscribe;
    }

    public start(): void {
        const viewport = this.host.viewportElement();
        if (!viewport) {
            this.fail('There is no viewport to draw in.');
            return;
        }
        const canvas = document.createElement('canvas');
        canvas.className = 'optics-overlay sun-overlay';
        viewport.appendChild(canvas);
        this.canvas = canvas;
        canvas.addEventListener('webglcontextlost', () => {
            if (!this.disposed) {
                this.fail('The sunlight view lost its GPU context. Close and reopen Sun to restore it.');
            }
        });
        try {
            this.renderer = new SunRenderer(canvas);
        } catch (error) {
            this.fail(messageOf(error));
            return;
        }
        this.feed = this.host.geometryFeed('solid').subscribe({
            onModule: (module) => this.takeModule(module),
            onValues: (values) => this.takeValues(values),
            onError: (message) => this.fail(message),
        });
        this.frame = requestAnimationFrame(this.tick);
    }

    public dispose(): void {
        this.disposed = true;
        cancelAnimationFrame(this.frame);
        this.feed?.close();
        this.renderer?.dispose();
        this.canvas?.remove();
        this.host.setCameraHome(null);
    }

    /** The scene's own `site` block, whenever scene or file change; a new one drops the session's settings. */
    public setSceneSite(sceneId: string, site: SunSite | null): void {
        const key = `${sceneId}:${JSON.stringify(site)}`;
        if (key === this.sceneKey) {
            return;
        }
        this.sceneKey = key;
        this.sceneSite = site;
        this.applySite(site ?? { ...DEFAULT_SITE }, true);
        this.patch({ planWidthM: this.state.site.heightM * 5 });
    }

    /** Lays settings over the scene's; throws a readable error on a bad value. */
    public setSite(changes: Partial<SunSite>): void {
        const site = normalizeSite({ ...this.state.site, ...changes });
        this.applySite(site, changes.date !== undefined || changes.time !== undefined || changes.timeZone !== undefined);
    }

    public resetSite(): void {
        this.applySite(this.sceneSite ?? { ...DEFAULT_SITE }, true);
    }

    /** The settings to commit, at the moment shown. */
    public currentSite(): SunSite {
        return { ...this.state.site, date: this.state.clock.date, time: this.state.clock.time };
    }

    /** Moves the clock; the day follows. */
    public setTime(timeMs: number): void {
        const { site } = this.state;
        const moment = this.momentState(site, timeMs);
        const dayChanged = moment.clock.date !== this.state.site.date;
        const nextSite = { ...site, date: moment.clock.date, time: moment.clock.time };
        this.patch({ ...moment, site: nextSite, siteChanged: this.differs(nextSite), ...(dayChanged ? { day: this.dayState(nextSite) } : {}) });
        this.renderer?.restartSun();
    }

    public setPlaying(playing: boolean): void {
        if (playing) {
            const { sunriseMs, sunsetMs } = this.state.day.events;
            const { timeMs } = this.state;
            if (sunriseMs !== null && sunsetMs !== null && sunriseMs < sunsetMs && (timeMs < sunriseMs || timeMs >= sunsetMs)) {
                this.setTime(sunriseMs);
            }
        }
        this.patch({ playing });
    }

    public setPreferences(preferences: Partial<Preferences>): void {
        this.patch(preferences);
        this.renderer?.restart();
    }

    /** The view as shown, as a PNG. */
    public async picture(): Promise<{ name: string; blob: Blob } | null> {
        const blob = await new Promise<Blob | null>((resolve) => {
            if (this.canvas) {
                this.canvas.toBlob(resolve, 'image/png');
            } else {
                resolve(null);
            }
        });
        const { date, time } = this.state.clock;
        return blob && { name: `sun-${date}-${time.replace(':', '')}.png`, blob };
    }

    // --- State ---------------------------------------------------------------------

    private patch(changes: Partial<SunState>): void {
        this.state = { ...this.state, ...changes };
        this.store.set(this.state);
    }

    private fail(message: string): void {
        this.patch({ status: 'error', message, playing: false });
    }

    private differs(site: SunSite): boolean {
        return JSON.stringify(site) !== JSON.stringify(normalizeSite(this.sceneSite ?? {}));
    }

    private applySite(site: SunSite, moveClock: boolean): void {
        const timeMs = moveClock ? instantOf(site.date, site.time, site.timeZone) : this.state.timeMs;
        this.patch({ site, siteChanged: this.differs(site), ...this.momentState(site, timeMs), day: this.dayState(site) });
        this.renderer?.restart();
    }

    private momentState(site: SunSite, timeMs: number): Pick<SunState, 'timeMs' | 'clock' | 'reading'> {
        return { timeMs, clock: civilTime(timeMs, site.timeZone), reading: readSun(site, timeMs) };
    }

    private dayState(site: SunSite): SunState['day'] {
        const { startMs, endMs } = dayBounds(site.date, site.timeZone);
        return { startMs, endMs, events: daylightEvents(startMs, endMs, site) };
    }

    // --- Geometry --------------------------------------------------------------------

    private takeModule(module: GeometryModule): void {
        try {
            this.renderer?.setModule(module);
        } catch (error) {
            this.fail(messageOf(error));
            return;
        }
        this.module = module;
        this.geometryReady();
    }

    private takeValues(values: GeometryValues): void {
        if (this.module) {
            this.module = { ...this.module, ...values };
            this.renderer?.setValues(values);
            this.geometryReady();
        }
    }

    private geometryReady(): void {
        this.patch(this.renderer?.ready
            ? { status: 'ready', message: null }
            : { status: 'waiting', message: 'Measuring how steep the scene\'s distance field gets…' });
        this.frameCamera();
    }

    /** Looks down on the structure from the south when the scene or its size changes. */
    private frameCamera(): void {
        const { module } = this;
        if (!module) {
            return;
        }
        const { min, max } = module.bounds;
        const key = `${module.id}:${[...min, ...max].join(',')}`;
        if (key === this.homeKey) {
            return;
        }
        this.homeKey = key;
        const size = Math.max(max[1] - min[1], max[0] - min[0]);
        this.host.setCameraHome({
            yaw: 0.5,
            pitch: -0.5,
            distance: size * 3.2,
            target: { x: 0, y: min[1] + (max[1] - min[1]) * 0.25, z: 0 },
            minDistance: size * 0.1,
            maxDistance: size * 30,
        });
    }

    // --- Frames ----------------------------------------------------------------------

    private readonly tick = (now: number): void => {
        if (this.disposed) {
            return;
        }
        this.frame = requestAnimationFrame(this.tick);
        const elapsed = Math.min(100, now - this.lastFrameMs);
        this.lastFrameMs = now;
        if (this.state.status !== 'ready') {
            return;
        }
        if (this.state.playing) {
            this.advance(elapsed * this.state.rate, now);
        }
        this.draw(now, elapsed);
    };

    private advance(deltaMs: number, now: number): void {
        const { site, day } = this.state;
        const { sunriseMs, sunsetMs } = day.events;
        let timeMs = this.state.timeMs + deltaMs;
        let restart = false;
        // The day loops, without its night when it has one.
        const [from, to] = sunriseMs !== null && sunsetMs !== null && sunriseMs < sunsetMs ? [sunriseMs, sunsetMs] : [day.startMs, day.endMs];
        if (timeMs >= to) {
            timeMs = from;
            restart = true;
        }
        const moment = this.momentState(site, timeMs);
        this.state = { ...this.state, ...moment, site: { ...site, time: moment.clock.time } };
        if (restart) {
            this.renderer?.restartSun();
        }
        // The panel needs no more than a few updates a second.
        if (now - this.lastPublishMs > 80) {
            this.lastPublishMs = now;
            this.patch({ siteChanged: this.differs(this.state.site) });
        }
    }

    private draw(now: number, elapsed: number): void {
        const { renderer, canvas } = this;
        const look = this.look();
        if (!renderer || !canvas || !look || canvas.clientWidth <= 0 || canvas.clientHeight <= 0) {
            return;
        }
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const width = Math.max(1, Math.floor(canvas.clientWidth * dpr));
        const height = Math.max(1, Math.floor(canvas.clientHeight * dpr));
        if (canvas.width !== width || canvas.height !== height) {
            canvas.width = width;
            canvas.height = height;
        }
        const viewKey = JSON.stringify([look.view, width, height]);
        if (viewKey !== this.lastViewKey) {
            this.lastViewKey = viewKey;
            this.cameraMovedMs = now;
            renderer.restart();
        }

        // Frames the sun's average may reach back before the sun has moved too far.
        const { playing, rate } = this.state;
        const degreesPerFrame = playing ? (rate * Math.max(elapsed, 4) * 0.0041781) / 1000 : 0;
        const memoryFrames = playing ? Math.max(1, SUN_SMEAR_DEG / degreesPerFrame) : Infinity;
        const cameraMoving = now - this.cameraMovedMs < 150;
        const averaged = cameraMoving ? 1 : Math.min(memoryFrames, 60);
        this.chooseResolution(renderer.affordablePixels(FRAME_BUDGET_MS, Math.max(1, MOVING_SAMPLES / averaged)) / (width * height));

        if (!playing && renderer.sunSamples >= STILL_SAMPLES) {
            return;
        }
        const drawnWidth = Math.max(1, Math.round(width * this.resolution));
        const drawnHeight = Math.max(1, Math.round(height * this.resolution));
        const perFrame = Math.max(1, Math.min(32, Math.floor(renderer.affordablePixels(FRAME_BUDGET_MS, 1) / (drawnWidth * drawnHeight))));
        renderer.render(look, drawnWidth, drawnHeight, memoryFrames * perFrame, FRAME_BUDGET_MS);
    }

    /** The finest resolution within `share` of the pixels, reluctant to go finer again. */
    private chooseResolution(share: number): void {
        const wanted = RESOLUTIONS.find((scale) => scale * scale * (scale > this.resolution ? 1.4 : 1) <= share) ?? RESOLUTIONS[RESOLUTIONS.length - 1];
        this.resolution = wanted;
    }

    private look(): SunLook | null {
        const { module, state } = this;
        const view = this.view();
        if (!module || !view) {
            return null;
        }
        const { min, max } = module.bounds;
        const unitsPerMetre = (max[1] - min[1]) / state.site.heightM;
        return {
            view,
            light: sunLight(state.reading, state.site.bearingDeg),
            unitsPerMetre,
            groundReflectance: state.site.groundReflectance,
            showStructure: state.showStructure,
            showGrid: state.showGrid,
            figure: !state.showFigure ? null : state.site.person === 'middle' ? [0, 0] : [min[0] - 1.2 * unitsPerMetre, min[2] * 0.5],
            illuminance: state.illuminance,
        };
    }

    private view(): SunView | null {
        const { module, state, canvas } = this;
        if (!module || !canvas) {
            return null;
        }
        const { min, max } = module.bounds;
        const unitsPerMetre = (max[1] - min[1]) / state.site.heightM;
        if (state.plan) {
            // North up: turned back by the bearing.
            const turn = state.site.bearingDeg * RAD;
            const aspect = Math.max(1e-3, canvas.clientWidth / Math.max(1, canvas.clientHeight));
            return {
                kind: 'plan',
                centre: [0, 0],
                heightUnits: (state.planWidthM * unitsPerMetre) / aspect,
                right: [Math.cos(turn), 0, Math.sin(turn)],
                up: [-Math.sin(turn), 0, Math.cos(turn)],
            };
        }
        const camera = this.host.camera();
        if (!camera) {
            return null;
        }
        const { position, forward, right, up } = camera;
        return {
            kind: 'orbit',
            // Never below eye level of somebody lying on the ground.
            eye: [position.x, Math.max(position.y, min[1] + 0.3 * unitsPerMetre), position.z],
            forward: [forward.x, forward.y, forward.z],
            right: [right.x, right.y, right.z],
            up: [up.x, up.y, up.z],
            focalLength: camera.focalLength,
        };
    }
}

/** The sun's light in scene axes: +Z faces `bearingDeg`, +X a quarter turn clockwise from it. */
export function sunLight(reading: Pick<SunReading, 'sun' | 'daylight'>, bearingDeg: number): SunLight {
    const altitude = reading.sun.altitudeDeg * RAD;
    const azimuth = (reading.sun.azimuthDeg - bearingDeg) * RAD;
    const direction: Vec3 = [Math.cos(altitude) * Math.sin(azimuth), Math.sin(altitude), Math.cos(altitude) * Math.cos(azimuth)];
    return { direction, angularRadius: reading.sun.angularRadiusDeg * RAD, daylight: reading.daylight };
}

export function readSun(site: SunSite, timeMs: number): SunReading {
    const sun = solarPosition(timeMs, site);
    const sine = Math.sin(sun.altitudeDeg * RAD);
    const up = sun.altitudeDeg > 0.5;
    const width = 2 * sun.angularRadiusDeg * RAD;
    // The top's shadow, east and north of the foot, half a minute either side.
    const tip = (at: number): [number, number] => {
        const { altitudeDeg, azimuthDeg } = solarPosition(at, site);
        const length = site.heightM / Math.tan(altitudeDeg * RAD);
        return [-length * Math.sin(azimuthDeg * RAD), -length * Math.cos(azimuthDeg * RAD)];
    };
    const [before, after] = [tip(timeMs - 30_000), tip(timeMs + 30_000)];
    return {
        sun,
        daylight: daylight(sun, site.sky),
        blurAlongM: up ? (site.heightM * width) / (sine * sine) : Infinity,
        blurAcrossM: up ? (site.heightM * width) / sine : Infinity,
        shadowLengthM: up ? site.heightM / Math.tan(sun.altitudeDeg * RAD) : Infinity,
        shadowSpeedMmPerMin: up ? Math.hypot(after[0] - before[0], after[1] - before[1]) * 1000 : Infinity,
        finestPitchM: up ? (HALF_CONTRAST_PITCH * site.heightM * width) / sine : Infinity,
    };
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
