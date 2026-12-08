# Shape Authoring Plan

## Status (2026-12-08)

**Not started.** This plan adds a structured way to build shapes: a small TypeScript shape language that compiles to GLSL, plus a UI that edits that TypeScript (a feature list, viewport handles, curve editors). It doesn't replace `scene.glsl`; hand-written GLSL stays first-class.

## Objective

Make shapes buildable by direct manipulation without giving up what makes scenes good today:

- **Code is the source of truth.** A scene's shape lives in `scene.ts` as readable code, versioned with ordinary diffs, and editable by hand, by agents and by the UI alike. There is no graph file, no JSON, and no generated code checked in.
- **The UI is a view of the code.** Every UI action is a text edit to `scene.ts`: change a number, insert a step, wrap two steps in a union. Reading the file tells you everything the UI can show.
- **GLSL stays.** Scenes written in GLSL keep working unchanged. Shape programs can call GLSL functions from the scene folder for anything the vocabulary doesn't cover.

## What the existing designs need

Surveying the scenes in `implicit-designs` gives the vocabulary its centre:

- **Most designs are radius fields.** `threaded_coupler`, `noise_tower_parts`, `isolator_shade` and the default scene are all "radius = f(angle, height)", capped top and bottom:
  - a core radius
  - plus a thread profile, a cell pattern or noise
  - masked by smoothstep bands near the ends
- **Some are sweeps.** `lamp_shade` sweeps a warped 2D section along a spiral orbit, with section size and orbit radius driven by a height profile.
- **Parts are combined with plain CSG:** unions of a body, a head and a nose; a sleeve that subtracts a threaded cavity from a cylinder; two parts offset side by side.
- **Custom pattern code exists and should stay GLSL:** for example the seam-safe Voronoi cells in `isolator_shade`. A good escape hatch matters more than a huge vocabulary.
- **Values come from slicer settings:** `noise_tower_parts` computes clearances in line widths, which `preprocess()` provides.

Those observations lead to the two central ideas:

1. **Fields are first-class.** Every numeric argument accepts either a number or a **field**: a scalar function of position, such as height, angle or a profile curve. "Bulge in the middle", "thread fades out at the ends" and "section shrinks toward the top" are then ordinary arguments, not special features. This is the model nTop uses.
2. **`radial` is the core vase primitive.** It is a body defined by `radius(angle, height)`. Sweeps cover the rest of the vase layer. General CSG covers fixtures.

## The shape language

### Values and types

| Type | Meaning | Examples |
| --- | --- | --- |
| `Shape` | 3D signed distance function | `sphere`, `cylinder`, `radial`, `union`, `twist` |
| `Shape2D` | 2D signed distance function, for sections and extrusions | `circle`, `rect`, `polygon`, `superellipse`, `polar` |
| `Field` | scalar function of position | `height`, `angle`, `curve.y(...)`, `noise.simplex`, `thread`, `mix(a, b, t)` |
| `number` | constant, editable in the UI | `0.39` |
| `Param` | a named scene uniform with a UI control; also a `Field` | `param({ default: 1.7, min: 0.8, max: 3.2 })` |

Every argument typed `Num` accepts `number | Param | Field`. Vectors (`[x, y, z]`) accept the same per component. The compiler distinguishes *constant* values (numbers, params) from *spatial* fields. Only spatial fields affect distance accuracy (see "Distance bounds").

### Vocabulary, in two layers

**Core (general CSG, for fixtures, enclosures and parts):**

- **Primitives:** `sphere`, `box`, `roundBox`, `cylinder`, `capsule`, `torus`, `cone`, `plane`
- **2D:** `circle`, `rect`, `roundRect`, `polygon`, `superellipse`, `star`; `extrude(shape2d, { height })`, `revolve(shape2d)`
- **Booleans:** `union`, `intersect`, `subtract`, plus smooth variants taking `k`
- **Transforms:** `translate`, `rotate`, `scale` (uniform), `mirror`
- **Domain operations:** `twist`, `bend`, `repeatPolar`, `repeatLinear`, `elongate`
- **Modifiers:** `offset` (round), `shell({ thickness })`, `displace(shape, field)`, `clipY({ min, max })`

**Vase layer (built from core operations and fields):**

- **`radial({ radius, halfHeight })`:** a body of revolution whose radius is a field over (angle, height)
- **`sweep(section, { orbit, twist, scale })`:** a 2D section carried up the y axis, with orbit, twist and scale all fields of height
- **Profiles:** `curve.y(points | bezier)`, a radius-vs-height curve (Catmull-Rom or quadratic Bézier, with exact distance-friendly evaluation)
- **Patterns (fields):** `thread({ pitch, crest, handedness })`, `ribs`, `waves`, `cells` (seam-safe on the cylinder), `noise.simplex`, `noise.fbm`
- **Masks (fields):** `band({ from, to, fade })`, `endFade({ halfHeight, length })`

**Field maths:** `add`, `sub`, `mul`, `div`, `mix`, `clamp`, `smoothstep`, `pow`, `sin`, `cos`, `abs`, `min`, `max`, `remap`. These are free functions, not methods, so that the UI edits every call the same way.

**Escape hatch:** `glsl.shape(name)`, `glsl.field(name, { space: 'world' | 'surface' })` and `glsl.shape2d(name)` call a function defined in any `.glsl` file of the scene folder. Scene uniforms are visible to it as usual.

The vocabulary grows one design at a time: a new step is added when a real scene needs it, not to complete a catalogue.

### What a shape program looks like

`lamp_shade`, rewritten:

```ts
import { defineScene } from 'implicit/scene';
import { param, height01, mix, mul, pow, sin, polar, sweep, clipY } from 'implicit/shape';

const twistTurns = param({ default: 1.7, min: 0.8, max: 3.2, step: 0.05, label: 'Twist turns', section: 'Profile' });
const orbitRadius = param({ default: 0.46, min: 0.2, max: 0.7, step: 0.01, label: 'Orbit radius', section: 'Profile' });
const bodyExponent = param({ default: 0.68, min: 0.4, max: 1.2, step: 0.02, label: 'Body exponent', section: 'Profile' });

// 0 at the bottom, 1 at the top; mid-height bulge with tapered ends.
const t = height01({ halfHeight: 1.55 });
const core = pow(sin(mul(t, Math.PI)), bodyExponent);

// Bean-like section, smaller than its orbit.
const bean = polar({ radius: mix(0.02, 0.39, core), harmonics: [[1, 0.10, -0.25], [2, 0.03, 0.7]] });

const body = sweep(bean, {
    orbit: { radius: mix(0.05, orbitRadius, core), turns: twistTurns },
    spin: 0.65,
});

export default defineScene({
    title: 'Lamp Shade',
    shape: clipY(body, { halfHeight: 1.55 }),
    params: { /* unchanged */ },
    slicer: { /* unchanged */ },
    preprocess({ params }) { /* unchanged */ },
});
```

The plug half of `threaded_coupler`:

```ts
const crest = thread({ pitch, crest: crestSharpness, handedness });
const ends = endFade({ halfHeight, length: leadIn });
const plugBody = radial({ radius: add(coreRadius, mul(crest, threadDepth, ends)), halfHeight });
const head = translate(cylinder({ radius: add(coreRadius, threadDepth, 0.16), halfHeight: 0.17 }), [0, sub(-0.15, halfHeight), 0]);
const plug = union(plugBody, head);
```

### Rules for the editable subset

A shape program is ordinary TypeScript, evaluated by the script host. The UI can edit the parts written in a restricted style:

- **Steps** are top-level `const name = call(args)` statements.
- **Arguments** are number literals (including negative), string literals, arrays and object literals of those, references to earlier steps, and `Math.PI`-style constants.
- **`param({...})` steps** declare scene uniforms. The const name is the uniform's key, so `preprocess()` returns `uniforms: { twistTurns: ... }`, and overrides, badges and reset work as for manifest uniforms today.
- **The scene's `shape:`** must reference a step.

Anything else is allowed but **opaque**: helper functions, loops, computed values. The UI shows such a statement as read-only code and still evaluates it normally. Agents and developers can write whatever they want; the UI just edits less of it.

## Compiler

**Builders build an IR.** `implicit/shape` functions are pure and return typed IR nodes. Evaluating `scene.ts` yields a DAG: steps referenced twice are one node.

**Source locations come from a transpile-time transformer.** The script host already runs `ts.transpileModule`. A custom transformer:

- wraps each top-level step initializer, so its IR node records the const name and source span
- wraps each editable number literal, so the compiler knows the literal's span and value

That mapping is what lets the UI edit the code precisely, and lets a click in the viewport point at a line.

**Every editable literal becomes a uniform.** The compiler moves each literal argument into a uniform array slot (`uniform float uShapeArgs[N]`, or a uniform block). Generated code depends only on the program's *structure*. That gives two kinds of change, the same split the optics plan uses:

- **A value change** (dragging a handle, editing a number, moving a param slider) only uploads uniforms. Nothing recompiles, so it is live at frame rate. The file write is debounced to the end of the drag.
- **A structural change** (adding a step, changing an operation) recompiles once.

**Codegen:** one GLSL function per node (`float s_body(vec3 p)`, `float f_core(vec3 p)`), with domain operations passing a transformed point down. The result is spliced where `scene.glsl` goes today. The slicer, viewport, field sampler and optics don't know the shape came from TypeScript. The GLSL compiler does the inlining. Generated names derive from step names, so compile errors and profiling read naturally.

**One source of `mapScene` per scene.** Either `shape:` is set and the compiler provides `mapScene`, or `scene.glsl` defines it. Both together is a manifest error. With `shape:` set, `scene.glsl` is optional and holds helpers for `glsl.*` steps.

**Fields for postprocess.** Manifest `fields` can reference a field step (`fields: { noise: grain }`) instead of a GLSL function name. The compiler emits the function.

### Distance bounds

Spatial fields and domain operations stretch distances, and sphere tracing needs to know by how much. Each node declares a bound on how much it can stretch distance (its Lipschitz factor):

- unions and intersections: the maximum over children
- translate and rotate: 1
- twist: `sqrt(1 + (k·R)²)` over the shape's radius R
- displacement and `radial` with a spatial radius field: derived from the field's declared gradient bound
- `glsl.*` steps: "unknown" unless the step declares one

The scene's overall bound:

- feeds the raymarcher and slicer step scale (instead of a hand-tuned `uStepScale`)
- feeds the optics contract's `lipschitz` (OPTICS-PLAN.md section 4.2)
- shows as a warning when it is unknown or large

This replaces the guesswork in current GLSL scenes with a number the compiler computes.

## UI

All structured edits go through the same document layer as the code editor. An edit applies to the current text of `scene.ts`, unsaved editor changes included, and is saved through the workspace backend. There is no second copy of the scene anywhere.

**Feature list.** A panel listing the program's steps in order: name, operation, arguments as fields, references as chips.

- Editing an argument rewrites that literal in place, keeping the author's number formatting style.
- A **params** section shows `param()` steps, with the usual override badges.
- Opaque statements appear as collapsed code.

**Picking.** The compiler also emits `mapSceneStep(p)`, which returns the index of the step that won the nearest `min`/`max`. Clicking the surface selects that step in the list and reveals its line in the code editor. Hovering highlights the step's contribution in the viewport.

**Structural edits** (each one a text edit):

- add a step from a palette (inserts a `const` after the selection)
- delete (refused if other steps reference it, listing them)
- rename (identifier rename across the file through the TS AST)
- wrap the selection (union, subtract, smooth, translate, ...)
- reorder (within dependency order)

**Viewport handles.** Each operation can declare handles:

- translate and rotate gizmos
- radius and height handles on primitives
- a **profile-curve editor**: a 2D panel showing radius against height over the model's silhouette, with draggable control points that rewrite the points array

Dragging updates uniforms live and writes the file on release.

**Node canvas: later, maybe.** The DAG can be drawn as a node graph (Svelte Flow) as a second view of the same model. It is worth adding only if programs grow wide enough that a list stops being readable.

## Phases

### Phase S0: prerequisites

- ~~**WebGL2 / GLSL ES 3.00 everywhere**~~: done 2026-12-08 (needed for uniform arrays and blocks, integer hashing in patterns, and dynamic loops).
- **Script host hook for custom transformers** (source spans).

### Phase S1: compiler and vocabulary, text only

- `implicit/shape` runtime module (tsconfig path alias, type-checked by `npm run check` and `check:workspace`)
- the IR, the core vocabulary, `radial`, `sweep`, `curve.y`, the field maths, `thread`, `noise`, `band`/`endFade`, the `glsl.*` escape hatch
- codegen, literal hoisting with the value/structure split, `param()` steps as scene uniforms, `fields` referencing steps, distance bounds
- a **parity check:** a dev tool that samples two scenes on the slicer's GPU grid and reports the maximum distance difference

Exit:

- `lamp_shade`, `threaded_coupler` and `isolator_shade` (cells via `glsl.field`) are re-expressed as shape programs and match their GLSL versions within 1e-4 scene units on the parity grid
- their G-code is unchanged apart from float noise
- a value edit in the file updates the viewport without a recompile

### Phase S2: feature list and picking

Includes the feature list panel, literal write-back through the document layer, picking and source reveal.

Exit: every editable argument of the three migrated scenes can be changed from the panel, with the diff touching only that literal.

### Phase S3: structural edits

Includes the palette, delete, rename, wrap and reorder, all as text edits with formatting preserved.

Exit: build the `threaded_coupler` plug from an empty program without touching the code editor. The resulting file reads like a hand-written one.

### Phase S4: handles and curve editing

Includes transform gizmos, primitive handles and the profile-curve editor.

### Later

- **Node canvas view.**
- **WGSL backend**, if the renderer or slicer moves to WebGPU. The IR makes this a second codegen target, not a rewrite of scenes. Only hand-written `glsl.*` helpers would need translating.
- **More vocabulary, one design at a time.**

## Risks and open questions

| Risk | Mitigation |
| --- | --- |
| Generated GLSL is slower than hand-written | Parity scenes double as benchmarks; the compiler shares DAG nodes; profile before optimizing |
| Round-trip edits mangle formatting | Edits are span replacements, never reprinting; literal formatting keeps the author's precision |
| The editable subset feels restrictive | Anything outside it still runs; the UI only shows it read-only |
| Uniform array size limits | WebGL2 guarantees at least 224 vec4 uniforms in fragment shaders; use a uniform block when larger |
| Distance bounds are loose, making marching slow | Bounds are per node, so the loose ones are visible; tighten the worst offenders first |
| Two ways to write a scene | Both feed the same `mapScene` slot; GLSL is the escape hatch, not a competitor |

Open questions:

1. **Module name:** `implicit/shape` next to `implicit/scene`, or fold the builders into `implicit/scene`?
2. **Should `param()` replace the manifest `uniforms` block** for shape-program scenes, leaving `uniforms` only for GLSL scenes? It's simpler to have one way per scene kind.
3. **Hand-written GLSL scenes:** migrate any existing scene to a shape program only when it's being worked on anyway? Proposed: yes, no bulk migration.
