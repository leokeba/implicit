<script lang="ts">
    import SkyDome from './SkyDome.svelte';
    import type { SunSession } from '../../sun/sun-session';
    import type { SunSite } from '../../sun/site';
    import { DAYLIGHT_RAMP } from '../../sun/sun-renderer';
    import { downloadBlob } from '../../ui/file-export';

    const { session, saveSite }: { session: SunSession; saveSite: () => Promise<void> } = $props();
    // svelte-ignore state_referenced_locally
    const view = session;

    let problem = $state<string | null>(null);
    const timeZones = Intl.supportedValuesOf('timeZone');

    function change(changes: Partial<SunSite>): void {
        try {
            session.setSite(changes);
            problem = null;
        } catch (error) {
            problem = error instanceof Error ? error.message : String(error);
        }
    }

    const NUMBERS: Array<{ key: 'latitude' | 'longitude' | 'elevationM' | 'heightM' | 'bearingDeg' | 'groundReflectance'; label: string; step: number; title: string }> = [
        { key: 'heightM', label: 'Height (m)', step: 0.1, title: 'Real height of the slicing box, from minY to maxY; it sets the scale of the whole structure.' },
        { key: 'bearingDeg', label: 'Bearing (°)', step: 1, title: 'Compass bearing the scene\'s +Z faces, clockwise from north.' },
        { key: 'latitude', label: 'Latitude (°)', step: 0.0001, title: 'North positive.' },
        { key: 'longitude', label: 'Longitude (°)', step: 0.0001, title: 'East positive.' },
        { key: 'elevationM', label: 'Elevation (m)', step: 1, title: 'Above sea level.' },
        { key: 'groundReflectance', label: 'Ground reflectance', step: 0.05, title: 'About 0.55 for pale concrete, 0.4 for sand, 0.2 for grass.' },
    ];
    const TOGGLES = [
        ['showStructure', 'Structure', 'Hidden, it still casts its shadow.'],
        ['showGrid', 'Metre grid', 'A line every metre, a heavier one every ten.'],
        ['showFigure', 'Person', '1.75 m tall, standing where the site says.'],
    ] as const;

    const reading = $derived($view.reading);
    const daylight = $derived(reading.daylight);
    const isUp = $derived(reading.sun.altitudeDeg > 0.5);

    function metres(value: number): string {
        if (!Number.isFinite(value)) {
            return '–';
        }
        return value < 1 ? `${(value * 100).toPrecision(2)} cm` : `${value.toPrecision(3)} m`;
    }

    function lux(value: number): string {
        return value >= 1000 ? `${(value / 1000).toPrecision(3)} klx` : `${value.toPrecision(2)} lx`;
    }

    const chips = $derived([
        ['Sun', `${reading.sun.altitudeDeg.toFixed(1)}° up, bearing ${reading.sun.azimuthDeg.toFixed(1)}°`, 'Altitude of the disc\'s centre as seen, and its bearing from true north.'],
        ['On open ground', lux(daylight.sunGroundLux + daylight.skyGroundLux), 'Sun and sky together, for an average day of this kind.'],
        ['In full shadow', lux(daylight.skyGroundLux), 'Light from the open sky alone.'],
        ['Shadow of the top', metres(reading.shadowLengthM), 'Its distance from a point straight below.'],
        ['It moves', isUp ? `${reading.shadowSpeedMmPerMin.toPrecision(2)} mm/min` : '–', 'Speed of the top\'s shadow over the ground.'],
        ['Its edge blurs over', isUp ? `${metres(reading.blurAcrossM)} × ${metres(reading.blurAlongM)}` : '–', 'Width of the half shadow that the sun\'s disc draws, across the sun\'s direction and along it.'],
        ['Finest pattern', metres(reading.finestPitchM), 'Bars this far apart at the top, as the sun sees them, reach the ground with half their contrast; finer ones wash out.'],
    ] as const);

    const ramp = `linear-gradient(to right, ${DAYLIGHT_RAMP.map((stop) => `rgb(${stop.map((value) => Math.round(value * 255)).join(' ')})`).join(', ')})`;

    async function savePicture(): Promise<void> {
        const picture = await session.picture();
        if (picture) {
            downloadBlob(picture.name, picture.blob);
        }
    }
</script>

<aside class="light-panel sun-panel" aria-label="Sun workbench">
    {#if $view.message}
        <p class={$view.status === 'error' ? 'light-error' : 'group-caption'} role={$view.status === 'error' ? 'alert' : undefined}>{$view.message}</p>
    {/if}

    <section class="inspector-group">
        <div class="sun-sky">
            <SkyDome site={$view.site} startMs={$view.day.startMs} endMs={$view.day.endMs} timeMs={$view.timeMs} />
            <div class="sun-moment">
                <label><span>Date</span><input id="sun-date" type="date" value={$view.clock.date} onchange={(event) => event.currentTarget.value && change({ date: event.currentTarget.value, time: $view.clock.time })} /></label>
                <label><span>Time</span><input id="sun-clock" type="time" value={$view.clock.time} onchange={(event) => event.currentTarget.value && change({ date: $view.clock.date, time: event.currentTarget.value })} /></label>
                <label><span>Sky</span>
                    <select id="sun-sky" value={$view.site.sky} onchange={(event) => change({ sky: event.currentTarget.value as SunSite['sky'] })}>
                        <option value="clear">Clear</option>
                        <option value="partly-cloudy">Partly cloudy</option>
                    </select>
                </label>
            </div>
        </div>
    </section>

    <section class="inspector-summary" aria-label="Sun readings">
        {#each chips as [label, value, title]}
            <article class="summary-chip" {title}>
                <span class="summary-chip-label">{label}</span>
                <strong class="summary-chip-value">{value}</strong>
            </article>
        {/each}
    </section>

    <section class="inspector-group">
        <h3>View</h3>
        <div class="sun-row">
            <div class="segmented" role="group" aria-label="Viewpoint">
                <button type="button" aria-pressed={!$view.plan} onclick={() => session.setPreferences({ plan: false })}>Orbit</button>
                <button type="button" aria-pressed={$view.plan} title="The ground from straight above, north up" onclick={() => session.setPreferences({ plan: true })}>Plan</button>
            </div>
            <div class="segmented" role="group" aria-label="Rendering">
                <button type="button" aria-pressed={!$view.illuminance} onclick={() => session.setPreferences({ illuminance: false })}>Photo</button>
                <button type="button" aria-pressed={$view.illuminance} onclick={() => session.setPreferences({ illuminance: true })}>Lux</button>
            </div>
        </div>
        {#if $view.plan}
            <label class="sun-field"><span>Width shown (m)</span>
                <input id="sun-plan-width" type="number" min="0.1" step="any" value={Number($view.planWidthM.toPrecision(4))} onchange={(event) => event.currentTarget.valueAsNumber > 0 && session.setPreferences({ planWidthM: event.currentTarget.valueAsNumber })} />
            </label>
        {/if}
        {#if $view.illuminance}
            <div class="light-legend">
                <span class="light-legend-bar" style={`background: ${ramp}`}></span>
                <div class="light-legend-labels"><span>0 lx</span><span>{lux(daylight.sunGroundLux + daylight.skyGroundLux)}</span></div>
            </div>
        {/if}
        <div class="sun-toggles">
            {#each TOGGLES as [key, label, title]}
                <label {title}><input id={`sun-${key}`} type="checkbox" checked={$view[key]} onchange={(event) => session.setPreferences({ [key]: event.currentTarget.checked })} /> {label}</label>
            {/each}
        </div>
    </section>

    <section class="inspector-group">
        <h3>Site</h3>
        {#each NUMBERS as field}
            <label class="sun-field" title={field.title}><span>{field.label}</span>
                <input id={`sun-${field.key}`} type="number" step="any" value={$view.site[field.key]} onchange={(event) => change({ [field.key]: event.currentTarget.valueAsNumber })} />
            </label>
        {/each}
        <label class="sun-field"><span>Person stands</span>
            <select id="sun-person" value={$view.site.person} onchange={(event) => change({ person: event.currentTarget.value as SunSite['person'] })}>
                <option value="beside">Beside it</option>
                <option value="middle">In the middle</option>
            </select>
        </label>
        <label class="sun-field"><span>Time zone</span>
            <input id="sun-timezone" list="sun-timezones" value={$view.site.timeZone} onchange={(event) => change({ timeZone: event.currentTarget.value.trim(), date: $view.clock.date, time: $view.clock.time })} />
        </label>
        <datalist id="sun-timezones">
            {#each timeZones as zone}<option value={zone}></option>{/each}
        </datalist>
        {#if problem}
            <p class="light-error" role="alert">{problem}</p>
        {/if}
        <div class="action-row">
            <button class="action-button action-button-secondary" type="button" disabled={!$view.siteChanged} title="Writes place, size, orientation and moment into scene.ts" onclick={() => void saveSite()}>Save to scene.ts</button>
            <button class="action-button action-button-secondary" type="button" disabled={!$view.siteChanged} onclick={() => { problem = null; session.resetSite(); }}>Reset</button>
            <button class="action-button action-button-secondary" type="button" onclick={() => void savePicture()}>Download PNG</button>
        </div>
    </section>
</aside>
