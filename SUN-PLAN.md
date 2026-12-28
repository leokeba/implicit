# Sun workbench

The open scene as a structure at its real size, standing on level ground at a real place under the sun of a real moment, with the ground as the picture. Built for large sculptures whose layers of slats, bars or meshes draw moving interference patterns with their shadows.

## What decides whether a pattern shows

- **The sun is a disc, 0.53° wide.** A shadow cast from a distance `D` along the sunbeam has a soft edge `0.0093 · D` wide, 9 cm at 10 m. Slats closer together than about 1.34 of those widths (as the sun sees them) lose over half their contrast on the ground. The panel's *Finest pattern* is that limit for the top of the structure.
- **Interference bands outlive the slats that make them.** Two layers with pitches `p` and `q` give bands `p·q / (q − p)` apart. What blurs a band is mostly the gap between the layers, so a pair of fine screens high up can lose its slats on the ground and still draw wide, clean bands.
- **Bands magnify motion.** As the sun moves, the upper layer's shadow slides over the lower one's in proportion to the gap; the bands run `p / (q − p)` times faster (or so, by which layer is finer). A wider gap gives faster and softer bands.

## How it works

- **`src/sun/solar-position.ts`**: Meeus' solar coordinates with refraction, good to about 0.01°; sunrise, highest point and sunset.
- **`src/sun/site.ts`**: the manifest's `site` block: `latitude`, `longitude`, `timeZone`, `elevationM`, `heightM` (real height of the slicing box, which sets the scale), `bearingDeg` (where the scene's +Z faces; +X is a quarter turn clockwise from it), `date`, `time`, `sky`, `groundReflectance`, `person` (the 1.75 m figure stands `beside` the structure or in the `middle` of its floor). The floor of the slicing box is the ground. Panel edits are session settings until *Save to scene.ts* writes them (`setManifestBlock` in `source-edit.ts`).
- **`src/sun/daylight.ts`**: lux from sun and sky after the IES daylight equations, clear or partly cloudy. They are averages, some 20 % off on a given day.
- **`src/sun/sun-renderer.ts`, `shaders/`**: every pixel averages random samples; each follows a ray from the eye and asks one point of the limb-darkened sun and one direction of the sky whether the structure is in the way. Shadows are therefore as soft as the real ones, from any height. Geometry comes through the optics contract (`src/optics/geometry/contract.ts`), read as a solid, with its distance bound per height band.
- **Motion** (`sun-session.ts`): the sun's average reaches back only as far as the sun moves 0.08°, so slow playback is free of grain, and fast playback lowers the resolution to keep its samples. The sky's average keeps going, as the sky does not move.
- **Check:** `await implicitDev.sun()` compares with NREL's published example, the exact half shadow of an edge, slats at and below the blur's limit, and the sky at the foot of a wall. Run it after changing anything in `src/sun/`.

Example scene: `sun_screens`, two slat roofs.

## Left out

- The ground is level and evenly coloured: no terrain, map or aerial picture, no neighbouring buildings.
- Structures are opaque and matt. Light they reflect onto the ground is missing, and the sky is evenly bright.
- No long exposures (a day's light added up) and no video export.
