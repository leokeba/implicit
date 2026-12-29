#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

// Trace pass (OPTICS-PLAN.md section 4.9): one fragment is one photon. It
// leaves one of the emitters (chosen ∝ its in-band flux), bounces off the
// bodies up to uOptMaxBounces times and ends in exactly one terminal event.
//
// A photon carries four wavelengths, evenly spaced through its emitter's
// spectrum from one random draw, and a weight for each; they share its path.
// Their mean is the photon's weight: 1, or p_cos / p_mix under portal
// sampling. Where a surface or a medium treats the four differently, the
// photon's fate is drawn from their weighted mean and each weight is scaled
// by its own share of it, so the mean stays and every wavelength stays
// unbiased. Grey materials leave the four equal. Only dispersive refraction
// sends them apart: there one is kept, drawn by weight, with all of it.
//
// The tracer is a wavefront over persistent photon slots: each fragment is
// a slot, and its photon's state (position, direction, weights, next
// segment) carries from one pass to the next through ping-pong targets
// (its wavelengths are drawn again from its launch's random numbers). A pass resumes the slot's photon, or once it has ended launches
// the slot's next one, up to uOptLaunchQuota launches. It writes up to
// uOptEventsUsed events, each four uints: the event's code and bin (code +
// 256 · bin; the code packs the kind and the sensor, kind + 16 · (sensor
// index + 1)), its weight (float bits), and its CIE XYZ per weight, over 2,
// as 16-bit fractions. OPT_NO_EVENT in the first marks no event. Crossing a transparent plane (a slice) and being
// seen by the camera are events that do not end the photon. A pass traces
// whole segments while their events fit; the world uses one output per
// slice, plus two with a camera (the emission point and one hit per
// segment), plus one for the irradiance grid when the camera pass reads it,
// plus one for the terminal event, so each pass finishes at least one
// segment. Launch i of slot s draws its random numbers
// as batch i, photon s of a single-pass tracer, so a world without slices
// (every photon ends in the pass it was launched in) traces as before.
//
// Everything is in millimetres, y up. The bodies (the followed scene, a
// study's own GLSL) are sphere-traced together through the minimum of their
// fields; the composer prefixes each module's globals and generates
// optModuleField(body, p). The emitters, the sensor planes and the world
// boundary are intersected analytically. A photon crossing the boundary
// lands on the far-field sensor, when the world has one, binned by its
// direction in C-γ: u = C / 360° from +X towards +Z, v = γ / 180° from −Y.

__GEOMETRY_GLSL__

// Event kinds; keep in step with EVENT_KINDS in tracer/events.ts.
const int OPT_EVENT_SENSOR = 0;
const int OPT_EVENT_BODY = 1;
const int OPT_EVENT_ESCAPED = 2;
const int OPT_EVENT_EMITTER = 3;
const int OPT_EVENT_BOUNCES = 4;
const int OPT_EVENT_LOST = 5;
const int OPT_EVENT_MEDIUM = 6;
const int OPT_EVENT_CROSSING = 7;
const int OPT_EVENT_CAMERA = 8;
const int OPT_EVENT_GRID = 9;
const int OPT_EVENT_GLOW = 10;   // light leaving a body's face, in its glow sensor
const uint OPT_NO_EVENT = 0xffffffffu;

const float OPT_PI = 3.14159265358979;
const float OPT_INF = 1e30;
const int OPT_MAX_STEPS = 768;
const float OPT_STEP_OVERLAP = 0.9;    // how much of the next point's clearance a long step counts on (optLongStep)
const float OPT_LONGEST_STEP = 4.0;    // in safe steps
const float OPT_HIT_EPS = 0.002;   // mm, from the surface, to first order (optSurfaceStep)
// The longest step optSurfaceStep takes near a surface (mm): beyond about
// this far, a field's first-order expansion is no longer trusted.
const float OPT_SURFACE_REACH = 0.05;
const float OPT_RAY_EPS = 1e-4;    // mm, minimum analytic hit distance
const int OPT_SENSOR_STRIDE = 16;
const float OPT_COIL_EPS = 1e-4;   // mm, hit tolerance on the coil's wire
const int OPT_COIL_STEPS = 160;
#define OPT_MAX_PLANES 6
#define OPT_MAX_SENSORS 8
#define OPT_MAX_BODIES 8
#define OPT_MAX_EMITTERS 16
#define OPT_MAX_MATERIALS 16
// Emissive bodies: the cell list's texture width, and the shell points a
// launch may try before it gives up (counted as lost).
#define OPT_SURFACE_CELL_WIDTH 1024
#define OPT_SURFACE_TRIES 256
// The cell pass writes one cell per texel of a target this wide.
#define OPT_CELL_PASS_WIDTH 512
// The irradiance grid's target width, and its ended-photon counters (keep in
// step with IRRADIANCE_WIDTH and IRRADIANCE_COUNTERS in light-tracer.ts).
#define OPT_IRR_WIDTH 2048
#define OPT_IRR_COUNTERS 64
// Local bounds: the bound pass's target width, the samples it takes per
// cell (a 4 × 4 × 4 jittered lattice) and the bounds texture's width (keep
// in step with LOCAL_PASS_WIDTH and LOCAL_BOUNDS_WIDTH in light-tracer.ts).
#define OPT_LOCAL_PASS_WIDTH 512
#define OPT_LOCAL_SAMPLES_PER_AXIS 4
#define OPT_LOCAL_BOUNDS_WIDTH 1024

uniform int uOptSeed;
uniform int uOptLaunchQuota;    // photons each slot launches in the run
uniform int uOptEventsUsed;     // event outputs this world uses: its slices + 1, at most OPT_EVENT_OUTPUTS
uniform int uOptGridWidth;

// The state the previous pass left.
uniform sampler2D uOptStateA;   // xyz: position (mm), w: the first wavelength's weight
uniform sampler2D uOptStateB;   // xyz: direction, w: the second's
uniform sampler2D uOptStateC;   // x: -1 once ended, else next segment + 512 · (the body it is inside + 1, 0 in the air) + 8192 · passes the photon has run (below 512) + 2²² when it has just come off that body's surface; y: photons launched so far; zw: the third's and fourth's weights

uniform sampler2D uOptSpectrumCdf;    // BAND_BINS + 1 wide: a row per emitter (r: its CDF at the bin's start, gba: CIE XYZ at the bin's centre), then a guide row per emitter: where the search for a share of its spectrum starts
uniform vec4 uOptBand;               // the band's bins in nm (optBandNm; spectra.ts bandShape)
uniform int uOptBandBins;
// Materials and media that depend on wavelength: one texel per bin of the band, a row
// per surface material (reflectance, transmittance), then one per body's
// medium and one for the air's (scattering, absorption, per mm).
uniform sampler2D uOptSpectra;
uniform vec3 uOptEmissionXyz;         // CIE XYZ per in-band watt, all emitters mixed

// Per emitter, packed four vec4s each.
uniform int uOptEmitterCount;
uniform vec4 uOptEmitterA[OPT_MAX_EMITTERS];     // xyz: tube or coil axis start, sphere / disc / arc centre; w: wire, sphere or disc radius
uniform vec4 uOptEmitterB[OPT_MAX_EMITTERS];     // xyz: tube or coil axis end, arc start direction; w: coil or arc, radius of the wire's centreline
uniform vec4 uOptEmitterN[OPT_MAX_EMITTERS];     // xyz: disc front, arc sweep direction; w: coil, axial advance per turn; arc, sweep (rad)
uniform vec4 uOptEmitterInfo[OPT_MAX_EMITTERS];  // x: kind (0 tube, 1 sphere, 2 disc, 3 coil, 4 arc, 5 body surface); y: cumulative share of the flux; z: own share; w: emitting area, mm² (0: not seen by the camera pass)
// A body surface (kind 5) packs A: its cell grid's origin (body-local mm) and
// cell size; B: the grid's cells per axis and the shell half-width ε; N: the
// first entry and count of its cells in uOptSurfaceCells, and the body.
uniform sampler2D uOptSurfaceCells;               // R32F, OPT_SURFACE_CELL_WIDTH wide: cell indices, every emissive body's in turn

// The cell pass (uOptCellPass > 0, which keys its random numbers) marks which
// cells of one body's grid can hold shell points, instead of tracing.
uniform int uOptCellPass;
uniform int uOptCellBody;
uniform vec3 uOptCellOrigin;
uniform float uOptCellSize;
uniform vec3 uOptCellDims;
uniform float uOptCellEps;

#ifdef OPT_LOCAL_BOUNDS
// Local bounds (a world with a body whose bound is large; see optLocalInvBound).
// The bound pass (uOptLocalPass = 1) measures, per cell of one body's grid,
// the largest gradient of its field at a jittered lattice of points, instead
// of tracing. The tracer widens each cell's figure to its neighbours' and by
// a margin (light-tracer.ts) into uOptLocalBounds.
uniform int uOptLocalPass;
uniform int uOptLocalBody;
uniform vec3 uOptLocalOrigin;
uniform float uOptLocalCell;
uniform vec3 uOptLocalDims;
uniform sampler2D uOptLocalBounds;                // R32F, OPT_LOCAL_BOUNDS_WIDTH wide: 1 / L per cell, every body's grid in turn
#endif

uniform int uOptPlaneCount;
uniform int uOptPlaneSensor[OPT_MAX_PLANES];  // index in the world's sensors
uniform vec3 uOptPlaneCenter[OPT_MAX_PLANES];
uniform vec3 uOptPlaneNormal[OPT_MAX_PLANES];
uniform vec3 uOptPlaneU[OPT_MAX_PLANES];
uniform vec3 uOptPlaneV[OPT_MAX_PLANES];
uniform vec2 uOptPlaneHalfSize[OPT_MAX_PLANES];
uniform int uOptPlaneMode[OPT_MAX_PLANES];    // 0 absorbs, 1 irradiance from the front (transparent), 2 fluence (transparent)
uniform int uOptFarFieldSensor;               // index in the world's sensors, -1 for none
uniform ivec2 uOptSensorBins[OPT_MAX_SENSORS]; // each sensor's bins, u × v

// The camera (a pinhole), seen by light tracing: the emission point and each
// diffuse or glossy hit send their light to it along a shadow ray.
uniform int uOptCameraSensor;                 // index in the world's sensors, -1 for none
uniform vec3 uOptCameraPos;
uniform vec3 uOptCameraForward;
uniform vec3 uOptCameraRight;
uniform vec3 uOptCameraUp;
uniform vec2 uOptCameraTan;                   // tangents of the half field of view, horizontal and vertical
uniform float uOptCameraPixelArea;            // one pixel on the image plane at distance 1
// The camera pass: one sample per camera pixel, for what the camera sees
// through mirrors, dielectrics and thin sheets (light tracing cannot reach
// a pinhole through them).
uniform int uOptCameraPass;
uniform int uOptCameraPassIndex;              // keys the pass's random numbers
uniform ivec2 uOptCameraSize;                 // pixels
// The live picture (see "The camera pass"): 1 while a camera pass draws it,
// and 1 throughout a run that offers it, whose grids then hold glossy
// surfaces' light too.
uniform int uOptLivePass;
uniform int uOptLiveView;
// 1 while a camera pass draws what each pixel sees, for the denoiser.
uniform int uOptGuidePass;
uniform float uOptCameraTarget;               // distance to the point the camera looks at, mm

// The irradiance grids (see "The irradiance grids"), one per body with a
// diffuse surface (uOptIrrGridA and B below), their patches one after the
// other, then OPT_IRR_COUNTERS counters of ended photons.
uniform int uOptIrrOn;
uniform int uOptIrrPatches;
uniform sampler2D uOptIrrTally;               // (ΣwX, ΣwY, ΣwZ, Σ(wY)²) per patch

#if OPT_BODY_COUNT > 0
// Per body. Local = rows · (p − translate), in mm; the module reads local / scale.
uniform vec3 uOptBodyTranslate[OPT_BODY_COUNT];
uniform vec3 uOptBodyRow0[OPT_BODY_COUNT];
uniform vec3 uOptBodyRow1[OPT_BODY_COUNT];
uniform vec3 uOptBodyRow2[OPT_BODY_COUNT];
uniform float uOptBodyScale[OPT_BODY_COUNT];       // module units to mm
uniform vec3 uOptBodyMin[OPT_BODY_COUNT];          // local mm: the box the material is kept in
uniform vec3 uOptBodyMax[OPT_BODY_COUNT];
uniform vec3 uOptBodyWorldMin[OPT_BODY_COUNT];     // world mm, around the placed box
uniform vec3 uOptBodyWorldMax[OPT_BODY_COUNT];
uniform int uOptBodyForm[OPT_BODY_COUNT];          // 0 solid, 1 printed wall, 2 sheet
uniform float uOptShellHalfThickness[OPT_BODY_COUNT];
uniform float uOptFloorThickness[OPT_BODY_COUNT];  // printed wall only, 0 = open bottom
// A body's surface materials are uOptBodyMaterialCount entries from
// uOptBodyMaterialBase; its region function (optBodyRegion) picks one.
uniform int uOptBodyMaterialBase[OPT_BODY_COUNT];
uniform int uOptBodyMaterialCount[OPT_BODY_COUNT];
uniform int uOptMaterial[OPT_MAX_MATERIALS];          // 0 absorber, 1 lambert, 2 mirror, 3 glossy, 4 dielectric, 5 thin sheet
uniform float uOptReflectance[OPT_MAX_MATERIALS];     // for a spectral one, its scale: a mean over wavelength
uniform int uOptSpectral[OPT_MAX_MATERIALS];          // 1: reflectance and transmittance come from uOptSpectra
uniform float uOptGlossExponent[OPT_MAX_MATERIALS];   // glossy: e of the cos^e lobe
uniform vec2 uOptTransmission[OPT_MAX_MATERIALS];     // thin sheet: transmittance, and the share of it leaving diffusely
uniform float uOptStepScale[OPT_BODY_COUNT];       // 1 / Lipschitz bound
uniform int uOptBodySensor[OPT_BODY_COUNT];        // the heat sensor counting what the body absorbs, -1 for none
#ifdef OPT_GLOW
uniform int uOptBodyGlow[OPT_BODY_COUNT];          // the glow sensor counting the light that leaves the body, -1 for none
uniform int uOptBodyGlowSide[OPT_BODY_COUNT];      // the face it watches: 1 outside, -1 inside
uniform int uOptCellSide;                          // the cell pass measures that face alone; 0: every face
#endif
#ifdef OPT_LOCAL_BOUNDS
// A body's grid of local bounds (see optLocalInvBound): xyz its origin (local
// mm), w the cell size; xyz the cells per axis, w its first entry in
// uOptLocalBounds (-1: none, the body's bound holds everywhere).
uniform vec4 uOptLocalGridA[OPT_BODY_COUNT];
uniform vec4 uOptLocalGridB[OPT_BODY_COUNT];
#endif
// What fills a body with a dielectric surface: its index n(λ) = x + y / λ²
// (λ in µm; x = 0 for an opaque body) and its medium (per mm: scattering,
// absorption; z: anisotropy g; w: 1 when its coefficients come from
// uOptSpectra, x and y then being their scales).
uniform vec2 uOptBodyCauchy[OPT_BODY_COUNT];
uniform vec4 uOptBodyMedium[OPT_BODY_COUNT];
uniform int uOptTransmissive;                      // bodies with a dielectric surface
// Per height band of the module's bounds (gl/step-bands.ts), module units:
// (minY, band height), and per band (1 / L, cap below, cap above, 0).
uniform vec2 uOptStepBandRange[OPT_BODY_COUNT];
uniform vec4 uOptStepBands[OPT_BODY_COUNT * STEP_BAND_COUNT];
// Each body's irradiance grid: (origin, cell edge), world mm, and (cells per
// axis, first patch), no cells for a body without a diffuse surface.
uniform vec4 uOptIrrGridA[OPT_BODY_COUNT];
uniform ivec4 uOptIrrGridB[OPT_BODY_COUNT];
uniform vec3 uOptBodiesMin;                        // world mm, all bodies
uniform vec3 uOptBodiesMax;
#endif

// The medium filling the world outside the bodies, as uOptBodyMedium (0: clear air).
uniform vec4 uOptAir;

uniform int uOptMaxBounces;
uniform vec3 uOptWorldCenter;
uniform float uOptWorldRadius;

// Portal importance sampling: a share of the photons leave towards a sphere
// (centre, radius) instead of by the cosine law, weighted by p_cos / p_mix.
uniform vec4 uOptPortal;
uniform float uOptPortalShare;        // 0: no portal

layout(location = 0) out vec4 outStateA;
layout(location = 1) out vec4 outStateB;
layout(location = 2) out vec4 outStateC;
layout(location = 3) out uvec4 outEvent0;
#if OPT_EVENT_OUTPUTS > 1
layout(location = 4) out uvec4 outEvent1;
#endif
#if OPT_EVENT_OUTPUTS > 2
layout(location = 5) out uvec4 outEvent2;
#endif
#if OPT_EVENT_OUTPUTS > 3
layout(location = 6) out uvec4 outEvent3;
#endif
#if OPT_EVENT_OUTPUTS > 4
layout(location = 7) out uvec4 outEvent4;
#endif

// The photon's four wavelengths (in bins along the band; optBandNm gives nm), their colour matching values (a column
// each) and their weights.
vec4 optLambdas = vec4(0.0);
mat4x3 optColours = mat4x3(0.0);
vec4 optWeights = vec4(1.0);
int optPending = 0;
// The slot's launches so far and the passes its photon has run.
float optLaunches = 0.0;
float optPhotonPass = 0.0;
// The body whose interior the photon is in (a dielectric one), -1 in the air,
// and whether it starts there from the surface rather than from a scattering.
int optMedium = -1;
bool optOffSurface = false;

float optMean(vec4 v) {
    return 0.25 * (v.x + v.y + v.z + v.w);
}

// Appends an event to this pass's outputs (output arrays take constant
// indices only): `weights` what each wavelength brings to the bin.
void optPushBin(uint bin, int kind, int sensor, vec4 weights) {
    float weight = optMean(weights);
    // At most the matching functions' peak, below 2.
    vec3 colour = weight > 0.0 ? optColours * (weights / weight) * 0.125 : vec3(0.0);
    uint code = uint(kind + OPT_SENSOR_STRIDE * (sensor + 1));
    uvec4 event = uvec4(code | (bin << 8u), floatBitsToUint(weight), packUnorm2x16(colour.xy), packUnorm2x16(vec2(colour.z, 0.0)));
    if (optPending == 0) {
        outEvent0 = event;
    }
#if OPT_EVENT_OUTPUTS > 1
    else if (optPending == 1) {
        outEvent1 = event;
    }
#endif
#if OPT_EVENT_OUTPUTS > 2
    else if (optPending == 2) {
        outEvent2 = event;
    }
#endif
#if OPT_EVENT_OUTPUTS > 3
    else if (optPending == 3) {
        outEvent3 = event;
    }
#endif
#if OPT_EVENT_OUTPUTS > 4
    else if (optPending == 4) {
        outEvent4 = event;
    }
#endif
    optPending += 1;
}

// An event at (u, v) of a sensor, or of none (sensor -1).
void optPushEvent(vec2 uv, int kind, int sensor, vec4 weights) {
    uint bin = 0u;
    if (sensor >= 0) {
        ivec2 bins = uOptSensorBins[sensor];
        ivec2 cell = clamp(ivec2(floor(uv * vec2(bins))), ivec2(0), bins - 1);
        bin = uint(cell.y * bins.x + cell.x);
    }
    optPushBin(bin, kind, sensor, weights);
}

void optClearEvents() {
    uvec4 none = uvec4(OPT_NO_EVENT, 0u, 0u, 0u);
    outEvent0 = none;
#if OPT_EVENT_OUTPUTS > 1
    outEvent1 = none;
#endif
#if OPT_EVENT_OUTPUTS > 2
    outEvent2 = none;
#endif
#if OPT_EVENT_OUTPUTS > 3
    outEvent3 = none;
#endif
#if OPT_EVENT_OUTPUTS > 4
    outEvent4 = none;
#endif
}

// The state the next pass resumes from; segment -1 marks an ended photon.
void optSaveState(vec3 ro, vec3 rd, int segment) {
    outStateA = vec4(ro, optWeights.x);
    outStateB = vec4(rd, optWeights.y);
    float slotState = segment < 0 ? -1.0 : float(segment + 512 * (optMedium + 1)) + 8192.0 * optPhotonPass + (optOffSurface ? 4194304.0 : 0.0);
    outStateC = vec4(slotState, optLaunches, optWeights.zw);
}

// Ends the photon with its terminal event.
void optEnd(vec2 uv, int kind, int sensor) {
    optPushEvent(uv, kind, sensor, optWeights);
    optSaveState(vec3(0.0), vec3(0.0, 1.0, 0.0), -1);
}

// --- Random numbers: PCG hash, keyed on (seed, batch, photon) -------------

uint optState;

uint optPcg(uint v) {
    uint state = v * 747796405u + 2891336453u;
    uint word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
    return (word >> 22u) ^ word;
}

float optRandom() {
    optState = optPcg(optState);
    return float(optState >> 8) * (1.0 / 16777216.0);
}

// --- Sampling --------------------------------------------------------------

void optBasis(vec3 n, out vec3 t, out vec3 b) {
    // Duff et al. 2017, branchless orthonormal basis.
    float s = n.z >= 0.0 ? 1.0 : -1.0;
    float a = -1.0 / (s + n.z);
    float c = n.x * n.y * a;
    t = vec3(1.0 + s * n.x * n.x * a, s * c, -s * n.x);
    b = vec3(c, s + n.y * n.y * a, -n.y);
}

// A direction about `axis` with density ∝ cos^e of the angle to it.
vec3 optPhongDirection(vec3 axis, float e) {
    float cosAlpha = pow(optRandom(), 1.0 / (e + 1.0));
    float sinAlpha = sqrt(max(0.0, 1.0 - cosAlpha * cosAlpha));
    float phi = 2.0 * OPT_PI * optRandom();
    vec3 t;
    vec3 b;
    optBasis(axis, t, b);
    return normalize(axis * cosAlpha + (t * cos(phi) + b * sin(phi)) * sinAlpha);
}

vec3 optCosineDirection(vec3 n) {
    float u1 = optRandom();
    float u2 = optRandom();
    float r = sqrt(u1);
    float phi = 2.0 * OPT_PI * u2;
    vec3 t;
    vec3 b;
    optBasis(n, t, b);
    return normalize(t * (r * cos(phi)) + b * (r * sin(phi)) + n * sqrt(max(0.0, 1.0 - u1)));
}

vec3 optSphereDirection() {
    float z = 1.0 - 2.0 * optRandom();
    float r = sqrt(max(0.0, 1.0 - z * z));
    float phi = 2.0 * OPT_PI * optRandom();
    return vec3(r * cos(phi), r * sin(phi), z);
}

// Henyey-Greenstein: the density of scattering by cos θ to the incoming
// direction, per steradian, and a direction drawn from it.
float optHgDensity(float cosTheta, float g) {
    float denominator = 1.0 + g * g - 2.0 * g * cosTheta;
    return (1.0 - g * g) / (4.0 * OPT_PI * denominator * sqrt(denominator));
}

vec3 optHgDirection(vec3 axis, float g) {
    float u = optRandom();
    float cosTheta;
    if (abs(g) < 1e-3) {
        cosTheta = 1.0 - 2.0 * u;
    } else {
        float s = (1.0 - g * g) / (1.0 - g + 2.0 * g * u);
        cosTheta = clamp((1.0 + g * g - s * s) / (2.0 * g), -1.0, 1.0);
    }
    float sinTheta = sqrt(max(0.0, 1.0 - cosTheta * cosTheta));
    float phi = 2.0 * OPT_PI * optRandom();
    vec3 t;
    vec3 b;
    optBasis(axis, t, b);
    return normalize(axis * cosTheta + (t * cos(phi) + b * sin(phi)) * sinTheta);
}

// The wavelength (nm) x bins into the band.
float optBandNm(float x) {
    return (uOptBand.x + uOptBand.y * min(x, uOptBand.z)) * exp(uOptBand.w * max(x - uOptBand.z, 0.0));
}

// Emitter e's wavelength (in bins) at the share u of its spectrum, and its
// colour matching values (its bin's).
float optWavelengthAt(int e, float u, out vec3 colour) {
    // Inverse CDF over the band's bins, uniform within a bin: from the bin the
    // guide gives for this slice of u, on to the one that holds it.
    int slot = min(int(u * float(uOptBandBins)), uOptBandBins - 1);
    int lo = int(texelFetch(uOptSpectrumCdf, ivec2(slot, OPT_MAX_EMITTERS + e), 0).r + 0.5);
    vec4 low = texelFetch(uOptSpectrumCdf, ivec2(lo, e), 0);
    vec4 high = texelFetch(uOptSpectrumCdf, ivec2(lo + 1, e), 0);
    while (high.r <= u && lo < uOptBandBins - 1) {
        lo += 1;
        low = high;
        high = texelFetch(uOptSpectrumCdf, ivec2(lo + 1, e), 0);
    }
    colour = low.gba;
    float c0 = low.r;
    float c1 = high.r;
    float f = c1 > c0 ? clamp((u - c0) / (c1 - c0), 0.0, 1.0) : 0.5;
    return float(lo) + f;
}

// Draws the four wavelengths from emitter e's spectrum: one random share of
// it and the three a quarter, a half and three quarters on, wrapping round.
// Each alone is distributed as the spectrum.
void optDrawWavelengths(int e) {
    vec4 u = fract(optRandom() + vec4(0.0, 0.25, 0.5, 0.75));
    for (int k = 0; k < 4; k++) {
        vec3 colour;
        optLambdas[k] = optWavelengthAt(e, u[k], colour);
        optColours[k] = colour;
    }
}

// Row `row` of uOptSpectra at the four wavelengths: its two channels.
void optSpectraAt(int row, out vec4 first, out vec4 second) {
    for (int k = 0; k < 4; k++) {
        int bin = clamp(int(optLambdas[k]), 0, uOptBandBins - 1);
        vec2 value = texelFetch(uOptSpectra, ivec2(bin, row), 0).rg;
        first[k] = value.r;
        second[k] = value.g;
    }
}

// Decides an outcome that has probability `chance` at each wavelength, by
// their weighted mean, and reweights them for the side it fell on.
bool optDecide(vec4 chance) {
    float total = dot(optWeights, vec4(1.0));
    float mean = total > 0.0 ? dot(optWeights, chance) / total : 0.0;
    if (optRandom() < mean) {
        optWeights *= chance / mean;
        return true;
    }
    if (mean < 1.0) {
        optWeights *= (1.0 - chance) / (1.0 - mean);
    }
    return false;
}

// Keeps one of the wavelengths, drawn ∝ `weights`, and returns which.
int optPickWavelength(vec4 weights) {
    float u = optRandom() * dot(weights, vec4(1.0));
    int kept = 0;
    for (int k = 0; k < 4; k++) {
        if (weights[k] <= 0.0) {
            continue;
        }
        kept = k;
        u -= weights[k];
        if (u < 0.0) {
            break;
        }
    }
    return kept;
}

// A medium's scattering and absorption at the four wavelengths, per mm
// (`row` its place among uOptSpectra's media: the body, or OPT_MAX_BODIES
// for the air).
void optMediumSpectra(vec4 medium, int row, out vec4 scattering, out vec4 absorption) {
    scattering = vec4(medium.x);
    absorption = vec4(medium.y);
    if (medium.w > 0.5) {
        optSpectraAt(OPT_MAX_MATERIALS + row, scattering, absorption);
    }
}

// What the air scatters and absorbs at the photon's wavelengths.
vec4 optAirScattering = vec4(0.0);
vec4 optAirAbsorption = vec4(0.0);

void optPrepareAir() {
    optMediumSpectra(uOptAir, OPT_MAX_BODIES, optAirScattering, optAirAbsorption);
}

// The weights of a photon that has crossed `dist` mm of a medium of
// extinction `sigmaT` without a collision. Its free path is drawn from the
// wavelengths' weighted mix, so each is reweighted by its own chance of
// getting that far over the mix's.
vec4 optSurvivorWeights(vec4 sigmaT, float dist) {
    // Relative to the smallest extinction: only the ratios matter.
    float least = min(min(sigmaT.x, sigmaT.y), min(sigmaT.z, sigmaT.w));
    vec4 survivors = optWeights * exp(-(sigmaT - least) * dist);
    float total = dot(survivors, vec4(1.0));
    return total > 0.0 ? survivors * (dot(optWeights, vec4(1.0)) / total) : optWeights;
}

#if OPT_BODY_COUNT > 0
// A surface material's reflectance and transmittance at the four wavelengths.
void optSurfaceSpectra(int slot, out vec4 reflectance, out vec4 transmittance) {
    reflectance = vec4(uOptReflectance[slot]);
    transmittance = vec4(uOptTransmission[slot].x);
    if (uOptSpectral[slot] == 1) {
        optSpectraAt(slot, reflectance, transmittance);
    }
}
#endif

// Emitter e's spectral density x bins into the band (per bin): its CDF's step there.
float optSpectrumDensity(int e, float x) {
    if (x < 0.0 || x >= float(uOptBandBins)) {
        return 0.0;
    }
    int bin = int(x);
    return texelFetch(uOptSpectrumCdf, ivec2(bin + 1, e), 0).r - texelFetch(uOptSpectrumCdf, ivec2(bin, e), 0).r;
}

int optEmitterKind(int e) {
    return int(uOptEmitterInfo[e].x + 0.5);
}

// The emitter a photon leaves: drawn ∝ in-band flux, without a draw when there is only one.
int optPickEmitter() {
    if (uOptEmitterCount <= 1) {
        return 0;
    }
    float u = optRandom();
    for (int e = 0; e < OPT_MAX_EMITTERS; e++) {
        if (e >= uOptEmitterCount - 1 || u < uOptEmitterInfo[e].y) {
            return e;
        }
    }
    return 0;
}

// --- The coil ----------------------------------------------------------------
// In the coil's frame the wire's centreline is h(θ) = (R cos θ, R sin θ, c θ),
// c = pitch / 2π, for θ from 0 to θmax = 2π · axis length / pitch.

struct OptCoil {
    vec3 origin;
    vec3 x;
    vec3 y;
    vec3 z;
    float axisLength;
    float thetaMax;
    float c;
    float R;   // radius of the wire's centreline
    float r;   // wire radius
};

OptCoil optCoil(int e) {
    OptCoil coil;
    coil.origin = uOptEmitterA[e].xyz;
    vec3 axis = uOptEmitterB[e].xyz - coil.origin;
    coil.axisLength = length(axis);
    coil.z = axis / coil.axisLength;
    optBasis(coil.z, coil.x, coil.y);
    coil.c = uOptEmitterN[e].w / (2.0 * OPT_PI);
    coil.thetaMax = coil.axisLength / coil.c;
    coil.R = uOptEmitterB[e].w;
    coil.r = uOptEmitterA[e].w;
    return coil;
}

vec3 optHelixPoint(float theta, OptCoil coil) {
    return vec3(coil.R * cos(theta), coil.R * sin(theta), coil.c * theta);
}

// Distance from q (coil frame) to the centreline: Newton on |q − h(θ)|²
// from the three turns nearest q's height; θ is clamped, so the wire ends
// are rounded.
float optHelixDistance(vec3 q, OptCoil coil) {
    float R = coil.R;
    float c = coil.c;
    float phi = atan(q.y, q.x);
    float k0 = floor((q.z / c - phi) / (2.0 * OPT_PI) + 0.5);
    float best = OPT_INF;
    for (int dk = -1; dk <= 1; dk++) {
        float theta = clamp(phi + 2.0 * OPT_PI * (k0 + float(dk)), 0.0, coil.thetaMax);
        for (int i = 0; i < 3; i++) {
            vec3 e = q - optHelixPoint(theta, coil);
            vec3 d1 = vec3(-R * sin(theta), R * cos(theta), c);
            vec3 d2 = vec3(-R * cos(theta), -R * sin(theta), 0.0);
            float g = -dot(e, d1);
            float gp = dot(d1, d1) - dot(e, d2);
            theta = clamp(theta - clamp(g / max(gp, 1e-12), -1.5, 1.5), 0.0, coil.thetaMax);
        }
        best = min(best, length(q - optHelixPoint(theta, coil)));
    }
    return best;
}

// Marches the wire inside the coil's bounding cylinder.
float optCoilHit(int e, vec3 ro, vec3 rd) {
    OptCoil coil = optCoil(e);
    vec3 q = ro - coil.origin;
    vec3 o = vec3(dot(q, coil.x), dot(q, coil.y), dot(q, coil.z));
    vec3 d = vec3(dot(rd, coil.x), dot(rd, coil.y), dot(rd, coil.z));
    float r = coil.r;
    float bound = coil.R + r + 2.0 * OPT_COIL_EPS;
    float t0 = -OPT_INF;
    float t1 = OPT_INF;
    float a = d.x * d.x + d.y * d.y;
    float b = o.x * d.x + o.y * d.y;
    float cc = o.x * o.x + o.y * o.y - bound * bound;
    if (a < 1e-12) {
        if (cc > 0.0) {
            return OPT_INF;
        }
    } else {
        float h = b * b - a * cc;
        if (h < 0.0) {
            return OPT_INF;
        }
        h = sqrt(h);
        t0 = (-b - h) / a;
        t1 = (-b + h) / a;
    }
    float zLo = -bound;
    float zHi = coil.axisLength + bound;
    if (abs(d.z) > 1e-12) {
        float za = (zLo - o.z) / d.z;
        float zb = (zHi - o.z) / d.z;
        t0 = max(t0, min(za, zb));
        t1 = min(t1, max(za, zb));
    } else if (o.z < zLo || o.z > zHi) {
        return OPT_INF;
    }
    float t = max(t0, 0.0);
    if (t > t1) {
        return OPT_INF;
    }
    // A hit is within a tenth of the tolerance of the wire, so grazing rays
    // barely inflate it; steps never drop below 0.9 of the tolerance, so a
    // ray that does hit steps into the wire instead of creeping up on it.
    for (int i = 0; i < OPT_COIL_STEPS; i++) {
        float dist = optHelixDistance(o + d * t, coil) - r;
        if (dist < 0.1 * OPT_COIL_EPS) {
            return max(t, OPT_RAY_EPS);
        }
        t += 0.9 * max(dist, OPT_COIL_EPS);
        if (t > t1) {
            return OPT_INF;
        }
    }
    return OPT_INF;
}

void optEmitCoil(int e, out vec3 origin, out vec3 normal) {
    OptCoil coil = optCoil(e);
    float R = coil.R;
    float r = coil.r;
    // Area-uniform on the tube: its area element is r (1 − κ r cos φ) per
    // unit length, φ measured from the principal normal (towards the axis),
    // κ = R / (R² + c²). Rejection keeps the inside of each turn from being
    // over-sampled.
    float kr = r * R / (R * R + coil.c * coil.c);
    float theta = 0.0;
    float phi = 0.0;
    for (int i = 0; i < 16; i++) {
        theta = coil.thetaMax * optRandom();
        phi = 2.0 * OPT_PI * optRandom();
        if (optRandom() * (1.0 + kr) <= 1.0 - kr * cos(phi)) {
            break;
        }
    }
    vec3 tangent = normalize(vec3(-R * sin(theta), R * cos(theta), coil.c));
    vec3 principal = vec3(-cos(theta), -sin(theta), 0.0);
    vec3 binormal = cross(tangent, principal);
    vec3 nLocal = principal * cos(phi) + binormal * sin(phi);
    vec3 n = coil.x * nLocal.x + coil.y * nLocal.y + coil.z * nLocal.z;
    vec3 h = optHelixPoint(theta, coil);
    // Start just off the wire, so the coil's own march sees the photon leave.
    origin = coil.origin + coil.x * h.x + coil.y * h.y + coil.z * h.z + n * (r + 4.0 * OPT_COIL_EPS);
    normal = n;
}

// --- The arc -----------------------------------------------------------------
// A wire bent along a circle: centreline c + R (u cos θ + v sin θ) for θ from
// 0 to the sweep Θ, rounded at its ends.

// Exact distance from p to the centreline: the circle's where p's angle lies
// on the arc, else the nearer end (distance grows with the angle between).
float optArcDistance(int e, vec3 p) {
    vec3 q = p - uOptEmitterA[e].xyz;
    vec3 u = uOptEmitterB[e].xyz;
    vec3 v = uOptEmitterN[e].xyz;
    float R = uOptEmitterB[e].w;
    float sweep = uOptEmitterN[e].w;
    vec3 local = vec3(dot(q, u), dot(q, v), dot(q, cross(u, v)));
    float theta = atan(local.y, local.x);
    if (theta < 0.0) {
        theta += 2.0 * OPT_PI;
    }
    if (theta <= sweep) {
        return length(vec2(length(local.xy) - R, local.z));
    }
    vec3 start = vec3(R, 0.0, 0.0);
    vec3 end = vec3(R * cos(sweep), R * sin(sweep), 0.0);
    return min(length(local - start), length(local - end));
}

// Marches the wire inside the arc's bounding sphere, as the coil does.
float optArcHit(int e, vec3 ro, vec3 rd) {
    float r = uOptEmitterA[e].w;
    float bound = uOptEmitterB[e].w + r + 2.0 * OPT_COIL_EPS;
    vec3 oc = ro - uOptEmitterA[e].xyz;
    float b = dot(oc, rd);
    float h = b * b - (dot(oc, oc) - bound * bound);
    if (h < 0.0) {
        return OPT_INF;
    }
    h = sqrt(h);
    float t1 = -b + h;
    float t = max(-b - h, 0.0);
    if (t > t1) {
        return OPT_INF;
    }
    for (int i = 0; i < OPT_COIL_STEPS; i++) {
        float dist = optArcDistance(e, ro + rd * t) - r;
        if (dist < 0.1 * OPT_COIL_EPS) {
            return max(t, OPT_RAY_EPS);
        }
        t += 0.9 * max(dist, OPT_COIL_EPS);
        if (t > t1) {
            return OPT_INF;
        }
    }
    return OPT_INF;
}

void optEmitArc(int e, out vec3 origin, out vec3 normal) {
    vec3 u = uOptEmitterB[e].xyz;
    vec3 v = uOptEmitterN[e].xyz;
    vec3 w = cross(u, v);
    float r = uOptEmitterA[e].w;
    float R = uOptEmitterB[e].w;
    // Area-uniform on the torus segment: its area element is r (R + r cos φ)
    // dφ dθ, φ measured from the outward radial direction. Rejection keeps
    // the inside of the bend from being over-sampled.
    float k = r / R;
    float theta = 0.0;
    float phi = 0.0;
    for (int i = 0; i < 16; i++) {
        theta = uOptEmitterN[e].w * optRandom();
        phi = 2.0 * OPT_PI * optRandom();
        if (optRandom() * (1.0 + k) <= 1.0 + k * cos(phi)) {
            break;
        }
    }
    vec3 radial = u * cos(theta) + v * sin(theta);
    vec3 n = radial * cos(phi) + w * sin(phi);
    // Start just off the wire, so the arc's own march sees the photon leave.
    origin = uOptEmitterA[e].xyz + radial * R + n * (r + 4.0 * OPT_COIL_EPS);
    normal = n;
}

bool optEmitSurface(int e, out vec3 origin, out vec3 normal);

// Samples a point on emitter e, area-uniform, and its outward normal; false
// when a body surface found no point (the photon is counted as lost).
bool optEmit(int e, out vec3 origin, out vec3 normal) {
    int kind = optEmitterKind(e);
    vec3 a = uOptEmitterA[e].xyz;
    float radius = uOptEmitterA[e].w;
    if (kind == 5) {
        return optEmitSurface(e, origin, normal);
    }
    if (kind == 3) {
        optEmitCoil(e, origin, normal);
        return true;
    }
    if (kind == 4) {
        optEmitArc(e, origin, normal);
        return true;
    }
    if (kind == 1) {
        vec3 n = optSphereDirection();
        origin = a + n * radius;
        normal = n;
        return true;
    }
    if (kind == 2) {
        // Area-uniform on the disc, Lambertian about its front normal.
        normal = uOptEmitterN[e].xyz;
        vec3 t;
        vec3 b;
        optBasis(normal, t, b);
        float r = radius * sqrt(optRandom());
        float phi = 2.0 * OPT_PI * optRandom();
        origin = a + (t * cos(phi) + b * sin(phi)) * r;
        return true;
    }
    // Tube side, area-uniform; the end caps are negligible for a wire.
    vec3 axis = uOptEmitterB[e].xyz - a;
    vec3 w = normalize(axis);
    vec3 t;
    vec3 b;
    optBasis(w, t, b);
    float along = optRandom();
    float phi = 2.0 * OPT_PI * optRandom();
    vec3 n = t * cos(phi) + b * sin(phi);
    origin = a + axis * along + n * radius;
    normal = n;
    return true;
}

// --- Analytic intersections --------------------------------------------------

// Where the ray crosses plane i inside its rectangle: the distance, OPT_INF
// for none, and the (u, v) of the crossing.
float optPlaneCrossing(int i, vec3 ro, vec3 rd, out vec2 uv) {
    uv = vec2(0.0);
    float denom = dot(rd, uOptPlaneNormal[i]);
    if (abs(denom) < 1e-9) {
        return OPT_INF;
    }
    float t = dot(uOptPlaneCenter[i] - ro, uOptPlaneNormal[i]) / denom;
    if (t <= OPT_RAY_EPS) {
        return OPT_INF;
    }
    vec3 local = ro + rd * t - uOptPlaneCenter[i];
    vec2 q = vec2(dot(local, uOptPlaneU[i]), dot(local, uOptPlaneV[i])) / uOptPlaneHalfSize[i];
    if (abs(q.x) > 1.0 || abs(q.y) > 1.0) {
        return OPT_INF;
    }
    uv = q * 0.5 + 0.5;
    return t;
}

// The nearest absorbing sensor plane hit; `sensor` is its index in the world's sensors.
float optSensorHit(vec3 ro, vec3 rd, out vec2 uv, out int sensor) {
    float best = OPT_INF;
    sensor = -1;
    uv = vec2(0.0);
    for (int i = 0; i < OPT_MAX_PLANES; i++) {
        if (i >= uOptPlaneCount) {
            break;
        }
        if (uOptPlaneMode[i] != 0) {
            continue;
        }
        float denom = dot(rd, uOptPlaneNormal[i]);
        if (abs(denom) < 1e-9) {
            continue;
        }
        float t = dot(uOptPlaneCenter[i] - ro, uOptPlaneNormal[i]) / denom;
        if (t <= OPT_RAY_EPS || t >= best) {
            continue;
        }
        vec3 local = ro + rd * t - uOptPlaneCenter[i];
        vec2 q = vec2(dot(local, uOptPlaneU[i]), dot(local, uOptPlaneV[i])) / uOptPlaneHalfSize[i];
        if (abs(q.x) > 1.0 || abs(q.y) > 1.0) {
            continue;
        }
        best = t;
        uv = q * 0.5 + 0.5;
        sensor = uOptPlaneSensor[i];
    }
    return best;
}

/** C-γ coordinates of a direction, both as fractions of their full range. */
vec2 optFarFieldUv(vec3 rd) {
    float gamma = acos(clamp(-rd.y, -1.0, 1.0));
    float c = atan(rd.z, rd.x);
    c = c < 0.0 ? c + 2.0 * OPT_PI : c;
    return vec2(c / (2.0 * OPT_PI), gamma / OPT_PI);
}

float optEmitterHit(int e, vec3 ro, vec3 rd) {
    int kind = optEmitterKind(e);
    if (kind == 5) {
        // A body surface: the body march finds it.
        return OPT_INF;
    }
    vec3 ea = uOptEmitterA[e].xyz;
    float radius = uOptEmitterA[e].w;
    if (kind == 3) {
        return optCoilHit(e, ro, rd);
    }
    if (kind == 4) {
        return optArcHit(e, ro, rd);
    }
    if (kind == 2) {
        // The disc is opaque from both sides.
        vec3 normal = uOptEmitterN[e].xyz;
        float denom = dot(rd, normal);
        if (abs(denom) < 1e-9) {
            return OPT_INF;
        }
        float t = dot(ea - ro, normal) / denom;
        vec3 local = ro + rd * t - ea;
        return t > OPT_RAY_EPS && dot(local, local) <= radius * radius ? t : OPT_INF;
    }
    if (kind == 1) {
        vec3 oc = ro - ea;
        float b = dot(oc, rd);
        float c = dot(oc, oc) - radius * radius;
        float h = b * b - c;
        if (h < 0.0) {
            return OPT_INF;
        }
        float t = -b - sqrt(h);
        return t > OPT_RAY_EPS ? t : OPT_INF;
    }
    // Capsule (Quilez): the wire with rounded ends.
    vec3 eb = uOptEmitterB[e].xyz;
    vec3 ba = eb - ea;
    vec3 oa = ro - ea;
    float baba = dot(ba, ba);
    float bard = dot(ba, rd);
    float baoa = dot(ba, oa);
    float rdoa = dot(rd, oa);
    float oaoa = dot(oa, oa);
    float r = radius;
    float a = baba - bard * bard;
    float b = baba * rdoa - baoa * bard;
    float c = baba * oaoa - baoa * baoa - r * r * baba;
    float h = b * b - a * c;
    if (h >= 0.0 && a > 0.0) {
        float t = (-b - sqrt(h)) / a;
        float y = baoa + t * bard;
        if (y > 0.0 && y < baba) {
            return t > OPT_RAY_EPS ? t : OPT_INF;
        }
        vec3 oc = (y <= 0.0) ? oa : ro - eb;
        b = dot(rd, oc);
        c = dot(oc, oc) - r * r;
        h = b * b - c;
        if (h > 0.0) {
            t = -b - sqrt(h);
            return t > OPT_RAY_EPS ? t : OPT_INF;
        }
    }
    return OPT_INF;
}

// The nearest emitter hit. `convexSource` is the emitter the photon just left
// when that one is convex (a tube, sphere or disc cannot be re-hit straight
// away); -1 otherwise, since a coil's other turns and a bent wire's other end can.
float optEmittersHit(vec3 ro, vec3 rd, int convexSource) {
    float best = OPT_INF;
    for (int e = 0; e < OPT_MAX_EMITTERS; e++) {
        if (e >= uOptEmitterCount) {
            break;
        }
        if (e != convexSource) {
            best = min(best, optEmitterHit(e, ro, rd));
        }
    }
    return best;
}

// The nearest emitter hit and which one it is (-1 for none).
float optNearestEmitter(vec3 ro, vec3 rd, out int which) {
    float best = OPT_INF;
    which = -1;
    for (int e = 0; e < OPT_MAX_EMITTERS; e++) {
        if (e >= uOptEmitterCount) {
            break;
        }
        float t = optEmitterHit(e, ro, rd);
        if (t < best) {
            best = t;
            which = e;
        }
    }
    return best;
}

// Emitter e's part of the light at each of the four wavelengths: its share of
// the flux times its spectral density, over the density the wavelength was
// drawn from (every emitter's together).
vec4 optEmitterShare(int e) {
    vec4 drawn = vec4(0.0);
    vec4 own = vec4(0.0);
    for (int i = 0; i < OPT_MAX_EMITTERS; i++) {
        if (i >= uOptEmitterCount) {
            break;
        }
        vec4 density;
        for (int k = 0; k < 4; k++) {
            density[k] = uOptEmitterInfo[i].z * optSpectrumDensity(i, optLambdas[k]);
        }
        drawn += density;
        if (i == e) {
            own = density;
        }
    }
    return mix(own / max(drawn, vec4(1e-30)), vec4(0.0), equal(drawn, vec4(0.0)));
}

// The radiance a ray along rd sees on emitter e at x, at wavelengths drawn
// as photons draw theirs (emitter by its share, then its spectrum): per watt
// of the world's in-band flux, per mm² sr. A Lambertian emitter of flux P
// and area A has radiance P / (π A); at λ that is its share times its
// density over the density λ was drawn with. Only emitting surfaces shine:
// a tube's side (not its rounded ends), a disc's front. A body surface's
// area is the one the cell pass measured (optCellShellShare).
vec4 optEmitterRadiance(int e, vec3 x, vec3 rd) {
    vec4 info = uOptEmitterInfo[e];
    if (info.w <= 0.0) {
        return vec4(0.0);
    }
    int kind = optEmitterKind(e);
    if (kind == 2 && dot(rd, uOptEmitterN[e].xyz) >= 0.0) {
        return vec4(0.0);
    }
    if (kind == 0) {
        vec3 axis = uOptEmitterB[e].xyz - uOptEmitterA[e].xyz;
        float along = dot(x - uOptEmitterA[e].xyz, axis) / dot(axis, axis);
        if (along <= 0.0 || along >= 1.0) {
            return vec4(0.0);
        }
    }
    return optEmitterShare(e) / (OPT_PI * info.w);
}

// The emission direction: Lambertian about `normal`, or with a portal, a
// mixture of that and a uniform cone towards the portal sphere. optWeights
// become p_cos / p_mix, so every tally stays unbiased; a cone direction
// behind the surface carries weight 0.
vec3 optEmitDirection(vec3 origin, vec3 normal) {
    if (uOptPortalShare <= 0.0) {
        return optCosineDirection(normal);
    }
    vec3 toPortal = uOptPortal.xyz - origin;
    float portalDistance = length(toPortal);
    if (portalDistance <= uOptPortal.w) {
        return optCosineDirection(normal);
    }
    vec3 axis = toPortal / portalDistance;
    float sinMax = uOptPortal.w / portalDistance;
    // 1 − cos θmax without cancellation, so a far, small portal keeps its precision.
    float oneMinusCos = sinMax * sinMax / (1.0 + sqrt(max(0.0, 1.0 - sinMax * sinMax)));
    vec3 direction;
    if (optRandom() < uOptPortalShare) {
        // Uniform in the cone's solid angle: 1 − cos θ uniform in [0, 1 − cos θmax].
        float h = optRandom() * oneMinusCos;
        float sinTheta = sqrt(max(0.0, h * (2.0 - h)));
        float phi = 2.0 * OPT_PI * optRandom();
        vec3 t;
        vec3 b;
        optBasis(axis, t, b);
        direction = normalize(axis * (1.0 - h) + (t * cos(phi) + b * sin(phi)) * sinTheta);
    } else {
        direction = optCosineDirection(normal);
    }
    // Inside the cone by the sine of the angle to its axis (stable for narrow
    // cones), with a hair of slack so a direction sampled on the rim counts.
    bool inCone = dot(direction, axis) > 0.0 && length(cross(direction, axis)) <= sinMax * (1.0 + 1e-5);
    float pCos = max(dot(direction, normal), 0.0) / OPT_PI;
    float pCone = inCone ? 1.0 / (2.0 * OPT_PI * oneMinusCos) : 0.0;
    float pMix = (1.0 - uOptPortalShare) * pCos + uOptPortalShare * pCone;
    optWeights = vec4(pMix > 0.0 ? pCos / pMix : 0.0);
    return direction;
}

float optWorldExit(vec3 ro, vec3 rd) {
    vec3 oc = ro - uOptWorldCenter;
    float b = dot(oc, rd);
    float c = dot(oc, oc) - uOptWorldRadius * uOptWorldRadius;
    float h = b * b - c;
    if (h < 0.0) {
        return 0.0;
    }
    return max(0.0, -b + sqrt(h));
}

vec2 optBoxSpan(vec3 ro, vec3 rd, vec3 lo, vec3 hi) {
    vec3 inv = 1.0 / rd;
    vec3 t0 = (lo - ro) * inv;
    vec3 t1 = (hi - ro) * inv;
    vec3 tn = min(t0, t1);
    vec3 tf = max(t0, t1);
    return vec2(max(max(tn.x, tn.y), tn.z), min(min(tf.x, tf.y), tf.z));
}

// --- The bodies ----------------------------------------------------------------

float optBoxBound(vec3 p, vec3 lo, vec3 hi) {
    // Max of the six half-space distances: a lower bound on the distance to
    // the box, so intersecting with it keeps sphere tracing safe.
    vec3 outside = max(lo - p, p - hi);
    return max(max(outside.x, outside.y), outside.z);
}

#if OPT_BODY_COUNT > 0
vec3 optBodyLocal(int i, vec3 p) {
    vec3 x = p - uOptBodyTranslate[i];
    return vec3(dot(uOptBodyRow0[i], x), dot(uOptBodyRow1[i], x), dot(uOptBodyRow2[i], x));
}

// One body's field at local point q (mm), as a distance bound times its Lipschitz bound.
float optBodyLocalField(int i, vec3 q) {
    float scale = uOptBodyScale[i];
    float d = optModuleField(i, q / scale) * scale;
    vec3 lo = uOptBodyMin[i];
    vec3 hi = uOptBodyMax[i];
    float h = uOptShellHalfThickness[i];
    float field;
    if (uOptBodyForm[i] == 0) {
        field = max(d, optBoxBound(q, lo, hi));
    } else if (uOptBodyForm[i] == 2) {
        field = max(abs(d) - h, optBoxBound(q, lo, hi));
    } else {
        // The printed wall: one bead centred on the surface, clipped a full
        // bead inside the print height. Caps lying on the domain limits
        // (which vase mode does not print) would otherwise survive as a
        // sliver thinner than the hit tolerance and close the vase.
        float inset = 2.0 * h;
        vec3 wallMin = vec3(lo.x, lo.y + inset, lo.z);
        vec3 wallMax = vec3(hi.x, hi.y - inset, hi.z);
        field = max(abs(d) - h, optBoxBound(q, wallMin, wallMax));
        if (uOptFloorThickness[i] > 0.0) {
            vec3 floorMax = vec3(hi.x, lo.y + uOptFloorThickness[i], hi.z);
            field = min(field, max(d, optBoxBound(q, lo, floorMax)));
        }
    }
    return field;
}

float optBodyField(int i, vec3 p) {
    return optBodyLocalField(i, optBodyLocal(i, p));
}

#ifdef OPT_LOCAL_BOUNDS
// 1 / body i's local bound around q (local mm): the bound measured over
// q's cell and its neighbours. 0 where the body has no grid or q lies
// outside it. A step by it, field · 1/L, is capped at one cell (the grid's
// uOptLocalGridA[i].w) so that it stays among those neighbours; inside a
// body, field · 1/L is how deep q lies, as the local bound tells it.
float optLocalInvBound(int i, vec3 q) {
    vec4 a = uOptLocalGridA[i];
    vec4 b = uOptLocalGridB[i];
    if (b.w < 0.0) {
        return 0.0;
    }
    vec3 c = floor((q - a.xyz) / a.w);
    if (any(lessThan(c, vec3(0.0))) || any(greaterThanEqual(c, b.xyz))) {
        return 0.0;
    }
    int index = int(b.w) + int(c.x) + int(b.x) * (int(c.y) + int(b.y) * int(c.z));
    return texelFetch(uOptLocalBounds, ivec2(index % OPT_LOCAL_BOUNDS_WIDTH, index / OPT_LOCAL_BOUNDS_WIDTH), 0).r;
}
#endif

// --- Long steps -------------------------------------------------------------------
// A safe step clears the ray ahead of its start; the point it leads to clears
// some of the ray behind itself too. So a march may step farther than is
// safe, as long as the two stretches meet: the next point then shows that
// nothing was passed over, and when they do not, the step is taken back and
// the safe one made instead (Keinert et al., Enhanced sphere tracing).

// The step from a point whose safe step is d: where the next point's safe
// step, expected to follow the last step's trend (d growing by `slope` per
// mm of ray), would reach back OPT_STEP_OVERLAP of the way. Approaching a
// surface head on, slope = -1 and this is d; leaving one, or passing by, it
// is longer.
float optLongStep(float d, float slope) {
    return d * clamp((1.0 + OPT_STEP_OVERLAP) / (1.0 - OPT_STEP_OVERLAP * min(slope, 1.0)), 1.0, OPT_LONGEST_STEP);
}

// How far the march may go from p along rd for body i: the field over the
// height band's bound inside the body's box, capped before any band whose
// bound is larger (gl/step-bands.ts); elsewhere over the body's bound. Also
// the field itself, for optWorldStep's local step, and `back`, how far the
// ray behind p is clear of the body, by the same bounds.
float optBodyStep(int i, vec3 p, vec3 rd, out float field, out vec3 q, out float back) {
    q = optBodyLocal(i, p);
    field = optBodyLocalField(i, q);
    float scale = uOptBodyScale[i];
    vec2 range = uOptStepBandRange[i];
    float y = q.y / scale;
    float band = floor((y - range.x) / range.y);
    bool inside = all(greaterThanEqual(q, uOptBodyMin[i])) && all(lessThanEqual(q, uOptBodyMax[i]));
    float stepLen;
    back = field * uOptStepScale[i];
    if (!inside || band < 0.0 || band >= float(STEP_BAND_COUNT)) {
        stepLen = back;
    } else {
        vec4 bounds = uOptStepBands[i * STEP_BAND_COUNT + int(band)];
        stepLen = field * bounds.x;
        // The local y of rd: the rows are a rotation, so q moves as fast as p.
        float ry = dot(uOptBodyRow1[i], rd);
        float bandBack = stepLen;
        if (stepLen > 0.0 && abs(ry) > 1e-6) {
            vec2 room = vec2(bounds.z - y, y - bounds.y) * scale / abs(ry);
            stepLen = min(stepLen, ry > 0.0 ? room.x : room.y);
            bandBack = min(bandBack, ry > 0.0 ? room.y : room.x);
        }
        back = max(back, bandBack);
    }
    return stepLen;
}

// How far off body i's surface a path restarts: a hit lies within
// OPT_HIT_EPS of the surface, on either side, so 4 OPT_HIT_EPS keeps the
// next march from finding the same surface at once (a second bounce in one
// place, or a crossing that never enters); never past the middle of a sheet
// or printed wall.
float optSurfaceOffset(int i) {
    float offset = 4.0 * OPT_HIT_EPS;
    float h = uOptShellHalfThickness[i];
    return uOptBodyForm[i] != 0 && h > 0.0 ? min(offset, h) : offset;
}

// Near a surface, once the march's safe step has fallen below OPT_HIT_EPS
// (which says only that the surface may lie within OPT_HIT_EPS L, so a hit
// tested on it alone would fatten every body with a large bound L by up to
// that). phi is the field signed positive on the march's side, at t, and
// phiPrev at the march's previous point tPrev (tPrev < 0 when there is
// none, or it belonged to another body): their secant says where along the
// ray the surface lies. A hit when that is within OPT_HIT_EPS, a bound on
// the distance to the surface whatever the field's bound; otherwise the
// step there (back, once beyond the surface), at most OPT_SURFACE_REACH.
// A ray not heading for the surface, or with no previous point, takes the
// safe step.
float optSurfaceStep(float t, float phi, float tPrev, float phiPrev, float safeStep, out bool hit) {
    float rate = tPrev >= 0.0 && t != tPrev ? (phi - phiPrev) / (t - tPrev) : 0.0;
    float toSurface = rate != 0.0 ? -phi / rate : -1.0;
    if (toSurface >= 0.0 || (phi < 0.0 && rate != 0.0)) {
        hit = abs(toSurface) < OPT_HIT_EPS;
        return clamp(toSurface, -OPT_SURFACE_REACH, OPT_SURFACE_REACH);
    }
    hit = phi <= 0.0;
    return safeStep;
}

// The shortest safe step over the bodies, and the body it belongs to, with
// that body's field at p and p in its frame, and the shortest safe step over
// the others (`second`): a body whose world box is farther than the best so
// far cannot be nearer, so its (possibly costly) field is skipped, its box
// standing in for it. With local bounds and `local`, near the nearest body:
// its local step when that is longer, up to the next body's step, and
// inside it, how deep the point lies by the local bound, so that a step
// that went past the surface shows (optTraceBodies). `back`: how far the ray
// behind p is clear of every body.
float optWorldStep(vec3 p, vec3 rd, bool local, out int body, out float bestField, out vec3 bestQ, out float second, out float back) {
    float best = OPT_INF;
    body = -1;
    second = OPT_INF;
    bestField = 0.0;
    bestQ = vec3(0.0);
    float bestBack = OPT_INF;
    float othersBack = OPT_INF;
    for (int i = 0; i < OPT_BODY_COUNT; i++) {
        float boxDistance = optBoxBound(p, uOptBodyWorldMin[i], uOptBodyWorldMax[i]);
        if (boxDistance >= best) {
            second = min(second, boxDistance);
            othersBack = min(othersBack, boxDistance);
            continue;
        }
        float field;
        vec3 q;
        float bodyBack;
        float d = optBodyStep(i, p, rd, field, q, bodyBack);
        if (d < best) {
            second = best;
            othersBack = min(othersBack, bestBack);
            bestBack = bodyBack;
            bestField = field;
            bestQ = q;
            best = d;
            body = i;
        } else {
            second = min(second, d);
            othersBack = min(othersBack, bodyBack);
        }
    }
#ifdef OPT_LOCAL_BOUNDS
    if (local && body >= 0 && best < uOptLocalGridA[body].w) {
        float invBound = optLocalInvBound(body, bestQ);
        if (invBound > 0.0) {
            bestBack = max(bestBack, min(bestField * invBound, uOptLocalGridA[body].w));
            best = bestField > 0.0
                ? max(best, min(min(bestField * invBound, uOptLocalGridA[body].w), second))
                : min(best, bestField * invBound);
        }
    }
#endif
    back = min(bestBack, othersBack);
    return best;
}

// The surface material at p (world mm) on body i: its region's entry.
int optSurfaceMaterial(int i, vec3 p) {
    if (uOptBodyMaterialCount[i] <= 1) {
        return uOptBodyMaterialBase[i];
    }
    int region = clamp(optBodyRegion(i, optBodyLocal(i, p)), 0, uOptBodyMaterialCount[i] - 1);
    return uOptBodyMaterialBase[i] + region;
}

// The gradient of body i's field at local point q (mm), not normalized:
// central differences over a tetrahedron's corners, h from q. Every
// gradient goes through this one loop, so the bodies' fields, inlined at
// each call of optBodyLocalField, appear here once rather than four times
// per use (the trace program's compile time grows with them).
vec3 optBodyLocalGradient(int i, vec3 q, float h) {
    vec3 g = vec3(0.0);
    for (int k = 0; k < 4; k++) {
        // (1, -1, -1), (-1, -1, 1), (-1, 1, -1), (1, 1, 1).
        vec3 e = vec3(k == 0 || k == 3 ? 1.0 : -1.0, k >= 2 ? 1.0 : -1.0, k == 1 || k == 3 ? 1.0 : -1.0);
        g += e * optBodyLocalField(i, q + e * h);
    }
    return g / (4.0 * h);
}

vec3 optBodyLocalGradient(int i, vec3 q) {
    return optBodyLocalGradient(i, q, 0.002);
}

// A local point (mm) or direction of body i in the world.
vec3 optBodyWorld(int i, vec3 q) {
    return uOptBodyRow0[i] * q.x + uOptBodyRow1[i] * q.y + uOptBodyRow2[i] * q.z + uOptBodyTranslate[i];
}

vec3 optBodyWorldDirection(int i, vec3 v) {
    return uOptBodyRow0[i] * v.x + uOptBodyRow1[i] * v.y + uOptBodyRow2[i] * v.z;
}

vec3 optBodyNormal(int i, vec3 p) {
    return normalize(optBodyWorldDirection(i, optBodyLocalGradient(i, optBodyLocal(i, p))));
}

// Where p lies around the vertical axis of body i's box, and up it: the bins
// of the body's own sensors.
vec2 optBodyUv(int i, vec3 p) {
    vec3 lo = uOptBodyMin[i];
    vec3 hi = uOptBodyMax[i];
    vec3 q = optBodyLocal(i, p);
    vec2 across = q.xz - 0.5 * (lo.xz + hi.xz);
    return vec2(dot(across, across) > 0.0 ? fract(atan(across.y, across.x) / (2.0 * OPT_PI)) : 0.0, (q.y - lo.y) / (hi.y - lo.y));
}

// Ends the photon absorbed at p by body i, on its surface or inside it: in
// the bin of its heat sensor, if it has one.
void optEndAbsorbed(int i, vec3 p, int kind) {
    optEnd(uOptBodySensor[i] >= 0 ? optBodyUv(i, p) : vec2(0.0), kind, uOptBodySensor[i]);
}

#ifdef OPT_GLOW
// Which face of body i the local point q lies on: 1 the outside (a solid's
// only one), -1 the inside of a wall or sheet, or the top of a printed floor.
int optBodySide(int i, vec3 q) {
    if (uOptBodyForm[i] == 0 || optModuleField(i, q / uOptBodyScale[i]) > 0.0) {
        return 1;
    }
    return uOptBodyForm[i] == 1 && q.y < uOptBodyMin[i].y + 0.5 * uOptFloorThickness[i] ? 1 : -1;
}

// Light leaving body i diffusely at p, into its glow sensor.
void optPushGlow(int i, vec3 p, vec4 weights) {
    optPushEvent(optBodyUv(i, p), OPT_EVENT_GLOW, uOptBodyGlow[i], weights);
}
#endif

// --- Dielectric bodies -------------------------------------------------------------

// `lambda` in bins, as the photon's.
float optBodyIndex(int i, float lambda) {
    vec2 cauchy = uOptBodyCauchy[i];
    float um = optBandNm(lambda) * 1e-3;
    return cauchy.x + cauchy.y / (um * um);
}

// The dielectric body containing p, or -1: where a photon launched at p starts.
int optMediumAt(vec3 p) {
    if (uOptTransmissive == 0) {
        return -1;
    }
    for (int i = 0; i < OPT_BODY_COUNT; i++) {
        if (uOptBodyCauchy[i].x > 0.0 && optBodyField(i, p) < 0.0) {
            return i;
        }
    }
    return -1;
}

// Marches from inside body i to its surface along rd: the distance, OPT_INF
// when it is not reached before tLimit, -1 when the march ran out of steps.
// Other bodies are not seen from inside.
// With local bounds, a step that lands clearly beyond the surface (a local
// bound fell short) is taken back, and the march goes on by the body's own
// bound alone.
float optTraceInside(int i, vec3 ro, vec3 rd, float tLimit) {
    float t = 0.0;
    float tPrev = -1.0;
    float insidePrev = 0.0;
    // As in optTraceBodies.
    float dPrev = 0.0;
    float longStep = 0.0;
    float slope = -1.0;
#ifdef OPT_LOCAL_BOUNDS
    // The start of the last step while local bounds are in use; -1 once a
    // step went clearly past the surface (a local bound fell short): the
    // march goes back to that step's start and on by the body's own bound.
    float tLocal = 0.0;
#endif
    for (int k = 0; k < OPT_MAX_STEPS; k++) {
        vec3 q = optBodyLocal(i, ro + rd * t);
        float inside = -optBodyLocalField(i, q);
        float d = inside * uOptStepScale[i];
        float back = d;
        float dSafe = 0.0;
#ifdef OPT_LOCAL_BOUNDS
        float invBound = tLocal >= 0.0 ? optLocalInvBound(i, q) : 0.0;
        back = max(back, min(inside * invBound, uOptLocalGridA[i].w));
#endif
        if (longStep > 0.0 && longStep > dPrev + max(back, 0.0)) {
            t = tPrev + dPrev;
            longStep = 0.0;
            slope = -1.0;
            continue;
        }
#ifdef OPT_LOCAL_BOUNDS
        if (invBound > 0.0 && inside < 0.0) {
            // Beyond the surface: how far, by the local bound.
            d = min(d, inside * invBound);
        }
        if (d < -OPT_HIT_EPS && tLocal >= 0.0 && t > tLocal) {
            t = tLocal;
            tLocal = -1.0;
            tPrev = -1.0;
            longStep = 0.0;
            slope = -1.0;
            continue;
        }
#endif
        dSafe = d;
        if (d < OPT_HIT_EPS) {
            bool hit;
            d = optSurfaceStep(t, inside, tPrev, insidePrev, d, hit);
            if (hit) {
                return t;
            }
        }
#ifdef OPT_LOCAL_BOUNDS
        else if (tLocal >= 0.0) {
            tLocal = t;
            d = max(d, min(inside * invBound, uOptLocalGridA[i].w));
        }
#endif
        if (dSafe >= OPT_HIT_EPS) {
            // The local bound's step, where it is longer.
            dSafe = d;
        }
        slope = tPrev >= 0.0 && t > tPrev ? (dSafe - dPrev) / (t - tPrev) : -1.0;
        tPrev = t;
        insidePrev = inside;
        dPrev = dSafe;
        longStep = 0.0;
        if (dSafe >= OPT_HIT_EPS && t + d <= tLimit) {
            float reach = min(optLongStep(d, slope), tLimit - t);
            if (reach > d) {
                longStep = reach;
                t += reach;
                continue;
            }
        }
        t = max(t + d, 0.0);
        if (t > tLimit) {
            return OPT_INF;
        }
    }
    return -1.0;
}

// Body i's dielectric surface at p: the photon reflects with Fresnel's
// (unpolarized) reflectance, always beyond the critical angle, and otherwise
// refracts into the body or out of it. A dispersive body refracts each
// wavelength its own way: the caller has kept one (`lambda`).
void optCrossInterface(int body, vec3 p, inout vec3 ro, inout vec3 rd, float lambda) {
    vec3 n = optBodyNormal(body, p);
    vec3 facing = dot(n, rd) > 0.0 ? -n : n;
    bool entering = optMedium < 0;
    float nBody = optBodyIndex(body, lambda);
    float eta = entering ? 1.0 / nBody : nBody;
    float cosI = clamp(-dot(rd, facing), 0.0, 1.0);
    float sin2T = eta * eta * (1.0 - cosI * cosI);
    float reflectance = 1.0;
    float cosT = 0.0;
    if (sin2T < 1.0) {
        cosT = sqrt(1.0 - sin2T);
        float rs = (eta * cosI - cosT) / (eta * cosI + cosT);
        float rp = (cosI - eta * cosT) / (cosI + eta * cosT);
        reflectance = 0.5 * (rs * rs + rp * rp);
    }
    if (optRandom() < reflectance) {
        rd = reflect(rd, facing);
        ro = p + facing * optSurfaceOffset(body);
        optOffSurface = optMedium >= 0;
        return;
    }
    rd = normalize(eta * rd + (eta * cosI - cosT) * facing);
    ro = p - facing * optSurfaceOffset(body);
    optMedium = entering ? body : -1;
    optOffSurface = entering;
}

// A path inside body i starts optSurfaceOffset off its surface: the length of
// medium it skipped to get there, along rd (capped for grazing rays). Left
// out, V16's tinted slab let through 2e-4 too much.
float optSkippedMedium(int i, vec3 ro, vec3 rd) {
    return optOffSurface ? optSurfaceOffset(i) / max(abs(dot(rd, optBodyNormal(i, ro))), 0.05) : 0.0;
}

// --- Thin sheets ------------------------------------------------------------------

// The far face of body i's wall behind p, n the near face's normal (facing
// out of the wall): marched straight through along -n. False when it is not
// found within a few wall thicknesses (a hit on a wall's cut edge).
bool optSheetExit(int i, vec3 p, vec3 n, out vec3 exit) {
    float offset = optSurfaceOffset(i);
    vec3 start = p - n * offset;
    float t = optTraceInside(i, start, -n, 8.0 * uOptShellHalfThickness[i] + 1.0);
    exit = start - n * max(t, 0.0);
    return t >= 0.0 && t < OPT_INF;
}

// --- Emissive bodies --------------------------------------------------------------
// A point drawn uniformly from the shell |f| / |∇f| < ε around the surface
// and moved onto it along the gradient is area-uniform on the surface: for a
// distance field the shell is 2ε thick everywhere, and the curvature's first
// order cancels between its two sides. The shell is drawn from by rejection,
// in the cells of a grid over the body's box that can hold shell points (the
// cell pass, below), each cell as likely as any other.

bool optEmitSurface(int e, out vec3 origin, out vec3 normal) {
    origin = vec3(0.0);
    normal = vec3(0.0, 1.0, 0.0);
    vec3 cellOrigin = uOptEmitterA[e].xyz;
    float size = uOptEmitterA[e].w;
    ivec3 dims = ivec3(uOptEmitterB[e].xyz + 0.5);
    float eps = uOptEmitterB[e].w;
    int start = int(uOptEmitterN[e].x + 0.5);
    int count = int(uOptEmitterN[e].y + 0.5);
    int body = int(uOptEmitterN[e].z + 0.5);
    // |∇f| is at most the body's Lipschitz bound L, so |f| > ε L is outside the shell.
    float reach = eps / uOptStepScale[body];
    for (int i = 0; i < OPT_SURFACE_TRIES; i++) {
        int k = start + min(int(optRandom() * float(count)), count - 1);
        int cell = int(texelFetch(uOptSurfaceCells, ivec2(k % OPT_SURFACE_CELL_WIDTH, k / OPT_SURFACE_CELL_WIDTH), 0).r + 0.5);
        ivec3 c = ivec3(cell % dims.x, (cell / dims.x) % dims.y, cell / (dims.x * dims.y));
        vec3 q = cellOrigin + (vec3(c) + vec3(optRandom(), optRandom(), optRandom())) * size;
        float f = optBodyLocalField(body, q);
        if (abs(f) > reach) {
            continue;
        }
        vec3 g = optBodyLocalGradient(body, q);
        float slope = length(g);
        if (slope <= 1e-6 || abs(f) >= eps * slope) {
            continue;
        }
        vec3 surface = q - g * (f / (slope * slope));
        vec3 n = normalize(optBodyLocalGradient(body, surface));
        normal = normalize(optBodyWorldDirection(body, n));
        // Just off the surface, so the photon's first march leaves it.
        origin = optBodyWorld(body, surface) + normal * optSurfaceOffset(body);
        return true;
    }
    return false;
}

// One cell of body uOptCellBody's grid: 1 when the shell can reach into it,
// the cell's centre being within its half-diagonal plus ε of the surface.
float optCellActive(int index) {
    ivec3 dims = ivec3(uOptCellDims + 0.5);
    if (index >= dims.x * dims.y * dims.z) {
        return 0.0;
    }
    ivec3 c = ivec3(index % dims.x, (index / dims.x) % dims.y, index / (dims.x * dims.y));
    vec3 centre = uOptCellOrigin + (vec3(c) + 0.5) * uOptCellSize;
    float distanceBound = abs(optBodyLocalField(uOptCellBody, centre)) * uOptStepScale[uOptCellBody];
    return distanceBound <= 0.5 * sqrt(3.0) * uOptCellSize + uOptCellEps ? 1.0 : 0.0;
}

// The share of that cell inside the shell, over a jittered lattice of points.
// The shell is 2ε thick, so the cells' shell volumes over 2ε add up to the
// body's emitting area.
float optCellShellShare(int index) {
    ivec3 dims = ivec3(uOptCellDims + 0.5);
    ivec3 c = ivec3(index % dims.x, (index / dims.x) % dims.y, index / (dims.x * dims.y));
    vec3 cellMin = uOptCellOrigin + vec3(c) * uOptCellSize;
    float inside = 0.0;
    for (int s = 0; s < 64; s++) {
        vec3 lattice = vec3(float(s % 4), float((s / 4) % 4), float(s / 16));
        vec3 q = cellMin + (lattice + vec3(optRandom(), optRandom(), optRandom())) / 4.0 * uOptCellSize;
        float f = optBodyLocalField(uOptCellBody, q);
        bool within = abs(f) < uOptCellEps * length(optBodyLocalGradient(uOptCellBody, q));
#ifdef OPT_GLOW
        within = within && (uOptCellSide == 0 || optBodySide(uOptCellBody, q) == uOptCellSide);
#endif
        inside += within ? 1.0 : 0.0;
    }
    return inside / 64.0;
}

#ifdef OPT_LOCAL_BOUNDS
// One cell of body uOptLocalBody's bound grid: the largest |∇f| at a
// jittered lattice of points in it, by central differences a hundredth of a
// cell wide (so a kink's slope counts as the larger side's, near enough).
float optLocalGradient(int index) {
    ivec3 dims = ivec3(uOptLocalDims + 0.5);
    if (index >= dims.x * dims.y * dims.z) {
        return 0.0;
    }
    ivec3 c = ivec3(index % dims.x, (index / dims.x) % dims.y, index / (dims.x * dims.y));
    vec3 cellMin = uOptLocalOrigin + vec3(c) * uOptLocalCell;
    float h = 0.01 * uOptLocalCell;
    float n = float(OPT_LOCAL_SAMPLES_PER_AXIS);
    float largest = 0.0;
    for (int s = 0; s < OPT_LOCAL_SAMPLES_PER_AXIS * OPT_LOCAL_SAMPLES_PER_AXIS * OPT_LOCAL_SAMPLES_PER_AXIS; s++) {
        vec3 lattice = vec3(float(s % OPT_LOCAL_SAMPLES_PER_AXIS), float((s / OPT_LOCAL_SAMPLES_PER_AXIS) % OPT_LOCAL_SAMPLES_PER_AXIS), float(s / (OPT_LOCAL_SAMPLES_PER_AXIS * OPT_LOCAL_SAMPLES_PER_AXIS)));
        vec3 q = cellMin + (lattice + vec3(optRandom(), optRandom(), optRandom())) / n * uOptLocalCell;
        largest = max(largest, length(optBodyLocalGradient(uOptLocalBody, q, h)));
    }
    return largest;
}
#endif
#else
bool optEmitSurface(int e, out vec3 origin, out vec3 normal) {
    origin = vec3(0.0);
    normal = vec3(0.0, 1.0, 0.0);
    return false;
}

float optCellActive(int index) {
    return 0.0;
}

float optCellShellShare(int index) {
    return 0.0;
}
#endif

// Returns the hit distance and the body hit, OPT_INF when no body is hit
// before tLimit, or -1 when the march ran out of steps (counted as lost,
// never guessed).
float optTraceBodies(vec3 ro, vec3 rd, float tLimit, out int body) {
    body = -1;
#if OPT_BODY_COUNT > 0
    vec2 span = optBoxSpan(ro, rd, uOptBodiesMin, uOptBodiesMax);
    float t = max(span.x, 0.0);
    float tEnd = min(span.y, tLimit);
    if (t > tEnd) {
        return OPT_INF;
    }
#ifdef OPT_LOCAL_BOUNDS
    // The start of the last step while local bounds are in use; -1 once a
    // step landed clearly inside a body (a local bound fell short): the
    // march goes back to that step's start and on by the bodies' own bounds.
    float tLocal = t;
#endif
    // The previous point, for optSurfaceStep's secant.
    float tPrev = -1.0;
    float fieldPrev = 0.0;
    int bodyPrev = -1;
    // The safe step at the previous point, the step made instead when it was
    // longer (0 otherwise), and how the safe step changes along the ray.
    float dPrev = 0.0;
    float longStep = 0.0;
    float slope = -1.0;
    for (int i = 0; i < OPT_MAX_STEPS; i++) {
        float field;
        vec3 q;
        float second;
        float back;
#ifdef OPT_LOCAL_BOUNDS
        float d = optWorldStep(ro + rd * t, rd, tLocal >= 0.0, body, field, q, second, back);
        if (longStep > 0.0 && longStep > dPrev + max(back, 0.0)) {
            t = tPrev + dPrev;
            longStep = 0.0;
            slope = -1.0;
            continue;
        }
        if (d < -OPT_HIT_EPS && tLocal >= 0.0 && t > tLocal) {
            t = tLocal;
            tLocal = -1.0;
            tPrev = -1.0;
            longStep = 0.0;
            slope = -1.0;
            continue;
        }
        if (tLocal >= 0.0 && d >= OPT_HIT_EPS) {
            tLocal = t;
        }
#else
        float d = optWorldStep(ro + rd * t, rd, false, body, field, q, second, back);
        if (longStep > 0.0 && longStep > dPrev + max(back, 0.0)) {
            t = tPrev + dPrev;
            longStep = 0.0;
            slope = -1.0;
            continue;
        }
#endif
        float dSafe = d;
        if (d < OPT_HIT_EPS) {
            bool hit;
            d = min(optSurfaceStep(t, field, body == bodyPrev ? tPrev : -1.0, fieldPrev, d, hit), second);
            if (hit) {
                return t;
            }
        }
        slope = tPrev >= 0.0 && t > tPrev ? (dSafe - dPrev) / (t - tPrev) : -1.0;
        tPrev = t;
        fieldPrev = field;
        bodyPrev = body;
        dPrev = dSafe;
        longStep = 0.0;
        // Not from a point near a surface: optSurfaceStep's steps are aimed, not safe.
        if (dSafe >= OPT_HIT_EPS && t + d <= tEnd) {
            // Not past the end: what lies before it would go unseen.
            float reach = min(optLongStep(d, slope), tEnd - t);
            if (reach > d) {
                longStep = reach;
                t += reach;
                continue;
            }
        }
        t = max(t + d, 0.0);
        if (t > tEnd) {
            body = -1;
            return OPT_INF;
        }
    }
    return -1.0;
#else
    return OPT_INF;
#endif
}

// --- Slices -----------------------------------------------------------------------

// What a slice records of a photon crossing it: its weight for irradiance
// (crossings from the front only), and for fluence the weight over |cos θ|
// to the plane's normal. Below |cos θ| = 0.1 the crossing counts 20 times
// its weight, the mean of 1 / |cos θ| over that band for light arriving
// evenly from all directions (the usual surface-crossing fluence
// estimator), which keeps grazing crossings from blowing up the variance.
float optSliceGain(int i, vec3 rd) {
    if (uOptPlaneMode[i] == 1) {
        return 1.0;
    }
    float mu = abs(dot(rd, uOptPlaneNormal[i]));
    return mu >= 0.1 ? 1.0 / mu : 20.0;
}

// --- The camera ------------------------------------------------------------------
// A point x whose intensity towards the camera is I (W/sr per watt of photon)
// adds I / (d² Ω) to the pixel it projects into, Ω the pixel's solid angle,
// A cos³θ on the image plane at distance 1: the pixel's mean radiance. d is
// in mm here; the readout turns mm⁻² into m⁻².

// Projects x into the frame: its (u, v), the direction and distance to the
// camera, and 1 / (d² Ω). False when x lies behind the camera or outside the frame.
bool optCameraProject(vec3 x, out vec2 uv, out vec3 toCamera, out float dist, out float gain) {
    uv = vec2(0.0);
    toCamera = vec3(0.0, 1.0, 0.0);
    dist = 0.0;
    gain = 0.0;
    vec3 q = x - uOptCameraPos;
    float z = dot(q, uOptCameraForward);
    if (z <= 0.0) {
        return false;
    }
    vec2 s = vec2(dot(q, uOptCameraRight), dot(q, uOptCameraUp)) / (z * uOptCameraTan);
    if (abs(s.x) >= 1.0 || abs(s.y) >= 1.0) {
        return false;
    }
    uv = s * 0.5 + 0.5;
    dist = length(q);
    toCamera = -q / dist;
    float c = z / dist;
    gain = 1.0 / (dist * dist * uOptCameraPixelArea * c * c * c);
    return true;
}

// The share of light crossing `dist` mm of the air that is neither scattered nor absorbed.
vec4 optAirTransmittance(float dist) {
    return exp(-(optAirScattering + optAirAbsorption) * dist);
}

// Whether the segment from ro to the camera is clear of emitters and bodies
// (sensors do not show: they are instruments, not things).
bool optCameraVisible(vec3 ro, vec3 rd, float dist, int convexSource) {
    if (optEmittersHit(ro, rd, convexSource) < dist) {
        return false;
    }
    int body;
    float t = optTraceBodies(ro, rd, dist, body);
    return t >= dist;
}

// The emission point seen by the camera: a Lambertian emitter's intensity
// is cos θ / π per watt. Its weight is 1 even under portal sampling, which
// biases only the direction.
void optCameraFromEmitter(vec3 origin, vec3 normal, int convexSource) {
    vec2 uv;
    vec3 toCamera;
    float dist;
    float gain;
    if (!optCameraProject(origin, uv, toCamera, dist, gain)) {
        return;
    }
    float cosine = dot(normal, toCamera);
    if (cosine <= 0.0 || !optCameraVisible(origin, toCamera, dist, convexSource)) {
        return;
    }
    optPushEvent(uv, OPT_EVENT_CAMERA, uOptCameraSensor, gain * cosine / OPT_PI * optAirTransmittance(dist));
}

// A scattering in the air seen by the camera, before the photon's fate is
// drawn: the intensity scattered towards it is the albedo times the phase
// function's density in that direction. Only for photons that have already
// scattered or met a surface: the first scattering is the camera pass's.
void optCameraFromAir(vec3 p, vec3 rd) {
    vec2 uv;
    vec3 toCamera;
    float dist;
    float gain;
    if (!optCameraProject(p, uv, toCamera, dist, gain) || !optCameraVisible(p, toCamera, dist, -1)) {
        return;
    }
    // The photon got here and collided: its weights are the colliding ones.
    vec4 albedo = optAirScattering / max(optAirScattering + optAirAbsorption, vec4(1e-30));
    vec4 intensity = albedo * optHgDensity(dot(rd, toCamera), uOptAir.z);
    optPushEvent(uv, OPT_EVENT_CAMERA, uOptCameraSensor, optWeights * intensity * gain * optAirTransmittance(dist));
}

#if OPT_BODY_COUNT > 0
// A body hit seen by the camera, before the photon's fate is drawn: the
// intensity reflected towards it is ρ times the density of the outgoing
// direction, cos θ / π (diffuse) or (e + 1) / 2π cos^e α about the mirror
// direction (glossy). Mirrors and dielectric surfaces cannot be connected to
// a pinhole: the camera pass sees through them.
void optCameraFromSurface(int body, int material, vec3 p, vec3 n, vec3 rd) {
    vec2 uv;
    vec3 toCamera;
    float dist;
    float gain;
    if (!optCameraProject(p, uv, toCamera, dist, gain)) {
        return;
    }
    float cosine = dot(n, toCamera);
    if (cosine <= 0.0) {
        return;
    }
    float density;
    if (uOptMaterial[material] == 3) {
        float e = uOptGlossExponent[material];
        float alignment = dot(reflect(rd, n), toCamera);
        density = alignment > 0.0 ? (e + 1.0) / (2.0 * OPT_PI) * pow(alignment, e) : 0.0;
    } else {
        density = cosine / OPT_PI;
    }
    if (density <= 0.0) {
        return;
    }
    vec3 ro = p + n * optSurfaceOffset(body);
    if (!optCameraVisible(ro, toCamera, dist, -1)) {
        return;
    }
    vec4 reflectance;
    vec4 transmittance;
    optSurfaceSpectra(material, reflectance, transmittance);
    optPushEvent(uv, OPT_EVENT_CAMERA, uOptCameraSensor, optWeights * reflectance * density * gain * optAirTransmittance(dist));
}

// A thin sheet's far face seen by the camera: the diffusely transmitted
// share leaves it as from a Lambertian surface, T d cos θ / π. (Its near
// face reflects like a Lambertian one, through optCameraFromSurface.)
void optCameraFromSheet(int body, int material, vec3 exit, vec3 nOut) {
    vec2 uv;
    vec3 toCamera;
    float dist;
    float gain;
    if (!optCameraProject(exit, uv, toCamera, dist, gain)) {
        return;
    }
    float cosine = dot(nOut, toCamera);
    vec2 transmission = uOptTransmission[material];
    if (cosine <= 0.0 || transmission.x * transmission.y <= 0.0) {
        return;
    }
    vec3 ro = exit + nOut * optSurfaceOffset(body);
    if (!optCameraVisible(ro, toCamera, dist, -1)) {
        return;
    }
    vec4 reflectance;
    vec4 transmittance;
    optSurfaceSpectra(material, reflectance, transmittance);
    optPushEvent(uv, OPT_EVENT_CAMERA, uOptCameraSensor, optWeights * transmittance * transmission.y * cosine / OPT_PI * gain * optAirTransmittance(dist));
}
#endif

#if OPT_BODY_COUNT > 0
// --- The irradiance grids ------------------------------------------------------
// What the camera pass needs to see a diffuse surface through a mirror, a
// dielectric or a clear sheet: the light it sends back, which only the
// photons know. Each body with a diffuse surface has a grid of cubic cells
// over its own box, six patches a cell (the dominant axis of a face's normal
// and its sign), so a small fixture keeps fine cells in a wide room and no
// two bodies share a patch. Each photon hitting a Lambert surface adds its flux times
// ρ(λ) / ρ̄ (an OPT_EVENT_GRID event, splatted into uOptIrrTally) to the
// patch of its cell and normal bin, before its fate there is drawn; ρ̄ is the
// material's scale (uOptReflectance), so a grey surface adds its flux as it
// is. On a thin sheet it adds either what the near face reflects or what the
// far one lets out, drawn by their scales. Each photon ending adds one to an
// ended-photon counter. A camera ray reaching such a face reads
// Φ ρ̄ / (π N A): Φ its patch's sum, N the photons ended so far, A the area
// of the plane through its hit point, with its normal, inside the cell. That
// is exact on a flat face and biased only where a face curves, ends, doubles
// back or changes its colour (not its grey level) inside a cell; the
// camera's error adds the patch's own noise.
//
// Both sides find a point's cell after moving it a tenth of a cell into the
// surface, so a face lying on a cell's boundary falls in one cell, the same
// for photons and camera rays, and the area is that of the moved plane.

// The patch of a point on body i's face (n towards the side its light comes
// from), -1 outside its grid; `cellMin` the cell's corner, `moved` the moved point.
int optIrrPatch(int i, vec3 p, vec3 n, out vec3 cellMin, out vec3 moved) {
    vec4 grid = uOptIrrGridA[i];
    ivec4 cells = uOptIrrGridB[i];
    moved = p - n * (0.1 * grid.w);
    ivec3 c = ivec3(floor((moved - grid.xyz) / grid.w));
    if (any(lessThan(c, ivec3(0))) || any(greaterThanEqual(c, cells.xyz))) {
        return -1;
    }
    cellMin = grid.xyz + vec3(c) * grid.w;
    vec3 a = abs(n);
    int axis = a.x >= a.y && a.x >= a.z ? 0 : (a.y >= a.z ? 1 : 2);
    int bin = axis * 2 + (n[axis] < 0.0 ? 1 : 0);
    return cells.w + ((c.z * cells.y + c.y) * cells.x + c.x) * 6 + bin;
}

// Adds to the patch of body i's face at p (n towards the side it is seen from).
void optDepositIrradiance(int i, vec3 p, vec3 n, vec4 weights) {
    vec3 cellMin;
    vec3 moved;
    int patchIndex = optIrrPatch(i, p, n, cellMin, moved);
    if (patchIndex >= 0) {
        optPushBin(uint(patchIndex), OPT_EVENT_GRID, -1, weights);
    }
}

// The area of the plane through x with normal n inside the cube at lo of
// side `size`: the polygon its 12 edges cut, at most 6 points, in order.
float optPlaneCellArea(vec3 lo, float size, vec3 x, vec3 n) {
    vec3 points[6];
    int count = 0;
    for (int axis = 0; axis < 3; axis++) {
        int u = axis == 0 ? 1 : (axis == 1 ? 2 : 0);
        int v = axis == 0 ? 2 : (axis == 1 ? 0 : 1);
        for (int k = 0; k < 4; k++) {
            vec3 a = lo;
            a[u] += (k & 1) == 1 ? size : 0.0;
            a[v] += (k & 2) == 2 ? size : 0.0;
            vec3 b = a;
            b[axis] += size;
            float sa = dot(n, a - x);
            float sb = dot(n, b - x);
            if ((sa < 0.0) != (sb < 0.0) && count < 6) {
                points[count] = a + (b - a) * (sa / (sa - sb));
                count += 1;
            }
        }
    }
    if (count < 3) {
        return 0.0;
    }
    vec3 centre = vec3(0.0);
    for (int i = 0; i < 6; i++) {
        if (i < count) {
            centre += points[i];
        }
    }
    centre /= float(count);
    vec3 t;
    vec3 bt;
    optBasis(n, t, bt);
    float angles[6];
    for (int i = 0; i < 6; i++) {
        if (i < count) {
            vec3 d = points[i] - centre;
            angles[i] = atan(dot(d, bt), dot(d, t));
        }
    }
    // Insertion sort by angle about the centre.
    for (int i = 1; i < 6; i++) {
        if (i >= count) {
            break;
        }
        for (int j = i; j > 0; j--) {
            if (angles[j - 1] <= angles[j]) {
                break;
            }
            float angle = angles[j];
            angles[j] = angles[j - 1];
            angles[j - 1] = angle;
            vec3 point = points[j];
            points[j] = points[j - 1];
            points[j - 1] = point;
        }
    }
    float area = 0.0;
    for (int i = 0; i < 6; i++) {
        if (i < count) {
            vec3 next = points[i + 1 < count ? i + 1 : 0];
            area += dot(cross(points[i] - centre, next - centre), n);
        }
    }
    return 0.5 * abs(area);
}

vec4 optIrrFetch(int index) {
    return texelFetch(uOptIrrTally, ivec2(index % OPT_IRR_WIDTH, index / OPT_IRR_WIDTH), 0);
}

// The photons ended so far: the N the grids' sums are over.
float optIrrPhotons() {
    float photons = 0.0;
    for (int i = 0; i < OPT_IRR_COUNTERS; i++) {
        photons += optIrrFetch(uOptIrrPatches + i).x;
    }
    return photons;
}

// The patch's flux per area on body i's face at p (n towards the side it is seen
// from), CIE XYZ per watt of in-band flux per mm², and the variance of its Y.
vec3 optIrradiance(int i, vec3 p, vec3 n, float photons, out float varianceY) {
    varianceY = 0.0;
    vec3 cellMin;
    vec3 moved;
    int patchIndex = optIrrPatch(i, p, n, cellMin, moved);
    if (patchIndex < 0 || photons <= 0.0) {
        return vec3(0.0);
    }
    float cell = uOptIrrGridA[i].w;
    float area = optPlaneCellArea(cellMin, cell, moved, n);
    if (area <= 1e-6 * cell * cell) {
        return vec3(0.0);
    }
    vec4 tally = optIrrFetch(patchIndex);
    float scale = 1.0 / (photons * area);
    varianceY = tally.w * scale * scale;
    return tally.xyz * scale;
}

// The scale a thin sheet's patches are read with: R̄ + T̄ d.
float optSheetScale(int slot) {
    return uOptReflectance[slot] + uOptTransmission[slot].x * uOptTransmission[slot].y;
}

// A photon on body i's thin sheet: what its near face at p (normal n) reflects, or
// what its far face at `exit` lets out diffusely.
void optDepositSheet(int i, int slot, vec3 p, vec3 n, bool through, vec3 exit) {
    float scale = optSheetScale(slot);
    if (scale <= 0.0) {
        return;
    }
    vec4 reflectance;
    vec4 transmittance;
    optSurfaceSpectra(slot, reflectance, transmittance);
    if (optRandom() * scale < uOptReflectance[slot]) {
        optDepositIrradiance(i, p, n, optWeights * reflectance / uOptReflectance[slot]);
    } else if (through) {
        optDepositIrradiance(i, exit, -n, optWeights * transmittance / uOptTransmission[slot].x);
    }
}
#endif

// --- The camera pass -------------------------------------------------------------
// One sample per camera pixel: a ray from the pinhole through a random point
// of the pixel, at four wavelengths drawn as photons draw theirs, follows
// mirrors (weighted by their reflectance), dielectric surfaces (reflected or
// refracted by Fresnel's odds, as photons are; radiance scales by (n₁/n₂)²
// across a refraction; a dispersive one keeps one wavelength) and the
// straight part of thin sheets (T (1 − d)), losing what the media it crosses
// scatter or absorb. Reaching an emitter (a glowing body too) after at least
// one of them, it adds the emitter's radiance; reaching a Lambert surface or a
// thin sheet's diffuse faces after one, it adds their radiance from the
// irradiance grid.
// Along every stretch of hazy air it crosses, it adds the light scattered
// there straight from an emitter (optHazeSingle), seen directly or not.
// Everything else the camera sees comes from the photons (light tracing to
// the camera); a ray that meets a surface or an emitter straight away adds
// nothing here, and photons do not show their first scattering, so no path
// is counted twice. Writes CIE XYZ (and Y², and the variance the grid's own
// noise gives Y) per sample, per watt of in-band flux per mm² sr; the readout
// divides by the samples.
//
// The grid holds colours, not spectra, so a tinted mirror, sheet or medium
// in front of it can only tint its X, Y and Z: each by the tint's mean over
// the emitted light. Exact for a grey surface lit by that light; near enough
// for coloured ones, less so the more saturated both are.
//
// The live picture (uOptLivePass) is the same pass without the photons'
// share: it also reads the grid where the ray meets a diffuse face straight
// away, and shows emitters seen directly. The grid does not depend on the
// camera, so it follows a moving one at once. It is display only: light and
// shadow come out as coarse as the cells, each read moved by up to half a
// cell along the face so that cells blend instead of showing as squares, and
// glossy surfaces look matt.

// What each wavelength's part of a camera ray is worth (1, or after a
// dispersive refraction 0 and one with all of it), and the ray's throughput
// so far at each. optRayGrey is the throughput with every tint at its scale,
// free of the wavelengths drawn.
vec4 optRayShare = vec4(1.0);
vec4 optRayThroughput = vec4(1.0);
float optRayGrey = 1.0;

// Whether light leaving emitter e at y along w reaches `dist` mm on, as a
// photon would: past the other emitters, the bodies and absorbing planes.
bool optLightReaches(int e, vec3 y, vec3 w, float dist) {
    int convexSource = optEmitterKind(e) >= 3 ? -1 : e;
    if (optEmittersHit(y, w, convexSource) < dist) {
        return false;
    }
    vec2 uv;
    int sensor;
    if (optSensorHit(y, w, uv, sensor) < dist) {
        return false;
    }
    int body;
    float t = optTraceBodies(y, w, dist, body);
    return t >= dist;
}

// Single scattering in the air along the segment ro + t rd, 0 < t < tEnd:
// the light that reaches a point straight from an emitter and scatters
// towards the camera, by next-event estimation. The emitter is drawn by its
// share of the light at the ray's wavelengths together, a point on it
// area-uniform, and t by equiangular sampling about that point (pdf
// D / ((θb − θa) r²), D the point's distance from the line), which cancels
// the 1 / r² of its intensity. Radiance per watt per mm² sr at each
// wavelength, before the throughput up to ro.
vec4 optHazeSingle(vec3 ro, vec3 rd, float tEnd) {
    vec4 worth = optRayShare * optRayThroughput;
    float total = dot(worth, vec4(1.0));
    if (total <= 0.0) {
        return vec4(0.0);
    }
    float u = optRandom() * total;
    int e = 0;
    vec4 share = vec4(0.0);
    float chance = 0.0;
    for (int k = 0; k < OPT_MAX_EMITTERS; k++) {
        if (k >= uOptEmitterCount) {
            break;
        }
        vec4 candidate = uOptEmitterCount == 1 ? vec4(1.0) : optEmitterShare(k);
        float weight = dot(worth, candidate);
        if (weight <= 0.0) {
            continue;
        }
        e = k;
        share = candidate;
        chance = weight / total;
        u -= weight;
        if (u < 0.0) {
            break;
        }
    }
    if (chance <= 0.0) {
        return vec4(0.0);
    }
    vec3 y;
    vec3 normal;
    if (!optEmit(e, y, normal)) {
        return vec4(0.0);
    }
    float along = dot(y - ro, rd);
    float D = length(y - ro - rd * along);
    if (D <= 1e-5) {
        return vec4(0.0);
    }
    float thetaA = atan(-along, D);
    float thetaB = atan(tEnd - along, D);
    float t = along + D * tan(mix(thetaA, thetaB, optRandom()));
    vec3 x = ro + rd * t;
    vec3 w = x - y;
    float r = length(w);
    w /= r;
    float cosine = dot(normal, w);
    if (cosine <= 0.0 || !optLightReaches(e, y, w, r)) {
        return vec4(0.0);
    }
    return share / chance * optAirScattering * exp(-(optAirScattering + optAirAbsorption) * (t + r))
        * (optHgDensity(dot(w, -rd), uOptAir.z) * cosine / OPT_PI * (thetaB - thetaA) / D);
}

// Adds `radiance` at each wavelength, through the ray's throughput.
void optAddRadiance(vec4 radiance, inout vec3 sum) {
    sum += optColours * (optRayShare * optRayThroughput * radiance) * 0.25;
}

#if OPT_BODY_COUNT > 0
// Adds a diffuse face's light from body i's grid, times `scale` (its material's
// scale over π), through the ray's tint, to `sum` and `variance`.
void optAddIrradiance(int i, vec3 p, vec3 n, float photons, float scale, inout vec3 sum, inout float variance) {
    float varianceY;
    vec3 xyz = vec3(0.0);
    if (uOptLivePass == 1) {
        vec3 t;
        vec3 b;
        optBasis(n, t, b);
        vec2 shift = (vec2(optRandom(), optRandom()) - 0.5) * uOptIrrGridA[i].w;
        xyz = optIrradiance(i, p + t * shift.x + b * shift.y, n, photons, varianceY);
    }
    // Past the face's edge there is nothing to read: stay at the point.
    if (xyz.y <= 0.0) {
        xyz = optIrradiance(i, p, n, photons, varianceY);
    }
    vec3 tint = vec3(optRayGrey)
        + optColours * (optRayShare * (optRayThroughput - optRayGrey)) * 0.25 / max(uOptEmissionXyz, vec3(1e-30));
    sum += xyz * tint * scale;
    variance += varianceY * scale * scale * tint.y * tint.y;
}
#endif

vec3 optCameraSample(vec2 pixel, out float gridVariance) {
    gridVariance = 0.0;
    vec3 sum = vec3(0.0);
#if OPT_BODY_COUNT > 0
    float photons = uOptIrrOn == 1 ? optIrrPhotons() : 0.0;
#endif
    optDrawWavelengths(optPickEmitter());
    optPrepareAir();
    vec2 s = (pixel + vec2(optRandom(), optRandom())) / vec2(uOptCameraSize) * 2.0 - 1.0;
    vec3 rd = normalize(uOptCameraForward + uOptCameraRight * (s.x * uOptCameraTan.x) + uOptCameraUp * (s.y * uOptCameraTan.y));
    vec3 ro = uOptCameraPos;
    int specular = 0;
#if OPT_BODY_COUNT > 0
    optMedium = optMediumAt(ro);
#endif
    for (int bounce = 0; bounce <= uOptMaxBounces; bounce++) {
        int emitter;
        float tEmitter = optNearestEmitter(ro, rd, emitter);
        float tLimit = min(tEmitter, optWorldExit(ro, rd));
        int body = -1;
        float tBody = OPT_INF;
        vec4 medium = uOptAir;
        vec4 sigmaT = optAirScattering + optAirAbsorption;
#if OPT_BODY_COUNT > 0
        if (optMedium >= 0) {
            body = optMedium;
            tBody = optTraceInside(optMedium, ro, rd, tLimit);
            medium = uOptBodyMedium[optMedium];
            vec4 scattering;
            vec4 absorption;
            optMediumSpectra(medium, optMedium, scattering, absorption);
            sigmaT = scattering + absorption;
        } else {
            tBody = optTraceBodies(ro, rd, tLimit, body);
        }
#endif
        if (tBody < 0.0) {
            return sum;
        }
        float tEnd = min(tBody, tLimit);
        if (optMedium < 0 && uOptAir.x > 0.0 && tEnd > 0.0) {
            optAddRadiance(optHazeSingle(ro, rd, tEnd), sum);
        }
        float crossed = tEnd;
#if OPT_BODY_COUNT > 0
        if (optMedium >= 0 && medium.x + medium.y > 0.0) {
            crossed += optSkippedMedium(optMedium, ro, rd);
        }
#endif
        optRayThroughput *= exp(-sigmaT * crossed);
        optRayGrey *= exp(-(medium.x + medium.y) * crossed);
#if OPT_BODY_COUNT > 0
        if (tBody < tLimit) {
            vec3 p = ro + rd * tBody;
            int slot = optSurfaceMaterial(body, p);
            int material = uOptMaterial[slot];
            vec4 reflectance;
            vec4 transmittance;
            optSurfaceSpectra(slot, reflectance, transmittance);
            if ((specular > 0 || uOptLivePass == 1) && optMedium != body) {
                // A glowing body glows from its outside, whatever its material.
                for (int e = 0; e < OPT_MAX_EMITTERS; e++) {
                    if (e < uOptEmitterCount && optEmitterKind(e) == 5 && int(uOptEmitterN[e].z + 0.5) == body) {
                        optAddRadiance(optEmitterRadiance(e, p, rd), sum);
                    }
                }
            }
            if (material == 2) {
                vec3 n = optBodyNormal(body, p);
                n = dot(n, rd) > 0.0 ? -n : n;
                optRayThroughput *= reflectance;
                optRayGrey *= uOptReflectance[slot];
                rd = reflect(rd, n);
                ro = p + n * optSurfaceOffset(body);
            } else if (material == 4) {
                int before = optMedium;
                int kept = 0;
                if (uOptBodyCauchy[body].y != 0.0) {
                    vec4 worth = optRayShare * optRayThroughput;
                    float total = dot(worth, vec4(1.0));
                    if (total <= 0.0) {
                        return sum;
                    }
                    kept = optPickWavelength(worth);
                    optRayShare = vec4(0.0);
                    optRayShare[kept] = total / optRayThroughput[kept];
                }
                float index = optBodyIndex(body, optLambdas[kept]);
                optCrossInterface(body, p, ro, rd, optLambdas[kept]);
                if (optMedium != before) {
                    // Light runs the other way: out of the body when the ray enters it.
                    float squeeze = before < 0 ? 1.0 / (index * index) : index * index;
                    optRayThroughput *= squeeze;
                    optRayGrey *= squeeze;
                }
            } else if (material == 5) {
                vec3 n = optBodyNormal(body, p);
                n = dot(n, rd) > 0.0 ? -n : n;
                vec3 exit;
                bool through = optSheetExit(body, p, n, exit);
                vec2 transmission = uOptTransmission[slot];
                if ((specular > 0 || uOptLivePass == 1) && uOptIrrOn == 1) {
                    optAddIrradiance(body, p, n, photons, optSheetScale(slot) / OPT_PI, sum, gridVariance);
                }
                if (!through) {
                    return sum;
                }
                optRayThroughput *= transmittance * (1.0 - transmission.y);
                optRayGrey *= transmission.x * (1.0 - transmission.y);
                ro = exit - n * optSurfaceOffset(body);
            } else {
                bool stored = uOptLivePass == 1 ? material == 1 || material == 3 : material == 1 && specular > 0;
                if (stored && uOptIrrOn == 1) {
                    vec3 n = optBodyNormal(body, p);
                    n = dot(n, rd) > 0.0 ? -n : n;
                    optAddIrradiance(body, p, n, photons, uOptReflectance[slot] / OPT_PI, sum, gridVariance);
                }
                return sum;
            }
            specular += 1;
            if (optRayGrey <= 0.0) {
                return sum;
            }
            continue;
        }
#endif
        if (emitter >= 0 && tEmitter <= tLimit && (specular > 0 || uOptLivePass == 1)) {
            optAddRadiance(optEmitterRadiance(emitter, ro + rd * tEmitter, rd), sum);
        }
        return sum;
    }
    return sum;
}

// What a pixel sees, through mirrors but not glass: the surface's normal and
// how far its tangent plane lies from the camera's target, in distances to
// that target (the same all over a flat wall). An emitter has no normal and
// an offset of its own; nothing is all zeros.
vec4 optGuideSample(vec2 pixel) {
    vec2 s = (pixel + vec2(optRandom(), optRandom())) / vec2(uOptCameraSize) * 2.0 - 1.0;
    vec3 rd = normalize(uOptCameraForward + uOptCameraRight * (s.x * uOptCameraTan.x) + uOptCameraUp * (s.y * uOptCameraTan.y));
    vec3 ro = uOptCameraPos;
    vec3 origin = uOptCameraPos + uOptCameraForward * uOptCameraTarget;
    for (int bounce = 0; bounce < 4; bounce++) {
        int emitter;
        float tEmitter = optNearestEmitter(ro, rd, emitter);
        float tLimit = min(tEmitter, optWorldExit(ro, rd));
#if OPT_BODY_COUNT > 0
        int body = -1;
        float tBody = optTraceBodies(ro, rd, tLimit, body);
        if (tBody >= 0.0 && tBody < tLimit) {
            vec3 p = ro + rd * tBody;
            vec3 n = optBodyNormal(body, p);
            n = dot(n, rd) > 0.0 ? -n : n;
            if (uOptMaterial[optSurfaceMaterial(body, p)] == 2) {
                rd = reflect(rd, n);
                ro = p + n * optSurfaceOffset(body);
                continue;
            }
            return vec4(n, dot(n, p - origin) / uOptCameraTarget);
        }
#endif
        return emitter >= 0 && tEmitter <= tLimit ? vec4(vec3(0.0), 10.0 * float(emitter + 1)) : vec4(0.0);
    }
    return vec4(0.0);
}

// --- One photon ------------------------------------------------------------------

void main() {
    ivec2 texel = ivec2(gl_FragCoord.xy);
    if (uOptCellPass > 0) {
        int index = texel.y * OPT_CELL_PASS_WIDTH + texel.x;
        optState = optPcg(uint(index) ^ optPcg(uint(uOptCellPass)));
        float reached = optCellActive(index);
        outStateA = vec4(reached, reached > 0.0 ? optCellShellShare(index) : 0.0, 0.0, 0.0);
        return;
    }
#ifdef OPT_LOCAL_BOUNDS
    if (uOptLocalPass == 1) {
        int index = texel.y * OPT_LOCAL_PASS_WIDTH + texel.x;
        optState = optPcg(uint(index) ^ 0x68bc21ebu);
        outStateA = vec4(optLocalGradient(index), 0.0, 0.0, 0.0);
        return;
    }
#endif
    if (uOptCameraPass == 1) {
        optState = optPcg(uint(uOptSeed) ^ optPcg(uint(uOptCameraPassIndex) ^ optPcg(uint(texel.y * uOptCameraSize.x + texel.x) + 0x85ebca6bu)));
        if (uOptGuidePass == 1) {
            outStateA = optGuideSample(vec2(texel));
            return;
        }
        float gridVariance;
        vec3 xyz = optCameraSample(vec2(texel), gridVariance);
        outStateA = vec4(xyz, 1.0);
        outStateB = vec4(xyz.y * xyz.y, gridVariance, 0.0, 0.0);
        return;
    }
    uint photon = uint(texel.y * uOptGridWidth + texel.x);
    optClearEvents();

    vec3 ro;
    vec3 rd;
    int first;
    int convexSource = -1;
    vec4 slot = texelFetch(uOptStateC, texel, 0);
    optLaunches = slot.y;
    if (slot.x < 0.0) {
        if (optLaunches >= float(uOptLaunchQuota)) {
            // The slot has launched its share and its last photon has ended.
            optSaveState(vec3(0.0), vec3(0.0, 1.0, 0.0), -1);
            return;
        }
        optState = optPcg(uint(uOptSeed) ^ optPcg(uint(optLaunches) ^ optPcg(photon)));
        optLaunches += 1.0;
        int source = optPickEmitter();
        optDrawWavelengths(source);
        optPrepareAir();
        vec3 normal;
        if (!optEmit(source, ro, normal)) {
            optEnd(vec2(0.0), OPT_EVENT_LOST, -1);
            return;
        }
#ifdef OPT_GLOW
        // A glowing body's own light leaves it evenly; a portal only biases its direction.
        if (optEmitterKind(source) == 5) {
            int glowing = int(uOptEmitterN[source].z + 0.5);
            if (uOptBodyGlow[glowing] >= 0 && optBodySide(glowing, optBodyLocal(glowing, ro)) == uOptBodyGlowSide[glowing]) {
                optPushGlow(glowing, ro, vec4(1.0));
            }
        }
#endif
        rd = optEmitDirection(ro, normal);
        convexSource = optEmitterKind(source) >= 3 ? -1 : source;
        first = 0;
#if OPT_BODY_COUNT > 0
        // A source inside a dielectric body (an LED in resin) starts in it.
        optMedium = optMediumAt(ro);
#endif
        if (uOptCameraSensor >= 0 && optMedium < 0) {
            optCameraFromEmitter(ro, normal, convexSource);
        }
    } else {
        vec4 a = texelFetch(uOptStateA, texel, 0);
        vec4 b = texelFetch(uOptStateB, texel, 0);
        ro = a.xyz;
        rd = b.xyz;
        int packedState = int(slot.x + 0.5);
        first = packedState & 511;
        optMedium = ((packedState >> 9) & 15) - 1;
        optPhotonPass = float((packedState >> 13) & 511) + 1.0;
        optOffSurface = (packedState >> 22) == 1;
        // The wavelengths, from the launch's own first draws.
        optState = optPcg(uint(uOptSeed) ^ optPcg(uint(optLaunches - 1.0) ^ optPcg(photon)));
        optDrawWavelengths(optPickEmitter());
        optPrepareAir();
        optWeights = vec4(a.w, b.w, slot.zw);
        optState = optPcg(uint(uOptSeed) ^ optPcg(uint(optLaunches - 1.0) ^ optPcg(photon ^ optPcg(uint(optPhotonPass) + 0x9e3779b9u))));
    }

    for (int bounce = first; bounce <= uOptMaxBounces; bounce++) {
        vec2 uv;
        int sensor;
        float tSensor = optSensorHit(ro, rd, uv, sensor);
        // A photon leaving a tube, sphere or disc cannot re-hit it straight
        // away (they are convex); one leaving a coil or an arc can hit the wire again.
        // Later segments can hit any emitter.
        float tEmitter = optEmittersHit(ro, rd, bounce == 0 ? convexSource : -1);
        float tWorld = optWorldExit(ro, rd);
        float tLimit = min(min(tSensor, tEmitter), tWorld);

        // Inside a dielectric body the segment ends on its surface; in the air,
        // on the nearest body.
        int body;
        float tBody;
        vec4 medium = uOptAir;
        vec4 scattering = optAirScattering;
        vec4 absorption = optAirAbsorption;
#if OPT_BODY_COUNT > 0
        if (optMedium >= 0) {
            body = optMedium;
            tBody = optTraceInside(optMedium, ro, rd, tLimit);
            medium = uOptBodyMedium[optMedium];
            optMediumSpectra(medium, optMedium, scattering, absorption);
        } else {
            tBody = optTraceBodies(ro, rd, tLimit, body);
        }
#else
        tBody = optTraceBodies(ro, rd, tLimit, body);
#endif
        if (tBody < 0.0) {
            optEnd(vec2(0.0), OPT_EVENT_LOST, -1);
            return;
        }
        float tEnd = min(tBody, tLimit);
        vec4 sigmaT = scattering + absorption;
        bool colouredMedium = medium.w > 0.5;
        bool hasMedium = medium.x + medium.y > 0.0;
        // The medium's path before ro, counted in every length through it below.
        float skipped = 0.0;
#if OPT_BODY_COUNT > 0
        if (hasMedium && optMedium >= 0) {
            skipped = optSkippedMedium(optMedium, ro, rd);
        }
#endif

        // The slices this segment crosses before it ends. If they and a
        // terminal event no longer fit in this pass, the next pass retraces
        // the segment (tracing it draws no random numbers).
        int crossings = 0;
        int crossed[OPT_MAX_PLANES];
        vec2 crossedUv[OPT_MAX_PLANES];
        float crossedT[OPT_MAX_PLANES];
        for (int i = 0; i < OPT_MAX_PLANES; i++) {
            if (i >= uOptPlaneCount) {
                break;
            }
            // Absorbing planes end segments instead; an irradiance slice
            // records only the light crossing it from its front.
            if (uOptPlaneMode[i] == 0 || (uOptPlaneMode[i] == 1 && dot(rd, uOptPlaneNormal[i]) >= 0.0)) {
                continue;
            }
            vec2 q;
            float t = optPlaneCrossing(i, ro, rd, q);
            if (t < tEnd) {
                crossed[crossings] = i;
                crossedUv[crossings] = q;
                crossedT[crossings] = t;
                crossings += 1;
            }
        }
        // A body hit, or a collision in hazy air, may also send a camera event,
        // and a body hit an irradiance grid event and a glow event. A collision on the
        // photon's first segment does not: the camera pass sees the light
        // scattered straight from the emitters (next-event estimation).
        int cameraEvent = uOptCameraSensor >= 0 && optMedium < 0 && (tBody < tLimit || (hasMedium && bounce > 0)) ? 1 : 0;
        int gridEvent = uOptIrrOn == 1 && optMedium < 0 && tBody < tLimit ? 1 : 0;
        int glowEvent = 0;
#ifdef OPT_GLOW
        if (optMedium < 0 && tBody < tLimit && uOptBodyGlow[body] >= 0) {
            glowEvent = 1;
        }
#endif
        if (optPending + crossings + cameraEvent + gridEvent + glowEvent + 1 > uOptEventsUsed) {
            optSaveState(ro, rd, bounce);
            return;
        }
        // Where the medium scatters or absorbs the photon, if it does before
        // the segment ends: drawn only once the segment fits, so a retraced
        // segment draws its collision afresh.
        // A coloured medium's free path is drawn at one of the wavelengths,
        // picked by weight: from their mix.
        float tCollide = OPT_INF;
        if (hasMedium) {
            float sigma = colouredMedium ? sigmaT[optPickWavelength(optWeights)] : sigmaT.x;
            float depth = -log(1.0 - optRandom());
            tCollide = sigma > 0.0 ? max(depth / sigma - skipped, 0.0) : OPT_INF;
        }
        for (int k = 0; k < OPT_MAX_PLANES; k++) {
            if (k >= crossings) {
                break;
            }
            if (crossedT[k] < tCollide) {
                int i = crossed[k];
                vec4 crossing = colouredMedium ? optSurvivorWeights(sigmaT, crossedT[k] + skipped) : optWeights;
                optPushEvent(crossedUv[k], OPT_EVENT_CROSSING, uOptPlaneSensor[i], crossing * optSliceGain(i, rd));
            }
        }
        if (colouredMedium) {
            float total = dot(optWeights, vec4(1.0));
            optWeights = optSurvivorWeights(sigmaT, min(tCollide, tEnd) + skipped);
            if (tCollide < tEnd) {
                // It collided there: each by its own rate as well.
                float rate = dot(optWeights, sigmaT);
                optWeights *= rate > 0.0 ? sigmaT * (total / rate) : vec4(1.0);
            }
        }
        if (tCollide < tEnd) {
            vec3 p = ro + rd * tCollide;
            if (cameraEvent == 1 && bounce > 0) {
                optCameraFromAir(p, rd);
            }
            if (!optDecide(scattering / max(sigmaT, vec4(1e-30)))) {
#if OPT_BODY_COUNT > 0
                if (optMedium >= 0) {
                    optEndAbsorbed(optMedium, p, OPT_EVENT_MEDIUM);
                    return;
                }
#endif
                optEnd(vec2(0.0), OPT_EVENT_MEDIUM, -1);
                return;
            }
            rd = optHgDirection(rd, medium.z);
            ro = p;
            optOffSurface = false;
            continue;
        }

#if OPT_BODY_COUNT > 0
        if (tBody < tLimit) {
            vec3 p = ro + rd * tBody;
            int slot = optSurfaceMaterial(body, p);
            int material = uOptMaterial[slot];
            if (material == 4) {
                int kept = 0;
                if (uOptBodyCauchy[body].y != 0.0) {
                    float total = dot(optWeights, vec4(1.0));
                    kept = optPickWavelength(optWeights);
                    optWeights = vec4(0.0);
                    optWeights[kept] = total;
                }
                optCrossInterface(body, p, ro, rd, optLambdas[kept]);
                continue;
            }
            if (material == 5) {
                vec3 n = optBodyNormal(body, p);
                n = dot(n, rd) > 0.0 ? -n : n;
                vec3 exit;
                bool through = optSheetExit(body, p, n, exit);
                if (gridEvent == 1) {
                    optDepositSheet(body, slot, p, n, through, exit);
                }
                // The camera sees the face on its side: the near one by
                // reflection, the far one by diffuse transmission.
                if (cameraEvent == 1) {
                    if (dot(uOptCameraPos - p, n) > 0.0) {
                        optCameraFromSurface(body, slot, p, n, rd);
                    } else if (through) {
                        optCameraFromSheet(body, slot, exit, -n);
                    }
                }
                float u = optRandom();
                vec4 reflectance;
                vec4 transmittance;
                optSurfaceSpectra(slot, reflectance, transmittance);
                vec2 transmission = uOptTransmission[slot];
#ifdef OPT_GLOW
                // The watched face's share, whichever way the photon goes on:
                // what the near face reflects, or the far one lets out diffusely.
                if (glowEvent == 1) {
                    if (optBodySide(body, optBodyLocal(body, p)) == uOptBodyGlowSide[body]) {
                        optPushGlow(body, p, optWeights * reflectance);
                    } else if (through) {
                        optPushGlow(body, exit, optWeights * transmittance * transmission.y);
                    }
                }
#endif
                float total = max(dot(optWeights, vec4(1.0)), 1e-30);
                float meanReflectance = dot(optWeights, reflectance) / total;
                float meanTransmittance = dot(optWeights, transmittance) / total;
                if (u < meanReflectance) {
                    optWeights *= reflectance / meanReflectance;
                    rd = optCosineDirection(n);
                    ro = p + n * optSurfaceOffset(body);
                    continue;
                }
                if (u >= meanReflectance + meanTransmittance) {
                    float absorbed = 1.0 - meanReflectance - meanTransmittance;
                    optWeights *= absorbed > 0.0 ? max(1.0 - reflectance - transmittance, 0.0) / absorbed : vec4(1.0);
                    optEndAbsorbed(body, p, OPT_EVENT_BODY);
                    return;
                }
                optWeights *= transmittance / meanTransmittance;
                if (!through) {
                    optEnd(vec2(0.0), OPT_EVENT_LOST, -1);
                    return;
                }
                if (optRandom() < transmission.y) {
                    rd = optCosineDirection(-n);
                }
                ro = exit - n * optSurfaceOffset(body);
                continue;
            }
            vec3 n = vec3(0.0);
            bool hasNormal = false;
            bool stored = gridEvent == 1 && (material == 1 || (material == 3 && uOptLiveView == 1));
            if ((cameraEvent == 1 && (material == 1 || material == 3)) || stored) {
                n = optBodyNormal(body, p);
                n = dot(n, rd) > 0.0 ? -n : n;
                hasNormal = true;
            }
            if (stored) {
                vec4 reflectance;
                vec4 transmittance;
                optSurfaceSpectra(slot, reflectance, transmittance);
                optDepositIrradiance(body, p, n, uOptReflectance[slot] > 0.0 ? optWeights * reflectance / uOptReflectance[slot] : optWeights);
            }
            if (cameraEvent == 1 && (material == 1 || material == 3)) {
                optCameraFromSurface(body, slot, p, n, rd);
            }
            bool survives = false;
            if (material != 0) {
                vec4 reflectance;
                vec4 transmittance;
                optSurfaceSpectra(slot, reflectance, transmittance);
#ifdef OPT_GLOW
                if (glowEvent == 1 && material == 1 && optBodySide(body, optBodyLocal(body, p)) == uOptBodyGlowSide[body]) {
                    optPushGlow(body, p, optWeights * reflectance);
                }
#endif
                survives = optDecide(reflectance);
            }
            if (!survives) {
                optEndAbsorbed(body, p, OPT_EVENT_BODY);
                return;
            }
            if (!hasNormal) {
                n = optBodyNormal(body, p);
                n = dot(n, rd) > 0.0 ? -n : n;
            }
            if (material == 3) {
                rd = optPhongDirection(reflect(rd, n), uOptGlossExponent[slot]);
                if (dot(rd, n) <= 0.0) {
                    // The lobe reached under the surface: absorbed there.
                    optEndAbsorbed(body, p, OPT_EVENT_BODY);
                    return;
                }
            } else {
                rd = material == 2 ? reflect(rd, n) : optCosineDirection(n);
            }
            ro = p + n * optSurfaceOffset(body);
            continue;
        }
#endif
        if (tSensor <= tLimit && tSensor < OPT_INF) {
            optEnd(uv, OPT_EVENT_SENSOR, sensor);
            return;
        }
        if (tEmitter <= tLimit && tEmitter < OPT_INF) {
            optEnd(vec2(0.0), OPT_EVENT_EMITTER, -1);
            return;
        }
        optEnd(optFarFieldUv(rd), OPT_EVENT_ESCAPED, uOptFarFieldSensor);
        return;
    }
    optEnd(vec2(0.0), OPT_EVENT_BOUNCES, -1);
}
