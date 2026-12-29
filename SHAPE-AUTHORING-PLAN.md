# Shape Authoring Plan

## Status (2026-12-20)

**Phases S1 to S6 done (2026-12-15), plus a first round of general CSG vocabulary. Phase S7, the node canvas, done (2026-12-21): G1 to G3; G4 waits for a design that needs it.** This plan adds a structured way to build shapes: a small TypeScript shape language that compiles to GLSL, plus a UI that edits that TypeScript (a feature list, viewport handles, curve editors). It doesn't replace `scene.glsl`; hand-written GLSL stays first-class.

Revised 2026-12-14 after a review:

- The path that lets the UI write code now comes first (Phase S1), built on today's manifests.
- Field frames and hoisting are settled.
- Distance bounds are split into a measured stage and an analytic stage.
- The open questions are decided.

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

The designs are small (about 500 lines of GLSL across a dozen scenes), so a shape language alone saves little typing. The payoff is direct manipulation, which needs the UI to write code. That is why the write path comes first (Phase S1) and pays off on GLSL scenes before the shape language exists.

Those observations lead to the two central ideas:

1. **Fields are first-class.** Every numeric argument accepts either a number or a **field**: a scalar function of position, such as height, angle or a profile curve. "Bulge in the middle", "thread fades out at the ends" and "section shrinks toward the top" are then ordinary arguments, not special features. This is the model nTop uses.
2. **`radial` is the core vase primitive.** It is a body defined by `radius(angle, height)`. Sweeps cover the rest of the vase layer. General CSG covers fixtures.

## The shape language

`implicit/shape` is its own runtime module. It depends on nothing in `scene-runtime`, so light studies can use it later (see "Later").

### Values and types

| Type | Meaning | Examples |
| --- | --- | --- |
| `Shape` | 3D signed distance function | `sphere`, `cylinder`, `radial`, `union`, `twist` |
| `Shape2D` | 2D signed distance function, for sections and extrusions | `circle`, `rect`, `polygon`, `star`, `polar` |
| `Field` | scalar function of position | `height`, `angle`, `axisDistance`, `height01`, `curve.y(...)`, `noise.simplex`, `thread`, `mix(a, b, t)` |
| `number` | constant, editable in the UI | `0.39`, or a value step `const halfHeight = 1.55` |
| `Uniform` | a named scene uniform with a UI control; also a `Field` | `uniform({ default: 1.7, min: 0.8, max: 3.2 })` |

Every argument typed `Num` accepts `number | Uniform | Field`. Vectors (`[x, y, z]`) accept the same per component. The compiler distinguishes *constant* values (numbers, uniforms) from *spatial* fields. Only spatial fields affect distance accuracy (see "Distance bounds").

The builder is called `uniform()`, not `param()`, because the manifest's `params` block means something else: script-side values such as `heightMm` that never reach GLSL.

### Field frames

A field reads the position of the shape that uses it, after every domain operation above that shape.

- In `translate(radial({ radius: add(r, thread(...)) }), [x, 0, 0])`, `angle` and `height` are measured around the translated axis. That is what a thread on one of two side-by-side parts needs.
- A field shared by two shapes in different frames is one IR node and one GLSL function, called with each shape's local point.
- Fields used inside a `Shape2D` read the point of the 3D shape that consumes the section, before the section's own in-plane transform. Inside a sweep, `height` is the sweep height.
- `world(field)` evaluates a field at the untransformed scene point instead, for textures that should run continuously across parts.

### Vocabulary, in two layers

**Core (general CSG, for fixtures, enclosures and parts):**

- **Primitives:** `sphere`, `box`, `roundBox`, `cylinder`, `roundCylinder`, `capsule`, `torus`, `cone`, `roundCone`, `octahedron`, `pyramid`, `boxFrame`, `plane`, `segment`, `arcTube`, `bezierTube`
- **2D:** `circle`, `ellipse`, `rect`, `trapezoid`, `regularPolygon`, `star`, `ring`, `arc`, `polygon`, `polar({ radius, harmonics })`; `extrude(section, { halfHeight })`, `revolve(section, { angle? })`
- **2D operations:** `flat.translate`, `flat.rotate`, `flat.offset`, `flat.shell`, `flat.union`, `flat.subtract`, `flat.intersect`
- **Booleans:** `union`, `intersect`, `subtract`, plus smooth variants taking `k`
- **Transforms:** `translate`, `rotate`, `scale` (one factor or per axis), `mirror`, `mirrorAcross`
- **Domain operations:** `twist`, `bend`, `repeatPolar`, `repeatLinear`, `repeatGrid`, `elongate({ x, y, z })`
- **Modifiers:** `offset({ distance })` (rounds outer edges), `shell({ thickness })`, `displace(shape, field)`, `clipY({ halfHeight } | { min, max })`

**Vase layer (built from core operations and fields):**

- **`radial({ radius, halfHeight })`:** a body of revolution whose radius is a field over (angle, height).
- **`sweep(section, { halfHeight, orbit: { radius, turns }, spin, scale })`:** a 2D section carried up the y axis.
  - At height `t` (0 to 1 over ±`halfHeight`), the section's centre orbits at `orbit.radius` with phase `(t - 0.5) · 2π · turns`.
  - The section turns by `spin` times that phase.
  - `orbit.radius` and `scale` are fields of height.
- **Height:** `height` (scene units) and `height01({ halfHeight })` (0 at the bottom, 1 at the top).
- **Profiles:** `curve.y({ points, halfHeight, interpolation })`, a value-vs-height curve (t = height01 over ±halfHeight). It shares its evaluator with the manifest curves of Phase S1 (`src/core/curves.ts`): 'smooth' is a monotone cubic (PCHIP), which never overshoots its points, and 'linear' is straight segments.
- **Patterns (fields):** `thread({ pitch, crest, handedness })`, `ribs`, `waves`, `cells` (seam-safe on the cylinder), `noise.simplex`, `noise.fbm`
- **Masks (fields):** `band({ from, to, fade })`, `endFade({ halfHeight, length })`

**Field maths:**

- `add`, `sub`, `mul`, `div`, `mix`, `clamp`, `smoothstep`, `pow`, `sin`, `cos`, `abs`, `min`, `max`, `remap`.
- `add`, `mul`, `min` and `max` take any number of arguments: `mul(crest, threadDepth, ends)`.
- These are free functions, not methods, so that the UI edits every call the same way.

**Frames:** `world(field)` (see "Field frames").

**Escape hatch:** `glsl.shape(name)`, `glsl.field(name)` and `glsl.shape2d(name)` call a function defined in any `.glsl` file of the scene folder. Scene uniforms are visible to it as usual.

- By default `glsl.field` calls `float name(vec3 p)` with the point of the shape that uses it, like any field; wrap it in `world()` for the scene point.
- `glsl.field(name, { space: 'surface', halfHeight })` calls `float name(vec2 uv)` with `uv = (angle / 2π, height01)` in that same frame. This covers patterns drawn on the cylinder surface, such as the `isolator_shade` cells.

The vocabulary grows one design at a time: a new step is added when a real scene needs it, not to complete a catalogue.

### What a shape program looks like

`lamp_shade`, rewritten:

```ts
import { defineScene } from 'implicit/scene';
import { uniform, height01, mix, mul, pow, sin, polar, sweep, clipY } from 'implicit/shape';

const halfHeight = 1.55;

const twistTurns = uniform({ default: 1.7, min: 0.8, max: 3.2, step: 0.05, label: 'Twist turns', section: 'Profile' });
const orbitRadius = uniform({ default: 0.46, min: 0.2, max: 0.7, step: 0.01, label: 'Orbit radius', section: 'Profile' });
const bodyExponent = uniform({ default: 0.68, min: 0.4, max: 1.2, step: 0.02, label: 'Body exponent', section: 'Profile' });

// Mid-height bulge with tapered ends.
const t = height01({ halfHeight });
const core = pow(sin(mul(t, Math.PI)), bodyExponent);

// Bean-like section, smaller than its orbit. Harmonics are [k, amplitude, phase]: radius · (1 + Σ amplitude · cos(k·a + phase)).
const bean = polar({ radius: mix(0.02, 0.39, core), harmonics: [[1, 0.10, -0.25], [2, 0.03, 0.7]] });

const body = sweep(bean, {
    halfHeight,
    orbit: { radius: mix(0.05, orbitRadius, core), turns: twistTurns },
    spin: 0.65,
});

export default defineScene({
    title: 'Lamp Shade',
    shape: clipY(body, { halfHeight }),
    params: { /* heightMm, radiusMm: unchanged */ },
    slicer: { /* unchanged */ },
    preprocess({ params }) {
        const modelScale = params.heightMm / (2 * halfHeight);
        return {
            slicer: { modelScale, minY: -halfHeight, maxY: halfHeight, maxRadius: params.radiusMm / modelScale },
        };
    },
});
```

`halfHeight` is a value step. The shape and `preprocess()` read the same number, which the UI can edit in one place.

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
- **Value steps** are top-level `const name = <number>` statements, or arrays of numbers. They are editable and can be referenced from steps. Everywhere else they are ordinary JS numbers, so `preprocess()` and helpers read them directly.
- **Arguments** are:
  - number literals (including negative), string literals, and arrays and object literals of those
  - references to earlier steps and value steps
  - `Math.PI`-style constants
- **`uniform({...})` steps** declare scene uniforms.
  - The const name is the uniform's key and its GLSL name, so `preprocess()` returns `uniforms: { twistTurns: ... }`, and `glsl.*` helpers read `twistTurns`.
  - Overrides, badges and reset work as for manifest uniforms today.
- **The scene's `shape:`** must reference a step.

Anything else is allowed but **opaque**: helper functions, loops, computed values. The UI shows such a statement as read-only code and still evaluates it normally. Agents and developers can write whatever they want; the UI just edits less of it.

**One way per scene kind:**

- **Shape-program scenes** declare uniforms only through `uniform()` steps and curves only through `curve.y` steps.
- **GLSL scenes** keep the manifest's `uniforms` and `curves` blocks.
- A manifest with `shape:` and a `uniforms` or `curves` block is an error.

## Compiler

**Builders build an IR.** `implicit/shape` functions are pure and return typed IR nodes. Evaluating `scene.ts` yields a DAG: steps referenced twice are one node.

**Every number in the IR becomes a uniform slot,** wherever it came from: a literal, a value step, or arithmetic in opaque code.

- Generated code depends only on the program's *structure*: node kinds, the DAG and structural arguments. The **structure hash** covers exactly that.
- **Structural arguments** are marked in each builder's signature and are never hoisted:
  - counts: `repeatPolar` copies, fbm octaves, the number of harmonics or curve points
  - switches that change code paths
- Changing a structural argument recompiles.

Slots are packed four to a `vec4` (`uniform vec4 uShapeSlots[N]`). ANGLE counts every float uniform, and every element of a `float[]`, as a full vector (measured in S2: 1,000 separate float uniforms link against a 1,024-vector limit, 1,100 don't). Unpacked, WebGL2's guaranteed 224 fragment uniform vectors would then mean about 224 numbers, minus the engine's own uniforms. Past that, the slots go into a uniform block.

In value maps (control values, configuration uniforms) a slot travels as the scalar `uShapeSlots.<i>`, a key no GLSL name can collide with. Each engine binds scene controls through one helper (`bindSceneControls`) that packs the slots.

The geometry contract carries them as `GeometryModule.uniformArrays` (vec4 arrays, flat values), which `glsl-rename.ts` prefixes per body like scalars.

That gives two kinds of change, the same split the optics plan uses:

- **A value change** (dragging a handle, editing a number):
  - The edited text is evaluated in memory, not written yet.
  - The structure hash matches, so the new slot values are uploaded and nothing recompiles.
  - `preprocess()` reruns with the new values, so derived slicer bounds stay current during the drag.
  - The file write is debounced to the end of the drag.
  - A `uniform()` slider needs no evaluation at all: it is a uniform already.
- **A structural change** (adding a step, changing an operation) recompiles once.

The workspace poll reads back the file just written. Its structure hash and values match what is loaded, so nothing recompiles or flickers.

**Source spans come from a static analysis of `scene.ts`** (`src/core/shape/steps.ts`, a TS AST pass over the same text the script host evaluates). It records; it never wraps. Values passing through stay plain JS numbers, so arithmetic in opaque code keeps working. It records:

- each top-level const: its name and source span
- for each value step, its literal's span
- for each argument of a builder call inside a step, its argument path (`0.orbit.radius`, `0.harmonics.1.2`, `0.0.1` for a nested call's argument) and either its literal span or the const it names

The evaluated text gets one statement appended (`exports.__implicitSteps = [["name", name], ...]`), which hands the step values back so the compiler can name IR nodes after their consts. Appending keeps the author's line numbers in error messages; the evaluation cache keeps working because the table travels in the exports. (The plan first called for a transformer hook in the script host that injects registration calls; the analysis plus one appended statement records the same things without touching the author's code.)

The compiler joins that table with the IR by step name and argument path.

- A slot fed by a literal or a value-step reference is editable from the UI.
- A slot computed in opaque code has no span and shows read-only. It still updates without a recompile when that code changes.

The mapping lets the UI edit the code precisely, and lets a click in the viewport point at a line.

**Codegen:**

- One GLSL function per shape step, and per shape shared by several parents (`float s_body(vec3 _p, vec3 _w)`: the shape's point and the scene point, for `world()`). Domain operations pass the transformed point down.
- Fields and 2D sections are inlined into the shape function that uses them. A named or shared one becomes a local named after its step (`float _core = ...`), computed once per frame however often it is read. (S2 started with one function per field step too; `isolator_shade` then evaluated its Voronoi field three times per sample, where the GLSL computed it once.)
- The result is spliced where `scene.glsl` goes today. The slicer, viewport, field sampler and optics don't know the shape came from TypeScript.
- The GLSL compiler does the inlining.
- Generated names derive from step names, so compile errors and profiling read naturally.

**One source of `mapScene` per scene.** Either `shape:` is set and the compiler provides `mapScene`, or `scene.glsl` defines it. Both together is a manifest error. With `shape:` set, `scene.glsl` is optional and holds helpers for `glsl.*` steps.

**Fields for postprocess.** Manifest `fields` can reference a field step (`fields: { noise: grain }`) instead of a GLSL function name. The compiler emits the function.

**Reproducibility.** The G-code header records a hash of the generated GLSL (`implicit_generated = <scene>/mapScene fnv1a:...`) next to the file hashes. The same `scene.ts` can compile to different GLSL when `implicit/shape` changes.

### Distance bounds

Spatial fields and domain operations stretch distances: `mapScene` overestimates by up to a factor L (its Lipschitz bound), and sphere tracing has to shrink its steps by 1/L.

This matters for the viewport raymarcher and the optics tracer. The slicer samples a grid and extracts the zero contour, so it doesn't depend on L.

L depends on values, not only on structure: a twist stretches more as `twistTurns` grows, and a thread as it deepens or its pitch shortens. So L is recomputed whenever values change. The geometry contract moves `lipschitz` from `GeometryModule` into `GeometryValues`, so a slider drag can change it without a recompile.

Bounds come in two stages:

1. **Measured (tool in Phase S2; wiring in S6).**
   - The parity tool also reports two statistics of the scene's gradient over its grid (`gradientStatistics` in `parity.ts`):
     - the **check**, the largest difference quotient along the three axes and the four cell diagonals. A difference quotient never exceeds the true bound, so a value above the analytic L proves that bound wrong.
     - the **fallback**, per layer the largest forward-difference gradient, then the 90th percentile over height, plus 25%. A few singular layers (a slope that is infinite at a tip) don't set the pace.
   - It is re-measured after a structural change and after a value change once the values settle.
   - It is cheap. Because it is sampled, it can miss narrow gradient spikes, hence the margin.
   - The tool works for GLSL scenes too, but only shape programs feed it to the renderer.
2. **Analytic (Phase S6).**
   - Each field node carries a value range and a gradient bound, both functions of the current values. This is interval arithmetic: a product needs its factors' ranges, not just their gradients.
   - Each shape node carries L:
     - unions and intersections: the maximum over children
     - translate and rotate: 1
     - twist: `sqrt(1 + (k·R)²)` over the shape's radius R
     - `displace`: 1 plus the field's gradient bound
     - `radial`: `sqrt(1 + (∂r/∂y)² + ((∂r/∂θ) / ρ)²)`. The angular term grows without limit near the axis. When the radius depends on the angle, the compiler eases it inside the radius range's minimum r_min (a derived slot the bound pass fills in): `r_eff = r_min + (r − r_min)·ρ/r_min`. The surface lies outside r_min, so it is unchanged, the field stays continuous, and the angular term stays bounded by `|∂r/∂θ| / r_min`. (The optics tracer marches inside solids, so this case matters.)
     - `glsl.*` steps: unknown unless the step declares one
   - The scene uses the analytic bound when every node has one, and the measured bound otherwise.
   - The panel shows both. A measured value above the analytic one means a node's bound is wrong.

The scene's bound:

- sets the raymarcher's step scale, replacing the hand-tuned `stepScale` control for shape programs
- feeds the optics contract's `lipschitz` (OPTICS-PLAN.md section 4.2)
- shows as a warning when it is unknown or large

## UI

All structured edits go through the same document layer as the code editor. An edit applies to the current text of `scene.ts`, unsaved editor changes included, and is saved through the workspace backend. There is no second copy of the scene anywhere.

**Commit to source** (Phase S1, all scenes). An overridden uniform or param whose default is a literal gets an action that writes the session value into `scene.ts` and drops the override. Exploration becomes a committed file in one click. Values that come from `preprocess()` can't be committed, and the action says why.

**Feature list.** A panel listing the program's steps in order: name, operation, arguments as fields, references as chips.

- Editing an argument rewrites that literal in place, keeping the author's number formatting style.
- A **uniforms** section shows `uniform()` steps, with the usual override badges.
- Value steps are listed with the steps that use them.
- Opaque statements appear as collapsed code.

**Picking.** The compiler also emits a pick variant of the program: the same code with the winner of every `min`/`max` tracked, and `int mapSceneStep(p)` returning the deepest named shape step whose surface won.

- The viewport draws the pick variant only while the Shape tab is open, so it compiles when the tab opens, not with every structural change elsewhere.
- Clicking the surface selects that step in the list and reveals its line in the code editor.
- Hovering a step in the list highlights its contribution in the viewport.

**Structural edits** (each one a text edit):

- add a step from a palette (inserts a `const` after the selection)
- delete (refused if other steps reference it, listing them)
- rename (identifier rename across the file through the TS AST)
- wrap the selection (union, subtract, translate, ...) in a new step, or wrap one step's value in place
- reorder (within dependency order)
- per value: replace it (a number, an earlier step, a new field or shape), wrap it, unwrap a call, extract it into a step, remove an optional argument; per call: add an option or another argument

**Viewport handles.** Each operation can declare handles:

- translate and rotate gizmos
- radius and height handles on primitives
- the **profile-curve editor**: a 2D panel showing radius against height over the model's silhouette, with draggable control points that rewrite the points array. It arrives in S1 for manifest curves and works on `curve.y` steps from S5.

Dragging updates uniforms live and writes the file on release.

**Node canvas** (Phase S7). The program's steps drawn as a node graph: a third view of the same model and the same selection, beside the feature list and the viewport. Its layout is computed from the code, so it adds nothing to save.

## Phases

### Phase S0: prerequisites

- ~~**WebGL2 / GLSL ES 3.00 everywhere**~~: done 2026-12-08 (needed for uniform arrays and blocks, integer hashing in patterns, and dynamic loops).

### Phase S1: the UI writes code, on today's manifests (done 2026-12-14)

This phase builds the write path on GLSL scenes before any shape language exists. The risky plumbing then ships with a payoff of its own, and it moves session-only state into committed files.

- **A `source-edit` module.**
  - It parses `scene.ts` with the TS AST, finds a node (a uniform's `default`, an array literal), and replaces its span, keeping the author's number formatting.
  - It applies to the current document text, unsaved editor changes included, and saves through the workspace backend.
- **Commit to source** for uniforms and params (see "UI").
- **Manifest curves and the curve editor.**
  - A manifest `curves` block declares profile curves for GLSL scenes, e.g. `curves: { profile: { points: [[0, 1], [0.5, 1], [1, 1]], min: 0.3, max: 1.1 } }`, with `interpolation: 'smooth'` (the default) or `'linear'`.
  - Each curve becomes a GLSL function named by its key (`float profile(float t)`). Each point travels as two hidden scalar uniforms (`profile_t0`, `profile_v0`, ...) holding exactly the file's numbers; tangents are computed in GLSL. The point count is structural.
  - The curve editor drags points with live uniforms and writes the points on release: in place when the count is unchanged, a reprint of the array in its original layout when a point is added or removed.
  - `defaultScene` demonstrates it: its radius is `uSceneRadius * profile(t)`, flat by default.
- **Echo suppression.** The workspace poll recognises a file the app just wrote and doesn't reload it. (It already did: a save updates the persisted copy, so the poll's refresh is a no-op. S1 also made the poll hold back while *any* scene file has unsaved edits, not only the one in the editor.)
- **No recompile for manifest-only edits.** The renderer skips the compile when the composed GLSL is unchanged.

Not in S1: the model's silhouette behind the curve editor (it lands with the S5 handles).

Exit:

- committing a slider value produces a diff that touches only that literal
- one existing design uses a manifest curve, edits it from the panel, and its exported G-code header hashes the edited file

### Phase S2: compiler and vocabulary, text only (done 2026-12-14)

- **The `implicit/shape` runtime module** (`src/shape-runtime/`), standalone, with a tsconfig path alias, type-checked by `npm run check` and `check:workspace`.
- **Spans and step names**: a static analysis of `scene.ts` plus one appended statement (see "Compiler"), not a script-host transformer hook.
- **The IR**, with the vocabulary the three target scenes need: `radial`, `sweep`, `polar`, `cylinder`, `roundCylinder` (outer radius and half-height), `translate`, `union`, `subtract`, `displace`, `clipY`, `thread`, `endFade`, `height`, `angle`, `height01`, `noise.simplex`, `curve.y({ points, halfHeight })`, the field maths plus `neg`, `world`, `glsl.field`.
- **The compiler** (`src/core/shape/compile.ts`):
  - field frames and `world()`
  - every number a slot; the structure hash is the hash of the generated GLSL, so a structural argument is anything that changes the code (strings, array lengths) and no builder needs to mark one
  - value steps, and `uniform()` steps as scene uniforms (the evaluator folds them into the manifest's `uniforms`, so overrides, badges, reset, `preprocess()` and commit-to-source work as for manifest uniforms)
  - `fields` referencing field steps (`fields: { noise: { fn: grain } }`)
  - readable errors: an inline `uniform()`, a reserved uniform name, a wrong argument type, `shape` with a `uniforms` or `curves` block, `shape` with `mapScene` in `scene.glsl`
- **The parity tool**: in the dev server, `await implicitDev.parity('a', 'b')` samples both scenes on the slicer's GPU grid (192² × 96 by default) and reports the largest difference and each scene's measured bound with where it occurs; `implicitDev.bound('a')` measures one scene.
- **Contract and header**: the G-code header records `implicit_generated = <scene>/mapScene fnv1a:<hash>`, and drops the slot values from `implicit_uniforms` (they are scene.ts's own numbers, covered by its hash). `GeometryModule` gains `uniformArrays`; `lipschitz` moved into `GeometryValues`, and a scene body traces with the larger of the study's bound and the scene's.
- **Commit to source** also writes a `uniform()` step's `default`.
- **`src/scenes/twisted_vase`**: a bundled shape-program example (a `curve.y` profile, spiral ribs, a field step for postprocess).

Exit, as measured:

- `lamp_shade`, `threaded_coupler` and `isolator_shade` are shape programs (the isolator's cells through `glsl.field` with `space: 'surface'`). On the parity grid they match their GLSL versions within 2.4e-7, 0 and 1.2e-7 scene units.
- G-code: the isolator's moves match one for one within the last printed digit (0.001 mm). The lamp shade's match the same way except one segment that move merging split in two (the E values sum to the original). `threaded_coupler` cannot be compared: both versions fail to slice at layer 1 with the design's slicer bounds, a problem of the design, and their fields are bit-identical.
- In the coupler, editing a literal, or a number inside opaque code (`const noseDrop = 0.2 * 2`), updated the viewport with no program link; removing a step from a `union` linked once.
- The Light workbench traces a shape scene, and the validation suite passes.

Measured bounds, and why S2 does not feed them to the raymarcher: the coupler and isolator measure about 3. The lamp shade measures 44 at 128² × 64 and 136 at 256² × 192: `pow(sin(πt), 0.68)` has infinite slope at the ends, so the orbit centre and section radius move infinitely fast at the tips (the GLSL version is the same). `twisted_vase` measures about 10, at the axis, where `radial`'s angular term divides by ρ (see "Distance bounds"). A raw sampled maximum would slow those scenes' marching by 10 to 100 times for a defect confined to a few points, so the renderer's step scale and the optics `lipschitz` still come from their existing settings. Choosing the statistic (a percentile, a cap with a warning) is left to S6, next to the analytic bounds.

Known limits: only `scene.ts`'s own consts are named, so steps in a helper module are anonymous and a `uniform()` there is an error; the curve editor does not yet edit `curve.y` steps (S5).

### Phase S3: feature list and picking (done 2026-12-14)

- **The Shape tab** (shape-program scenes only; GLSL scenes don't show it) lists `scene.ts`'s top-level statements in source order (`src/core/shape/features.ts`, `ShapeFeatureList.svelte`):
  - shape steps, 2D sections, fields, value steps (`halfHeight = 1.55`) and opaque code (collapsed to its first line), each with its line number, what reads it, and badges for the scene's `shape:` and manifest fields
  - each argument shown as written: the source text with whitespace collapsed, number literals as inline inputs, references to other consts as chips that select them (a value step's chip shows its value)
  - `uniform()` steps in a collapsed Uniforms group, with their numeric spec (`default`, `min`, `max`, `step`) editable and the usual override reset and commit when a session value is set
- **Literal write-back.** A literal can be dragged (Shift ×10, Alt ÷10), typed, or stepped with the arrow keys.
  - While dragging, the slots it feeds take the new value as session drafts (the "patch only slots fed by a literal" route from "Risks"), so the viewport follows with no evaluation and no compile.
  - On release, the literal's span is replaced through `source-edit` (`setNumberLiteral`, refused if the text there changed) and saved like commit-to-source; the drafts are dropped once the file holds the value.
  - A literal that feeds no slot (a uniform's spec, a number inside a helper call) is written on release without a live preview.
- **Picking.** The pick variant (`compileShapePickProgram`) has the normal program's slots, checked on compile; the renderer's fragment shader takes it under `#define IMPLICIT_PICK`.
  - A click (a press that moves under 4 px) draws one pixel offscreen in readback mode and reads the step back.
  - The selected step and every named shape step below it are tinted orange, a hovered one blue, from a packed `uPickMarks` array.
  - In a union the nearer surface wins; in a subtract the cutter wins where it cuts; a `clipY`'s cut faces belong to the clipping step.
- **Source reveal.** Selecting a step selects its statement in the code editor when the editor is showing; the line number on each row opens it.

Exit, as measured: every editable literal of the three migrated scenes (69 in `threaded_coupler`, 23 in `lamp_shade`, 59 in `isolator_shade`, uniform specs included) was changed by one unit from the panel. Each time, the file's diff was exactly that literal, the restore gave back the identical file, and no program was linked. Picking on the coupler selects `plugBody`, `head`, `nose`, `outer` and `grip` where expected.

### Phase S4: structural edits (done 2026-12-14)

- **The vocabulary as the UI edits it** (`src/core/shape/catalog.ts`): each builder's parameters and their value types (`num`, `shape`, `section`, `vec3`, `string`, options objects…), the templates new calls start from, the wraps for values and shapes, and the palette.
- **Edits** (`src/core/shape/structure-edit.ts`) are pure text edits found through the TS AST, each checked against the text it was planned on:
  - insert, delete (refused while read, naming the readers), rename (every reference, shorthand properties expanded, uniform keys in `uniforms:` objects; refused if `scene.glsl` reads the uniform or a local shadows the name), move (within dependency order), wrap (a new step over the selection; `union`/`subtract` follow the selection order and take over the scene's `shape:`), inline (a step read once), set the scene's shape
  - per value: replace, remove an argument, element or option, append an argument, add an option, extract into a step, set a string. `pitch: 0.2` pointed at the step `pitch`, or an option added as its own name, is written shorthand.
  - every edit ends by bringing the `implicit/shape` import in line with what the file calls, one name at a time in place, so a sorted, wrapped import stays as it was written (an insert then a delete gives back the identical file)
  - typed numbers are written as typed (`0`, `0.1`); dragged ones keep the literal's decimals (S3)
- **Typed tokens** (`features.ts`, now built from the AST): each value in an argument carries a slot (its span, the type that fits there, whether it is a shorthand or removable); call heads list their unwraps and the options and arguments they could still take.
- **Menus** (`src/core/shape/edit-menu.ts`, `ShapeMenu.svelte`): right-click a value, or click an argument's label or a call head, for what may replace or wrap it (only steps declared earlier are offered, as a const cannot be read before it); `+ option` chips on the selected step; `+ Add` opens the palette; the toolbar has rename, ↑ ↓, delete, and an Edit menu (wrap, wrap in place, inline, use as the scene shape). Shift- or ⌘-click selects several steps. Names and texts are asked in the name dialog, which asks again with the reason when a name is refused.
- **New Scene** offers a shape program (only `scene.ts`, one starter `cylinder`) next to the GLSL template, and opens the Shape tab.

Exit, as measured: the `threaded_coupler` plug (seven uniforms with their labels, sections, descriptions and options; `crest`, `ends`, `plugBody`, `head`, `nose`, `plug`) was built from New Scene's starter by 90 DOM events (clicks, context menus, the name dialog, typed numbers), none in the code editor. The plug's statements came out identical to the hand-written ones except the order of one product (`mul(add(coreRadius, 0.02), 2)`, since wrapping puts the wrapped value first), the uniforms identical except `label` before `options` in `handedness` (an added option goes last), and the import a single sorted line. Against a copy of the coupler whose `shape:` is `plug`, `implicitDev.parity` reports a maximum distance difference of 0 in both directions.

### Phase S5: handles (done 2026-12-14)

- **Viewport handles** (`src/core/shape/handles.ts`, `ShapeHandles.svelte`) for the selected shape steps while the Shape tab is open:
  - an axis gizmo (x, y, z arrows) at each `translate`'s moved origin;
  - radius and half-height dots on `cylinder`, `roundCylinder` and `radial`, and half-height on `sweep` and `clipY`, with dashed guides from the shape's centre.

  They are drawn as an SVG over the viewport, re-projected through the renderer's camera each frame, and placed in the scene by the `translate`s above the step on the first path from the scene's shape.
- **What a handle moves.** Each quantity is traced back through `add`, `sub`, `mul`, `div` and `neg` to the number that drives it, with the coefficient between them (`sub(halfHeight, 0.09)` drives the 0.09 at −1; `mul(2, add(coreRadius, 0.02))` the 0.02 at ×2).
  - A literal is preferred to a uniform. Inside a product the factor that is not a bare number is preferred.
  - A literal is previewed through slot drafts and written on release at the drag's resolution (about one screen pixel, as a power of ten), like the feature list's literals.
  - A uniform moves like its slider: a session value, committed from its row.
  - A quantity that depends on the point (a `radial` whose radius is a field of height) gets no handle.
- **Curve editor on `curve.y` steps.** The Shape tab shows S1's curve editor under each curve step whose points are literals. A drag previews the points' slots and the release writes the array (`setPointsArray`: in place when the count holds, reprinted in its layout when a point is added or removed).
- **The silhouette behind it** (`silhouette.ts`): the model's outer radius by height, sampled on the slicer's GPU grid at the current values (96 layers of 96²; at each layer the largest r + |d| over the cells inside), re-measured a quarter second after the values or the file stop changing.
  - It is aligned by the curve's `halfHeight`, so a curve read in the scene's frame lines up with the part it shapes. A curve read inside a `translate` shows offset.
  - It has its own radius scale, labelled in millimetres along the top.
- **Rotate rings and frames** (finished with S6). Handles carry a full frame (`t + s·R·local`) down through `translate`, `rotate` and `scale`, so the dots inside a rotated or scaled shape sit on it and move along its rotated axes. `rotate` gets one ring per angle it names, around that angle's axis as the rotation order places it (z, then Rz·y, then Rz·Ry·x). A ring drag intersects the pointer ray with the ring's plane and writes the angle (degrees, unwrapped, at about a pixel of arc). `mirror` and `repeatPolar` still pass their first copy's handles through (the copy on +x).

Exit, as measured (2026-12-14, rings 2026-12-15): dragging the coupler head's half-height dot wrote only that literal (0.17 → 0.449, and typing 0.17 restored the line). Dragging the vase profile's second point wrote only its value (1.15 → 1.214, restored the same way). Leo's own drags in the same session moved `grip`'s half-height and offset and the vase's `halfHeight` through the handles. On the lantern the rib's x ring sits on the +x rib and its half-height dot runs along the slanted axis; dragging the ring moved the `ribSlant` uniform (18 → 43, a session value). On the gallery, dragging `tilted`'s x ring wrote `x: 30` → `x: 64.6`, and `crown`'s z ring sits on the inner copy, inside `repeatPolar` and the outer `translate`.

### CSG vocabulary (done 2026-12-14)

Added ahead of S6, from the core layer above. Each is a runtime builder, a compiler case (with its pick winner), a catalog entry (palette, wraps, argument menus) and, where it applies, handles:

- **Primitives:** `sphere({ radius })`, `box({ halfSize: [x, y, z], rounding? })` (rounding inside the extents, so no separate `roundBox`), `torus({ radius, thickness })` (ring around y), `cone({ halfHeight, bottomRadius, topRadius })`, `capsule({ radius, halfHeight })` (halfHeight is the outer extent, as for cylinders).
- **Booleans:** `intersect(...shapes)`, and `smoothUnion`, `smoothSubtract`, `smoothIntersect`, which take `{ blend }` first and then the shapes, so the shapes stay a variadic tail as in `union`. `blend` is a distance (the polynomial smooth min), clamped above zero.
- **Transforms and domain operations:** `rotate(shape, { x?, y?, z? })` in degrees, about x, then y, then z; `scale(shape, factor)`, uniform, d(p/s)·s; `mirror(shape, 'x' | 'y' | 'z')`; `repeatPolar(shape, { count })` around y. It takes the minimum of two copies: the one in the point's sector and the nearer neighbour. One copy alone jumps at the sector boundary when the shape is not symmetric about its sector's middle (the lantern's slanted ribs did: a measured gradient of 4.9 at 129°). The count is a slot like any number, so a uniform can drive it.
- **Modifier:** `shell(shape, { thickness })`, |d| − thickness.
- **Handles:** a radius dot for spheres, capsules and the torus (plus a thickness dot on its tube), half-height and both radii for cones, and the three half-sizes for boxes. Handles go through `rotate` and `scale` with the frame (see S5), and through `mirror` and `repeatPolar` on the copy on +x. The booleans and `shell` pass their children's handles through.
- **Examples:** `src/scenes/ribbed_lantern` (printable: cylinder ∩ sphere barrel, torus-carved waist, slanted capsule ribs repeated by a uniform count, smooth-unioned) and `src/scenes/shape_gallery` (every primitive and operator side by side; not for printing).

Exit, as measured: a GPU parity check of `smoothUnion(rotate(box), repeatPolar(translate(capsule)))` against hand-written GLSL (rotation as explicit matrices) gave a maximum difference of 3.6e-7 both ways, which pins the rotation order and the polar sector. The lantern slices in vase mode (341 layers), and every number in the gallery maps to a literal the Shape tab edits.

### Sections, extruded and revolved (done 2026-12-27)

- **Sections:** `rect({ halfSize: [x, y], rounding? })` and `polygon({ points })`, both exact distances; points may be uniforms or fields. A superellipse is a `polygon` with computed points.
- **`extrude(section, { halfHeight })`** caps exactly, where `clipY(sweep(section))` leaves the distance beyond an edge short. **`revolve(section)`** reads the section at (distance from the axis, height), so a polygon is a turned profile.
- **Bounds:** 1 for all four when the section is exact and its numbers constant; a section's own turning bounds a `twist` around it.
- **Checked** on the parity grid: an extruded rect and an extruded square polygon against `box`, a revolved rect against `roundCylinder`, a revolved polygon against `cone`, all within 2.4e-7. Twisted, swept, field-driven and harmonic cases measure below their analytic bounds (1.44 of 1.76, 2.19 of 2.73, 1.26 of 1.60, 1.57 of 1.60).

### More sections, and operations on them (done 2026-12-29)

- **Sections**, all exact distances: `circle`, `ellipse`, `regularPolygon`, `star`, `ring`, `arc` (round ends) and `trapezoid`. Corners start on +x, as `repeatPolar`'s first copy does; `thickness` is to each side, as in `torus` and `shell`; angles are in degrees.
- **Operations** live under `flat`, named after the 3D ones: `flat.translate`, `rotate`, `offset`, `shell`, `union`, `subtract`, `intersect`. The first four keep an exact distance (`offset` inwards and `shell` as far as the 3D ones do), a union is exact outside, and `subtract` and `intersect` give a safe underestimate near the new corners.
- **`sdEllipse`** in the GLSL library now steps along the circles of curvature: the closed form it replaces divides by zero for a circle. Six steps are within 1.4e-7 of a brute-force search in 32-bit arithmetic up to 5:1, and at 20:1 at most 1e-5 too short.
- **Checked** on the parity grid. Stars, regular polygons, trapezoids and a moved and turned star against `polygon`, a revolved circle against `sphere`, an offset rect against a rounded one: within 4.8e-7. Arcs and ellipses against polygons of 60 to 180 sides differ by those polygons' own chord error (at most 2.1e-4). Unions, cuts and intersections of sections equal those of the solids. All 16 field-driven, twisted and swept cases measure below their analytic bounds.
- **Editor:** sections get the same menus as shapes (wrap an argument, wrap in place). An edit that needs a builder whose name a step already has is refused, with the reason.

### Plane, segment and tubes (done 2026-12-29)

- **`plane({ normal, offset? })`** is everything on the side the normal points away from, without end: a cutter for `subtract` and `intersect`. **`segment({ from, to, radius })`** is a rod between two points. **`arcTube({ radius, thickness, angle })`** is part of a torus, centred on +x. **`bezierTube({ from, control, to, thickness })`** follows a quadratic curve. The rod and tubes have round ends, and a constant thickness.
- **Exact:** all four, except inside a tube that bends more tightly than its own thickness, where the distance falls short.
- **The nearest point of the Bézier curve** comes from ten Newton steps from each end. The distance along the curve has at most two minima, and the steps from an end cannot pass the first; the closed form divides by zero when the curve is straight and evenly run. Against a brute-force search in 32-bit arithmetic the largest error is 3.1e-7, over straight, folded-back, hairpin and single-point curves too.
- **Checked** on the parity grid: a tilted plane against a face of a large box, a segment against a turned `capsule`, a full arc against `torus`, a straight Bézier tube against `segment`, within 7.2e-7. Bent ones against 40 to 60 segments differ by those segments' own chord error (at most 4.6e-4). Nine field-driven and twisted cases measure below their analytic bounds.
- **Handles:** an arrow per coordinate at each end and at the control point, a dot for the width, and a dot for a plane's offset along its normal.

### Partial revolve, mirror across a plane, grid repeat (done 2026-12-29)

- **`revolve(section, { angle })`** turns a section only `angle` degrees, centred on +x, with flat ends; from 360 on it closes. Exact when the section is and stays at x ≥ 0. The section is still read once per point.
- **`mirrorAcross(shape, { normal, offset? })`** keeps the side the normal points to and shows it on the other side too, as `mirror` does across an axis. Exact when the shape stays on its side.
- **`repeatGrid(shape, { spacing, count })`** is `repeatLinear` along x, y and z at once: the nearest copy and the next one over on each axis, so two, four or eight reads of the shape for one, two or three axes with more than one copy.
- **Checked** on the parity grid. Partly revolved rects against extruded pie and ring sectors (60° to 300°) differ by those polygons' own chord error (at most 3.2e-4). A mirrored rod against the pair written out, grids against nested `repeatLinear` and against twelve copies written out: within 4.8e-7. Nine field-driven and twisted cases measure below their analytic bounds; an angle that varies with height has a loose one (5.3 for a measured 2.2).

### Round cone, box frame, octahedron, pyramid (done 2026-12-29)

- **`roundCone({ from, to, fromRadius, toRadius })`** is a tapered rod; when one end's sphere holds the other's, only the larger shows. **`octahedron({ radius })`** has its corners on the axes. **`pyramid({ halfHeight, halfWidth })`** stands on a square base. **`boxFrame({ halfSize, thickness })`** is the twelve edges of a box as square bars.
- **Exact** inside and out, except inside a frame's corners, where bars meet (a union, so the distance falls short there).
- **`sdPyramid` and `sdRoundCone`** in the GLSL library were rewritten: the first ignored the base for points inside, the second broke down when one sphere held the other.
- **Checked** on the parity grid against GLSL scenes that measure another way: the distance to the solid's triangles for octahedron and pyramids (flat and tall ones too), a golden-section search along the axis for the round cone, twelve boxes for the frame. All within 9.5e-7. Nine field-driven and twisted cases measure below their analytic bounds.

### Phase S6: analytic distance bounds (done 2026-12-15)

- **`src/core/shape/bounds.ts`** evaluates L at the current values, in the configuration ladder (`resolveSceneConfiguration` returns it as `shapeBound`, with the derived slots it filled in). Each field carries a value range and gradient parts along ρ, y and θ (per radian) and a Cartesian part (world fields, noise); `|∇f| ≤ √(gr² + gy² + (ga/ρ)²) + gc`. The rules are in the file, one per node. Some cases have no bound, each with its reason:
  - `glsl.field`;
  - `div` by a range containing 0;
  - `pow` with an exponent below 1 over a range reaching 0;
  - `polar` harmonics whose amplitude or phase varies in space, or deep enough to reach the section's centre;
  - fields in `rotate` angles, `scale` factors or `repeatPolar` counts that vary.
- **Constants:**
  - Smooth booleans add a quarter of the blend's gradient, which is 0 for a constant blend.
  - `noise.simplex` counts 6.3 per unit of frequency, over a range of ±1.05. `simplexNoise` was the Ashima simplex noise, whose kernels (radius² 0.6) reach past their simplex and leave rare jumps (a measured gradient of 80). It is now psrdnoise (Gustavson and McEwan, 2022), which is continuous: a JS port of it, hill-climbed from the best of 10⁶ random points, peaks at |∇| 6.258 and |n| 1.041. Its pattern differs, so the noise designs were looked over again. With the rotation option (below) the peaks over every angle are |∇| 6.268, |n| 1.043 and |∂n/∂α| 1.040 per radian.
  - `curve.y` slopes are sampled at 1024 points, plus 5%.
- **Wiring:**
  - The renderer's step scale is `0.9 / L`, clamped to [0.01, 1], replacing the Raymarch tab's step scale for shape programs.
  - The optics geometry's `lipschitz` is L, clamped to [1, 64]. That covers the active scene and the scenes a study pins.
  - The measured bound replaces the analytic one when the analytic one is unknown.
  - It is measured 400 ms after the program or values settle, while the Shape tab is open or when there is no analytic bound.
- **The panel** shows L and where it came from, the measured maximum (starred when measured at earlier values) and the step scale. A warning shows when there is no analytic bound (with the node and reason), when the measured check exceeds the analytic bound (with the point), or when L > 8.

Exit, as measured (grid 128² × 96, at the defaults):

| Scene | Analytic L | Check (max) | Fallback | Used |
| --- | --- | --- | --- | --- |
| `ribbed_lantern` | 1 | 1.000 | 1.75 | 1 |
| `shape_gallery` | 1 | 1.000 | 1.49 | 1 |
| `twisted_vase` | 1.81 (r_min 0.49) | 1.47 | 1.87 | 1.81 |
| `threaded_coupler` | 2.26 (r_min 0.32, 0.345) | 1.91 | 2.06 | 2.26 |
| `lamp_shade` | unknown: `pow(…, 0.68)` near 0 | 67.4 at a tip | 4.71 | 4.71 |
| `isolator_shade` | unknown: `glsl.field('bioCellEdgeDistance')` | 1.63 | 2.47 | 2.47 |

Every analytic bound sits above its check. Getting there found two field discontinuities, both fixed in the compiler:
- `repeatPolar`'s sector boundary (see the vocabulary);
- `radial` near the axis, where S2 measured about 10 on the vase (now the r_min ramp).

The lamp marches at a step scale of 0.19 instead of the 0.013 its raw maximum would give, and renders cleanly.

### After S6: noise options, polar sections, examples (2026-12-15)

- **Noise options.** `noise.simplex` takes three more options; `simplexNoise(x, period, alpha)` is the GLSL behind them:
  - **`period`:** tiles it per axis, in noise units. Whole numbers only: psrdnoise's lattice is body-centred cubic with a unit cube, so only integer shifts map it onto itself.
  - **`rotation`:** in degrees, turns every gradient towards a fixed pseudo-random perpendicular, so the pattern flows continuously.
  - **`around`:** samples it at (N·θ/2π, s·y, s·ρ) with an x period of N, so it closes around the axis without a seam.

  Bounds: around gives the parts (gr, gy, ga) = 6.3·(s, s, N/2π), which only `radial` can use, since it knows a minimum radius. A rotation that varies in space adds 1.05·|∇α| (α in radians). Periods and `around` must be whole and constant, or there is no bound. The JS port's period checks: tiling exact to 1e-14, no jumps.
- **`polar` sections with harmonics** ease off inside their smallest radius R_min = r_lo·(1 − Σ|A|), a derived slot as for `radial`. That gives them a bound: √(1 + (R′/R_min)²) with R′ = max|r|·Σ|A|·k.
- **`sweep`'s twist term** is now |∂d/∂a|·|spin·φ′|. It was |q|·|spin·φ′| out to the slicing box's corner. Turning the section moves q along its own angle, so only the section's angular slope converts it into distance: 0 for a circle, R′ for a polar section. On `swept_star` this takes L from 6.37 to 2.63 (measured 2.05). Stress copies measured 9.72 and 10.85 against bounds of 12 and 13.5: one at the sliders' extremes; one with three deep lobes, a radius varying with height and two turns of orbit.
- **Examples** (`src/scenes/`), each sliced or rendered in the browser. With the three before them they use every shape, operator and pattern field, though not `world()` or all of the plain field maths:

  | Scene | Shows | L (analytic / measured max) |
  | --- | --- | --- |
  | `flow_vase` | `around` noise with a height-driven `rotation`; a curve profile; `endFade`; a `fields` entry read by the `oscillating-normal` postprocess | 2.57 / 1.47 |
  | `knurled_tumbler` | ridged noise (`1 − |n|`) tiled around and twice up (`period`), reshaped by a `rotation` uniform | 1.94 / 1.40 |
  | `swept_star` | `sweep` of a `polar` section (5 and 10 harmonics) with a curve radius, orbit, spin; `clipY` caps | 2.63 / 2.02 |
  | `threaded_jar` | `height01`, `smoothstep`, `mix` shoulder, a masked `thread`; millimetre `params` turned into model scale and the pitch uniform by `preprocess` | 3.92 / 1.51 |
  | `cell_vase` | a seam-safe Voronoi in `scene.glsl` called by `glsl.field(…, { space: 'surface' })`; the measured fallback | measured 4.82 (max 2.98) |

  `threaded_jar` (451 layers at 90 mm) and `flow_vase` (401 layers, with its postprocess step) slice without errors. The L column is as first computed; the height bands below lowered several of them.

### Height bands (2026-12-15)

One L for the whole scene let one steep region slow every ray. `threaded_jar` showed it: its shoulder and its thread band never overlap, but interval arithmetic added their slopes (3.92 against a measured 1.51).

- **Bounds per band.** `bounds.ts` runs the bound pass again over each of 32 horizontal bands of the slicing box. Each band's L holds over its band, so the largest of them is also the scene's L, often below the whole-box pass.
- **Saturating ops.** For the bands to differ, interval ops must notice a band lying beyond their edges:
  - `smoothstep` with constant edges evaluates its cubic over the band's t range, constant outside the edges;
  - `min`, `max` and `clamp` return the winning input when the ranges do not overlap;
  - `curve.y` takes its slope over the t range it is read at.
- **Stepping** (`gl/step-bands.ts`, shared by the viewport's `marchStep` and the tracer's `optBodyStep`):
  - inside the slicing box, a step is d times 1/max(L of the band and its two neighbours);
  - the step is capped to end before the nearest band whose L is larger than that. The cap is at least one band high, so a march never stalls at a band edge;
  - outside the box, the scene's L applies, as before.
- **Check.** The measured bound records its largest difference quotient per band (`bandMax`). The Shape panel warns when one exceeds the bound the march uses there; `implicitDev.bound(id)` lists any such bands as `overruns`. None of the shape-program scenes, bundled or private, has any.

| Scene | L before | L now | Bands |
| --- | --- | --- | --- |
| `threaded_jar` | 3.92 | 2.24 | 1–2.24 |
| `threaded_coupler` | 2.26 | 2.26 | 1.62–2.26 |
| `flow_vase` | 2.57 | 2.50 | 1.44–2.50 |
| `swept_star` | 2.63 | 2.40 | 2.26–2.40 |
| `twisted_vase` | 1.81 | 1.75 | 1.27–1.75 |
| `knurled_tumbler` | 1.94 | 1.93 | 1.53–1.93 |

March steps per viewport pixel that hits the model (full-window default view, counted with a temporary shader hack):

| Scene | Before | Now |
| --- | --- | --- |
| `threaded_jar` | 38.8 | 13.1 |
| `threaded_coupler` | 23.8 | 19.2 |
| `flow_vase` | 25.3 | 22.0 |
| `twisted_vase` | 18.0 | 14.8 |
| `swept_star` | 25.2 | 22.6 |
| `knurled_tumbler` | 19.8 | 18.3 |

On `threaded_jar`, rays that ran out of steps fell from 25,185 to 740. The light tracer, on First light following `threaded_jar`:
- **Diffuse wall:** 7.6 M photons/s without bands against 11.9 M/s with them. The photons lost to the step limit fell from 0.010% to 0.0010%, and the receiver centre agreed within its error.
- **Absorbing wall:** about 47 M/s either way, with identical readings: there, photons end on their first hit.

The validation suite passes.

### Migrating the private designs (2026-12-15)

Every private design is now a shape program (twelve of them; one keeps a `scene.glsl` for the `glsl.field` helper it calls). Each was checked against its old GLSL with the parity tool or, where the field was meant to change (a `radial` in place of a displaced cylinder, a per-axis scale), by comparing where the two fields change sign over millions of samples. The angle-reading ones became `radial` bodies and gained an analytic bound in place of the measured one. Each design that needed something new added it to the vocabulary:

- **`axisDistance`:** length(xz) in the using shape's frame, beside `height` and `angle` (rings on a disc).
- **`scale(shape, [x, y, z])`:** the distance is multiplied by the smallest factor, which keeps it a bound. A factor may be a field (a noise swell), but then there is no analytic bound. Handles stop at a per-axis scale.
- **`twist(shape, { rate })`:** degrees per unit of height, turning as `rotate`'s y does. Its bound multiplies the child's by the largest singular value of its Jacobian, (t + √(t² + 4)) / 2 with t = rate·ρmax. ρmax is the whole frame's radial reach, so a strong twist on a shape far from the axis inflates the bound of everything it is unioned with. A twist belongs on a vase, near the axis (ribbed_lantern shows it).
- **`roundUnion`, `roundSubtract`, `roundIntersect`:** circular fillets of `radius` (IQ's round booleans), nearer a true distance than the smooth ones. Their bound is √2 times the larger input's, which the gallery's samples reach.

Things a GLSL scene can do that a migration has to notice:
- **`p.xz *= rot2(a)` multiplies a row vector:** it turns the point by -a, the opposite of `rot2(a) * p.xz`.
- **`uFrameModulo` and `uTime` are preview-only:** the slicer reads frame 0. Shape programs have no clock, so an animation there is dropped.
- **Engine uniforms (`uScale`, `uLineWidth`) become `preprocess()` outputs:** preprocess sets shape uniforms from params and the resolved slicer settings.

When sampling fields directly for a check, note that the sampler clamps uniforms to their slider range.

### Phase S7: node canvas (planned 2026-12-20, done 2026-12-21)

The largest programs now have 25 to 28 named steps (`noise_tower_parts`, `shape_gallery`, `threaded_coupler`), the point at which a list gets hard to follow. Almost everything the canvas needs already exists:

- **The model.** The feature list gives each step its role, op, line, `reads` and `usedBy`, and each argument as tokens with a typed `ValueSlot`. A `ref` token with `step: true` in a field's tokens is an edge into that argument.
- **The edits.** `valueMenu`, `stepMenu`, `addMenu`, `paletteMenu` and `applyShapeEdit` are pure. Literal dragging goes through slot drafts.
- **The session.** `createShapeSession` holds the selection, hover, pick and reveal-in-code. The canvas reads and writes the same state.

**Design:**

- **One node per top-level `const`, not per call.** Nested calls (`add(coreRadius, mul(crest, threadDepth, ends))`) stay inside the node as the feature list's token row. The graph is then the file's own DAG, and "extract to step" is how an inline expression becomes a node.
- **Ports are argument rows.** Each `ShapeFeatureField` is an input row, and each node has one output typed by its role (shape, section, field). An edge goes into the argument that reads the step, not just into the node.
- **Uniforms and value steps are chips by default.** They already show as ref chips with their value. Drawn as nodes, they would add a fan of edges to every step that reads them. A toolbar toggle shows them as nodes.
- **Opaque statements and helper functions** are grey nodes with their first line of code. Their `reads` edges still show.
- **The layout is computed and never stored.** It is a small layered layout:
  - columns come from the longest path to the leaves, with the root on the right;
  - within a column, nodes are ordered by the barycentre of their neighbours, with ties broken by source order;
  - nodes have a fixed width and one line per argument (truncated, with the full text on hover), so heights follow from the field count and the layout never measures the DOM;
  - positions animate between edits so the eye can follow a change.
- **A custom SVG/HTML canvas, not Svelte Flow.** Since positions are computed, Svelte Flow's main strengths (draggable nodes, stored positions, a minimap) go unused. The canvas only needs pan, zoom and port dragging, and a custom one adds no dependency and is styled like the rest of the app.
- **Placement: a view of the editor column.** Code and graph are both views of `scene.ts`, and the viewport stays visible for picking and handles:
  - in the wide layout, the editor column header gets a **Code | Graph** switch;
  - in the narrow and medium layouts, the dock switch becomes **Parameters | Code | Graph**.

**G1: read-only canvas, selection kept in step.**

- **`src/core/shape/graph.ts`** (pure):
  - `buildShapeGraph(list, { showValues })` returns nodes, ports and edges, each edge `{ from, to, field }`;
  - `layoutShapeGraph(graph)` returns positions and edge routes (cubic paths);
  - both are cached per `ShapeFeatureList`, like the feature list itself.
- **`src/components/shape-graph/ShapeGraph.svelte`**:
  - an SVG layer for edges and absolutely placed HTML nodes;
  - pan and zoom by wheel and drag, and a fit button;
  - the view is kept per scene for the session only.
- **The `args` and `tokens` snippets** of `ShapeFeatureList.svelte` move into a shared `ShapeArgs.svelte`, so the list and the canvas show arguments the same way.
- **Workspace store:** `DockPane` gains `'graph'`, and the editor column gains an `editorView` of `'code' | 'graph'`.
- **Selection and picking:**
  - clicking a node selects it, and shift-click extends the selection;
  - hovering a node highlights its step in the viewport;
  - a viewport pick selects the node and pans it into view;
  - double-clicking a node (or its line badge) reveals the step in the code editor.
- **Gating:** `shapePanelOpen` in `App.svelte` becomes "Shape tab open, or graph showing", so the pick variant and the handles stay live while the canvas is on screen.
- **Exit:** every bundled and private shape program renders with no overlapping nodes, and the selection stays in step between canvas, list and viewport.

**G2: editing inside nodes.** This matches what the feature list already does, with no new kind of edit:

- literal scrubbing in place (`ShapeLiteral`, slot drafts, commit on release);
- value menus on argument rows, and the add-option and add-argument buttons;
- right-clicking a node opens `stepMenu`: delete, rename, wrap, inline, set root;
- right-clicking empty canvas opens `paletteMenu`, which inserts after the selected step.

**G3: wiring by dragging.**

- **Dropping an output on an argument row** writes a `replace` with the step's name. During the drag, only the rows whose slot type fits are highlighted: a field into `num`, a shape into `shape`, a section into `section`.
- **A new `connect` edit in `structure-edit.ts`.** A const declared after its reader would fail at runtime because it isn't initialised yet. So when the source step comes after the consumer, `connect` moves the source and the steps it depends on above the consumer. It refuses when that would make a cycle, and names the cycle.
- **Dragging an edge off its row:**
  - an optional option or extra variadic argument is removed with `remove-item`;
  - a required argument opens its value menu instead, because it can't be left empty.
- **Dropping an output on empty canvas** offers the operations that take that type (`SHAPE_WRAPS`, and the builders whose first argument fits). The choice is a `wrap` edit.

**G4 (only if a design needs it):** show an inline call as a temporary sub-node, with "extract" as the action that makes it a step.

**Validation:**

- `npm run check` and `npm run build` after each phase.
- A manual pass:
  - `shape_gallery` and `noise_tower_parts`, for readability and fit;
  - a round of edits made through the canvas, checking that each diff of `scene.ts` touches only the expected spans;
  - picking from the viewport.
- `implicitDev.graph(id)` in the dev console dumps the layout and reports overlapping nodes, which also covers the private scenes.
- When the canvas ships: the AGENTS.md architecture map, and this plan's status.

**As built (2026-12-21).** G1 to G3 shipped as designed, with these choices made along the way:

- **Files:** `core/shape/graph.ts` (model, layout, `outputFits`, `upstreamOf`, the dev report), `components/shape-graph/ShapeGraph.svelte`, `components/inspector/ShapeArgs.svelte` (rows, inline and graph layouts of the same tokens). The step chips and literals' styles moved to `styles.css`, with `--pick-selected` and `--pick-hovered` on `:root`.
- **Layout:** after the first placement in source order, three sweeps (right to left by the rows each node feeds, then left to right by the outputs feeding it) order each column and pull nodes level with their neighbours. A node never moves above the one before it in its column, so nodes cannot overlap. Positions tween over 220 ms.
- **Navigation:** scroll pans and pinch (or ⌘/Ctrl/Alt with the wheel) zooms, as on a trackpad; −, + and the zoom percentage (fit) in the toolbar. A scene seen for the first time is fitted.
- **Adding arguments:** rows have a fixed height, so a node's missing options and extra arguments sit behind a **+** in its header rather than in a row of buttons.
- **Wiring:**
  - Dropping an output on a node's header appends it as another argument of a variadic call (`union`, `smoothSubtract`…), also through `connect`.
  - `connect` is `{ name, span, expected, mode: 'replace' | 'append' }`. It writes the reference, then moves the source and the steps below the consumer that it reads to just above the consumer. A cycle is refused with its chain (`a reads b reads a`). Rows whose step the dragged one reads are never highlighted.
  - Dragging an edge off its row and dropping it anywhere but that row detaches it. Dropping it on another row does not re-route it; drag from the other step's output for that.
  - An output dropped on empty canvas: a shape or section gets the one-input `SHAPE_WRAPS` (a `wrap` edit), a number gets `VALUE_WRAPS` as a new field step after it (an `insert`), from `outputMenu` in `edit-menu.ts`.
- **Check:** `implicitDev.graph()` reports every shape-program scene (bundled and workspace), with chips and with value nodes; `implicitDev.graph(id)` adds the node boxes. All 20 (8 bundled, 12 private) lay out with no overlapping nodes. `shape_gallery`: 26 nodes, 50 edges, 4 columns, 1308 × 1517.

### Later

- **Shape programs as light-study bodies** (done 2026-12-16, OPTICS-PLAN *Shape bodies*).
  - A `study.ts` imports `implicit/shape` and passes a shape to `shapeBody()`; the geometry library on the core side compiles it, so optics still sees only GLSL and the import rule holds.
  - The bound comes from `evaluateShapeBound` over the body's box; the validation bodies that are primitives now use it.
- **WGSL backend**, if the renderer or slicer moves to WebGPU. The IR makes this a second codegen target, not a rewrite of scenes. Only hand-written `glsl.*` helpers would need translating.
- **More vocabulary, one design at a time:** still missing from the core layer is `bend`, which is not an exact distance. `offset(shape, { distance })` and `elongate(shape, { x, y, z })` came on 2026-12-29; both keep their shape's bound. `repeatLinear(shape, axis, { spacing, count })` came with the Sun workbench (2026-12-27): the nearest copy and the next one over, as `repeatPolar` does, so it keeps its shape's bound.
- **A tighter twist bound** (done 2026-12-20). `bounds.ts` keeps a second bound per shape: its angular slope |∂d/∂θ| about the frame's y axis. That is 0 for a solid of revolution (bar its parameters' angular slopes), the surface's reach from the axis for an exact distance (a box, or a constant move or turn of a primitive), passed through frames that turn with the axis, and combined like L. A twist's stretch is the largest |(g_xz, g_y + k·∂d/∂θ)| with ∂d/∂θ at most both ρ|g_xz| and that slope, so a shape near the axis twists cheaply: a twisted 0.6 × 0.3 bar at 90° per unit, in a radius-1 box, went from 2.60 to 1.52 (measured 1.16); a capsule 0.6 off the axis from 2.60 to 2.48 (measured 1.59). `ribbed_lantern`'s ribs sit at the wall, where a twist really is as steep as ρ says, so it keeps 1.40 (measured 1.19). `noise_fold` scales by a field, so it has no analytic bound to tighten.

## Risks

| Risk | Mitigation |
| --- | --- |
| Generated GLSL is slower than hand-written | Parity scenes double as benchmarks; the compiler shares DAG nodes; profile before optimizing |
| Round-trip edits mangle formatting | Edits are span replacements, never reprinting; literal formatting keeps the author's precision |
| The editable subset feels restrictive | Anything outside it still runs; the UI only shows it read-only |
| Evaluating `scene.ts` on every drag frame is too slow | Transpiling and evaluating a short file takes milliseconds; throttle to one evaluation per frame and measure in S2. Fallback: patch only slots fed by a literal during the drag, and evaluate at release |
| Uniform array size limits | Slots are packed into `vec4` arrays; past about 200 vectors, a uniform block |
| Analytic distance bounds are loose, making marching slow | Measured bounds come first; analytic bounds are per node, so the loose ones are visible; tighten the worst offenders first |
| Field frames surprise authors | One rule (the frame of the shape that uses the field), with `world()` as the one exception |
| The computed graph layout jumps on every edit | Ties are broken by source order, so an edit moves only the nodes near it; positions animate between layouts |
| Two ways to write a scene | Both feed the same `mapScene` slot; GLSL is the escape hatch, not a competitor |

## Decisions

1. **Module:** `implicit/shape`, next to `implicit/scene` and independent of it, so studies can import it later.
2. **One way per scene kind:**
   - Shape programs declare uniforms with `uniform()` steps and curves with `curve.y` steps.
   - The manifest's `uniforms` and `curves` blocks are for GLSL scenes only.
   - The builder is named `uniform()` so it doesn't collide with the manifest's `params`.
3. **No bulk migration:** an existing GLSL scene becomes a shape program only when it's being worked on anyway.
