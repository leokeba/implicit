<script lang="ts">
    import { PLAY_RATES, type SunSession } from '../../sun/sun-session';
    import { civilTime } from '../../sun/site';

    const { session }: { session: SunSession } = $props();
    // svelte-ignore state_referenced_locally
    const view = session;

    const length = $derived($view.day.endMs - $view.day.startMs);
    const share = (timeMs: number): number => ((timeMs - $view.day.startMs) / length) * 100;
    const track = $derived.by(() => {
        const { sunriseMs, sunsetMs } = $view.day.events;
        const [night, light] = ['rgba(30, 40, 70, 0.9)', 'rgba(255, 205, 110, 0.95)'];
        if (sunriseMs === null && sunsetMs === null) {
            return $view.reading.sun.altitudeDeg > 0 ? light : night;
        }
        // One edge alone, or the sun up over midnight, splits the day the other way round.
        const rise = sunriseMs === null ? 0 : share(sunriseMs);
        const set = sunsetMs === null ? 100 : share(sunsetMs);
        const [first, second, inside, outside] = rise < set ? [rise, set, light, night] : [set, rise, night, light];
        return `linear-gradient(to right, ${outside} ${first}%, ${inside} ${first + 1}%, ${inside} ${second - 1}%, ${outside} ${second}%)`;
    });
    const label = (timeMs: number | null): string => (timeMs === null ? '–' : civilTime(timeMs, $view.site.timeZone).time);
</script>

<div class="sun-timeline" role="group" aria-label="Time of day">
    <button class="action-button action-button-secondary sun-play" type="button" onclick={() => session.setPlaying(!$view.playing)}>
        {$view.playing ? 'Pause' : 'Play'}
    </button>
    <strong class="sun-clock">{$view.clock.time}{#if $view.playing && $view.rate <= 10}<small>:{$view.clock.seconds}</small>{/if}</strong>
    <div class="sun-track">
        <input
            id="sun-time"
            type="range"
            aria-label="Time"
            aria-valuetext={$view.clock.time}
            min={$view.day.startMs}
            max={$view.day.endMs - 60_000}
            step="60000"
            value={$view.timeMs}
            style={`--sun-track: ${track}`}
            oninput={(event) => session.setTime(event.currentTarget.valueAsNumber)}
        />
        <div class="sun-track-labels">
            <span>Sunrise {label($view.day.events.sunriseMs)}</span>
            <span>Highest {label($view.day.events.noonMs)}</span>
            <span>Sunset {label($view.day.events.sunsetMs)}</span>
        </div>
    </div>
    <select id="sun-rate" class="viewport-select" aria-label="Playback speed" value={String($view.rate)} onchange={(event) => session.setPreferences({ rate: Number(event.currentTarget.value) })}>
        {#each PLAY_RATES as rate}
            <option value={String(rate.value)}>{rate.label}</option>
        {/each}
    </select>
</div>
