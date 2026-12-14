// Reference values for validation V7 (src/studies/validation-v7): the share
// of a coiled filament's light that its own turns catch, by a CPU Monte
// Carlo independent of the trace shader. The wire is a chain of capsules
// (SEG per turn, 256 by default) instead of the shader's Newton distance to
// the helix; emission is sampled the same way (area-uniform on the tube,
// cosine-weighted about its normal).
//
//   node scripts/coil-reference.mjs <wire Ø> <coil Ø> <pitch> <length> <photons>   (mm)
const [wireD, coilD, pitch, length, photons] = process.argv.slice(2).map(Number);
const r = wireD / 2;
const R = coilD / 2;
const c = pitch / (2 * Math.PI);
const thetaMax = length / c;
const SEG = Number(process.env.SEG ?? 256);
const segments = Math.ceil((thetaMax / (2 * Math.PI)) * SEG);
const pts = [];
for (let i = 0; i <= segments; i++) {
    const th = (thetaMax * i) / segments;
    pts.push([R * Math.cos(th), R * Math.sin(th), c * th]);
}
const segZ0 = [];
const segZ1 = [];
for (let i = 0; i < segments; i++) {
    segZ0.push(Math.min(pts[i][2], pts[i + 1][2]) - r);
    segZ1.push(Math.max(pts[i][2], pts[i + 1][2]) + r);
}

let seed = 12345;
function rand() {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const a = seed;
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (a * 4294967296 + seed) / 18446744073709551616;
}

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

// Quilez capsule intersection.
function capsule(ro, rd, pa, pb) {
    const ba = sub(pb, pa);
    const oa = sub(ro, pa);
    const baba = dot(ba, ba);
    const bard = dot(ba, rd);
    const baoa = dot(ba, oa);
    const rdoa = dot(rd, oa);
    const oaoa = dot(oa, oa);
    const a = baba - bard * bard;
    let b = baba * rdoa - baoa * bard;
    let cc = baba * oaoa - baoa * baoa - r * r * baba;
    let h = b * b - a * cc;
    if (h >= 0) {
        const t = (-b - Math.sqrt(h)) / a;
        const y = baoa + t * bard;
        if (y > 0 && y < baba) {
            return t;
        }
        const oc = y <= 0 ? oa : sub(ro, pb);
        b = dot(rd, oc);
        cc = dot(oc, oc) - r * r;
        h = b * b - cc;
        if (h > 0) {
            return -b - Math.sqrt(h);
        }
    }
    return Infinity;
}

const kr = (r * R) / (R * R + c * c);
let back = 0;
const bound = R + r;
for (let p = 0; p < photons; p++) {
    let th = 0;
    let phi = 0;
    for (let i = 0; i < 16; i++) {
        th = thetaMax * rand();
        phi = 2 * Math.PI * rand();
        if (rand() * (1 + kr) <= 1 - kr * Math.cos(phi)) break;
    }
    const tl = Math.hypot(R, c);
    const T = [(-R * Math.sin(th)) / tl, (R * Math.cos(th)) / tl, c / tl];
    const N = [-Math.cos(th), -Math.sin(th), 0];
    const B = [T[1] * N[2] - T[2] * N[1], T[2] * N[0] - T[0] * N[2], T[0] * N[1] - T[1] * N[0]];
    const n = [0, 1, 2].map((k) => N[k] * Math.cos(phi) + B[k] * Math.sin(phi));
    const ro = [0, 1, 2].map((k) => [R * Math.cos(th), R * Math.sin(th), c * th][k] + n[k] * (r + 4e-4));
    // cosine direction about n
    const u1 = rand();
    const u2 = rand();
    const rr = Math.sqrt(u1);
    const ph = 2 * Math.PI * u2;
    const s = n[2] >= 0 ? 1 : -1;
    const aa = -1 / (s + n[2]);
    const bb = n[0] * n[1] * aa;
    const t1 = [1 + s * n[0] * n[0] * aa, s * bb, -s * n[0]];
    const b1 = [bb, s + n[1] * n[1] * aa, -n[1]];
    const nz = Math.sqrt(Math.max(0, 1 - u1));
    let rd = [0, 1, 2].map((k) => t1[k] * rr * Math.cos(ph) + b1[k] * rr * Math.sin(ph) + n[k] * nz);
    const len = Math.hypot(rd[0], rd[1], rd[2]);
    rd = rd.map((v) => v / len);
    // z-range of the ray inside the bounding cylinder
    const A = rd[0] * rd[0] + rd[1] * rd[1];
    const Bq = ro[0] * rd[0] + ro[1] * rd[1];
    const C = ro[0] * ro[0] + ro[1] * ro[1] - bound * bound;
    let tEnd = 1e9;
    if (A > 1e-15) {
        const h = Bq * Bq - A * C;
        tEnd = h > 0 ? (-Bq + Math.sqrt(h)) / A : 0;
    }
    if (Math.abs(rd[2]) > 1e-15) {
        tEnd = Math.min(tEnd, Math.max((-r - ro[2]) / rd[2], (length + r - ro[2]) / rd[2]));
    }
    const z0 = Math.min(ro[2], ro[2] + rd[2] * tEnd);
    const z1 = Math.max(ro[2], ro[2] + rd[2] * tEnd);
    const iLo = Math.max(0, Math.floor(((z0 - r) / c / thetaMax) * segments) - SEG);
    const iHi = Math.min(segments - 1, Math.ceil(((z1 + r) / c / thetaMax) * segments) + SEG);
    let hit = false;
    for (let i = iLo; i <= iHi && !hit; i++) {
        if (segZ1[i] < z0 || segZ0[i] > z1) continue;
        const t = capsule(ro, rd, pts[i], pts[i + 1]);
        if (t > 1e-6 && t < Infinity) hit = true;
    }
    if (hit) back++;
}
const f = back / photons;
console.log(`back on source ${(100 * f).toFixed(3)} % ± ${(100 * Math.sqrt((f * (1 - f)) / photons)).toFixed(3)} % (${photons} photons, ${segments} segments)`);
