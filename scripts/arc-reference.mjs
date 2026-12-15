// Reference values for validation V9 (src/studies/validation-v9): the share
// of a bent filament's light that the wire itself catches, by a CPU Monte
// Carlo independent of the trace shader. The wire is a chain of capsules
// (SEG per full turn, 1024 by default) instead of the shader's exact distance
// to the arc; emission is sampled the same way (area-uniform on the torus
// segment, cosine-weighted about its normal).
//
//   node scripts/arc-reference.mjs <wire Ø> <arc radius> <sweep °> <photons>   (mm)
const [wireD, R, sweepDeg, photons] = process.argv.slice(2).map(Number);
const r = wireD / 2;
const sweep = (sweepDeg * Math.PI) / 180;
const SEG = Number(process.env.SEG ?? 1024);
const segments = Math.ceil((sweep / (2 * Math.PI)) * SEG);
const pts = [];
for (let i = 0; i <= segments; i++) {
    const th = (sweep * i) / segments;
    pts.push([R * Math.cos(th), R * Math.sin(th), 0]);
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

const k = r / R;
let back = 0;
for (let p = 0; p < photons; p++) {
    let th = 0;
    let phi = 0;
    for (let i = 0; i < 16; i++) {
        th = sweep * rand();
        phi = 2 * Math.PI * rand();
        if (rand() * (1 + k) <= 1 + k * Math.cos(phi)) break;
    }
    const radial = [Math.cos(th), Math.sin(th), 0];
    const n = [radial[0] * Math.cos(phi), radial[1] * Math.cos(phi), Math.sin(phi)];
    const ro = [0, 1, 2].map((i) => radial[i] * R + n[i] * (r + 4e-4));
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
    let rd = [0, 1, 2].map((i) => t1[i] * rr * Math.cos(ph) + b1[i] * rr * Math.sin(ph) + n[i] * nz);
    const len = Math.hypot(rd[0], rd[1], rd[2]);
    rd = rd.map((v) => v / len);
    let hit = false;
    for (let i = 0; i < segments && !hit; i++) {
        const t = capsule(ro, rd, pts[i], pts[i + 1]);
        if (t > 1e-6 && t < Infinity) hit = true;
    }
    if (hit) back++;
}
const f = back / photons;
console.log(`back on source ${(100 * f).toFixed(3)} % ± ${(100 * Math.sqrt((f * (1 - f)) / photons)).toFixed(3)} % (${photons} photons, ${segments} segments)`);
