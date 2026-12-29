# Optics Plan (Emergent)

## Status (2026-12-29)

**Phase 1 (bar its lux-meter check), Phase 3 and Phase 4 are built; Phase 2 waits for prints and measurements.** The Light workbench traces committed studies (`studies/<id>/study.ts`) over the open scene, pinned scenes, study shape programs, study GLSL and a room around them: up to sixteen emitters (filaments straight, coiled and bent, spheres, discs, LED dies and grids, emissive bodies), surface materials per region (absorber, Lambert, mirror, glossy, dielectric, thin translucent walls), grey or as curves over wavelength, media inside bodies and in the air, and plane, slice, far-field, body (heat and glow) and camera sensors (the camera with a second pass that sees through mirrors and glass, diffuse surfaces included, and a white-balanced picture whose highlights roll off), run by a wavefront tracer. Studies declare checks, results, variants and sweeps; the validation suite (V1–V33) runs them all. Section 5 lists each milestone; *Next* at its end says what comes now.

**Where it started.** This plan adds **Emergent**, a light-simulation mode, to Implicit. Emergent places light sources around implicit geometry and measures what light does: illuminance maps, intensity distributions, flux through openings. Its purpose is prototyping light fixtures and optical objects.

It started as a brief for a separate sister app (kept in the appendix). The plan departs from that brief in three ways:

- **It lives inside Implicit**, as a second workbench next to slicing, behind a module boundary.
- **No Mitsuba backend and no SDF-to-mesh bridge.** A spectral light tracer runs in the browser, directly on the scene's GLSL.
- **Light tracing, not camera rendering, is the core.** Sensors and numbers come first; pictures come later.

Section 2 explains why.

## 1. Summary

1. **A custom WebGL2 light tracer**, built incrementally. Each feature is added when a concrete design question needs it.
2. **Geometry stays implicit.** Distance functions are sphere-traced exactly as written, with no meshing.
3. **Forward light tracing first.** Photons leave the sources and are binned on sensors. This is the right estimator for small apertures, cavities and receiver maps.
4. **Spectral from day one.** Each photon carries wavelengths drawn from its source's spectrum (one at first, four since *Four wavelengths a photon*), because correct lux from a blackbody needs the spectrum anyway.
5. **One app, one boundary.** The optics code lives in `src/optics/` and sees geometry only through a small contract (section 4.2). It doesn't know about manifests, the slicer or the studio controller. Live updates come free: the same scene registry and change events that drive the viewport drive the simulation.
6. **Studies are committed TypeScript files**, a new workspace kind next to `scenes/`. A study places geometry, sources, materials and sensors. Anything that changes a result lives in files, as AGENTS.md requires.

## 2. Decisions and why

### 2.1 Custom tracer instead of Mitsuba 3

Mitsuba 3 is excellent but fits this project poorly:

- **It cannot run the geometry.** Using it means meshing the SDF, and meshing loses detail exactly where this project cares most: small apertures, thin printed walls, filament coils with sub-millimetre pitch. Its `sdfgrid` shape is still a voxel sample, not the function.
- **Its integrators don't match the first milestone.** Light trapped in an enclosure that escapes through a small aperture is a forward-transport problem. Camera-side path tracing handles it badly. Mitsuba 3 has `ptracer` but none of the bidirectional or photon integrators. Illuminance maps would need custom sensors and Python glue regardless.
- **It needs a server, and its GPU path needs CUDA.** Implicit runs entirely in the browser and targets a static deploy. A Python backend means a second runtime and a streaming protocol, all for one user. As far as known, Dr.Jit's GPU backend is CUDA-only, so on Apple Silicon it falls back to the LLVM CPU backend.

A light tracer over distance functions is small: four shader programs and one well-defined estimator are enough for the first milestone.

### 2.2 Geometry stays implicit

Scene functions are sphere-traced directly. The geometry the tracer sees is then the geometry that gets printed, with no meshing resolution to tune. The trade-off is that distance functions must be (close to) Lipschitz-1 bounds for sphere tracing to be safe. Section 4.5 covers how to detect and handle functions that aren't.

### 2.3 Forward light tracing first, camera views later

Every quantity in the brief's analysis list is an accumulation of photon flux on a sensor:

- illuminance and irradiance maps
- intensity distributions
- flux through an aperture

So the core engine emits photons and bins where they end up. Camera views come later (Phase 4) as an extension of the same kernel: each scattering vertex is connected to the camera, as in "light tracing to camera". A separate path tracer isn't needed.

### 2.4 Spectral from day one

Spectral transport changes nothing about where light goes until dispersion arrives. But illuminance is `683 lm/W × ∫ E(λ) V(λ) dλ`, and a blackbody's luminous output depends on its whole spectrum. Sampled wavelengths (one per photon at first, now four) give correct photometry, colour (CIE XYZ) and future dispersion through the same code path, at the cost of one table lookup.

### 2.5 Inside Implicit, behind a module boundary

A separate app would need a cross-window protocol, a handshake, mirrored types and a "waiting for the other app" state, all to cross a boundary it created itself. Live interaction with Implicit is a requirement, so the cheapest way to meet it is to share the process.

In-process, Emergent reuses what exists:

- the workspace folder and both backends
- the TS script host
- the parameter system with overrides, badges and reset
- the inspector, the colour ramps, the GL helpers, the camera controller

The boundary is still real, enforced by an import rule rather than a process split (section 3). The geometry contract stays as generic as it would be across apps: hand-written GLSL modules go through it exactly like scenes do.

### 2.6 Where Mitsuba still has a role

- **As an offline cross-check.** A script outside the app renders a meshed version of the benchmark with `ptracer` to compare irradiance. This is optional; the analytic tests in section 6 come first.
- **For inverse design.** If optimising geometry against a target light distribution ever becomes a goal, differentiable rendering (Mitsuba or Dr.Jit on its own) is the strongest tool. That is a separate decision for later.

## 3. Working agreements

AGENTS.md applies unchanged. In addition:

- **The import rule.** Nothing under `src/optics/` imports the slicer, the studio controller, `shader-pipeline.ts`, manifests or `scene-runtime`. Optics depends only on its own contract (`src/optics/geometry/contract.ts`). The adapter that implements the contract over scenes lives on the core side (`src/core/scene-geometry.ts`), and it is the only bridge between the two.
- **Gaps are closed where they make sense.** If optics needs something scenes know (the printed wall form, per-region materials), either the contract grows or the adapter exposes it. Optics never reaches past the contract.
- **Heavy compute stays out of the UI layer**, as for the slicer: tracing, composition and estimators are plain TypeScript under `src/optics/`. Svelte components only wire state and actions.
- **The light mode is lazy-loaded** (dynamic import), so slicing sessions don't pay for it.

## 4. Architecture

### 4.1 Where things live

```
src/optics/
  geometry/          # contract, glsl-module provider, GLSL symbol renamer, Lipschitz audit
  world/             # composes bodies + emitters + sensors into one traced world shader
  spectra/           # Planck, CIE tables, SPD sampling (inverse-CDF tables)
  tracer/            # GL programs: trace, splat, fold; batching; context-loss recovery
  sensors/           # sensor atlas layout, readout, estimators, error, bookkeeping
  study/             # study runtime (`implicit/study`): defineStudy, builders, types
  shaders/           # GLSL templates and libraries for the tracer
src/core/scene-geometry.ts   # adapter: scenes -> optics geometry contract
src/studies/<id>/study.ts    # bundled example and validation studies
src/spectra/*.json           # bundled SPD tables (CIE 1931, white LEDs)
src/optical-materials/*.json # bundled material presets (calibrated printed materials, Phase 2)
src/components/optics/       # light-mode panels (sensor view, far-field plot)
```

**Workspace:** the workspace folder gains `studies/`, `spectra/` and `optical-materials/`. They are merged over bundled defaults like every other kind and polled by `listContents()`. Private studies land in `implicit-designs/studies/`, next to the scenes they light.

### 4.2 The geometry contract

A **geometry module** is a self-contained description of one distance function:

```ts
interface GeometryModule {
    /** Stable id within its provider, e.g. 'lamp_shade'. */
    id: string;
    title: string;
    /**
     * GLSL ES 3.00 source: global functions and consts only. No `main`,
     * no `#version`, no textures, no `uniform` declarations (see `uniforms`).
     * Must define `float <entry>(vec3 p)`, with p in module units.
     */
    glsl: string;
    entry: string;
    /** Uniforms the source reads, with the values to use. */
    uniforms: Record<string, number>;
    /** Multiply module units by this to get millimetres. */
    unitsToMm: number;
    /** Axis-aligned bounds of the surface, in module units. */
    bounds: { min: [number, number, number]; max: [number, number, number] };
    /**
     * How to read the field, always kept inside `bounds`. 'solid': d < 0 is
     * material. 'shell': a wall of `thicknessMm` centred on d = 0 (the
     * printed bead), plus a solid floor of `floorMm` at the bottom.
     */
    form: { kind: 'solid' } | { kind: 'shell'; thicknessMm: number; floorMm: number };
    /** Declared Lipschitz bound of `entry` (1 = exact distance). */
    lipschitz: number | null;        // null while it is measured
    /** A shape program's bound per height band (src/core/gl/step-bands.ts), else null. */
    lipschitzBands: StepBands | null;
    /** Content hash of everything above, recorded in results. */
    hash: string;
}
```

A **provider** keeps subscriptions up to date:

```ts
interface GeometryProvider {
    scheme: string;                                     // 'scene', 'glsl'
    catalog(): GeometryDescriptor[];
    subscribe(target: GeometryTarget, listener: GeometryListener): GeometrySubscription;
}

type GeometryTarget =
    /** A specific geometry with explicit parameters: reproducible. */
    | { id: string; params: Record<string, number>; form: 'solid' | 'printed' }
    /** Whatever is open in the scene workbench right now, session overrides included. */
    | { follow: 'active'; form: 'solid' | 'printed' };

interface GeometryListener {
    /** Structure changed (source, entry, form): the world shader recompiles. */
    onModule(module: GeometryModule): void;
    /** Only values changed (uniforms, unitsToMm, bounds): new uniforms, no recompile. */
    onValues(values: Pick<GeometryModule, 'uniforms' | 'unitsToMm' | 'bounds' | 'hash'>): void;
    /** Manifest, preprocess or GLSL error: shown in the status strip. */
    onError(message: string): void;
}

interface GeometrySubscription {
    /** Re-resolve with new parameters (study params, sweeps). */
    setParams(params: Record<string, number>): void;
    close(): void;
}

interface GeometryDescriptor {
    id: string;
    title: string;
    parameters: ParameterSpec[];   // key, default, min, max, step, options, label
}
```

Rules:

- **Optics treats modules as opaque functions.** It never parses provider metadata.
- **Updates come in two kinds.** A structural change (GLSL edited, scene switched) recompiles the world shader. A value change (a slider) only updates uniforms, which is what makes dragging a slider feel live.
- **Symbol isolation is optics' job.** A GLSL tokenizer renames every top-level symbol of a module with a per-body prefix, so any number of modules can share one shader.
- **`form: 'printed'` is a request, not a guarantee.** A provider that knows how the object is fabricated answers with the physical reading. For vase mode that is a shell one line width thick, clipped one bead inside the printed height (so caps lying on the domain limits, which vase mode does not print, stay open), with solid bottom layers as a floor. A shell rather than a zero-thickness sheet keeps the field a true distance bound, so sphere tracing needs no special case for it. Otherwise the provider returns `solid`, and the study sees which reading it got.
- **Parameters are interpreted by the provider.** `setParams({ heightMm: 120 })` runs the scene's own configuration resolution (`preprocess()` included) and comes back as a module.

Providers:

| Scheme | Implemented in | Source |
| --- | --- | --- |
| `scene` | `src/core/scene-geometry.ts` | The scene registry plus pure configuration resolution. Pinned targets resolve any scene in the background. `follow: 'active'` tracks the active scene and its session overrides, listening to the same change events as the viewport renderer. |
| `glsl` | `src/optics/geometry/` | Hand-written `*.glsl` + `*.geometry.json` modules in a study folder, plus bundled primitives (enclosures, screens, discs). |

**Follow mode in the UI:** the scene's own inspector section is shown in the light mode as-is. Editing a parameter there is an ordinary session override, so no extra mechanism is needed.

### 4.3 Units and coordinates

- The optics world is in **millimetres**, y-up.
- **Handedness:** the world's x, z, y are the printer's X, Y, Z (the G-code writes them so). As a frame, (x, y, z) is therefore left-handed: the viewport and `camera()` take a picture's right as up × forward, which is the right-handed view of the printed part. Looking along +z (from the front of the bed), +x is on the right. Rotations and cross products in study code are plain maths; only pictures need the rule.
- A body is placed by `transform` (translate, rotate, uniform scale) after `unitsToMm`. Distances are scaled by the same uniform factor, so distance bounds hold.
- Readout converts bin areas to m² and solid angles to sr. Results are given in lx, W/m², cd and W/sr.
- **Spectral band:** 360–830 nm by default. Radiometric quantities are **in-band** and labelled that way. This matters: about 90 % of an incandescent filament's output is infrared. `trace: { band: 'thermal' }` goes on to 50 µm for the heat load on printed parts (Phase 3, *Heat load*).

### 4.4 Rendering contexts

**Done (2026-12-08):** the renderer, toolpath overlay and slicer sampler are WebGL2-only, and every template and scene is GLSL ES 3.00. The tracer needs WebGL2 (float render targets, float blending, MRT, `texelFetch`, `gl_VertexID`). One dialect for scene GLSL everywhere also lets the light-mode viewport draw sensor maps as textures in the same context the tracer writes them.

### 4.5 The traced world

A study's bodies, emitters and sensors compose into one generated shader:

```glsl
// generated
float b0_mapScene(vec3 p) { ... }           // renamed module source
...
WorldHit traceWorld(vec3 ro, vec3 rd, float tMax);  // nearest of: SDF bodies, emitter geometry, sensors
```

- **Bodies (SDF)** are sphere-traced together through `min` over bodies, tracking which body won so its material applies. Solid bodies hit at `d = 0`. Sheet bodies hit on any sign change of `d` inside their clip, from either side. The step is scaled by `1 / lipschitz`.
- **Emitter geometry is intersected analytically, not sphere-traced.** Filament wires are around 30–100 µm in a world measured in hundreds of millimetres. Sphere-tracing them would need tiny epsilons everywhere. Instead, emitter centrelines are capsule chains behind a two-level bound (the whole emitter, then one bounding sphere per coil turn or LED). The tracer marches the SDF up to the analytic emitter hit distance. Emitters therefore occlude themselves: photons leaving a coil inward hit other turns, which is what makes straight and coiled filaments behave differently.
- **Sensors are analytic** (planes, discs, a far-field sphere), so binning is exact.
- **Lipschitz audit:** a diagnostic pass samples random points and directions per body, estimates the maximum `|∇d|`, and warns when it exceeds the declared bound. Scenes using domain warps or smooth unions are the expected offenders. The fix is a declared `lipschitz` (from the scene manifest, through the adapter) or a study override, never a silent step-scale fudge.

### 4.6 Emitters

All emitters are geometric objects with a spectrum and an angular emission law:

| Emitter | Geometry | Emission | Spectrum |
| --- | --- | --- | --- |
| `filament.straight` | tube along a segment | Lambertian from the tube surface | tungsten: Planck × spectral emissivity |
| `filament.arc` | tube along an arc | " | " |
| `filament.helix` | coil: wire Ø, coil Ø, pitch, length (later: coiled-coil) | " | " |
| `filament.curve` | tube along a user polyline or Catmull-Rom curve | " | " |
| `led.die` | rectangle or disc plus a small absorbing package box | Lambertian or `cos^n` or tabulated polar | SPD table, or a parametric white-LED model from CCT |
| `led.grid`, `led.cob` | arrays of dies / one large disc | " | " |
| `emissiveBody` (done) | a body's surface: both faces of a sheet or printed wall, the outside of a solid | Lambertian, the same luminance everywhere | any spectrum |

**Sampling:**

- Positions are area-uniform. On curved tubes the metric factor `(1 − κ r cos φ)` is corrected by rejection, so coil inner sides aren't over-sampled.
- Directions are cosine-weighted (or follow the tabulated law) about the outward normal.
- With several emitters, one emitter is chosen per photon with probability ∝ its flux. Every photon then carries equal weight.

**Power:**

- `power: { radiantW }` or `{ luminousLm }` set in-band flux directly.
- `power: { electricalW, radiatedFraction }` gives total radiant flux. The in-band share follows from the spectrum: ∫band ε(λ) B(λ, T) dλ against ε_total σT⁴/π (ε = 1 for a grey body).
- `power: { emissivity }` (Planck mode) derives flux from temperature, surface area and emissivity alone. With this, the coil's geometry determines its output.

Filaments are tungsten (`tungsten(T)`, see *Spectral tungsten* in section 5): slightly bluer than a blackbody at the same temperature, and with more of the radiated power in the band.

### 4.7 Materials

Each body has one material, or several through `regions()` (done, see *Per-region materials* in section 5): the study's region function picks one per surface point.

| Phase | Material | Model |
| --- | --- | --- |
| 1 | `absorber` | terminates photons |
| 1 | `lambert({ reflectance })` | diffuse reflection; reflectance is a scalar or an SPD table |
| 1 | `mirror({ reflectance })` | specular reflection |
| 2 (done) | `thinSheet({ reflectance, transmittance, diffusion })` | for printed walls: reflect diffusely, transmit straight through or diffusely, or absorb, on either side (see *Thin printed walls* in section 5) |
| 3 | `glossy({ reflectance, roughness })` | microfacet reflector |
| 4 (done) | `dielectric({ ior, abbe?, interior? })`, `medium({ scatteringPerMm, absorptionPerMm, anisotropy })` | Fresnel refraction with Cauchy dispersion from the Abbe number; a homogeneous medium inside (tinted, frosted) or in the air (haze) |

Scattering is analog: a photon survives with probability equal to the albedo, averaged over its four wavelengths by weight, and its mean weight never changes (*Four wavelengths a photon*, section 5). Only emission can set a mean weight other than 1, when a study declares a portal (Phase 3); the tallies carry Σw and Σ(wY)², so the variance estimates of section 4.8 hold either way.

**Optical data for printed materials** is measured, not guessed: Phase 2 defines a calibration protocol. The measured values live as `optical-materials/<id>.json`. Linking them from filament presets (an optional `optical` block, so a scene's filament selects its optics) is a later gap to close, once there are a few measured materials.

### 4.8 Sensors and estimators

Every photon leaves the emitter carrying weight 1 (or `p_cos / p_mix` under portal sampling) and four wavelengths, each distributed as the emitter's spectral flux. With `N` photons emitted from total in-band flux `Φ`, each represents `Φ / N` watts, a quarter at each of them until a coloured surface tells them apart.

| Sensor | Bins | Readout per bin |
| --- | --- | --- |
| `plane` (rect or disc, absorbing) | `u × v` grid, area `A` | `E = (Φ/N) Σw / A` [W/m²], `Ev = 683 (Φ/N) Σ wV(λ) / A` [lx] |
| `farField` (photons escaping the world bounds) | photometric C-γ grid, uniform in γ (0° straight down) × C (C0 along +X, C90 along +Z), as in luminaire datasheets | `I = (Φ/N) Σw / ΔΩ` [W/sr], `Iv` [cd], with `ΔΩ = ΔC (cos γ₀ − cos γ₁)` |
| `heat` (`bodyHeat()`, done) | (angle, height) around a body's vertical axis | power absorbed on and inside it per surface, `(Φ/N) Σw / A` [W/m²] |
| `glow` (`bodyGlow()`, done) | the same, over one face of it | mean luminance of the light leaving the face diffusely, `683 (Φ/N) Σ wȳ s / (π A)` [cd/m²], s the share leaving by that face |
| `camera` (done) | pixels of a pinhole camera | mean luminance over the pixel's solid angle, `L = 683 (Φ/N) Σ wȳ I / (d² Ω)` [cd/m²], with CIE XYZ for colour |
| `slice` (transparent, done) | grid on a plane photons pass through | `fluence`: fluence rate `φ = (Φ/N) Σ w/|cos θ| / A` (cross-sections); `irradiance`: `E` from the front side only |

- **Accumulated channels per bin:** `ΣX, ΣY, ΣZ` (CIE 1931 colour matching functions, with `ȳ = V`), `Σw` (radiometric), and `ΣY²` (for error).
- **Error per bin:** relative standard error `≈ sqrt(ΣY² − (ΣY)²/N) / ΣY`. The UI shows it as an overlay and as a maximum or median over the map. "Done" is reaching an error target, not a photon count.
- **Energy bookkeeping:** global counters for absorbed per body, absorbed on sensors, escaped, and terminated by the bounce limit. They must sum to `N`. A Phase 1 exit criterion is that this closes.
- **Far-field caveat:** intensity is only meaningful at photometric distance. The sensor treats the world bounds as the luminaire and says so.

### 4.9 GPU pipeline (WebGL2)

Required: `EXT_color_buffer_float` and `EXT_float_blend`. If either is missing, the light mode fails with a clear message. There is no 16-bit fallback.

Per batch, every animation frame:

1. **Trace pass.** A fragment shader over a `W × H` photon grid; each fragment is one photon. It samples the emitter, wavelength and direction from a counter-based hash RNG (PCG keyed on `seed, batch, photonIndex`, so no RNG state textures), then traces up to `maxBounces` segments. Through MRT it writes one **terminal event**: `(sensorId, u, v, valid)` and `(λ-weighted X, Y, Z, w)`. In v1 every photon ends in exactly one event: absorbed by a sensor, absorbed or terminated elsewhere (invalid), or escaped to the far field.
2. **Splat pass.** An attribute-less `drawArrays(POINTS, 0, W×H)`. The vertex shader reads the photon's event with `texelFetch(gl_VertexID)` and places a point in that sensor's rectangle of a shared **sensor atlas** (or off-screen if invalid). The fragment shader outputs its channels, and additive blending accumulates into two `RGBA32F` atlas targets.
3. **Fold.** Every K batches the atlas is read back (through pixel buffers, so the page does not wait for the GPU), added into `Float64Array` accumulators on the CPU, and cleared. This keeps float32 sums far below 2^24 and keeps CPU-side totals exact.

Other parts of the pipeline:

- **Bookkeeping counters** use the same splat trick, with a 1×8 target for the event classes.
- **Batch sizing** adapts to keep each trace draw under about 30 ms, which keeps the UI responsive and stays clear of macOS's GPU watchdog. `webglcontextlost` is handled by rebuilding state and restarting accumulation.
- **Progressive refinement:** any study, geometry or parameter change resets accumulation. Low photon counts are the preview while editing; refinement continues when idle until the error target or a photon budget is reached.
- **Determinism:** the same study, geometry hashes, seed and photon count give the same result on the same GPU and driver.

**Wavefront (done, 2026-12-16):** slices need several events per photon, so the trace pass runs over persistent photon slots. Each slot's state (position, direction, four wavelength weights, next segment with launch and pass counts) lives in ping-pong `RGBA32F` targets. A pass resumes the slot's photon, or launches its next one once it has ended, and writes up to five events into the layers of an event texture. A splat follows every pass. The details are under "Wavefront tracer" in section 5.

### 4.10 Studies

A study is a workspace folder `studies/<id>/` with `study.ts`, plus optional local GLSL modules and spectra:

```ts
import { defineStudy, geometry, filament, led, absorber, plane, farField } from 'implicit/study';

export default defineStudy({
    title: 'Light trap: source comparison',

    params: {
        apertureMm: { default: 8, min: 1, max: 30, step: 0.5, label: 'Aperture Ø (mm)' },
        source: { default: 1, options: ['Straight filament', 'Coiled filament', 'LED grid'], label: 'Source' },
        sourceHeightMm: { default: 40, min: 5, max: 80, step: 1, label: 'Source height (mm)' },
        receiverDistanceMm: { default: 300, min: 50, max: 1000, step: 10, label: 'Receiver distance (mm)' },
        temperatureK: { default: 2700, min: 1800, max: 3200, step: 50, label: 'Filament T (K)' },
    },

    // Pure function from params to the world; re-run on every change.
    build({ params }) {
        const at = { position: [0, params.sourceHeightMm, 0] as const };
        const sources = [
            filament.straight({ ...at, lengthMm: 12, wireDiameterMm: 0.08, temperatureK: params.temperatureK, power: { electricalW: 25, radiatedFraction: 0.9 } }),
            filament.helix({ ...at, lengthMm: 12, wireDiameterMm: 0.03, coilDiameterMm: 0.25, pitchMm: 0.06, temperatureK: params.temperatureK, power: { electricalW: 25, radiatedFraction: 0.9 } }),
            led.grid({ ...at, cols: 3, rows: 3, pitchMm: 3, die: { widthMm: 1, heightMm: 1 }, cct: 2700, power: { luminousLm: 250 } }),
        ];

        return {
            bodies: [{
                geometry: geometry('scene:light_trap', { apertureMm: params.apertureMm }),
                material: absorber(),
                transform: { rotateDeg: [180, 0, 0] },      // aperture faces the receiver
            }],
            emitters: [sources[params.source]],
            sensors: [
                plane({ id: 'floor', center: [0, -params.receiverDistanceMm, 0], normal: [0, 1, 0], sizeMm: [400, 400], bins: [256, 256] }),
                farField({ id: 'intensity', gammaBins: 90, cBins: 24 }),
            ],
            trace: { maxBounces: 16, seed: 1, errorTarget: 0.02 },
        };
    },
});
```

- `geometry('scene:light_trap', params)` is pinned: reproducible from the committed files. `geometry('scene:active')` follows the scene open in the workbench. That is the exploration mode: shape the object, watch the light change.
- `implicit/study` is a second runtime module next to `implicit/scene` (tsconfig path alias), type-checked by `npm run check` and `npm run check:workspace`.
- `params` reuse the scalar spec shape and the override system (sparse session overrides, badges, reset). **"Copy overrides as code"** produces the snippet to paste back into `study.ts`. That is how exploration in the UI becomes a committed result.

### 4.11 UI

The light mode is a second workbench in the existing shell. The top bar switches between **Slice** and **Light**. The viewport, inspector and status strip are shared.

- **Viewport:** the existing raymarched view plus emitters (glowing), sensor planes textured with their live false-colour maps, and other bodies. The scene is shaded for shape, not physically lit. It shows *where* things are. The sensors show *what light does*.
- **Sensor panel:** the selected sensor's map with a ramp legend in lx or W/m² (ramps from `toolpath-preview/color-ramps.ts`), linear or log scale, isolux contours, an error overlay, and a line-profile tool (drag a line, get a plot).
- **Far-field view:** polar plot of C-planes, plus total flux and beam angles.
- **Inspector:** study params; for followed bodies, the scene's own section.
- **Status strip:** photons per second, total photons, error reached, energy bookkeeping, study and shader errors.

The UI writes nothing back to study files in v1. Studies are edited in the code editor and hot-reloaded by polling, like scenes.

### 4.12 Outputs and reproducibility

An export bundle contains:

- `<sensor>.csv`: bin centres in mm, lx, W/m², relative error
- `<sensor>.png`: false-colour map with legend
- `result.json`: the reproducibility record
  - study id and file hashes
  - each geometry module as traced, in full (GLSL, uniforms, scale), so a result records exactly what was simulated, including geometry that followed a live session
  - resolved params and the explicit override list (as in the G-code header)
  - seed, photon count, error reached
  - git commit
- `intensity.ies` (Phase 3): far-field as IES LM-63, usable in lighting tools

## 5. Phases

Each phase ends with something usable, plus explicit exit criteria.

### Phase 0: Groundwork in core

Each item is useful to Implicit on its own:

1. ~~**Make configuration resolution a pure function.**~~ Done 2026-12-14 (`src/core/scene-configuration.ts`, `resolveSceneConfiguration`). Extract the ladder from `StudioController.resolveConfiguration()` into `src/core/`: defaults → presets → manifest → `preprocess()` → overrides. The controller calls it for the active scene. The adapter calls it for pinned targets on any scene.
2. ~~**Move to WebGL2 / GLSL ES 3.00**~~ (section 4.4): done 2026-12-08. All bundled and workspace scenes compiled unchanged.
3. **The scene adapter** (`src/core/scene-geometry.ts`), implementing the `scene` provider:
   - **GLSL:** library sources plus `scene.glsl`.
   - **Units and bounds:** uniforms from resolved values; `unitsToMm` is `modelScale`; bounds from `minY`/`maxY`/`maxRadius`.
   - **Printed form:** a sheet at the iso-surface, clipped to `minY..maxY`, with the bottom included when solid bottom layers are configured, and `thicknessMm` set to the line width.
   - **Structure vs values:** reuses the pipeline's existing split between program changes and uniform-only changes.
4. ~~**Studies as a workspace kind:**~~ `WorkspaceContents.studies`, the dev-server file API, the local-folder backend, merge over bundled, polling: done in L1, 2026-12-09.
5. **Workbench switch in the shell** (Slice / Light), with the light mode lazy-loaded.

Exit:

- `npm run check`, `npm run build` and the smoke pass are unchanged.
- Every scene compiles under ES 3.00.
- The adapter produces modules for every workspace scene, pinned and followed.

### Milestone L0: First light (done, 2026-12-08)

The Phase 1a spike, built inside the app instead of on a scratch page:

- **Workbench switch** (Slice / Light) in the top bar. The light mode is a lazy chunk (`components/optics/light-mode.ts`), and its session lives only while Light is open. The side panel switches between the light panel and the scene inspector, so scene parameters stay editable while tracing.
- **Geometry contract** (`optics/geometry/contract.ts`) and the **scene feed** (`core/scene-geometry.ts`): follows the active scene, printed (shell) or solid, with `onModule` (recompile) vs `onValues` (uniforms only). The controller publishes it on every configuration resolution.
- **Tracer** (`optics/tracer/light-tracer.ts`): trace, splat and fold as in section 4.9 (128 × 128 photons per batch, fence back-pressure instead of timing, folds every 500 ms), background compiles through `KHR_parallel_shader_compile`, and a viewport overlay drawn from the same context (receiver map in perspective, emitter glow).
- **One body** (the followed scene), materials absorber, Lambert and mirror; **one emitter**, a straight filament or a small sphere, grey-body Planck spectrum with power from electrical watts and radiated share; **one plane sensor** with lx, error per bin, chromaticity and CCT; **bookkeeping** for six event kinds, which closes exactly.
- **Study:** a fixed study in TS with session-only parameters (reset badges, CSV export with a reproducibility header). L1 replaced it with `src/studies/first-light/study.ts`.
- **Validation:** V1 ran whenever the world was empty with a sphere source (L1 moved it into a study). Measured at 300 M photons: the whole map's mean deviation from the analytic E(r) is −0.016 σ, χ² per bin is 1.09, and every 20 mm ring is within 0.12 %. Throughput on this Mac: about 9 M photons/s in an empty world and about 3 M/s inside a scene.

Known limits of L0:

- The colour matching functions are the Wyman–Sloan–Shirley analytic fit, not the CIE tables.
- The overlay draws on top of the raymarched view, without depth.
- Context loss stops the session; it does not rebuild.
- The shell is a 3D reading: horizontal surfaces inside the print height would count as walls, though vase mode cannot print them anyway.

### Milestone L1: Studies as files (done, 2026-12-09)

What the workbench traces now comes from committed source, like a scene:

- **`implicit/study`** (`optics/study/runtime.ts`, tsconfig path alias, type-checked by `check` and `check:workspace`): `defineStudy({ title, description, params, build, checks })` and the builders `followedScene`, `absorber`, `lambert`, `mirror`, `filament.straight`, `sphereSource`, `plane`, plus `analytic` helpers for the checks. `build({ params, scene })` is pure and returns one body, one emitter, one sensor and the trace settings; `normalizeStudyWorld` validates the result and reports out-of-range values as readable errors. `scene` gives the followed scene's title, bounds, centre and size in mm, so a study can place things relative to whatever is open.
- **Studies are a workspace kind:** `studies/<id>/` with `study.ts` and optional `./sibling` modules, bundled from `src/studies/` and overlaid per file by the workspace folder, through both backends and the dev-server API (read-only for now), and polled like scenes. `core/study-library.ts` evaluates them with the shared folder-module evaluator in `core/script-host.ts` (also used by scene manifests now), and re-evaluates a study only when one of its file hashes changes. It hands optics a `StudyCatalog`, so `src/optics/` still knows nothing about manifests or the script host.
- **The session runs any study** picked in the panel (the choice is remembered). Overrides are sparse and kept per study; a study reload drops overrides for parameters that no longer exist. **Copy overrides as code** puts the `params` snippet on the clipboard, ready to paste back into `study.ts`. A failing `build()`, a bad world or a module that fails to evaluate shows its message in the panel and clears the stale readout. The CSV header records the study id and its file hashes.
- **Checks:** a study may declare `checks({ params, world, readout, emission })` returning expected vs measured values with a σ. The panel evaluates them at every fold and shows the deviation in σ (pass within 3σ). V1 moved from a hard-wired special case to `src/studies/validation-v1/study.ts`: centre illuminance against `Φ/(4πd²)` and flux on the receiver against the rectangle's solid angle. Both pass at 300 M photons (+1.8σ and +1.4σ).
- **Throughput:** back-pressure now keeps up to three frames of trace work in flight, growing the per-frame batch count while the queue runs dry and shrinking it only when the queue is full. A single fence was the bottleneck: on ANGLE/Metal its status often arrives a frame late, and the old loop read that as a busy GPU, settling around two batches per frame. Measured on this Mac: about 13.5 M photons/s for V1 (was 2–9 M/s, depending on fence timing) and about 13.7 M/s with the default scene as a printed body (was 3 M/s), with the UI above 50 fps.

Still open from 1b/1c after L1: several bodies, emitters and sensors per world; pinned `geometry('scene:<id>')` targets (needs Phase 0 item 1); the far-field sensor; a *Validate* action that runs every `validation-*` study in turn.

### Milestone L2: Far field, more sources, the validation suite (done, 2026-12-14)

- **Several sensors per world:** up to four planes and one far field, stacked in one sensor atlas (one slot per sensor). The event code carries the sensor index, so the splat pass routes each photon to its slot and the bookkeeping counters stay per kind. The panel picks the sensor to show; CSV export follows the selection.
- **Far-field sensor** (`farField({ id, gammaBins, cBins })`): escaped photons binned on a C-γ grid, uniform in γ rather than the equal-solid-angle grid section 4.8 first planned, because datasheets, IES files and the polar plot all use uniform γ. The readout gives candela per bin with its error, the C-averaged curve, and lumens per γ row, so `measure.farFieldBand(readout, γ₀, γ₁)` integrates any band with its σ. The panel draws the photometric polar diagram (C0–C180, C90–C270 and the mean over C) next to peak, nadir and escaped flux.
- **Sources:** `lambertDisc` (area-uniform, cosine-weighted, opaque from both sides) and `led.die` (a disc die facing `normal`) join the filament and sphere. Spectra are `planck(T)` or `whiteLed(cct)`: a 450 nm pump plus one broad phosphor Gaussian, whose peak and pump share are solved (nested golden-section search) to land on the Planckian locus at the CCT in CIE 1960 uv. Power is `{ electricalW, radiatedFraction }`, `{ luminousLm }` or `{ radiantW }` for any spectrum.
- **Validation suite:** **Run validation suite** in the panel runs every `validation-*` study to its photon budget with study defaults (overrides set aside), records each check and returns to the open study. New cases V2 (Lambertian disc onto a coaxial plane, the full E(r) of the disc), V5 (luminous flux of Planck and white-LED spectra, traced and through the far field) and V6 (Lambertian disc in the far field, four γ bands against `I₀ cos γ`). All four cases pass: V1 +1.8σ / +1.4σ, V2 +0.3σ, V5 −1.1σ / −0.8σ, V6 between −2.1σ and 0σ. V1 runs at about 45 M photons/s on this Mac.

Still open from 1b/1c after L2: several bodies and emitters per world; pinned `geometry('scene:<id>')` targets (needs Phase 0 item 1); V3, V4 and V7; PNG/JSON export.

### Milestone L3: Several bodies, study GLSL, coiled filaments (done, 2026-12-14)

- **`bodies: [...]`** replaces the single `body`: up to eight, ids distinct, at most one following the scene. `followedScene({ form, material, transform, lipschitz })` and `glslBody({ id, glsl, entry, uniforms, boundsMm, shellMm, material, transform, lipschitz })`; `transform` is `{ translateMm, rotateDeg }` (X, then Y, then Z). The Lipschitz bound moved from the trace settings to each body. `build()` rejects unknown keys, so a misspelt key is an error, not a silently empty world.
- **Study GLSL** is inline in `study.ts` for now (study folders bundle `.ts`/`.js` only): global functions and consts defining `float field(vec3 p)` in mm, reading float uniforms by name, so changing a value never recompiles. A body is solid (d < 0) or, with `shellMm`, a sheet around d = 0; it is kept inside `boundsMm`.
- **Composition** (`world/compose.ts`, `world/glsl-rename.ts`): each body's module gets its top-level functions, consts, structs, macros and uniforms prefixed `ob<i>_`, so the scene library can appear twice and two studies can both call their entry `field`. The trace shader sphere-traces the minimum over bodies, skipping a body whose world box is farther than the best distance so far; placement, form, material and Lipschitz bound are per-body uniform arrays, and the program key is the bodies' GLSL and uniform names only.
- **Overlay:** study bodies are drawn as the outline of their placed box (the raymarched viewport shows only the scene).
- **Coiled filament** (`filament.helix({ from, to, wireDiameterMm, coilDiameterMm, pitchMm, temperatureK, power })`): emission is area-uniform on the wire's tube, with the `(1 − κ r cos φ)` metric factor applied by rejection, and cosine-weighted about the wire's normal. The coil is intersected by marching the distance to its centreline (Newton from the three nearest turns, θ clamped so the ends are rounded) inside its bounding cylinder, from every photon's first segment on, so its turns shade each other. A hit counts within a tenth of the 1e-4 mm tolerance: the full tolerance inflated the wire enough to bias the caught share by +3σ. Light caught by the coil ends as "Back on the source" (absorbed; tungsten's reflectance, about 0.5 in the visible, is not modelled yet).
- **Validation:** V3 (screen with a hole: flux through the aperture, centre illuminance), V4 (integrating sphere with a port, flux leaving through the port, f / (1 − ρ(1 − f))) and V7 (the share of a coil's light its own turns catch, for a tight and a loose coil, against an independent CPU Monte Carlo over a capsule chain, `scripts/coil-reference.mjs`). The suite passes V1–V7: V3 −1.4σ / +1.7σ, V4 −1.9σ (relative error 1.6e-4; +0.2σ with another seed, +1.0σ at ρ = 0.95), V7 −0.2σ (tight coil, 44.88 % caught) and −0.4σ (loose, 20.73 %), the others unchanged to the digit. The suite takes about 42 s. With the default scene as a printed body, first-light runs at about 46 M photons/s.

Still open from 1b/1c: free-form curve filaments; study GLSL in sibling `.glsl` files; the Lipschitz audit. In the viewport, a study without a scene body still shows the scene.

### Milestone L4: The light-trap benchmark (done, 2026-12-14)

- **`scenes/light_trap`** (bundled example): a closed-bottom cylinder whose top closes along a 45° shoulder into a short open neck; the neck's diameter is the aperture. Sizes are mm uniforms (aperture, body Ø, height, neck length), so the Scene tab sweeps the aperture while the light updates without a recompile; `preprocess()` sets scale and slicing bounds from them. It slices in vase mode (one-bead wall, solid bottom layers, open neck). Its field is the profile polygon mirrored across the axis: with the axis as an edge, the printed reading put a phantom wall along the axis (the first runs caught every filament photon there).
- **`studies/light-trap`**: a straight filament, a coil (wire 0.03, Ø 0.25, pitch 0.06 mm) or an LED die on the trap's axis, a receiver above the neck and the far field; black or white inside. It first followed the open scene and asked for Light Trap by name; it now pins the scene (below).
- **`results()`** in `defineStudy`: figures a study reports at every fold, with an optional σ, shown in the panel's Results table and written into the CSV header. **`measure.radialProfile(readout, sensor, ringMm)`** (ring means with errors) and **`measure.edgeWidth(profile, { high, low })`** (where the spot falls from 90 % to 10 % of its centre; the penumbra width).
- **First numbers** (black trap, aperture 8 mm, source 40 mm above the floor, receiver 300 mm above the neck, 300 M photons): a vertical straight filament puts 0.0035 % ± 0.00007 % of its light on the receiver (a vertical Lambertian wire sends about 2α³/3π up a cone of half-angle α: 4e-5 here), the coil 0.0058 % while catching 40 % of its own light, an upward LED die 0.30 %; spot radius 20–21 mm (geometry: 21 mm), penumbra 7–11 mm.


### Pinned scenes (done, 2026-12-14)

- **Phase 0 item 1:** the configuration ladder (slicer defaults → printer/filament presets → manifest slicer block → `preprocess()` → overrides) is `resolveSceneConfiguration()` in `src/core/scene-configuration.ts`, a pure function. The controller calls it for the active scene with the session overrides; the geometry library calls it for any scene with only the uniforms a study sets.
- **`GeometryLibrary`** (`optics/geometry/contract.ts`): `resolve({ sceneId, form, uniforms })` returns a module and `subscribe()` reports changes. `SceneGeometryLibrary` (`core/scene-geometry.ts`) implements it over the scene registry. Unknown scenes, broken manifests, unknown uniforms and `preprocess()` errors come back as readable study errors. The controller notifies it when the scene registry version or a preset changes, including edits to scenes that are not open.
- **`pinnedScene({ scene, id, form, uniforms, beadMm, material, transform, lipschitz })`** in `implicit/study`, plus `scenes.info(id, { uniforms })` in the build context (title, bounds, centre, size in mm), so a study can place things relative to a pinned scene. Pinned bodies are outlined in the viewport like study GLSL; the panel header lists what a world traces ("following Sphere · pinned Light Trap"). Uniform changes keep the program, so sweeping a pinned scene's uniforms from study params does not recompile.
- **`studies/light-trap`** now pins `light_trap`, with the trap's dimensions as study params: it runs whatever scene is open, and its numbers come from the committed files alone. Unchanged numbers (coil 0.0058 %, 40 % caught by itself); a 30 mm aperture gives 0.168 %.

Still open: in the viewport, a study without a followed scene still shades the open scene.

### Several emitters (done, 2026-12-15)

- **`emitters: EmitterSpec[]`** replaces `emitter` in `build()`'s world: one to sixteen sources (`MAX_EMITTERS`, `OPT_MAX_EMITTERS` in the trace shader). Each photon picks its emitter by one draw against the cumulative share of the in-band flux (skipped with a single emitter, so one-source runs trace the same photons as before), then its wavelength from that emitter's row of the spectrum texture (one CDF row per emitter). Every photon carries the same weight, `Φ_total / N`, so the readout is unchanged.
- **Occlusion:** a photon can hit any emitter (the nearest analytic hit over all of them); on its first segment it skips only the emitter it left, and only when that one is convex (a coil can still catch its own light).
- **`led.grid({ center, normal, count: [nu, nv], pitchMm, diameterMm, cct, power })`** returns the dies of a grid, spread into `emitters`; `power` is the grid's, shared equally. `EmissionSummary` adds per-emitter in-band watts and lumens (`emitterInBandW`, `emitterLm`) and mixes the chromaticity through XYZ weighted by lumens. The CSV header writes one `# emitter =` line per source, and the overlay draws every source's axis and glow.
- **V8** (below): a grey-body sphere and an upward 2 × 2 LED grid; each far-field hemisphere against the lumens of the sources that light it. Suite: V8 +1.6σ / −0.8σ, V1–V7 unchanged.

### Bent filaments (done, 2026-12-15)

- **`filament.arc({ from, through, to, wireDiameterMm, temperatureK, power })`**: a wire along the circular arc through three points (emitter kind `arc`: centre, start and sweep directions, centreline radius, sweep in degrees). The shader marches the exact distance to the arc (the circle's where the point's angle lies on the arc, else the nearer end) inside its bounding sphere, with the coil's tolerances, and emits area-uniformly over the torus segment by rejection on its area element `r (R + r cos φ)`. Like a coil, it can catch its own light, so its first segment is not exempt from the emitter hit.
- **V9** (below): the share of a hairpin's (300°, 3.01 %) and a half ring's (180°, 1.02 %) light the wire itself catches, against `scripts/arc-reference.mjs` (a capsule chain, as V7's reference): +1.8σ and −2.0σ at 100 M photons. The suite passes V1–V9, V1–V7 unchanged to the digit.
- **first-light** offers a bent filament (bowed by a `Bend` param) and an LED grid among its sources.

### Result records (done, 2026-12-15)

- **Download JSON** writes the run as a record (`optics/study/record.ts`): study id, each source file's fnv1a hash, the resolved params, the photon count, and every figure the run reports, each with its σ when it has one: `results()`, the measured side of `checks()`, the flux on each sensor, the share of each event kind (binomial σ) and the emitted lumens.
- **`studies/<id>/result.json`**: committed next to `study.ts` (the study file patterns admit exactly that name; it is not hashed as a source), it is compared with the live run in the panel's *Committed result* section: each figure's deviation in combined σ (matches within 3σ), or its relative difference when it has no σ (within 1 %); the files changed since and the params that differ, with *Use its params*. The verdict waits for the record's photon count. `studies/light-trap/result.json` is the first: rerun on the same machine, every figure matches to about 1e-9 (the RNG is keyed on seed, batch and photon; only the float32 sums between folds, whose timing varies, differ).
- **Download PNG**: the receiver map as shown (scale, ramp), each bin scaled to whole pixels at least 1024 wide; the file name carries the scale and the peak lux.
- Not in the record yet (section 4.12): the traced geometry modules in full, the git commit.
- **Line profile:** drag across the receiver map for the illuminance along that line, two samples per bin crossed, with a ±σ band and a readout under the pointer (`sensors/profile.ts`, `LineProfilePlot.svelte`); a click clears it. Studies get the same function as `measure.lineProfile(readout, sensor, fromMm, toMm)`. Phase 1 has nothing left open beyond the items listed under L2/L3.

### Portal importance sampling (done, 2026-12-15)

- **`trace.portal = portal({ center, radiusMm, share })`** (`PortalSpec` in `TraceSettings`): each photon leaves aimed at the sphere with probability `share` (uniform in the cone it subtends from the emission point; `1 − cos θmax` computed without cancellation, the cone test by the sine of the angle), else by the emitter's cosine law, and carries `w = p_cos / ((1 − share) p_cos + share p_cone)`: at most `1 / (1 − share)`, 0 for a cone direction behind the surface. The emitters now return a point and its normal, and `optEmitDirection` picks the direction; without a portal it draws exactly what it drew before, so earlier results are unchanged.
- **Weighted tallies:** the trace pass writes the weight to a second target; the splat scales the atlas channels by w (ΣwX, ΣwY, ΣwZ, Σw, Σ(wY)²) and the counters keep the unweighted count beside ΣwY, Σ(wY)² and Σw. The count still closes the bookkeeping exactly; event shares are Σw / N.
- **V10:** V3's screen with a 5 mm hole 100 mm below the source, half the photons aimed at it: hole flux −1.9σ, centre illuminance +1.4σ, weighted total against emitted flux +0.1σ; about 72× less variance on the hole flux than analog sampling. **light-trap** gains *Aim at the neck*: the default coil's aperture efficiency becomes 0.00594 % ± 0.0000053 % (analog 0.00585 % ± 0.00009 %, 1.0σ apart), σ 17× smaller at the same photon count.
- Not done: the overlay does not draw the portal; one portal per world.

### Photometry files (done, 2026-12-15)

- With the far field selected, **IES** and **LDT** download it as IES LM-63-2002 (absolute photometry: lumens per lamp −1, cd) and EULUMDAT (no symmetry, cd per 1000 lm of the sources), from `sensors/photometry-files.ts`. Both list intensities at angles: γ 0–180° and C 0–360° at the bin steps, each the mean of the four bins around the point, the poles the mean over C. Source lumens, input watts (electrical sources) and CCT fill the lamp fields; EULUMDAT's downward flux share and light output ratio come from the far field's rows, its direct ratios are left at 0. C0 is +X and C90 +Z (Y up), as the panel's polar plot.
- Checked on V6 (Lambertian disc, 1000 lm, 200 M photons): the IES integrates back to 1000.4 lm, I(0) = 318.2 cd against 1000/π = 318.3, I(60°) / I(0) = 0.500.

### Glossy material (done, 2026-12-15)

- **`glossy({ reflectance, spreadDeg })`**: a Phong lobe cos^e α about the mirror direction, e = ln ½ / ln cos(spread), so the lobe's intensity halves `spreadDeg` from the mirror direction. Survival stays analog (probability ρ); a direction the lobe sends under the surface is absorbed, so grazing light reflects a little less than ρ (an energy-losing lobe, the usual price of sampling Phong about the mirror direction). Material code 3, `uOptGlossExponent` per body; first-light offers it with a spread param.
- **V11** (section 6): a Lambertian disc 10 mm over a 1 m glossy floor, spread 20°, ρ 0.9: reflected flux +0.4σ at 100 M photons (σ ≈ 1e-4 of the flux, against a lobe loss of 3.4 % of it).

### Spectral tungsten (done, 2026-12-15)

- **`tungsten(temperatureK)`** (1000–3600 K), the spectrum every `filament.*` builder now uses: Planck's radiance times tungsten's spectral emissivity, Larrabee's (1959) fit ε(λ, T) = 0.4655 + 0.01558 λ + 2.675e-5 T − 7.305e-5 λT (λ in µm; fitted over 0.4–0.926 µm and 1600–2800 K, extrapolated mildly to the band's ends). The in-band share of the radiated power is taken against the total emissivity (Forsythe & Worthing's table, 0.114 at 1000 K to 0.344 at 3600 K, interpolated), since the electrical power model's radiated fraction counts every wavelength. The fit is a normal emissivity and the table's a total one; the mismatch is a few percent at most.
- What it changes, against a grey body at the same temperature: 2800 K tungsten has a colour temperature of 2911 K (the literature gives about 2900 K) and gives 20.1 lm per radiated W against 14.9; at 2700 K, 16.9 against 12.4. A 25 W filament at 2700 K (90 % radiated) now emits 381 lm instead of 278, and the light-trap `result.json` was regenerated for it. Tungsten's reflectance (caught light still ends as "Back on the source") is left for when a study needs it.
- V5 gains a Tungsten option: −1.2σ / −0.9σ at 200 M photons.

### Variants and sweeps (done, 2026-12-15)

- **Declared in the study:** `variants: { name: { param: value, … }, … }` (2 to 32 named param sets) and `sweeps: { name: { param, values, label?, with? } }` (one param through 2 to 32 values; `with` sets params every run shares, a lower photon budget say). Keys are type-checked against the study's params (`NoInfer`), and checked again when the study loads; values are clamped like the panel's. `defineStudy` normalizes them into `comparisons`.
- **Run in batch:** **Compare** in the panel runs the chosen comparison's runs in turn, each to its photon budget, on top of the session's params (overrides included, listed under the table). The validation suite and comparisons share one batch runner in the session (jobs of study id + overrides; study and param controls are locked while it runs; it returns to the open study at the end).
- **Side by side:** pick a figure (any of the run figures a result record holds), and the table lists it per run with its difference from the first run, in combined σ when both carry one. A sweep plots the figure against the swept value with its ±σ band (`SeriesPlot.svelte`, which also draws the line profile). The difference map shows B − A for any two runs on a plane sensor, in lux or in combined σ (clamped at ±5σ), on a diverging ramp, with the share of lit bins that differ by more than 3σ (`sensors/difference.ts`). **Download comparison JSON** saves the base overrides and each run's params, photons and figures.
- Examples: light-trap compares its three sources and sweeps the aperture 4–24 mm (aimed at the neck, 100 M photons each; about 35 s for the six runs); first-light compares the body's four materials and sweeps the filament temperature.

### Wavefront tracer (done, 2026-12-16)

- **Slices:** `slice({ id, center, normal, sizeMm, bins, measure })` is a transparent plane sensor (`PlaneSensorSpec.mode`; `plane()` is mode `absorb`). Photons cross it and go on, so one photon can register on several slices, on several crossings of each, and then on an absorbing plane or the far field.
  - `fluence` (the default) records each crossing weighted by `1/|cos θ|`: the fluence rate, the light through a point from all directions per unit of cross-section, which is what a cross-section through a fixture should show. Below `|cos θ| = 0.1` a crossing counts 20 times its weight. That is the mean of `1/|cos θ|` over that band for evenly arriving light, the usual surface-crossing estimator, and it keeps grazing crossings from blowing up the variance.
  - `irradiance` records only crossings from the front: what a plane there would receive, without its shadow.
  - A world holds up to six planes, at most four of them slices (fewer on GPUs with fewer than 8 draw buffers; the session says so).
- **Persistent slots:** the 128 × 128 trace target is a set of photon slots, and a trace pass resumes or launches every slot's photon.
  - A pass traces whole segments while their crossings plus a terminal event fit in the world's event outputs (slices + 1, at most 5). A segment that doesn't fit is retraced in the next pass; tracing draws no random numbers.
  - Each slot launches `ceil(budget / 16384)` photons. Launch i of slot s draws its random numbers as batch i, photon s of the single-pass tracer, so a world without slices traces exactly as before, one batch per pass. V1–V11 and the light-trap record reproduce to the last digit.
  - Running a fixed `maxBounces + 1` passes per batch instead cost 75 % of the throughput on a cheap world. Slots never waste a pass: the first-light study with a section through an absorbing scene runs at 35 M photons/s against 40 without it.
- **Counting:** N is the slots' launches, read back with the tallies at each fold, together with the photons still in flight. The run is done when every slot has launched its share and its last photon has ended. While photons are in flight, the tallies miss their later events (at most 16 384 photons' worth). The panel says so, and the final readout has none in flight. Crossings are counted apart from the terminal events, which still close the bookkeeping.
- **Panel:** a slice's map is titled by what it holds. The colour scale tops out at the 99th percentile of the lit bins, since a slice through a source holds a near-singular bin there. Slices are drawn cyan in the viewport.
- **Examples:** V12 checks all three measures and the far field behind them. first-light has a **Section** param: a fluence slice through the source, vertical or horizontal.
- **Variance:** a bin's error sums squares per crossing, not per photon. It slightly underestimates the error where one photon crosses the same bin twice (a mirror right under a slice).

### Camera view (done, 2026-12-16)

- **The sensor:** `camera({ position, target, up?, fovDeg?, resolution? })` is a pinhole camera; a world holds one. It is light tracing to camera: in the trace pass, each emission point and each diffuse or glossy hit is connected to the pinhole by a shadow ray past emitters and bodies, and adds its intensity towards the camera to the pixel it projects into, divided by d² times the pixel's solid angle (`A cos³θ` on the image plane).
  - **Intensities:** an emission point gives `cos θ / π` (weight 1, since a portal only biases the direction). A hit gives ρ times the density of the outgoing direction: `cos θ / π` for a diffuse body, `(e + 1)/2π cos^e α` for a glossy one. The hit is connected before the photon's fate is drawn, and the connection draws no random numbers.
  - **What each pixel holds:** the mean luminance over its solid angle, cd/m², with CIE XYZ for colour.
  - **Limits:** a pinhole cannot be reached through a perfect mirror, so light tracing leaves mirrors dark; the camera pass (*Camera pass* below) shows the emitters in them. Sensors are instruments and do not show.
- **Event budget:** a camera takes two event outputs, its emission event and one per segment, so with a camera a world holds at most two slices (`eventOutputsNeeded`).
- **Viewport camera:** a study without a camera gets one from the viewport when its picture is opened; see *The picture in the viewport* below, which replaced the panel's thumbnail.
- **Panel:** the picture is sRGB from XYZ, with no white balance, exposed so the 99th-percentile luminance is white at 0 EV, plus an EV slider. It shows a pixel's luminance on hover, exports as PNG, and its pixels export as CSV (luminance, XYZ, error). The viewport overlay draws the camera's frustum.
- **Validation:** V13 checks a Lambertian sphere seen directly (`Φ / 4π²R²`) and a lit Lambertian floor at two points (`ρE/π`, averaged over each pixel's footprint), at the speed of a world without a camera. V1–V12 trace exactly as before.

### Per-region materials (done, 2026-12-16)

- **The material:** `regions({ glsl, entry?, uniforms?, materials })` gives one body several surface materials. The study's GLSL defines `int region(vec3 p)`, p in the body's local mm (placed, before any scene scale), and each surface point takes `materials[region]`, clamped to the list. It reads float uniforms by name, like a `glslBody`, so moving a boundary never recompiles.
- **Why in the study, not the contract:** the plan had an optional `material` function on the geometry contract. Materials are optics, and the same scene is printed in different filaments and lit in different studies, so the region function lives with the study and works on every body source alike: a followed scene, a pinned one or study GLSL. A scene can still grow named parts the region function reads later, if a design needs them.
- **Tracer:** a world holds up to 16 surface materials over all bodies (`MAX_MATERIALS`). Each body has a base and a count in the material arrays; the composer splices the region functions (prefixed per body) into `optBodyRegion(body, local)`, evaluated only at hits on a body with more than one material.
- **Validation:** V14 is V13 with the floor split at x = 0 into a light and a dark half, each checked through the camera.

### Emissive bodies (done, 2026-12-16)

- **The emitter:** `emissiveBody({ body, spectrum, power })` makes a body's whole surface a Lambertian source of even luminance, `Φ / (π A)`: both faces of a sheet or printed wall, the outside of a solid. The body keeps its material for the light that comes back to it. It is one of the world's emitters, chosen ∝ its flux like any other; a world holds up to four. **First light** has it as the source **The scene glows**.
- **Sampling, not a point set:** the plan had a precomputed area-weighted point set. A fixed set would freeze its own noise into every camera picture, so launches instead draw fresh points from the shell `|f| / |∇f| < ε` around the surface, uniformly by volume, and move them onto it along the gradient. For a distance field the shell is 2ε thick everywhere and the curvature's first order cancels between its two sides, so the points are area-uniform; only within ε of a sharp edge does the density dip (about 0.1 % of a box's flux, with ε at 0.2 cells).
- **Cells:** rejection over the body's whole box would be slow for a thin surface in a big box, so a **cell pass** (the trace program, switched by `uOptCellPass`) evaluates the field at the centre of each cell of a grid of up to 64³ cubic cells over the body's box, and keeps the cells the shell can reach: `|f| / L ≤` half the cell diagonal + ε. A launch picks one of those cells uniformly and a point in it, so the shell is still drawn from uniformly. It runs once per world and program, and reads back once. A launch tries up to 256 points; one that finds none is counted as lost (V15: 3 in a million).
- **Cost:** a launch evaluates the field a few times over, so a costly scene emits slower than a filament: V15's analytic bodies trace at 18 M photons/s; a noise-displaced printed scene at about 4.
- **Validation:** V15 looks at a glowing torus and a glowing box with the camera and checks `Φ / (π A)` on the top and the front of each; at 400 M photons all four stay within about 1σ.

### Dielectrics (done, 2026-12-16)

- **The material:** `dielectric({ ior, abbe?, interior? })` is a clear interface into the body: `ior` at the d line (587.6 nm), and Cauchy's `n(λ) = A + B/λ²` through it with `n_F − n_C = (n_d − 1)/abbe` (no dispersion without an Abbe number). A photon carries four wavelengths and keeps one of them at its first dispersive refraction. At the surface the photon reflects with Fresnel's unpolarized reflectance (always beyond the critical angle) or refracts, analog like every other choice.
- **Inside:** the photon remembers the body it is in (`optMedium`, carried between passes in the slot state). Inside, it marches on −f to the same body's surface and sees no other body: keep bodies out of a dielectric one. It still meets sensors and emitters, so a source can sit in resin: a launch checks whether it starts inside a dielectric body. Where a body has `regions()`, its other materials work from inside too (black paint absorbs, white paint scatters back in), and its first dielectric material says what fills it.
- **Media:** `interior: medium({ scatteringPerMm, absorptionPerMm, anisotropy })` fills the body: a free flight is drawn per segment (`−ln u / σt`), and a collision before the segment ends absorbs (`Absorbed in a medium`, a new bookkeeping line) or scatters by Henyey-Greenstein. The draw comes after the pass has decided the segment fits, so a retraced segment is not biased by its own collision. Grey for now.
- **Camera:** a pinhole is not reached through a refraction, so light tracing leaves dielectric bodies dark, like mirrors; the camera pass (*Camera pass* below) shows the emitters through them.
- **Validation:** V16 puts a Lambertian disc over a slab of tinted, dispersive glass and checks the reflected and transmitted light against Fresnel summed over the internal bounces, both to about 10⁻⁴ of the flux. V17 puts a source inside a glass block painted black but for its top and checks the escape cone, `½ ∫ (1 − R) sin θ dθ` up to the critical angle, which moves by tens of σ if the index ignores the photon's wavelength. Both average over the spectrum with `analytic.luminousAverage`.

### Haze (done, 2026-12-16)

- **The air:** a world's `air: medium({ scatteringPerMm, absorptionPerMm, anisotropy })` fills everything outside the bodies (a dielectric body's own interior still decides what is inside it). Photons fly free through it the same way as inside a body: a collision before the segment ends absorbs or scatters by Henyey-Greenstein. Room haze is about 10⁻⁵–10⁻⁴ per mm, stage haze ten times that. **First light** has it as **Haze** (per metre, g = 0.6), next to its **Glass** material (index, Abbe number, frost inside).
- **Camera:** every connection to the camera through hazy air is attenuated by `e^(−σt d)`, and a scattering in the air is itself connected: its intensity towards the camera is the albedo times the phase function at the turning angle, so beams show. Haze inside a body does not show (the body's surface stands between it and the pinhole, like glass).
- **Variance near the camera:** a scattering at distance d adds `1 / d²` to its pixel, so lit haze right around the camera gave that pixel unbounded variance: rare, very bright specks that never average out. The camera pass now takes the first scattering (*Haze in the camera pass* below); later scatterings keep the weakness, much fainter.
- **Validation:** V18 hangs a small source in haze inside a black sphere, no bounce allowed, so the light is exactly single-scattered: a plane below checks the transmitted `Φ d e^(−σt ρ) / 4π ρ³`, and the camera checks the luminance of the lit haze in two directions against a quadrature along each pixel's rays. Until the camera pass took the haze, a small black disc shaded the camera's surroundings.

### Measured filaments (tooling done 2026-12-25, no filament measured yet)

- **The file:** `optical-materials/<id>.json` (bundled, and laid over by the workspace's) holds the lux readings and the rig's distances, never the result. `src/optics/study/printed-material.ts` fits the filament's Kubelka-Munk scattering S and absorption K per mm of bead width, and the share leaving diffusely, whenever a study is evaluated. S and K then give R and T at any bead width: `materials.get('white-pla').wall(0.6)` is a `thinSheet()`. `printedSheet({ scatteringPerMm, absorptionPerMm, diffusion, beadMm })` is the same wall from guessed values.
- **Why a stack:** one panel's transmittance cannot tell reflection from absorption. n panels act as one layer n beads thick, and absorption shows more with each. With 2 % error per reading, four panels give a white wall's reflectance to ±0.008 and its absorption to ±0.003 (0.013 and 0.009 from two), a natural one's to ±0.015 and ±0.010. The reading with a panel 100 mm away, behind a card's window, separates the light going straight through from the diffuse rest.
- **Opaque filaments:** nothing read through a black wall shows its reflectance, so its file has to state one (`reflectance`); it is refused without.
- **The study `filament-swatch`:** the fitted figures with their errors, and the rig traced with the fitted wall for each reading, next to the meter's. Its header says what to print, set up and read. The bundled `example-white.json` is invented, from S = 4 and K = 0.02 per mm: the fit returns 4.03 ± 0.11 and 0.019 ± 0.008, and the traced readings match within 1 lx of 1000.
- **Records:** a study's `result.json` names the material files it used, with their hashes.
- **Assumed:** the meter reflects nothing back to the panel, the plastic is grey, and beads act as an even layer. A swatch printed at a second line width would test the last.
- **Validation:** V29 stacks panels under a distant lamp and checks the light through them against one thicker layer.

### Thin printed walls (done, 2026-12-16)

- **The material:** `thinSheet({ reflectance, transmittance, diffusion })` makes a wall one event on either face: the photon reflects diffusely (R), crosses (T), or is absorbed. A crossing photon leaves the far face, found by a short march straight through the wall along the normal, in its own direction, or diffusely for the `diffusion` share (0 clear, 1 opal). Angle-independent, as the calibration protocol measures it at normal incidence; the measured values will fill it. Only on walls: a scene read as `printed`, or a `shapeBody` or `glslBody` with `shellMm`. A hit on a wall's cut edge, where no far face lies within a few wall thicknesses, is counted as lost (V19: 8 in a million).
- **Camera:** the face on the camera's side shows, the near one by its diffuse reflection (`R cos θ / π`), the far one by its diffuse transmission (`T d cos θ / π` from the exit point), so a shade lit from inside glows in the picture. Light passing straight through stays dark, like glass.
- **First light:** the material **Translucent wall** (reflectance, transmittance and diffusion of the wall). A Twisted Vase lit from inside traces at 5 M photons/s with the camera, its ribs showing in the glow.
- **Not yet:** the beads spread the light they let through more vertically than around; an anisotropic lobe can follow once a printed swatch is measured.
- **Validation:** V19 hangs a source over a wide thin sheet: the far field above (`Φ/2 + R Φ_hit`) and below (`Φ/2 − Φ_hit + T Φ_hit`) to 1e-4 of the flux, a slice under it (the straight part as from a source H + D above, plus the glowing underside by quadrature) and the underside's luminance `T d E / π` through a camera.

### Shape bodies (done, 2026-12-16)

- **The builder:** `shapeBody({ id, shape, boundsMm, helpers?, shellMm?, material, transform, lipschitz? })`, `shape` written with `implicit/shape` (a study imports it alongside `implicit/study`), in mm. `boundsMm` and `shellMm` read as for a `glslBody`: material kept inside the box, or the sheet around the surface. `helpers` is GLSL for `glsl.field` steps. `uniform()` is refused: a study passes its params into the shape as numbers.
- **Compiled on the core side:** the IR crosses the geometry contract (`GeometryLibrary.compileShape`), and `scene-geometry.ts` compiles it as a scene's (`compileShapeProgram`, every number a slot, the SDF libraries in front), so optics still sees only GLSL and imports no compiler. A param change rebuilds the world, recompiles the IR and uploads new slots: the GLSL is the same, so the trace program is not rebuilt.
- **Its bound:** `evaluateShapeBound` over the box around `boundsMm` (x and z within the box's largest |x| or |z|, as the slicing box is read), per height band too, gives the body's step scale. A declared `lipschitz` raises it; a shape with no bound (a `glsl.field` step) must declare one, and a bound above 64 is an error. The panel's geometry line shows each shape body's bound.
- **Migrated:** every validation body that is a primitive or CSG of them (V3, V4, V10–V17, V18's shade, V20's mirror and resin) is now a shape body, and the suite gives the same numbers: the fields are exact either way. V18's inside-out shell and the V19 and V20 sheets stay GLSL, so `glslBody` keeps its coverage.
- **Example:** *Pendant shade*, a ribbed and twisted translucent shade (bound 2.11 at its defaults) with a mirror disc over an LED die.

### Camera pass (stage 1 done, 2026-12-16)

- **What it adds:** emitters seen in mirrors, through dielectrics and through the clear part of thin sheets, which light tracing cannot connect a pinhole through. Rough surfaces seen that way (a floor through a glass slab, a wall in a mirror) and haze along the camera's rays came next (stages 2 and 3, below).
- **The pass:** the trace program again, switched by `uOptCameraPass`, drawing one sample per camera pixel into its own camera-sized target. A ray leaves the pinhole through a random point of its pixel, at a wavelength drawn as photons draw theirs, and follows mirrors (times ρ), dielectric surfaces (reflected or refracted by Fresnel's odds, radiance times (n₁/n₂)² across a refraction), the clear part of thin sheets (times T (1 − d)), and the media it crosses (times e^(−σt d), so what they scatter towards it is missing). An emitter it reaches after at least one of them adds its radiance: its share of the flux times its spectral density over the density the wavelength was drawn from, over π A, A its emitting area (a tube's side, a disc's front, a wire's surface; a body surface is not seen yet, its area being unknown on the GPU). A ray that meets a rough surface, or an emitter straight away, adds nothing: those paths are light tracing's, so none is counted twice.
- **Normalization:** the pass's sums are folded with the atlas and divided by their own sample count; the readout adds them to the photons' picture, and their errors in quadrature.
- **Schedule:** one camera pass per four trace passes, counted up to the photon quota, so a run's sample count is fixed by its budget (V20: 3051 samples per pixel at 200 M photons), not by frame timing.
- **Still dark in it:** glossy surfaces (diffuse ones come from the irradiance grid, stage 2 below), and media seen through glass, which only attenuate (stage 3).
- **Validation:** V20 looks down on three sphere sources seen only through something light tracing cannot connect through: one in a mirror (`ρ L`), one sealed in dispersive resin painted black but for its top (`(1 − R₀) L / n²`, averaged over the spectrum), one under a clear thin sheet (`T L`). All three within 0.4σ at about 0.7 %.

### Irradiance grid (camera pass stage 2, done 2026-12-16)

- **What it adds:** diffuse surfaces seen in mirrors, through dielectrics and through the clear part of thin sheets: a floor in a mirror, a table under a glass shade.
- **The grid** (one per body since *One irradiance grid per body* below): cubic cells over the bodies' box, six normal bins each (the dominant axis of the surface normal and its sign), so the two faces of a thin wall never share a tally. A budget of 2²¹ patches, kept as an RGBA32F atlas 2048 wide (32 MB), plus 64 counters of ended photons; the cell size grows until the box fits the budget. It exists only for a world with a camera, a specular surface (mirror, dielectric, or a sheet with T (1 − d) > 0) and a diffuse one (Lambert, or a sheet with R > 0 or T d > 0), and then takes one of the trace's event outputs, so such a world holds at most `MAX_SLICES − 3` slices.
- **Deposits:** a photon hitting a Lambert surface or a thin sheet's face pushes a grid event (its flux X, Y, Z and the square of its Y) that the splat pass adds to its patch. Each photon's terminal event adds one to a counter, so the photon count the grid is normalized by is known on the GPU in flight. The point is moved 0.1 cell into the surface before its cell is chosen, for deposits and reads alike, so a flat face lying on a cell boundary does not split between cells.
- **Reads:** a camera ray reaching such a surface after at least one specular vertex adds its throughput times ρ Φ / (π N A), N the ended photons and A the area of the plane through the moved point, with its normal, clipped to the cell (a polygon from the cube's twelve edges): exact on flat surfaces, biased only where a surface curves, ends or doubles back inside a cell. A thin sheet reads R Φ_near / (π N A) plus T d Φ_far / (π N A) at its far face's exit point. Glossy surfaces stay dark (the grid holds irradiance, not a lobe). *Four wavelengths a photon* below changed what is deposited, for coloured surfaces, and gave a sheet one patch to read.
- **Errors:** the grid's error is shared by every sample that reads a patch, so it does not average out over samples. Each sample carries the variance of the patch it read (Σ(wY)² scaled as the read); the readout adds its root mean as a shared σ per pixel, and a block of pixels adds the shared parts linearly. That is conservative: over 10 seeds at 50 M photons, V21's two figures scatter by 10.2 and 4.05 cd/m² against reported σ of 25 and 14 (2.4 to 3.5 times too wide), with the means within 0.3 % of the expectation. Pixels in different cells have independent grid errors, and the early, sparse grid inflates the per-sample variance.
- **Limits:** the tallies are float32, so a patch stops resolving single photons past about 10⁶ deposits (a run of billions on a small floor).
- **Validation:** V21 lights a Lambert floor with an LED die and looks at it in a tilted mirror and, through the mirror, through a clear sheet: `ρm ρ E(0) / π` and `T ρm ρ E(30) / π`, E the exact off-axis irradiance of a Lambertian disc. At 200 M photons −0.0σ and +0.6σ, about 2 %; V1–V20 trace the same photons as before.

### Haze in the camera pass (stage 3, done 2026-12-16)

- **What it adds:** the light scattered in hazy air straight from an emitter, along every stretch of air a camera ray crosses, seen directly or through mirrors and glass. The light tracer no longer connects a photon's scattering on its first segment to the camera, so nothing counts twice; later scatterings (after another scattering, a surface or a refraction) stay the photons'.
- **Next-event estimation:** per stretch, one emitter drawn by its share of the light at the sample's wavelength (no weight then), one point on it area-uniform (as photons leave, emissive bodies included), and one distance along the stretch by equiangular sampling about that point. Its density `D / ((θb − θa) r²)` cancels the point's `1 / r²`, so a sample weighs `σs p(θ) cos θe / π · e^(−σt (t + r)) · (θb − θa) / D`, bounded but for rays grazing the point itself. The shadow ray stops at bodies, other emitters and absorbing planes, as the photons would.
- **Effect:** V18 runs without its disc; haze lit right around the camera averages out like the rest of the picture. At 300 M photons its two haze figures land within 0.5σ at about 0.65 %, the camera pass alone giving them.
- **Still dark:** haze inside a body (its surface stands between it and the pinhole), and multiple scattering seen through mirrors and glass.

### Surface restarts (fixed, 2026-12-16)

A photon leaving a surface (a bounce, a refraction, a camera connection, an emissive body's launch) restarted 4 × 0.002 mm off it. A hit may lie up to 0.002 L mm off the surface, so on a field with L above about 3 the restart could find the same surface at once: a second bounce in one place, or a refraction whose inside march ended where it began and sent the photon on as if it had left. `optSurfaceOffset` restarts at 0.002 (3L + 1) mm, never past the middle of a sheet; unchanged at L = 1, so V1–V18 trace the same photons. Glass on Cell Vase (L about 4.8) in First light: the bounce-limit share fell from 1.2 % to 0.3 %, the light back on the filament from 2.0 % to 0.8 %, and the run went from 0.97 to 1.9 M photons/s. Superseded by *Hits in distance* below: hits now lie within 0.002 mm whatever L, and restarts are back at 4 × 0.002 mm.

### Local bounds (done, 2026-12-19)

- **Why not a distance grid:** the plan was a coarse distance grid baked per value change, so marches far from surfaces would stop evaluating the field. A profile on First light pointed elsewhere. Cell Vase traces at 28 M photons/s absorbing, 1.3 M/s in solid glass and 2.2 M/s in a translucent wall (pendant shade 3.0, Twisted Vase absorbing 45). Declaring L = 1 (wrong, as an experiment) lifts glass to 4.8 and translucent to 7.6. The time goes into creeping up on surfaces at 1/L of the field per step, with Cell Vase's measured bound of about 4.8, not into far-field steps a grid would skip.
- **What it does:** a body whose bound is 3 or more gets a grid of cubic cells over its box, at most 64³. A bake pass in the trace program measures |∇f| per cell, by central differences over a jittered 4 × 4 × 4 lattice. The CPU takes each cell's maximum over the cell and its 26 neighbours, multiplies it by 1.25 and clamps it between 1 and the body's bound. It stores 1/L per cell in an R32F texture, all bodies end to end. The march steps the nearest body by its local bound, capped at one cell so the step stays within the measured neighbourhood, and by the second-nearest body's step.
- **Overshoot fallback:** if a step still lands inside (field below −ε), the march goes back to the step's start and finishes the segment with the global bounds. The same applies inside a dielectric or a sheet, where the depth is judged by the local bound so an overshoot is seen.
- **Bake cost:** about 70 ms per world (the first one about 1 s with the program's warm-up), redone when the bodies or the trace program change.
- **Compile gate:** the code is compiled in (`OPT_LOCAL_BOUNDS`, part of the program key) only when some body's bound reaches `LOCAL_BOUNDS_FROM` = 3. Its mere presence costs about 10 %: the pendant shade, with L about 2.1 and 71 % of its cells below 1.7, ran 2.7 M/s with it and 3.0 without, so it stays without.
- **Restarts kept the global bound:** a restart offset by the local bound made Cell Vase in a translucent wall restart onto the same wall: 6 % less light on the receiver, 25 % more absorbed in the wall, 20 times the bounce-limit share. A field whose gradient dips below 1 put its hits farther off than ε times the local bound. *Hits in distance* (below) made the offset independent of any bound.
- **Effect:** Cell Vase glass 1.3 → 2.6 M/s, translucent wall 2.2 → 4.1 M/s, the pendant unchanged. The march-limit share fell from 0.023 % to 0.0005 % (glass) and 0.0014 % (translucent). Paired runs at 100 M photons with the same seed agree with the old march within about 1σ on every figure (receiver 87.98 against 87.94 ± 0.036 lm in glass, 55.06 against 55.01 ± 0.029 lm translucent), the small differences being the photons the old march lost to the step limit.
- **Validation:** V22, V4's sphere with its field multiplied by a factor steepening its lower half under a declared bound of about 16: +1.9σ at 4.4 M/s, 1.6 M/s without local bounds (then on a 200 mm sphere, for the restart offset's sake; back at 50 mm since *Hits in distance*). V1–V21 have exact fields and compile without the code.

### Hits in distance (done, 2026-12-20)

- **The problem:** the march called a point a hit when its safe step (field over L) fell below ε = 0.002 mm, which says only that the surface may lie within ε L. On a field with a large bound every body was fattened by up to that: V22's exact sphere declared at L = 8, without local bounds, lost 0.27 % of its port flux (−11σ at 60 M photons). Restarts had to sit ε (3L + 1) off the surface not to hit it again at once, and in an integrating sphere that raises the port's share by about offset / R (V22 at R = 50 mm: +4.8σ).
- **What it does:** once the safe step is below ε, `optSurfaceStep` takes the secant of the field over the march's last two points: where along the ray the surface lies, to first order. A hit when that is within ε (a ray distance, so a bound on the distance to the surface); otherwise the march steps there, back once past the surface, at most 0.05 mm and never past another body's safe step. A ray heading away from the surface, or with no previous point, takes the safe step. No extra field evaluations: a first version took the gradient at each such point (four evaluations) and cost a third of the speed.
- **Restarts:** 4ε off the surface for every field, as for exact distances before.
- **Compile time:** the gradient's four field calls became one loop (`optBodyLocalGradient`, which normals, emissive surfaces and the local-bound bake now share). Each call of a body's field inlines every body's GLSL, and with four more per march the Cell Vase program did not finish compiling in three minutes.
- **Cost:** the smaller restart offset makes a path creep off a surface in small safe steps where the large one skipped them. Cell Vase glass 2.6 → 2.2 M/s, translucent wall 4.1 → 3.5, pendant shade 3.0 → 2.7. With the old offset (and its bias) they would be 2.5, 3.9 and 2.9.
- **Effect:** V22's L = 8 case now −1.1σ. Run without local bounds, its chords skimming the wall no longer end in a false hit, and 1.2 % of photons then run out of the 768 march steps (none at 3072). Local bounds, on from a bound of 3, keep that from happening in practice. Paired runs on Cell Vase agree with the old march within about 1σ (receiver 87.93 ± 0.036 lm in glass, 55.03 ± 0.029 lm translucent). The bounce-limit share in glass rose from 1.41 % to 1.44 %: the old offset cut short some bounces between near walls.
- **Validation:** V22 back at R = 50 mm, +0.7σ; V1–V21 within 2.1σ.

### A room and a photographic display (done, 2026-12-21)

- **`room()`:** floor, four walls and a ceiling as one body (id 'room'): a hollow box, exact distances (L = 1), floor centre at `floorMm`, inside `sizeMm`, walls `wallMm` thick outside it. Floor, walls and ceiling are three regions, by height, each its own material (absorber, Lambert, glossy or mirror; by default Lambert 0.2, 0.5 and 0.7, the usual interior reflectances). `open` leaves sides out: the inside then reaches past the wall there. It takes one of the eight bodies and three of the sixteen materials.
- **The camera's display:** white balance, a Bradford adaptation in XYZ that shows the emitted light (all sources mixed, the emission summary's chromaticity) as sRGB's D65 white, or none. Also a shoulder, linear up to 0.6 of the exposure's white and then Reinhard's extended curve on the excess, with the same slope at the knee and white 4 EV past the exposure's white. It is per channel on linear sRGB, so bright warm highlights pale towards white as on film. Both are session display settings next to the EV slider, on by default; the PNG's name records them. Readouts, hover readings and the CSV keep the measured luminance and XYZ.
- **The study:** Pendant shade's *Setting* param hangs the shade in a 4 × 3.5 m room, 2.7 m high (its centre 1.9 m above the floor), seen from a standing eye about 2 m away towards a corner, 480 × 320. A closed room has no far field, so that setting has a camera only.
- **Effect:** at 50 M photons (about 1.3 M/s on this Mac, against 2.7 for the shade alone) the picture shows the scalloped pool the ribbed opening casts on the floor, the walls lit by what the floor and shade return, and the shade itself, which stays white at any exposure that shows the room. The walls carry visible colour noise at that budget: each photon has one wavelength, so a dimly lit pixel's colour converges more slowly than its luminance. 0.014 % of photons run out of march steps.
- **Validation:** none of it touches the trace; V1–V22 trace the same photons.

### Four wavelengths a photon, and spectral materials (done, 2026-12-24)

- **Why:** a photon had one wavelength, so a dimly lit pixel's colour was the colour of the few photons it caught, and every material was grey. The two go together: once a photon carries several wavelengths, a coloured surface only has to weigh them.
- **The photon:** four wavelengths, at the shares u, u + ¼, u + ½ and u + ¾ of its emitter's spectrum (wrapping round), so each alone follows the spectrum. Each has a weight; their mean is the photon's weight as before (1, or the portal's). At a surface or in a medium that treats them differently, the fate is drawn from their weighted mean and each weight is scaled by its own chance over that mean, for the side it fell on, absorbed light included. That is multiple importance sampling over the wavelength that could have led the path (Wilkie et al. 2014, *Hero wavelength spectral sampling*), so weights stay between 0 and 4 and no estimate is biased. Grey materials leave all four at 1 and trace the paths they did.
- **Dispersion:** each wavelength refracts its own way, so a dispersive surface keeps one, drawn by weight, with all of it. A dielectric without an Abbe number keeps the four.
- **Media:** a coloured medium's free path is drawn at one of the wavelengths, picked by weight; each is then reweighted by its own chance of getting that far (and of colliding there) over the mix's.
- **State and events:** no larger. The four weights take the place of the wavelength and the weight in the slot's state (the segment, body and pass counts share one float), and the wavelengths are drawn again from the launch's own random numbers. An event is now four uints: its code and bin, its weight, and its XYZ per weight, since its colour depends on the path. The spectrum texture holds each bin's colour matching values and a guide to where the search for a share starts.
- **Materials:** `spectral([[nm, value], ...])` wherever a reflectance, transmittance or medium coefficient goes, and `srgb('#rrggbb')` for a reflectance: the smooth curve (a sigmoid of a quadratic, Jakob and Hanika 2019) that has that colour in daylight. They reach the shader as 1 nm tables in one texture; numbers stay uniforms.
- **The camera pass** draws and weighs four wavelengths the same way. The irradiance grid now holds what a surface sends back: flux times ρ(λ) / ρ̄, read with ρ̄ at the point, so grey levels stay sharp and a change of colour inside a cell blurs over it. A thin sheet's face has one patch for what it reflects and what comes through it. **Limit:** the grid holds colours, not spectra, so a tinted mirror or glass in front of it tints X, Y and Z each by its mean over the emitted light: exact in front of grey surfaces, approximate in front of coloured ones.
- **Effect:** the pendant in its room at 50 M photons, pixel noise on X, Y, Z from 10.5, 10.8, 26.7 % to 8.7, 8.7, 13.6 %: worth 1.5 times the photons for luminance and 3.8 times for Z. What is left is mostly where the photons land, not their colour. Where every photon counts the same (V5), the error falls 4.4 times. Speed is unchanged (Cell Vase 25.8 M/s absorbing, 1.9 M/s diffuse, before and after; the room 1.2 against 1.26).
- **The study:** Pendant shade's room has a *Finish*: grey, or an oak floor, sage walls and an off-white ceiling.
- **Two older errors it brought to light:** the event counters' float32 sums drifted by up to 10⁻⁴ (now spread over 1024 rows), and a path inside a body skipped the medium within the 8 µm restart offset, so V16's tinted slab let through 2 × 10⁻⁴ too much (now counted).
- **Validation:** V23 to V26 (section 6), one each for coloured walls, media, the camera pass and sheets. The whole suite V1 to V26 passes; its largest deviations (V6, V8, V10, V16, V24, up to 2.7σ) were run again with three other seeds each and passed, with no consistent sign.

### One irradiance grid per body (done, 2026-12-24)

- **Why:** one grid spread over all the bodies, so in the pendant's room its cells were 48 mm, against a shade 60 mm in radius. A curved surface that size, seen in a mirror or through its own clear share, came out in blotches and at the wrong level.
- **The grids:** each body with a diffuse surface has its own, over its own box: 64 cells along the longest side, plus a margin of a fifth of a cell for the tenth a point is moved into the surface. When the grids together would pass 2²² patches (64 MB), every body's cells grow by the same factor. A photon and a camera ray both know the body they hit, so it takes no setting, and two bodies that touch no longer share a cell. In the pendant's room the shade gets 2.1 mm cells and the room 63 mm (48 before; flat walls stay exact, but the light's detail on them, seen in a mirror or through the shade, is that much coarser).
- **Limit:** where a curved surface's normal passes from one bin to the next (45° between axes), a cell's light splits over two patches and both read low. The seam is as wide as a cell, so it now shows as faint dashes along the shade's ribs.
- **Effect:** the pendant's ribs show clearly through its wall, at the same speed to within a few percent (the room 1.21 M/s against 1.23).
- **Validation:** V27 (section 6), a 40 mm ball in a 4 m room seen in a mirror: 72 % and 78 % too dark with one grid, within 0.3 % on average over six seeds now. The whole suite, V1 to V27, passes.

### The picture in the viewport (done, 2026-12-24)

- **Why:** the camera's picture was a thumbnail deep in the panel, while the viewport showed wireframe boxes for every body it cannot draw. Its camera was numbers in a file, and following the viewport restarted the run at every move.
- **Where it shows:** the viewport switches between **Model** and **Picture**; a study with a camera opens on its picture. Exposure, lens, white balance, highlights and PNG sit in a bar over it; pointing reads a pixel, clicking keeps the reading.
- **Moving the camera:** drag to orbit, shift or right drag to pan, wheel to come closer, as in the viewport, about the point the study aims at (`distanceMm`). The world is not rebuilt and no other sensor loses anything: the tracer takes the camera apart from the world (`TraceFrame.camera`), and the accumulator empties only the camera's part (`takeCamera`), whose N then counts from the move. What the study's own viewpoint had gathered is set aside, serves its checks and figures meanwhile, and comes back with the camera. Each new viewpoint gets the study's photon budget on top.
- **The live picture:** the camera pass with grid reads allowed at the first surface and emitters shown directly, from the light already stored on the surfaces, so it needs no new photons. Reads are shifted at random by up to half a cell along the face, which blends the cells. Its run keeps every scattering body's light in the grids, glossy ones as if matt (`LightWorld.liveView`), if the event outputs allow; otherwise only the traced picture shows. A glowing body's radiance needs its area, which the cell pass now measures (a 20 mm sphere: 0.35 % low, its box cutting the shell).
- **Mixing:** the traced picture's weight is 1 / (1 + (e / 0.15)²), e its median relative error, one weight for the whole picture, so that noise does not bias it (per pixel once denoised). Display only: readings, figures and the CSV are the traced picture's.
- **Exposure:** metered on the live picture where there is one, held while the camera moves, then eased to the new reading.
- **Effect:** Evening room orbits at 60 frames/s on this Mac. Its live picture agrees with the traced one within 0.3 % at the median 20-pixel block (5th percentile 13 % low, at corners and edges), and at 10 M photons the mixed picture is cleaner than the traced one was at 30 M.
- **Limits:** a cell is 63 mm on the walls of a 4 m room, so shadows and caustics are soft until the traced picture takes over, and room corners get a dark line about a cell wide. Suite and comparison runs trace the study as written, with no live picture.
- **Save to study** (`src/core/study-camera-edit.ts`): writes the camera into the study's `camera({...})` call, replacing only the numbers that changed. With several calls it takes the one whose literals are the camera in use. A value the study computes is never overwritten: the save is refused, says which value it is, and offers the camera as code to paste, as it does for a study without a camera.
- **Draft and full:** full multiplies the study's resolution by the largest whole number that keeps it within 1440 pixels a side and 1.6 M in all (480 × 340 gives 1440 × 1020). The study's checks and results see the picture averaged back to their own resolution (`binCamera`), so they do not depend on it. While the camera moves, the live picture is drawn at the study's resolution.
- **Denoiser** (`tracer/denoiser.ts`): an edge-avoiding à-trous filter of six passes over the traced picture, on the GPU after each fold. A pixel is averaged with neighbours on the same surface that differ by no more than their noise explains. The noise comes from the tallies, less the part pixels share through the grid; the surface from a guide pass (the normal, and the offset of the tangent plane, through mirrors). Pixels with no neighbour like them, at edges, stay noisy and lean on the live picture instead, the mixing weight now being each pixel's own. Display only. Still life at 1.6 M photons: 6 % median difference from a 23 M photon run, itself 5 % noisy, against 19 % undenoised.
- **Readback:** folds used to make the page wait for the whole GPU queue, which let the queue grow until Evening room traced at 2 frames/s. They now go through pixel buffers and tracing pauses until the copy is in: 60 frames/s at the median, for 1.1 M photons/s instead of 1.6. At full resolution (0.45 M photons/s there) each fold still holds the page for about 0.2 s, every 1.5 s.
- **Limits of the denoiser:** what shows inside glass has the glass as its guide, so fine detail there blurs until its noise is down, and faint caustics come up late (Glass drop is 5 % dark at 1.5 M photons, 2 % at 5 M).

### Phase 1: The light-trap benchmark (the brief's first milestone)

**1a. Tracer spike.** A hard-coded world on a scratch page (under `.tmp/` or a dev-only route):

- a `glsl:` cylinder enclosure with a circular aperture
- one straight filament
- one absorbing receiver plane

It runs trace + splat + fold, Planck sampling and lux readout. Goals:

- measure photons per second on this Mac
- confirm `EXT_float_blend`
- check the inverse-square validation (V1) passes

If throughput is badly off expectations, revisit section 4.9 before building anything else. The spike doesn't depend on Phase 0.

**1b. Engine and study format:**

- geometry contract, `glsl` provider, symbol renamer
- the `scene` provider from Phase 0
- structure vs value updates: recompile vs uniform upload, accumulation reset
- world composition with several bodies
- analytic emitter intersection
- emitters: straight, arc and helix filaments; LED die and grid
- materials: absorber, Lambert, mirror
- sensors: plane and far field
- bookkeeping counters, error estimate, adaptive batching
- `implicit/study` runtime, `defineStudy`
- Lipschitz audit

**1c. UI and validation:** light workbench, sensor panel, far-field polar plot, inspector with overrides, status strip, CSV/PNG/JSON export, and the in-app validation suite (section 6).

**1d. Benchmark:**

- a `light_trap` scene: a cylinder closing to a neck whose diameter is the aperture, printable in vase mode, so the benchmark can be printed and measured
- the study shown in section 4.10

Exit criteria:

- validation cases V1–V6 pass, and energy bookkeeping closes to < 1e-4 relative
- the benchmark compares straight vs coiled vs LED: floor maps, far-field, aperture efficiency (flux on the receiver / emitted) and penumbra width from a line profile, all from one committed study
- an aperture sweep (1–30 mm) can be done from the inspector at interactive preview rates
- an existing scene (`lamp_shade`, as a solid absorber) shadows a source correctly
- **realtime loop:** with `scene:active`, reshaping the scene updates the floor map at preview quality while dragging; editing `scene.glsl` recompiles within a second
- a committed study re-run on the same sources reproduces its `result.json` (same module hashes, same numbers on the same GPU)

### Phase 2: Printed shades

The geometry most of Leo's designs actually have: thin translucent vase-mode walls around a bulb.

- `form: 'printed'` bodies (sheets) end to end, with the `thinSheet` material (done, *Thin printed walls* below; its values still to be measured).
- A **calibration protocol** for printed material, stored as `optical-materials/<id>.json`:
  1. print the scene `swatch_tube` with the same filament and line width, and cut it into four flat panels
  2. measure with a lux meter the lamp alone, then under one to four stacked panels, then with one panel held 100 mm away
  3. the study `filament-swatch` shows the fit (*Measured filaments* below; tooling done, the measuring still to do)
- **Glow map** (done 2026-12-29): `bodyGlow({ body, side })` maps how bright a body's outer or inner face looks, in cd/m², around its vertical axis × up its height.
  - **What counts:** the light leaving that face diffusely (reflected, let through, or an emissive body's own), as the mean luminance `M / π`. Light going straight through the wall is what lies behind it, not its glow.
  - **Estimator:** each hit adds the share that will leave by the watched face, whichever way the photon then goes, so nothing waits for a chance event. It takes one event output, shared by all glow sensors, and is compiled in only for worlds that have one (`OPT_GLOW`).
  - **Area:** the cell pass of `bodyHeat()`, counting only the watched face.
  - **Errors:** a photon can add to a face several times; a sum's error is `√ΣY²`, too small where light bounces many times.
- **Bulbs** (done 2026-12-29): `bulb({ center, base, envelope, power })` returns the bodies and the emitter of a filament bulb: a wire on two supports, a screw base, and a glass globe that refracts (a `thinSheet()` for a frosted or opal one, null for none). The example study `bulb-shade` puts it in a printed shade and compares the four globes on the shade's glow map.

Exit: a printed `lamp_shade` with a filament bulb. Simulated floor and wall illuminance matches lux-meter readings at 8–12 marked points within about 20 %, and the gap is understood when it doesn't.

### Phase 3: The instrument

Each item is added when a study needs it:

- **Variants and sweeps** (done, below) declared in the study, run in batch, compared side by side: difference maps, metric-vs-parameter curves.
- **Wavefront tracer** (done, below): `slice` sensors (cross-sections), and photons registering on several sensors.
- **Portal importance sampling** (done, below): emission biased toward declared apertures, with weight correction. This brings back efficiency when most photons die inside the enclosure.
- **IES LM-63 / EULUMDAT export** (done, below).
- **Heat load** (done 2026-12-27): `bodyHeat({ body })` maps the power a body absorbs, W per m² of its surface, around its vertical axis × up its height. This answers "will this bulb soften this PETG shade?"; the example study `shade-heat` does, with guessed wall curves and a rough temperature rise.
  - **Band:** `trace: { band: 'thermal' }` traces 360 nm to 50 µm in the same 470 bins, 235 of 2 nm over the visible and 235 in equal ratios beyond it (`bandShape` in `spectra.ts`, `optBandNm` in the shader). Lux and lumens stay right in it, only noisier: most of a filament's photons are infrared. `spectral()` curves take points up to 100 µm. Tungsten's emissivity past Larrabee's fit (926 nm) falls as the power of the wavelength that gives the measured total emissivity.
  - **Area:** the cell pass that finds emissive surfaces, averaged over 16 passes, whose scatter goes into each bin's error. A wall counts once, not once per face. Its shell stops short of the middle of a thin wall; it did not for emissive bodies, whose walls thinner than 0.4 of a cell came out with too little area, and so too bright through mirrors and glass. Fixed in the same change.
  - **Not in it:** the warm air a bulb sends up, and what the wall radiates back.
- **Spectral tungsten emissivity, glossy material** (done, below).
- **Measured LED spectra** (done 2026-12-27): `measuredSpectrum([[nm, power], ...])` for any emitter, and `led.die`/`led.grid` take a `spectrum` in place of a `cct`. A table is relative power per nm, linear between its points, none beyond them; a long one goes in a module beside `study.ts`.

### Phase 4: Seen views and richer optics

- **"Seen" camera** (done, below): light tracing to camera. Each scattering vertex is connected to the camera with a shadow ray and splatted into an image, plus a direct view of emitters. The result is physically lit views of the fixture and of the patterns it throws, from the same kernel.
- **Emissive geometry** (done, below): any body's surface glows evenly, sampled from a thin shell around it.
- **Dielectrics with dispersion; homogeneous media** (done, below), including visible beams in haze (done, *Haze* below).
- **Per-region materials** (done, below): a study's region function picks one of a body's materials per surface point.

### Next (planned 2026-12-16)

A review after Phase 4 left four limits: glass and mirrors are dark to the camera, lit haze next to the camera gives unbounded variance, media and reflectances are grey, and bodies cannot sit inside a dielectric. A profile also corrected a guess about speed: on First light, an absorbing Cell Vase traces at 21 M photons/s but a diffuse or glass one at about 1 M/s (Twisted Vase: 39 against 4.4 and 7.8). Glass is no slower than a diffuse wall; every segment costs one march of the scene's field, and Cell Vase's Voronoi field with its measured bound makes each march dear. In order:

1. **Thin printed walls** (done, *Thin printed walls* above).
2. **The camera pass** (done: *Camera pass*, *Irradiance grid* and *Haze in the camera pass* above). A second pass that starts at the camera: each pixel's ray follows mirrors and dielectrics (Fresnel chosen as photons choose it) to the first rough surface, emitter or the end of the world. An emitter adds its exact radiance; a rough surface adds ρE/π from an irradiance grid that the photons fill as they trace (photon density estimation over coarse cells, biased by the cell size only). The light tracer keeps the paths the camera sees directly, the pass takes those it sees through at least one specular bounce, so nothing counts twice. In the same pass, each ray marches the haze and connects to the emitters (equiangular sampling), and the light tracer stops connecting first scatterings in the air: the near-camera specks go, and V18 no longer needs its shading disc. Stages: emitters through specular chains first (exact and cheap: a filament in a glass bulb, a source in a reflector), then the grid, then the haze.
   - **The grid (stage 2, done; see *Irradiance grid*, and *One irradiance grid per body* for its cells since).** Cells over the bodies' box, six normal bins each (the dominant axis of the surface normal and its sign), so the two faces of a thin wall never share a tally. A photon's hit on a Lambert surface or a thin sheet's face adds its flux (X, Y, Z) to its cell and bin, through the splat pass like any event. A camera ray that reaches such a surface after a specular vertex reads Φ / A for its cell and bin, A the area of the plane through its hit point, with its normal, clipped to the cell: exact on flat surfaces, biased only where a surface curves, ends or doubles back inside a cell. A Lambert surface returns ρ Φ / (π A); a thin sheet R Φ_near / (π A) plus T d Φ_far / (π A) read at its far face's exit point. Glossy surfaces stay dark (the grid holds irradiance, not a lobe). The grid is a dense 2D atlas of 3D cells, allocated only for a world with a camera and a specular surface; its cell size follows the bodies' box and a memory budget, so a wide floor makes cells coarse (flat, so still exact). Validation: a source sphere in a mirror (`R L`), V16's floor seen through its slab (`T ρ E / π`), V18 without the disc.
3. **Shape programs as study bodies** (done, *Shape bodies* above).
4. **A room to see the light in** (done, *A room and a photographic display* above). Studies traced their fixture in a void, so the camera showed the fixture and none of what it lit; a `room()` body and a white-balanced, shouldered picture fix both without touching the tracer.

On demand or later:

- **Bodies inside a dielectric:** inside, march min(−f_self, f_others) and keep the outer medium (two levels). `bulb()` does without it: its filament is an emitter, and its supports stand in the air inside the glass.
- **Spectral materials** (done, *Four wavelengths a photon* above).
- **Measured LED spectra:** an emitter's spectrum from a `spectral()` table, in place of the parametric white LED.
- **A finer irradiance grid around the fixture** (done, *One irradiance grid per body* above).
- **Faster marching** (done as local bounds, *Local bounds* above): a distance grid was the first idea, but the time went into creeping up on surfaces under a loose global bound, not into far steps.
- **Hit tolerance in distance** (done, *Hits in distance* above).
- **Over-relaxed marching** (done 2026-12-27, `optLongStep` in `trace.frag.glsl`): a march steps past its safe step by what the last two points say of the field's trend (up to 4 safe steps), and takes the step back when the stretch cleared behind the new point does not meet the one cleared ahead of the old (after Keinert et al., *Enhanced sphere tracing*). Nothing is passed over that the bounds would have caught. Never from a point within `OPT_HIT_EPS` of a surface, where `optSurfaceStep` aims rather than clears. Photons traced in the same time, against the march before it (Apple M4): Cell Vase in glass +37 %, translucent +32 %, diffuse +39 %, evening-room +39 %, still-life +41 %, pendant-shade +12 %, glass-drop +8 %. The share lost to the step limit fell about fourfold or more in each of these.
- **A study on a real design** (done 2026-12-24, in the private workspace: a printed pendant around an opal bulb, by filament, bead width, bulb height, cap and diffuser). What it found missing, most important first:
  - **Distance bounds of scenes** (fixed 2026-12-24): a scene without an analytic bound (GLSL, or a `glsl.field` step) was traced as if it were 1, without a word. The shade measured 1.95: photons stepped through its wall, which came out half as bright, with 82 % of the light getting out where 76 % does. `src/core/scene-bound.ts` now measures such a scene, pinned or followed, on the slicer's GPU grid at its current values (never below the steepest slope found; 1 for an exact field), the run waits for it, and a failure is an error. The panel's geometry line shows the bound. The shade's figures now agree with those at any larger bound, for emboss depths up to 0.06. The grid is 128 × 128 × 96, so detail finer than its spacing can still be missed: raise `lipschitz` to check.
  - **Measured filaments** (Phase 2's swatches): the ranking of filaments and bead widths rests on guessed scattering and absorption. The tooling is there (*Measured filaments* above); the swatches are still to be printed and read.
  - **Emissive bodies through glass** (done, below): an opal bulb behind a partly clear wall was dark in the picture, so a natural-filament shade's look could not be judged.
  - **The printed bead's width** (done 2026-12-27): it came from the scene's slicer block only. `pinnedScene({ beadMm })` now sets it, so a sweep over bead widths moves the traced wall's thickness along with its optics.
- **Emissive bodies through glass** (done 2026-12-24): the cell pass measures a body's emitting area, so the camera pass gives a glowing body its radiance `Φ / (π A)` wherever a ray meets its outside after a mirror, glass or a clear sheet, whatever the body's own material (a glowing clear wall shows its far side through its near one). V28 checks it, each case within 0.1 % at 100 M photons.
- **Glossy surfaces through mirrors and glass:** the camera pass leaves them dark, because the irradiance grid holds irradiance, not a lobe. A glossy floor in a room seen in a mirror, or a glossy body under a glass shade, shows black. Done properly this means storing directions per patch or tracing the lobe on from the camera ray; wait until a study needs it.
- Study GLSL in sibling `.glsl` files, tungsten's reflectance on coils, and a study without a followed scene still shading the open scene in the viewport.

### Not planned (revisit only on a concrete need)

- a Mitsuba or any server-side backend
- meshing
- a WebGPU port (only if WebGL2 limits actually block something)
- differentiable / inverse design

## 6. Validation

Validation studies live in `src/studies/validation-*/`. Each declares its analytic expectation in the study file. **Run validation suite** in the Light panel runs all of them to a photon budget and reports, per case, the measured deviation in units of the estimated statistical error. Pass means within 3σ and within the stated tolerance. This is the optics counterpart of the manual smoke pass: run it after any change under `src/optics/`.

| Case | Setup | Reference |
| --- | --- | --- |
| V1 | Small isotropic sphere source, plane at distance `d` | `E(r) = Φ d / (4π (d² + r²)^{3/2})` |
| V2 | Lambertian disc source radius `a`, coaxial plane at `h` | on-axis `E = M a² / (a² + h²)`, `M = Φ / (π a²)` |
| V3 | Spherical source above an absorbing screen with a circular hole, receiver below | flux through the hole `Φ (1 − d / √(d² + a²)) / 2` (exact for a sphere source); centre illuminance as if unobstructed |
| V4 | Isotropic source at the centre of a Lambertian sphere, reflectance `ρ`, with a port that is a share `f` of its area | flux through the port `Φ f / (1 − ρ (1 − f))` (the sphere spreads reflected light evenly; equivalent to the uniform wall irradiance `E = Φ / (4πR² (1 − ρ))` of the closed sphere) |
| V5 | Blackbody, tungsten or white LED at T, no geometry | emitted lumens = `683 ∫ V S / ∫ S` × in-band flux (S the spectrum), computed in TS |
| V6 | Lambertian disc, far field | `I(γ) = I₀ cos γ`, checked as band averages over γ |
| V7 | Coiled filament alone, a tight and a loose coil | share of its light caught by its own turns, against an independent CPU Monte Carlo (`scripts/coil-reference.mjs`); a straight wire catches none, so the coil always gives out less |
| V8 | Grey-body sphere plus an upward LED grid far to its side, far field | lower hemisphere `Φ_sphere / 2`, upper `Φ_sphere / 2 + Φ_grid`: the flux-proportional emitter choice and per-emitter spectra |
| V9 | Bent filament alone, a hairpin and a half ring | share of its light caught by the wire itself, against an independent CPU Monte Carlo (`scripts/arc-reference.mjs`) |
| V10 | V3's screen with a small, far hole, half the photons aimed at it by a portal | the same closed forms for the hole flux and centre illuminance, and the weighted total equal to the emitted flux |
| V11 | Lambertian disc facing down onto a wide glossy floor | reflected flux (far field's upper half plus light back on the disc) = ρ Φ ∫ (1 − loss(θ)) 2 sin θ cos θ dθ, with loss(θ) the share of the lobe under the surface, by quadrature |
| V12 | Small isotropic sphere over a Lambertian disc floor, three slices between them, far field | `down` (irradiance from above) `Φ d / (4π R³)`; `up` (from below) `∫ L cos α dΩ` with the floor radiance `L = ρ E_floor / π`; fluence `Φ / (4π R²) + ∫ L dΩ` (quadrature); far field below `Φ (1/2 − Ω/4π)`, above `Φ (1/2 + ρ Ω/4π)` |
| V13 | Lambertian sphere source over a Lambertian disc floor, camera looking down at the floor | sphere seen directly `L = Φ / (4π² R²)`; floor at the centre and 100 mm off `L = ρ E / π`, E from the inverse square, averaged over each pixel's footprint |
| V14 | V13 with the floor split by a region function into two reflectances | each half 80 mm off the centre `L = ρ E / π` with its own ρ |
| V15 | A glowing torus and a glowing box (absorbers), camera | luminance `L = Φ / (π A)` on the top and front of each, A = 4π² R r and 2 (ab + bc + ca) |
| V16 | Lambertian disc over a wide slab of absorbing, dispersive glass | per λ and angle, reflected `R + (1 − R)² R τ² / (1 − R² τ²)` and transmitted `(1 − R)² τ / (1 − R² τ²)`, τ = e^(−a t / cos θt), integrated over the disc's cosine law and averaged over the spectrum |
| V17 | Isotropic source inside a dispersive glass block painted black but for its top | escaping `½ ∫₀^θc (1 − R(θ)) sin θ dθ`, averaged over the spectrum |
| V18 | Small isotropic source in scattering, absorbing air inside a black sphere, single scattering only; a plane below and a camera seeing the haze through the camera pass | plane `Φ d e^(−σt ρ) / (4π ρ³)`; haze luminance `∫ σs p(θ) Φ e^(−σt (r + s)) / (4π r²) ds` along each pixel's rays (3 × 3 per pixel), p Henyey-Greenstein |
| V19 | Small isotropic source over a wide thin sheet (R, T, diffusion d); far field, a slice under it and a camera under it | far field above `Φ/2 + R Φ_hit`, below `Φ/2 − Φ_hit + T Φ_hit` (Φ_hit from the square's solid angle); slice centre `T (1 − d) Φ (H + D) / 4π (H + D)³` plus the underside's glow `(1/π) ∫ M sin ψ cos ψ dψ dφ`, M = T d E_top; underside luminance `T d E_top / π` |
| V20 | Three sphere sources seen by a camera only through a mirror, dispersive resin and a clear thin sheet | `ρ L`, `(1 − R₀(n(λ))) L / n(λ)²` averaged over the spectrum, `T L`, with L = Φ / (4π² R²) |
| V21 | Lambert floor under an LED die, seen by a camera in a tilted mirror and, through the mirror, through a clear thin sheet | `ρm ρ E / π` and `T ρm ρ E / π`, E the off-axis irradiance of a Lambertian disc |
| V22 | V4's sphere (R 50 mm) with its field multiplied by a smooth factor rising to 4 over its lower half, a declared bound of about 16: local bounds must keep the march quick and exact | V4's `Φ f / (1 − ρ (1 − f))` |
| V23 | V4's sphere with a wall reflecting red far better than blue | flux through the port `Φ f / (1 − ρ(λ) (1 − f))` averaged over the light; escaped and absorbed light together equal to the emitted |
| V24 | V18's haze, scattering blue and absorbing red; a slice halfway to the plane | V18's formulas per wavelength, averaged over the light |
| V25 | V21 with the floor partly painted and the clear sheet tinted, and a source seen in a golden mirror | `ρm ⟨ρ⟩ E / π`, `⟨T⟩ ρm ρ E / π`, `⟨ρg⟩ Φ / (4π² R²)`, ⟨⟩ the mean over the light by luminous flux |
| V26 | A wide opal sheet reflecting blue and passing red, under a small source; a slice above, a camera below | slice: the top glowing with `⟨R⟩ E_top` (V19's quadrature); underside `⟨T⟩ E_top / π`, seen directly and, times ρm, in a dim mirror |
| V27 | A Lambertian ball (R 40 mm) under an LED die in a black 4 × 3.5 m room, seen only in a tilted mirror | `ρm ρ E / π` at its top and 25° off it, E = Φ cos α cos β / (π d²) |
| V28 | Glowing balls in a mirror, under a plate of dispersive glass and under a clear thin sheet, and a glowing hollow ball with a clear wall; camera | `ρ L`, `⟨(1 − R₀) / (1 + R₀)⟩ L`, `T L` and `(1 + T) L`, L = Φ / (π A), A counting both faces of the wall |
| V29 | Three half-clear printed panels stacked under a distant lamp; slices just under them and 100 mm below | `(T (1 − d))³` straight, and the rest of a layer three beads thick glowing as a square, by quadrature |
| V30 | A grey-body sphere in a tube clear to the visible and absorbing the infrared, thermal band | absorbed power by Planck's law, W/m² by the inverse square law |
| V31 | A source with a measured (triangular) spectrum in a globe absorbing more towards the red | absorbed power from the triangle's centroid, W/m² over the sphere's area |
| V32 | A small source in an open tube reflecting nothing, T partly diffuse; glow of the outer face | `T d` of the light landing on the wall, over π and the outer face's area, by the inverse square law |
| V33 | A black ball glowing in a closed opal globe; glow of the ball and of the globe's inner face | `Φ / (π A)`; `ρ Φ / (1 − ρ (1 − (r/R)²)) / (π A)` |

Beyond the suite:

- **Mitsuba cross-check (optional):** the meshed benchmark rendered with `ptracer` in a script under `.tmp/` or a scratch folder, with the irradiance profile compared.
- **Physical check:** the printed light trap and printed shade measured with a lux meter (Phase 1 exit for the trap, Phase 2 exit for the shade).

## 7. Risks and open questions

**Risks:**

| Risk | Mitigation |
| --- | --- |
| Scenes aren't Lipschitz-1 (warps, smooth unions, noise) | Lipschitz audit; declared `lipschitz` in the manifest or study; never silent |
| ES 3.00 migration breaks a scene | Phase 0 compiles every scene; fix by hand |
| Float32 precision with µm-scale filaments | Emitters intersected analytically; SDF epsilons stay in mm range |
| GPU watchdog or context loss on long traces | Batch time budget; context-loss recovery |
| Most photons die inside enclosures with small apertures | Accept for Phase 1; portal sampling in Phase 3 |
| `EXT_float_blend` missing on some target | Chromium on macOS has it; fail loudly elsewhere |
| Results are only as good as material data | Calibration protocol; measured presets; a physical check at each phase exit |
| The boundary erodes once optics shares the process | The import rule in section 3, stated in AGENTS.md; the adapter is the only bridge |
| App.svelte grows further | Phase 0 item 5 shrinks the shell before adding the workbench |

**Open questions:**

1. **Vase-mode bead placement.** Does the slicer put the bead centre on the iso-surface? No inset was found in `src/core/slicer/`. The `printed` form assumes the wall straddles `d = 0`; Phase 0 confirms or corrects this in the adapter.
2. **Where should `light_trap` live:** as a third public example scene, or in `implicit-designs`? A public scene keeps the public benchmark study runnable.
3. **Is inverse design** (optimising a shape for a target light pattern) a real goal? It's the one feature that would bring Mitsuba or Dr.Jit back into the picture.

## Appendix: the original brief

Kept as written. It described Emergent as a separate app with a Mitsuba backend; the plan above supersedes its technical direction, but its goals and first milestone stand.

> **Emergent** is a sister application to Implicit, dedicated to the exploration and simulation of light interacting with geometry.
>
> Where Implicit focuses on the creation and manipulation of implicit surfaces, Emergent explores the optical phenomena that emerge from their interaction with light.
>
> The goal is to build a physically based lighting and rendering environment for prototyping kinetic light fixtures, optical architectures and experimental lighting objects.
>
> **Core principle.** Reuse Implicit's existing geometry system and scene definitions wherever possible. Emergent should be a complementary application, not a fork or replacement. The key difference is the rendering model: instead of primarily visualizing surfaces, Emergent must simulate light transport through and around physical structures.
>
> **Main capabilities.**
>
> 1. *Geometry:* reuse Implicit's implicit surfaces, parameters and transformations; support importing and combining existing Implicit scenes; introduce physical materials and optical properties independently of geometry; initially support conversion of implicit surfaces to meshes for rendering.
> 2. *Light sources:* treat light sources as actual geometric and physical objects rather than conventional point or area lights. Incandescent filaments (straight, curved, coiled and custom geometries); LED arrays (individual LEDs, grids and COB emitters); arbitrary emissive surfaces; adjustable dimensions, position, orientation, intensity and spectral characteristics; blackbody emission with adjustable colour temperature for incandescent sources.
> 3. *Optical materials and components:* opaque and reflective surfaces; translucent materials and diffusers; emissive surfaces; volumetric scattering; arbitrary apertures, masks and openings; reflectors and, eventually, refractive optical elements. An important use case is understanding how light passes through small apertures, cavities and complex enclosures.
> 4. *Physically based rendering:* direct and indirect illumination; geometrically accurate shadows and penumbrae; light transmission and scattering; spectral rendering, particularly for incandescent and LED sources; progressive rendering with adjustable quality; fast previews and high-quality final renders.
> 5. *Optical analysis:* illuminance maps (lux); irradiance maps (W/m²); light distribution on configurable measurement planes; cross-sectional visualizations; angular emission and intensity distributions.
>
> **Proposed technical direction (superseded).** Keep the Implicit frontend architecture (Svelte, TypeScript, WebGL). Investigate Mitsuba 3 as the physically based rendering backend, using its spectral rendering and GPU acceleration through Dr.Jit. Geometry bridge: SDF-to-mesh extraction (dual contouring or marching cubes). Backend: Python, potentially through FastAPI, with progressive render updates to the frontend. Keep the renderer abstracted behind a renderer-independent scene representation, including a potential WebGPU preview renderer.
>
> **Initial milestone.** Build a minimal working prototype before investing in the full interface. The benchmark scene: a cylindrical opaque enclosure; an adjustable circular aperture; an incandescent filament with configurable geometry and temperature; a receiver plane at an adjustable distance. Use it to compare straight filaments, coiled filaments and LED arrays, and investigate how aperture dimensions and source positioning affect the resulting light distribution. The prototype should demonstrate that an existing Implicit scene can be imported, illuminated and rendered with physically meaningful results.
>
> **Guiding philosophy.** Emergent is not intended to be a conventional 3D modelling tool or product visualization renderer. It is an experimental instrument for exploring how geometry, light sources and materials combine to produce optical phenomena.
>
> *Implicit defines the form. Emergent explores what happens when light encounters it.*
