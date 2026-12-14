# AGENTS.md

Context and working agreements for anyone (human or agent) making changes to this repository.

## What This Project Is

Implicit is a browser-based studio for designing implicit surfaces (SDF-style GLSL scenes), previewing them with realtime raymarching, and slicing them directly into vase-mode G-code. The whole pipeline runs in the browser: WebGL2 for rendering and GPU-assisted slicing, TypeScript for toolpath construction, postprocessing, and G-code emission.

The product vision is **code-first, reproducible fabrication**: scene source files and their configuration should be a complete, committable record of how a printable artifact was produced. The UI is an exploration and verification surface, not the source of truth.

## Working Agreements

1. **This is a personal project with exactly one user.** There are no external consumers, no API stability promises, and no migration burden to carry.
2. **Backwards compatibility is a non-goal.** When a design improves the project, break the old format and delete the legacy path in the same change. Do not add compatibility shims, dual-format parsers, deprecation cycles, or "v1/v2" branches. Stale scenes or scripts get migrated by hand (there are about a dozen of them).
3. **Reproducibility beats convenience.** Anything that affects the final G-code should be expressible in committed source files. Session-only UI state is fine for exploration, but never as the only home for print-relevant configuration.
4. **Prefer deleting code over keeping it "just in case".** Dead branches, unused fallbacks, and parsing for retired formats should be removed when found.
5. **Keep heavy compute out of the UI layer.** Rendering, slicing, and shader composition live in plain TypeScript modules under `src/core/`; Svelte components only wire state and actions.

## Commands

```
npm run dev      # Vite dev server on port 3000 (required for filesystem document sync)
npm run check    # svelte-check + TypeScript — primary static validation
npm run check:workspace  # type-check the IMPLICIT_WORKSPACE folder's manifests/scripts
npm run build    # production build — second validation gate
```

There is no test framework. Validation is `npm run check`, `npm run build`, plus a manual smoke pass in the dev server: switch scenes, edit shader source, edit a postprocess script, slice/export, check the toolpath overlay.

## Architecture Map

- `src/scenes/<id>/` — **a scene is a folder** (bundled defaults; private scenes live in the workspace folder, see below): `scene.glsl` (the implicit surface, `mapScene(vec3 p)`) plus an optional `scene.ts` orchestration manifest (`defineScene({...})` from `implicit/scene`) declaring uniforms, params, fields, profile curves, slicer config, a pure `preprocess()` for computed defaults, and the postprocess pipeline. Uniform declarations and curve functions (`src/core/curves.ts`) are injected into the GLSL from the manifest. The inspector writes back into `scene.ts` through `src/core/source-edit.ts`, which replaces the span of one node and never reprints the file: committing a session value as a default, and the curve editor.
- `src/scene-runtime/` — the `implicit/scene` module (tsconfig path alias): `defineScene`, `usePostprocess`, manifest normalization, and all authoring types. Scene manifests are type-checked by `npm run check` and evaluated at runtime via the script host.
- `src/shape-runtime/` — the `implicit/shape` module (tsconfig path alias): shape-language builders (`radial`, `sweep`, `union`, fields, `uniform()`...) returning IR nodes. A scene with `defineScene({ shape })` is a shape program: `src/core/shape/compile.ts` compiles it to GLSL (`mapScene`, one function per shape step), every number becoming a slot of the packed `uniform vec4 uShapeSlots[]` so value edits upload instead of recompiling; `src/core/shape/steps.ts` names IR nodes after their consts and records source spans; `scene.glsl` is optional there and holds helpers for `glsl.field` steps. `src/core/shape/parity.ts` is the parity tool (`implicitDev.parity(a, b)` in the dev console). The Shape inspector tab is the feature list (`src/core/shape/features.ts`, `src/components/inspector/ShapeFeatureList.svelte`): literals edit in place through `setNumberLiteral`, dragging previews through slot drafts, and while the tab is open the viewport draws the program's pick variant (`compileShapePickProgram`, `IMPLICIT_PICK` in `renderer.frag.glsl`) so a click selects the step under it. Structural edits (add, delete, rename, move, wrap, inline, and replacing, adding or removing a value) are pure AST text edits in `src/core/shape/structure-edit.ts`, offered by `edit-menu.ts` from the vocabulary in `catalog.ts`; every edit re-syncs the `implicit/shape` import.
- `src/core/script-host.ts` — shared in-browser TS compile/eval (`ts.transpileModule` + `new Function` with a `require` shim) for manifests and postprocess scripts.
- `src/core/scene-manifest.ts` — evaluates a scene folder's TS modules into a normalized manifest (supports scene-local `./module` imports).
- `src/core/shader-pipeline.ts` — module-level scene registry (folders + manifests) and shader composition by substituting `__SCENE_GLSL__`-style placeholders in templates from `src/shaders/`.
- `src/core/postprocess-registry.ts` — generic script registry plus pipeline resolution (manifest steps -> resolved transforms with effective params).
- `src/core/toolpath-postprocess.ts` — pipeline executor: builds the `transform(context)` context, runs steps in order, validates returned points.
- `src/studio-controller.ts` — facade between UI and core. Owns the session side of the **configuration ladder** (slicer defaults -> printer/filament presets -> manifest slicer block -> `preprocess()` -> sparse session overrides; the ladder itself is `resolveSceneConfiguration()` in `src/core/scene-configuration.ts`) and the per-scene override maps; emits the reproducibility header (`IMPLICIT_BLOCK_*`) into exported G-code.
- `src/core/renderer.ts` — realtime raymarch viewport (WebGL). `src/core/slicer.ts` — GPU contour sampling, toolpath build, move merging, G-code emission; largest and most performance-sensitive file.
- `src/core/toolpath-preview/` — the sliced toolpath as it appears in the viewport: `build.ts` turns points into per-segment typed arrays and one colour channel per quantity (speed, flow ratio, layer height, feature type, any scene field a postprocess script sampled), `renderer.ts` draws them as instanced camera-facing bead ribbons with depth, `color-ramps.ts` defines the ramps once for both the shader's lookup texture and the DOM legend, `domain.ts` measures ramp ranges over whatever layer range is visible. `src/core/preview.ts` hosts the stacked canvases; `src/core/slicer/preview-points.ts` splices the brim and solid-bottom fill (generated inside the G-code builder) back into the previewed point stream.
- `src/optics/` — the Light workbench (OPTICS-PLAN.md): a spectral forward light tracer over the scene SDFs. `geometry/contract.ts` is the only thing optics knows about geometry; `src/core/scene-geometry.ts` is the one bridge that turns scenes into those modules (the active scene as a feed, any scene by id through `SceneGeometryLibrary` for a study's `pinnedScene()`, both resolved by the pure configuration ladder in `src/core/scene-configuration.ts`), and `src/core/study-library.ts` the one that evaluates study files into the `StudyCatalog` optics reads. **Import rule:** nothing under `src/optics/` imports the slicer, the studio controller, `shader-pipeline.ts`, manifests or `scene-runtime` (the GL helpers in `src/core/gl/` are fine). `world/` resolves a study's bodies and composes them into the trace shader (each module's globals prefixed per body by `glsl-rename.ts`); `tracer/` runs the trace, splat and fold passes and the viewport overlay; `sensors/` turns tallies into lux and errors; `light-session.ts` owns the progressive loop; `study/runtime.ts` is the `implicit/study` module (tsconfig path alias): `defineStudy`, the world builders, `analytic` helpers. The UI lives in `src/components/optics/`, lazy-loaded through `light-mode.ts`. After changing anything under `src/optics/`, press **Run validation suite** in the Light panel: it runs every `validation-*` study to its photon budget and reports each check's deviation in σ (pass within 3σ).
- `src/studies/<id>/study.ts` — **a light study is a folder** (bundled examples and validation cases; workspace studies overlay them per file): `defineStudy({...})` with params, a pure `build({ params, scene })` returning the traced world, optional `checks()` against analytic expectations, and optional `results()` reporting measured figures (benchmarks).
- `src/postprocess-scripts/*.ts` — generic toolpath scripts exporting `controls` + `transform(context)`, referenced from manifests via `usePostprocess(id, params)`.
- `src/core/bambu/` — Bambu `.gcode.3mf` packaging: `zip.ts` (minimal ZIP writer, deflate via `CompressionStream`), `md5.ts` (the sidecar hash the printer validates; WebCrypto has no MD5), `gcode-stats.ts` (filament/duration/layer counts re-read from the emitted G-code), `png.ts` + `thumbnail.ts` (plate preview rasterised from the G-code's XY extrusion moves — the WebGL viewport has no preserved drawing buffer to capture), `package.ts` (assembles the OPC parts). `connection-kind.ts` names the two send backends.
  **Bambu Connect's importer is unforgiving and fails silently.** It requires `Metadata/slice_info.config`, `Metadata/model_settings.config` *and* `Metadata/project_settings.config` — missing any one makes it abandon the import with no error shown. It then finds the G-code via the plate's `gcode_file` key and reads `thumbnail_file` unguarded (omitting it throws `Cannot read properties of undefined (reading 'split')`), and reads `filament_ids` and `print_compatible_printers` from project settings unguarded. `print_compatible_printers` entries must match `Bambu Lab (.*) 0.`, i.e. `Bambu Lab P1S 0.4 nozzle`. These constraints were read out of Connect's own bundle; keep `package.ts` in step with them.
- `src/ui/bambu-handoff.ts`, `src/app/bambu-send.ts` — the Bambu send path: write the plate into a File System Access folder, then open Bambu Connect on its absolute path via `bambu-connect://import-file`. Bambu gates third-party print starts behind Bambu Connect unless the printer is in LAN-only + Developer Mode, so this route is what keeps cloud features working. The absolute path cannot be read from a directory handle, so it is configured by hand and cross-checked against the handle's folder name.
- `src/ui/handle-store.ts` — IndexedDB persistence for File System Access directory handles, shared by the workspace folder and the Bambu handoff folder.
- `src/printers/*.json`, `src/filaments/*.json` — bundled printer and filament presets, referenced by id from manifests. Bambu targets add `bambuModelId` (printer) and `bambuType`/`bambuTrayInfoIndex`/`densityGramsPerCm3` (filament).
- `src/ui/`, `src/components/` — Svelte 5 UI: inspector schema (override badges + reset), document sync, workspace store, panels.
- **Workspace folder** — everything file-based (scenes, postprocess scripts, printer and filament presets) has two layers: the bundled defaults compiled from `src/` via `import.meta.glob`, and a workspace folder with the same layout (`scenes/`, `postprocess-scripts/`, `printers/`, `filaments/`, `studies/`) laid over them by the `mergeWithBundled*` helpers in each core registry (same id: workspace wins; scenes overlay per file). The public repo keeps only a few example scenes (`defaultScene`, `sphere`, and `light_trap` for the light-trap benchmark study) and the generic scripts; Leo's designs live in a private sibling repo (`../implicit-designs`) that is never referenced from this one. `src/ui/workspace-backend.ts` is the contract (`listContents()` + saves), implemented by `src/ui/dev-server-backend.ts` (vite file API) and `src/ui/local-folder-backend.ts` (File System Access API for the static build). App.svelte polls `listContents()` and applies changes per kind, skipping a kind whose editor holds unsaved edits.
- `vite.config.ts` — also hosts the dev-server file API (`GET /__implicit_api/workspace`, `PUT /__implicit_api/scenes/<id>/<file>`, `PUT /__implicit_api/postprocess-scripts/<file>`; studies are read-only there) over the folder named by `IMPLICIT_WORKSPACE` (env or gitignored `.env.local`; default `src/`). `npm run check:workspace` (`scripts/check-workspace.mjs`) type-checks that folder against `implicit/scene` and `implicit/study`. Without the dev server the app is read-only on bundled sources unless a folder is connected (no browser-draft storage; files are the only source of truth).

## Conventions

- TypeScript everywhere, explicit interfaces for cross-module contracts, 4-space indentation (`vite.config.ts` is the 2-space exception).
- WebGL2 only, GLSL ES 3.00 only (`#version 300 es` on the first line of every template; scene GLSL is ES 3.00). No WebGL1 fallbacks.
- Defensive parsing at boundaries: user-authored content (GLSL metadata, scripts, stored JSON) is parsed with `unknown`-typed payloads and normalization helpers that return `null` on bad input rather than throwing.
- User script failures must surface as readable status messages in the UI, never as silent fallbacks.
- Untracked scratch output goes to `.tmp/`.

## Planning Documents

Design history and direction live in markdown at the repo root. Read before large structural changes:

- `REFACTOR-PLAN.md` — modularization plan (App.svelte shrink, service extraction, document layer dedup).
- `FRONTEND-RETHINK.md` — UI direction: viewport-first workstation layout.
- `SCENE-ORCHESTRATION-PLAN.md` — current phase: scene = GLSL + TS orchestration module pair.
- `SHAPE-AUTHORING-PLAN.md` — shape programs: a TS shape language in `scene.ts` compiled to GLSL, edited by a UI that rewrites the code (code stays the source of truth).
- `OPTICS-PLAN.md` — Emergent: a light-simulation workbench (spectral light tracer over the scene SDFs, sensors, studies), behind a geometry-contract boundary.
