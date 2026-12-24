<script lang="ts">
    import { tick } from 'svelte';
    import type { CameraView } from '../../optics/camera-moves';
    import { fitPicture, type LightSession, type LightSessionState } from '../../optics/light-session';
    import { downloadBlob } from '../../ui/file-export';
    import { formatNits } from './format';

    /**
     * The camera's picture over the viewport: the session draws it into the
     * overlay canvas underneath; this layer moves the camera, reads pixels
     * and holds the display controls.
     */
    let { session, saveCamera }: {
        session: LightSession;
        /** Writes a camera into the study's source; null while nothing can be saved. */
        saveCamera: ((studyId: string, from: CameraView, to: CameraView) => Promise<{ ok: boolean; message: string; code: string | null }>) | null;
    } = $props();

    let view = $state<LightSessionState | null>(null);
    $effect(() => session.subscribe((next) => {
        view = next;
    }));

    const picture = $derived(view?.picture ?? null);
    const batchRunning = $derived(Boolean(view?.suite?.running || view?.comparison?.running));

    let stageWidth = $state(0);
    let stageHeight = $state(0);
    const box = $derived(picture ? fitPicture(stageWidth, stageHeight, [picture.width, picture.height]) : [0, 0, 0, 0]);

    // --- Readings ------------------------------------------------------------------

    interface Pixel {
        u: number;
        v: number;
    }

    /** A press that moves less than this, CSS pixels, reads the pixel instead of turning the camera. */
    const CLICK_SLOP_PX = 4;
    const MAX_PINS = 8;

    let hover = $state<Pixel | null>(null);
    let pins = $state<Pixel[]>([]);

    let saveResult = $state<{ ok: boolean; message: string; code: string | null } | null>(null);

    // Pins mark pixels, not places: they go when the camera moves or the study
    // changes, and so does what the last save said.
    function dropPins(): void {
        pins = [];
        hover = null;
        saveResult = null;
    }
    let pinnedFor = '';
    $effect(() => {
        const key = `${view?.studyId}:${picture?.width}x${picture?.height}`;
        if (key !== pinnedFor) {
            pinnedFor = key;
            dropPins();
        }
    });

    function pixelAt(event: PointerEvent): Pixel | null {
        if (!picture) {
            return null;
        }
        const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
        const u = Math.floor(((event.clientX - rect.left - box[0]) / box[2]) * picture.width);
        const v = picture.height - 1 - Math.floor(((event.clientY - rect.top - box[1]) / box[3]) * picture.height);
        return u >= 0 && v >= 0 && u < picture.width && v < picture.height ? { u, v } : null;
    }

    function reading(pixel: Pixel): string {
        void view?.readout;
        void view?.picture;
        const readout = session.pictureReadout();
        if (!readout || pixel.u >= readout.width || pixel.v >= readout.height) {
            return '…';
        }
        const index = pixel.v * readout.width + pixel.u;
        const error = readout.relativeError[index];
        return `${formatNits(readout.luminance[index])}${Number.isFinite(error) ? ` ± ${(error * 100).toPrecision(2)} %` : ''}`;
    }

    /** Where a pixel's centre shows, CSS pixels from the stage's corner. */
    function place(pixel: Pixel): string {
        return picture
            ? `left: ${box[0] + ((pixel.u + 0.5) / picture.width) * box[2]}px; top: ${box[1] + (1 - (pixel.v + 0.5) / picture.height) * box[3]}px`
            : '';
    }

    /** Labels near the right edge open to the left. */
    function opensLeft(pixel: Pixel): boolean {
        return picture !== null && box[0] + (pixel.u / picture.width) * box[2] > stageWidth - 160;
    }

    /** Plenty of photons and not one seen: a black picture that needs a word. */
    const dark = $derived.by(() => {
        void view?.readout;
        const readout = session.pictureReadout();
        return readout !== null && readout.maxLuminance <= 0 && (view?.readout?.photons ?? 0) > 2e6;
    });

    // --- Moving the camera ------------------------------------------------------------

    const ORBIT_PER_PX = 0.006;
    const DOLLY_PER_PX = 0.0012;

    const pointers = new Map<number, { x: number; y: number }>();
    let press: { x: number; y: number; moved: boolean; pan: boolean } | null = null;
    let pinch: number | null = null;
    let dragging = $state(false);

    function spread(): number {
        const [a, b] = [...pointers.values()];
        return Math.hypot(a.x - b.x, a.y - b.y);
    }

    function handleDown(event: PointerEvent): void {
        try {
            (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
        } catch {
            // The pointer may already be gone (a touch lifted mid-gesture).
        }
        pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
        if (pointers.size === 2) {
            pinch = spread();
            press = null;
            return;
        }
        press = { x: event.clientX, y: event.clientY, moved: false, pan: event.button !== 0 || event.shiftKey };
    }

    function handleMove(event: PointerEvent): void {
        const last = pointers.get(event.pointerId);
        if (!last) {
            hover = pixelAt(event);
            return;
        }
        pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
        if (pointers.size === 2) {
            const now = spread();
            if (pinch && now > 0) {
                dropPins();
                session.dollyPicture(pinch / now);
            }
            pinch = now;
            return;
        }
        if (!press || batchRunning) {
            return;
        }
        if (!press.moved) {
            if (Math.hypot(event.clientX - press.x, event.clientY - press.y) < CLICK_SLOP_PX) {
                return;
            }
            press.moved = true;
            dragging = true;
            dropPins();
        }
        const dx = event.clientX - last.x;
        const dy = event.clientY - last.y;
        if (press.pan) {
            session.panPicture(-dx / Math.max(1, box[3]), dy / Math.max(1, box[3]));
        } else {
            session.orbitPicture(dx * ORBIT_PER_PX, -dy * ORBIT_PER_PX);
        }
    }

    function handleUp(event: PointerEvent): void {
        pointers.delete(event.pointerId);
        pinch = null;
        const click = press && !press.moved && event.type === 'pointerup' && event.button === 0;
        press = null;
        dragging = false;
        if (!click) {
            return;
        }
        const pixel = pixelAt(event);
        if (pixel) {
            pins = [...pins, pixel].slice(-MAX_PINS);
        }
    }

    // Not passive: the wheel must not scroll the page.
    function wheelZoom(node: HTMLElement): () => void {
        const onWheel = (event: WheelEvent): void => {
            event.preventDefault();
            if (!batchRunning) {
                dropPins();
                session.dollyPicture(Math.exp(event.deltaY * DOLLY_PER_PX));
            }
        };
        node.addEventListener('wheel', onWheel, { passive: false });
        return () => node.removeEventListener('wheel', onWheel);
    }

    function handleKey(event: KeyboardEvent): void {
        const step = 0.05;
        const moves: Record<string, () => void> = {
            ArrowLeft: () => session.orbitPicture(-step, 0),
            ArrowRight: () => session.orbitPicture(step, 0),
            ArrowUp: () => session.orbitPicture(0, step),
            ArrowDown: () => session.orbitPicture(0, -step),
            '+': () => session.dollyPicture(0.9),
            '=': () => session.dollyPicture(0.9),
            '-': () => session.dollyPicture(1.1),
        };
        const move = moves[event.key];
        if (move && !batchRunning && !event.metaKey && !event.ctrlKey && !event.altKey) {
            event.preventDefault();
            dropPins();
            move();
        }
    }

    function moveCamera(move: () => void): void {
        dropPins();
        move();
    }

    let saving = $state(false);
    let copied = $state(false);

    async function saveToStudy(): Promise<void> {
        const request = session.cameraToSave();
        if (!request || !saveCamera || saving) {
            return;
        }
        saving = true;
        saveResult = null;
        copied = false;
        const result = await saveCamera(request.studyId, request.from, request.to);
        saving = false;
        if (result.ok) {
            // The study now places its camera here (rounded).
            moveCamera(() => session.resetPictureCamera());
        }
        await tick();
        saveResult = result;
    }

    async function copyCode(): Promise<void> {
        if (saveResult?.code) {
            await navigator.clipboard.writeText(saveResult.code);
            copied = true;
        }
    }

    function savePng(): void {
        const shot = session.exportPicture();
        const canvas = document.createElement('canvas');
        const context = canvas.getContext('2d');
        if (!shot || !context) {
            return;
        }
        canvas.width = shot.width;
        canvas.height = shot.height;
        context.putImageData(new ImageData(new Uint8ClampedArray(shot.pixels), shot.width, shot.height), 0, 0);
        canvas.toBlob((blob) => {
            if (blob) {
                downloadBlob(shot.name, blob);
            }
        }, 'image/png');
    }
</script>

{#if view}
    {#if view.pictureOpen}
        <div class="picture-stage" bind:clientWidth={stageWidth} bind:clientHeight={stageHeight}>
            {#if picture}
                <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
                <div
                    class="picture-surface"
                    class:is-dragging={dragging}
                    role="application"
                    aria-label="Camera picture. Arrow keys turn the camera, plus and minus move it closer or away."
                    tabindex="0"
                    onpointerdown={handleDown}
                    onpointermove={handleMove}
                    onpointerup={handleUp}
                    onpointercancel={handleUp}
                    onpointerleave={() => { hover = null; }}
                    oncontextmenu={(event) => event.preventDefault()}
                    onkeydown={handleKey}
                    {@attach wheelZoom}
                ></div>
                {#each pins as pin, index}
                    <button class="picture-pin" class:opens-left={opensLeft(pin)} type="button" style={place(pin)} title="Remove this reading" onclick={() => { pins = pins.filter((_, candidate) => candidate !== index); }}>
                        <span>{reading(pin)}</span>
                    </button>
                {/each}
                {#if hover && !dragging && !pins.some((pin) => pin.u === hover?.u && pin.v === hover?.v)}
                    <div class="picture-reading" class:opens-left={opensLeft(hover)} style={place(hover)}>{reading(hover)}</div>
                {/if}
                {#if dark}
                    <p class="picture-note">No light reaches the camera: the surfaces in view absorb it all, or face away. A diffuse or translucent material would show.</p>
                {/if}
                <div class="picture-dock">
                    {#if saveResult}
                        <div class="picture-saved" class:is-error={!saveResult.ok} role="status">
                            <p>{saveResult.message}</p>
                            {#if saveResult.code}
                                <code>{saveResult.code}</code>
                                <button class="action-button action-button-secondary" type="button" onclick={copyCode}>{copied ? 'Copied' : 'Copy camera'}</button>
                            {/if}
                            <button class="action-button action-button-secondary" type="button" onclick={() => { saveResult = null; }}>Close</button>
                        </div>
                    {/if}
                    <div class="picture-bar" role="toolbar" aria-label="Picture">
                        <label class="picture-slider" title="Stops above or below the exposure that shows the picture's 99th percentile ({formatNits(picture.whiteNits)}) as white">
                            <span>Exposure</span>
                            <input type="range" min="-6" max="6" step="0.5" value={view.exposureEv} oninput={(event) => session.setExposure(Number(event.currentTarget.value))} ondblclick={() => session.setExposure(0)} />
                            <output>{view.exposureEv >= 0 ? '+' : ''}{view.exposureEv} EV</output>
                        </label>
                        <label class="picture-slider" title="The camera's vertical field of view">
                            <span>Lens</span>
                            <input type="range" min="10" max="100" step="1" value={picture.fovDeg} disabled={batchRunning} oninput={(event) => { const fov = Number(event.currentTarget.value); moveCamera(() => session.setPictureFov(fov)); }} />
                            <output>{Math.round(picture.fovDeg)}°</output>
                        </label>
                        <div class="segmented" role="group" aria-label="White balance">
                            <button type="button" aria-pressed={view.whiteBalance === 'source'} onclick={() => session.setWhiteBalance('source')} title="White balance: the emitted light, all sources mixed, shows as white">Balanced</button>
                            <button type="button" aria-pressed={view.whiteBalance === 'none'} onclick={() => session.setWhiteBalance('none')} title="No white balance: warm sources look warm">Daylight</button>
                        </div>
                        <div class="segmented" role="group" aria-label="Highlights">
                            <button type="button" aria-pressed={view.shoulder} onclick={() => session.setShoulder(true)} title="Highlights roll off softly, up to 4 EV past white">Soft</button>
                            <button type="button" aria-pressed={!view.shoulder} onclick={() => session.setShoulder(false)} title="Highlights clip at white">Clip</button>
                        </div>
                        <div class="segmented" role="group" aria-label="Resolution">
                            <button type="button" aria-pressed={!view.fullPicture} disabled={batchRunning} onclick={() => session.setFullPicture(false)} title="The study's own resolution. The run starts again">Draft</button>
                            <button type="button" aria-pressed={view.fullPicture} disabled={batchRunning} onclick={() => session.setFullPicture(true)} title="As fine as 1440 pixels allow, in whole multiples of the study's resolution; slower to clear up. The run starts again">Full</button>
                        </div>
                        <div class="segmented" role="group" aria-label="Noise">
                            <button type="button" aria-pressed={view.denoise} onclick={() => session.setDenoise(true)} title="Smooths the traced light's noise in the picture as shown. Readings, figures and the CSV keep the raw values">Denoised</button>
                            <button type="button" aria-pressed={!view.denoise} onclick={() => session.setDenoise(false)} title="The traced light as it is">Raw</button>
                        </div>
                        <button class="action-button action-button-secondary" type="button" disabled={batchRunning} onclick={() => moveCamera(() => session.pictureFromViewport())} title="Look from where the model viewport does">Match model view</button>
                        <button class="action-button action-button-secondary" type="button" disabled={batchRunning || !picture.moved} onclick={() => moveCamera(() => session.resetPictureCamera())} title="Back to where the study puts its camera">Study camera</button>
                        <button class="action-button action-button-secondary" type="button" disabled={batchRunning || saving || !saveCamera || !(picture.moved || picture.given)} onclick={saveToStudy} title={saveCamera ? 'Write this camera into the study\'s study.ts' : 'Run the dev server or connect a project folder to save'}>Save to study</button>
                        <button class="action-button action-button-secondary" type="button" onclick={savePng} title="The picture as shown">PNG</button>
                    </div>
                </div>
            {:else}
                <p class="picture-empty">{view.status === 'error' ? 'The study cannot run; see the Light panel.' : view.status === 'compiling' || view.status === 'starting' ? 'Preparing the picture…' : 'No picture: this study has no camera, or no room for one next to its slices.'}</p>
            {/if}
        </div>
    {/if}
    <div class="picture-switch segmented" role="group" aria-label="Viewport shows">
        <button type="button" aria-pressed={!view.pictureOpen} onclick={() => session.setPictureOpen(false)} title="The scene's surface, with the study's sensors and sources">Model</button>
        <button type="button" aria-pressed={view.pictureOpen} onclick={() => session.setPictureOpen(true)} title="What the study's camera sees, lit">Picture</button>
    </div>
{/if}
