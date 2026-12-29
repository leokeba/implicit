import type { Shape } from '../../shape-runtime';
import type { GeometryBounds, Vec3 } from '../geometry/contract';
import { spectralPeak, type SpectralValue } from '../spectra/materials';
import type { SpectralBand } from '../spectra/spectra';

/** Everything the tracer needs besides the followed scene's module. All lengths in mm, y up. */
export interface LightWorld {
    /** Up to MAX_BODIES bodies, ids unique; at most one follows the scene. Empty for an empty world. */
    bodies: BodySpec[];
    /**
     * Up to MAX_EMITTERS sources. Each photon leaves one of them, chosen with
     * probability ∝ its in-band flux, so every photon carries equal weight.
     */
    emitters: EmitterSpec[];
    /** Up to MAX_PLANE_SENSORS planes (at most MAX_SLICES of them slices) and at most one far field, ids unique. */
    sensors: SensorSpec[];
    /** The medium filling the world outside the bodies (haze); null: clear air. */
    air: MediumSpec | null;
    trace: TraceSettings;
    /**
     * Keep every body's light in the irradiance grids, whether the camera
     * pass needs them or not, for the picture that follows a moving camera
     * (trace.frag.glsl, "The camera pass"). The session sets it; a study does not.
     */
    liveView: boolean;
}

/** Bodies one world can hold; each adds its module to the trace shader. */
export const MAX_BODIES = 8;
/** Emitters one world can hold (OPT_MAX_EMITTERS in trace.frag.glsl). */
export const MAX_EMITTERS = 16;
/** Plane sensors the trace shader can hold, slices included (OPT_MAX_PLANES in trace.frag.glsl). */
export const MAX_PLANE_SENSORS = 6;
/**
 * Slices (transparent planes) one world can hold: a trace pass writes a
 * segment's crossings plus a terminal event, at most OPT_EVENT_OUTPUTS (5);
 * a camera takes two of them, and its irradiance grid one more
 * (eventOutputsNeeded). GPUs with fewer than 8
 * draw buffers hold fewer (LightTracer.eventOutputs).
 */
export const MAX_SLICES = 4;
/** Bins per side of one sensor; keeps the stacked atlas inside any GPU's texture limit. */
export const MAX_SENSOR_BINS = 512;

export type BodyFormRequest = 'printed' | 'solid';

/** What one surface does with the light that hits it. Shares are numbers, or curves over wavelength. */
export type SurfaceMaterial =
    | { kind: 'absorber' }
    | { kind: 'lambert'; reflectance: SpectralValue }
    | { kind: 'mirror'; reflectance: SpectralValue }
    /**
     * A Phong lobe about the mirror direction whose intensity halves
     * `spreadDeg` away from it (cos^e, e = ln ½ / ln cos spread). Directions
     * the lobe sends under the surface are absorbed, so grazing light
     * reflects a little less than `reflectance`.
     */
    | { kind: 'glossy'; reflectance: SpectralValue; spreadDeg: number }
    /**
     * A clear interface into the body's interior, refractive index `ior` at
     * 587.6 nm (the d line) and Abbe number `abbe` for its dispersion (null:
     * none). Light reflects or refracts by Fresnel's equations, totally
     * reflected beyond the critical angle, and crosses the `interior` medium
     * inside (null: clear).
     */
    | { kind: 'dielectric'; ior: number; abbe: number | null; interior: MediumSpec | null }
    /**
     * A thin translucent wall (a printed vase wall, paper, opal sheet) as one
     * event on either face: the photon reflects diffusely with probability
     * `reflectance`, crosses with `transmittance` (leaving the far face
     * straight on, or diffusely for the `diffusion` share), and is absorbed
     * otherwise. Angle-independent. Only on sheets and printed walls.
     */
    | { kind: 'thinSheet'; reflectance: SpectralValue; transmittance: SpectralValue; diffusion: number };

/**
 * A homogeneous medium: light travelling through it is scattered at
 * `scatteringPerMm` (Henyey-Greenstein, `anisotropy` g from -1 back to 1
 * forward, 0 even) and absorbed at `absorptionPerMm`, each a number or a
 * curve over wavelength.
 */
export interface MediumSpec {
    scatteringPerMm: SpectralValue;
    absorptionPerMm: SpectralValue;
    anisotropy: number;
}

/** Wavelengths of the Fraunhofer d, F and C lines, nm: the Abbe number's. */
const ABBE_D_NM = 587.6;
const ABBE_F_NM = 486.1;
const ABBE_C_NM = 656.3;

/**
 * Cauchy's n(λ) = A + B / λ² (λ in µm) through n_d = `ior`, with
 * n_F − n_C = (n_d − 1) / abbe; B = 0 without an Abbe number.
 */
export function cauchyCoefficients(ior: number, abbe: number | null): { a: number; b: number } {
    if (abbe === null) {
        return { a: ior, b: 0 };
    }
    const inverseSquare = (nm: number): number => 1 / (nm * 1e-3) ** 2;
    const b = (ior - 1) / (abbe * (inverseSquare(ABBE_F_NM) - inverseSquare(ABBE_C_NM)));
    return { a: ior - b * inverseSquare(ABBE_D_NM), b };
}

/**
 * Several materials on one body: the study's GLSL ES 3.00 function
 * `int <entry>(vec3 p)` names the region of each surface point, p in the
 * body's local mm (placed, before any module scale), and region k takes
 * `materials[k]` (indices outside the list clamp to it). The function reads
 * the float `uniforms` by name, like a glslBody.
 */
export interface RegionMaterials {
    kind: 'regions';
    glsl: string;
    entry: string;
    uniforms: Record<string, number>;
    materials: SurfaceMaterial[];
}

export type BodyMaterial = SurfaceMaterial | RegionMaterials;

/** Surface materials one world can hold, over all bodies and regions (OPT_MAX_MATERIALS in trace.frag.glsl). */
export const MAX_MATERIALS = 16;

/** A body's surface materials in region order: one, or one per region. */
export function bodySurfaceMaterials(material: BodyMaterial): SurfaceMaterial[] {
    return material.kind === 'regions' ? material.materials : [material];
}

/**
 * What fills a body with a dielectric surface: its first dielectric
 * material's index and medium. Null for an opaque body.
 */
export function bodyInterior(material: BodyMaterial): Extract<SurfaceMaterial, { kind: 'dielectric' }> | null {
    return bodySurfaceMaterials(material).find((surface): surface is Extract<SurfaceMaterial, { kind: 'dielectric' }> => surface.kind === 'dielectric') ?? null;
}

/**
 * A body's placement: local coordinates (mm) are rotated by `rotateDeg`
 * (about X, then Y, then Z) and then moved by `translateMm`.
 */
export interface BodyTransform {
    translateMm: Vec3;
    rotateDeg: Vec3;
}

export type BodySource =
    /** The scene open in the studio, read as its printed wall or as a solid. */
    | { kind: 'scene'; form: BodyFormRequest }
    /**
     * A scene named by id, resolved from its files whatever is open: the
     * manifest's defaults with `uniforms`, and the line width `beadMm` when
     * there is one, set on top.
     */
    | { kind: 'pinnedScene'; sceneId: string; form: BodyFormRequest; uniforms: Record<string, number>; beadMm: number | null }
    /**
     * A study's own GLSL ES 3.00 module, in mm: global functions and consts
     * defining `float <entry>(vec3 p)`, reading the float `uniforms` by name.
     * `boundsMm` encloses the material, in local coordinates; with a
     * `shellMm`, the body is a sheet of that thickness centred on d = 0
     * instead of the solid d < 0.
     */
    | {
        kind: 'glsl';
        glsl: string;
        entry: string;
        uniforms: Record<string, number>;
        boundsMm: GeometryBounds;
        shellMm: number | null;
    }
    /**
     * A study's shape program (`implicit/shape`), in mm, compiled on the core
     * side with its analytic bound; `helpers` holds the GLSL its
     * `glsl.field` steps call. `boundsMm` and `shellMm` as for 'glsl';
     * `lipschitz` is the declared bound, null when none was.
     */
    | {
        kind: 'shape';
        shape: Shape;
        helpers: string;
        boundsMm: GeometryBounds;
        shellMm: number | null;
        lipschitz: number | null;
    };

export interface BodySpec {
    id: string;
    source: BodySource;
    material: BodyMaterial;
    transform: BodyTransform;
    /** Declared Lipschitz bound of the field; sphere-tracing steps are scaled by its inverse. */
    lipschitz: number;
}

/** The emitted spectrum's shape; its scale comes from the power. */
export type SpectrumSpec =
    /** A grey body: Planck's shape at the given temperature. */
    | { kind: 'planck'; temperatureK: number }
    /** Hot tungsten: Planck's shape times tungsten's spectral emissivity at the given temperature. */
    | { kind: 'tungsten'; temperatureK: number }
    /** A phosphor-converted white LED, parametric: a blue pump plus a broad phosphor band tuned to the CCT. */
    | { kind: 'whiteLed'; cct: number }
    /** A measured spectrum: relative power per nm at increasing wavelengths (nm), linear between them, none beyond. */
    | { kind: 'measured'; points: Array<[number, number]> };

export type PowerSpec =
    /** Electrical input and the share of it leaving as radiation (all wavelengths). */
    | { kind: 'electrical'; electricalW: number; radiatedFraction: number }
    /** Luminous flux, lm. */
    | { kind: 'luminous'; lumens: number }
    /** Radiant flux inside 360–830 nm (whatever band the study traces), W. */
    | { kind: 'radiant'; inBandW: number };

interface EmitterBase {
    spectrum: SpectrumSpec;
    power: PowerSpec;
}

export type EmitterSpec =
    /** A straight filament: Lambertian emission from a tube's side. */
    | (EmitterBase & { kind: 'tube'; a: Vec3; b: Vec3; radiusMm: number })
    /**
     * A coiled filament: a wire of radius `radiusMm` wound on a helix of
     * centreline radius `coilRadiusMm` around the axis from a to b, advancing
     * `pitchMm` per turn. Lambertian from the wire's surface; it shadows
     * (and absorbs) its own light between turns.
     */
    | (EmitterBase & { kind: 'helix'; a: Vec3; b: Vec3; radiusMm: number; coilRadiusMm: number; pitchMm: number })
    /**
     * A bent filament: a wire of radius `radiusMm` along a circular arc of
     * centreline radius `arcRadiusMm` around `center`, starting in the
     * direction `uAxis` and turning towards `vAxis` (orthonormal) by
     * `sweepDeg`. Lambertian from the wire's surface; the bend catches a
     * little of its own light.
     */
    | (EmitterBase & { kind: 'arc'; center: Vec3; uAxis: Vec3; vAxis: Vec3; arcRadiusMm: number; sweepDeg: number; radiusMm: number })
    /** A small Lambertian sphere: isotropic overall (validation V1). */
    | (EmitterBase & { kind: 'sphere'; center: Vec3; radiusMm: number })
    /** A flat Lambertian disc emitting from its front face (LED die, validation V2 and V6). */
    | (EmitterBase & { kind: 'disc'; center: Vec3; normal: Vec3; radiusMm: number })
    /**
     * A body's whole surface, glowing evenly (the same luminance everywhere)
     * and Lambertian: both faces of a sheet or printed wall, the outside of a
     * solid. The body keeps its material for the light that hits it.
     */
    | (EmitterBase & { kind: 'surface'; body: string });

/**
 * The area an emitter's light leaves from, mm²: its radiance is P / (π A).
 * A tube's side, a disc's front, a wire's surface along its centreline;
 * null for a body surface, whose area is not known in advance.
 */
export function emittingAreaMm2(emitter: EmitterSpec): number | null {
    if (emitter.kind === 'surface') {
        return null;
    }
    const wire = (length: number) => 2 * Math.PI * emitter.radiusMm * length;
    switch (emitter.kind) {
        case 'tube':
            return wire(Math.hypot(emitter.b[0] - emitter.a[0], emitter.b[1] - emitter.a[1], emitter.b[2] - emitter.a[2]));
        case 'helix': {
            const axis = Math.hypot(emitter.b[0] - emitter.a[0], emitter.b[1] - emitter.a[1], emitter.b[2] - emitter.a[2]);
            // Each turn runs 2π R around while advancing one pitch.
            return wire(axis * Math.hypot((2 * Math.PI * emitter.coilRadiusMm) / emitter.pitchMm, 1));
        }
        case 'arc':
            return wire((emitter.arcRadiusMm * emitter.sweepDeg * Math.PI) / 180);
        case 'sphere':
            return 4 * Math.PI * emitter.radiusMm ** 2;
        case 'disc':
            return Math.PI * emitter.radiusMm ** 2;
    }
}

/** Emissive bodies one world can hold (each samples its own cell list). */
export const MAX_SURFACE_EMITTERS = 4;

/** `count` points (at least 2) along an arc emitter's centreline, from its start to its end. */
export function arcPoints(arc: Extract<EmitterSpec, { kind: 'arc' }>, count: number): Vec3[] {
    const sweep = (arc.sweepDeg * Math.PI) / 180;
    return Array.from({ length: Math.max(2, count) }, (_, index) => {
        const theta = (sweep * index) / (Math.max(2, count) - 1);
        const cos = Math.cos(theta) * arc.arcRadiusMm;
        const sin = Math.sin(theta) * arc.arcRadiusMm;
        return [0, 1, 2].map((axis) => arc.center[axis] + arc.uAxis[axis] * cos + arc.vAxis[axis] * sin) as Vec3;
    });
}

/** The Phong exponent e whose lobe cos^e α halves at `spreadDeg` (the glossy material). */
export function glossExponent(spreadDeg: number): number {
    return Math.log(0.5) / Math.log(Math.cos((spreadDeg * Math.PI) / 180));
}

export type SensorSpec = PlaneSensorSpec | FarFieldSensorSpec | CameraSensorSpec | HeatSensorSpec | GlowSensorSpec;

/** Sensors one world can hold, of every kind (OPT_MAX_SENSORS in the shaders). */
export const MAX_SENSORS = 8;

/**
 * The power a body absorbs, W per m² of its surface, on its surface and
 * inside it. Binned around the vertical axis of the body's own box (from
 * local +X towards +Z) and up its height; whatever lies in one bin's wedge
 * (a wall, a floor under it) is taken together. A wall's or sheet's area
 * counts once, not once per face. With `trace.band: 'thermal'` it includes
 * the infrared.
 */
export interface HeatSensorSpec {
    kind: 'heat';
    id: string;
    body: string;
    /** Around × up. */
    bins: [number, number];
}

/**
 * How bright a body's surface looks: the light leaving one of its faces
 * diffusely (reflected, let through, or its own), as the mean luminance over
 * all directions, cd/m². Light going straight through a wall shows what is
 * behind it and is not counted. Binned as HeatSensorSpec is.
 */
export interface GlowSensorSpec {
    kind: 'glow';
    id: string;
    body: string;
    /** The face of a wall or sheet it watches; a solid has only an outside. */
    side: 'outside' | 'inside';
    /** Around × up. */
    bins: [number, number];
}

/**
 * A rectangle binned u × v. `absorb`: it absorbs photons from both sides and
 * records their illuminance. The other modes make it a slice, transparent:
 * photons cross it and go on, so they can register on several sensors.
 * `irradiance` records the illuminance of the light crossing it from its
 * front (the side the normal faces); `fluence` records the fluence rate of
 * the light crossing it either way (each crossing weighted by 1 / |cos θ|),
 * the light through a point from all directions per unit of cross-section,
 * so a slice through a fixture maps where its light goes.
 */
export type PlaneMode = 'absorb' | 'irradiance' | 'fluence';

export interface PlaneSensorSpec {
    kind: 'plane';
    id: string;
    mode: PlaneMode;
    center: Vec3;
    normal: Vec3;
    uAxis: Vec3;
    vAxis: Vec3;
    sizeMm: [number, number];
    bins: [number, number];
}

/**
 * Photons leaving the world, binned by direction in the photometric C-γ
 * system: γ from 0° (straight down, −Y) to 180° (up) in equal steps, C around
 * the vertical from +X (C0) towards +Z (C90). Bin edges sit on whole
 * multiples of the step, so C0, C90, C180 and C270 lie between bins.
 */
export interface FarFieldSensorSpec {
    kind: 'farField';
    id: string;
    gammaBins: number;
    cBins: number;
}

/**
 * A pinhole camera seeing the world lit, by light tracing (OPTICS-PLAN.md
 * Phase 4): the emission points, every diffuse or glossy hit, the far face
 * of every thin-sheet crossing and every scattering in hazy air but a
 * photon's first are connected to it by a shadow ray; a camera pass adds
 * the emitters seen through mirrors, dielectrics and clear sheets (a pinhole
 * cannot be reached through them), the diffuse surfaces seen that way
 * through an irradiance grid the photons fill, and the light scattered in
 * hazy air straight from the emitters along each pixel's ray. Each pixel holds the mean luminance
 * (cd/m²) and colour over its solid angle. Glossy surfaces seen through them
 * stay dark, and sensors do not show.
 * Axes: `forward` into the picture, `right` and `up` along its edges.
 */
export interface CameraSensorSpec {
    kind: 'camera';
    id: string;
    position: Vec3;
    forward: Vec3;
    right: Vec3;
    up: Vec3;
    /** How far ahead its target lies, mm: the point the picture orbits about. */
    distanceMm: number;
    /** Vertical field of view, degrees; the horizontal one follows from the aspect of `resolution`. */
    fovDeg: number;
    resolution: [number, number];
}

export interface TraceSettings {
    maxBounces: number;
    /** Stop refining after this many photons. */
    photonBudget: number;
    seed: number;
    /** The wavelengths traced: 360–830 nm, or on to 50 µm for the heat a hot source radiates. */
    band: SpectralBand;
    /** Aim a share of the emitted photons at this sphere (OPTICS-PLAN.md Phase 3); null: none. */
    portal: PortalSpec | null;
}

/**
 * Portal importance sampling: each photon leaves towards the sphere with
 * probability `share` (uniform in the cone it subtends), else by the
 * emitter's cosine law, and carries the weight p_cos / p_mix. Unbiased for
 * any sphere; efficient when the sphere covers the opening light escapes by.
 */
export interface PortalSpec {
    center: Vec3;
    radiusMm: number;
    /** Share of the photons aimed at the portal, 0 < share < 1. */
    share: number;
}

/** Atlas width × height of a sensor's bins: u × v for planes, around × up for a body's heat or glow, C × γ for the far field, pixels for a camera. */
export function sensorBinGrid(sensor: SensorSpec): [number, number] {
    if (sensor.kind === 'plane' || sensor.kind === 'heat' || sensor.kind === 'glow') {
        return [sensor.bins[0], sensor.bins[1]];
    }
    if (sensor.kind === 'camera') {
        return [sensor.resolution[0], sensor.resolution[1]];
    }
    return [sensor.cBins, sensor.gammaBins];
}

/** Events one trace pass can write per photon, at most (trace.frag.glsl OPT_EVENT_OUTPUTS). */
export const MAX_EVENT_OUTPUTS = 5;

/** Whether a surface sends light back diffusely: what an irradiance grid stores (Lambert, a thin sheet's diffuse faces). */
export function isDiffuseSurface(surface: SurfaceMaterial): boolean {
    return surface.kind === 'lambert'
        || (surface.kind === 'thinSheet' && (spectralPeak(surface.reflectance) > 0 || spectralPeak(surface.transmittance) * surface.diffusion > 0));
}

/** Whether photons leave this surface's light in its body's irradiance grid. */
export function keepsIrradiance(surface: SurfaceMaterial, liveView: boolean): boolean {
    return isDiffuseSurface(surface) || (liveView && surface.kind === 'glossy');
}

/**
 * Whether the camera pass needs the irradiance grids (trace.frag.glsl, "The
 * irradiance grids"): a camera, a surface it sees through or in (a mirror, a
 * dielectric, a thin sheet's clear share), and a diffuse surface it can see
 * that way. The live picture needs them for any surface that scatters light.
 */
export function irradianceGridNeeded(world: Pick<LightWorld, 'bodies' | 'sensors' | 'liveView'>): boolean {
    if (!world.sensors.some((sensor) => sensor.kind === 'camera')) {
        return false;
    }
    const surfaces = world.bodies.flatMap((body) => bodySurfaceMaterials(body.material));
    if (world.liveView) {
        return surfaces.some((surface) => keepsIrradiance(surface, true));
    }
    const specular = surfaces.some((surface) => surface.kind === 'mirror'
        || surface.kind === 'dielectric'
        || (surface.kind === 'thinSheet' && spectralPeak(surface.transmittance) * (1 - surface.diffusion) > 0));
    return specular && surfaces.some(isDiffuseSurface);
}

/** Event outputs one trace pass needs: one per slice, two with a camera, one for the irradiance grids, one for glow sensors, one terminal. */
export function eventOutputsNeeded(world: Pick<LightWorld, 'bodies' | 'sensors' | 'liveView'>): number {
    const slices = world.sensors.filter((sensor) => sensor.kind === 'plane' && sensor.mode !== 'absorb').length;
    const cameras = world.sensors.filter((sensor) => sensor.kind === 'camera').length;
    return slices + 2 * cameras + (irradianceGridNeeded(world) ? 1 : 0) + (world.sensors.some((sensor) => sensor.kind === 'glow') ? 1 : 0) + 1;
}
