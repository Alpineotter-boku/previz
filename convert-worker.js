// PLY -> .splat conversion in the browser (a Web Worker), so the PLY never has to be uploaded: only the light
// file goes to storage. Same result as convert.py:
//  - 32 bytes per splat: position, scale, RGBA (opacity in A), rotation; view-dependent colour (SH) dropped
//  - splats the viewer would never draw (opacity < 5/255) dropped
//  - turned Y-up (up axis guessed: smallest spread; the ground side holds the median)
//  - biggest, most opaque splats first, so a streamed scene shows its shape at once
//  - a start view (standing height near the middle, looking along the long side) and a rough cover image
// The file is read twice in slices (never whole): pass 1 ranks splats, pass 2 writes them in rank order.
//
// in:  { file: File }
// out: { type: 'progress', frac, step } ... { type: 'done', splat: ArrayBuffer, thumb: Blob|null, info } | { type: 'error', message }

const C0 = 0.28209479177387814;
const ALPHA_MIN = 5 / 255;
const SIZES = { char: 1, uchar: 1, int8: 1, uint8: 1, short: 2, ushort: 2, int16: 2, uint16: 2, int: 4, uint: 4, int32: 4,
  uint32: 4, float: 4, float32: 4, double: 8, float64: 8 };
const NEEDED = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3'];
const SLICE = 32 << 20;          // bytes read at a time
const BUCKETS = 4096;            // rank order is by log importance in buckets (exact order is not needed)

async function header(file) {
  const head = new Uint8Array(await file.slice(0, 65536).arrayBuffer());
  const text = new TextDecoder('latin1').decode(head);
  const end = text.indexOf('end_header');
  if (!text.startsWith('ply') || end < 0) throw new Error('PLY 파일이 아닙니다');
  const dataStart = text.indexOf('\n', end) + 1;
  let fmt = '', el = null; const els = [];
  for (const line of text.slice(0, end).split(/\r?\n/)) {
    const p = line.trim().split(/\s+/);
    if (p[0] === 'format') fmt = p[1];
    else if (p[0] === 'element') { el = { name: p[1], count: +p[2], props: [] }; els.push(el); }
    else if (p[0] === 'property' && el) {
      if (p[1] === 'list') throw new Error('목록형 속성이 있는 PLY는 지원하지 않습니다');
      el.props.push({ name: p[2], type: p[1] });
    }
  }
  if (fmt !== 'binary_little_endian') throw new Error(`binary_little_endian PLY만 지원합니다 (이 파일: ${fmt})`);
  if (els.some((e) => e.name === 'chunk')) throw new Error('이미 압축된 PLY(SuperSplat 압축)입니다. 원본 PLY를 올려 주세요');
  const v = els[0];
  if (!v || v.name !== 'vertex') throw new Error('vertex 요소가 없습니다');
  const off = {}; let stride = 0;
  for (const p of v.props) {
    if (!(p.type in SIZES)) throw new Error(`모르는 속성 형식: ${p.type}`);
    off[p.name] = { o: stride, t: p.type }; stride += SIZES[p.type];
  }
  const missing = NEEDED.filter((k) => !off[k]);
  if (missing.length) throw new Error(`3DGS PLY가 아닙니다 (없는 속성: ${missing.join(', ')})`);
  if (NEEDED.some((k) => off[k].t !== 'float' && off[k].t !== 'float32')) throw new Error('float 형식 PLY만 지원합니다');
  const rest = v.props.filter((p) => p.name.startsWith('f_rest_')).length;
  if (file.size < dataStart + v.count * stride) throw new Error('파일이 잘렸습니다 (헤더보다 데이터가 짧음)');
  return { n: v.count, stride, dataStart, o: Object.fromEntries(NEEDED.map((k) => [k, off[k].o])), sh: rest >= 45 ? 3 : rest >= 24 ? 2 : rest >= 9 ? 1 : 0 };
}

/** Rows [first, first + count) in slices: cb(dataView, rowOffsetInView, rowIndex) for each. */
async function eachRow(file, h, cb, onSlice) {
  const rowsPer = Math.max(1, Math.floor(SLICE / h.stride));
  for (let a = 0; a < h.n; a += rowsPer) {
    const b = Math.min(h.n, a + rowsPer);
    const buf = await file.slice(h.dataStart + a * h.stride, h.dataStart + b * h.stride).arrayBuffer();
    const dv = new DataView(buf);
    for (let i = a, off = 0; i < b; i++, off += h.stride) cb(dv, off, i);
    onSlice(b / h.n);
  }
}

const pct = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)))];

function guessUp(xs, ys, zs) {
  const ax = [xs, ys, zs].map((a) => Float32Array.from(a).sort());
  const spread = ax.map((a) => pct(a, 0.95) - pct(a, 0.05));
  const k = spread.indexOf(Math.min(...spread)), a = ax[k];
  const sign = pct(a, 0.5) - pct(a, 0.05) <= pct(a, 0.95) - pct(a, 0.5) ? 1 : -1;
  const up = [0, 0, 0]; up[k] = sign;
  return { up, key: (sign > 0 ? '' : '-') + 'xyz'[k] };
}

/** Quaternion [w, x, y, z] turning `up` onto +Y (shortest arc; 180 deg about X for -Y). */
function upQuat(up) {
  if (up[1] === 1) return [1, 0, 0, 0];
  if (up[1] === -1) return [0, 1, 0, 0];
  const ax = [-up[2], 0, up[0]];                     // up x Y
  const L = Math.hypot(ax[0], ax[1], ax[2]);
  const s = Math.sin(Math.PI / 4), c = Math.cos(Math.PI / 4);   // up is an axis, so the angle is always 90 deg
  return [c, (ax[0] / L) * s, (ax[1] / L) * s, (ax[2] / L) * s];
}

function rotMat([w, x, y, z]) {
  return [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y),
    2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x),
    2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)];
}

function startView(P) {
  // P: sample of opaque splat positions (Y-up), flat [x, y, z, ...]
  const n = P.length / 3, X = new Float32Array(n), Yv = new Float32Array(n), Z = new Float32Array(n);
  for (let i = 0; i < n; i++) { X[i] = P[3 * i]; Yv[i] = P[3 * i + 1]; Z[i] = P[3 * i + 2]; }
  const sx = X.slice().sort(), sy = Yv.slice().sort(), sz = Z.slice().sort();
  const centre = [pct(sx, 0.5), pct(sy, 0.5), pct(sz, 0.5)];
  const lo = [pct(sx, 0.05), pct(sy, 0.05), pct(sz, 0.05)], hi = [pct(sx, 0.95), pct(sy, 0.95), pct(sz, 0.95)];
  const radius = Math.max(hi[0] - lo[0], hi[2] - lo[2]) / 2;
  // long horizontal axis (PCA of x/z)
  let cxx = 0, cxz = 0, czz = 0;
  for (let i = 0; i < n; i++) { const a = X[i] - centre[0], b = Z[i] - centre[2]; cxx += a * a; cxz += a * b; czz += b * b; }
  const th = 0.5 * Math.atan2(2 * cxz, cxx - czz), d = [Math.cos(th), Math.sin(th)];
  let ground = lo[1];
  for (const r of [2, 4, 8]) {
    const near = [];
    for (let i = 0; i < n; i++) if (Math.hypot(X[i] - centre[0], Z[i] - centre[2]) < r) near.push(Yv[i]);
    if (near.length > 300) { near.sort((a, b) => a - b); ground = pct(near, 0.03); break; }
  }
  let eye = [centre[0], ground + 1.6, centre[2]], target, mode;
  let crowd = 0;
  for (let i = 0; i < n; i++) if (Math.hypot(X[i] - eye[0], Yv[i] - eye[1], Z[i] - eye[2]) < 0.6) crowd++;
  if (crowd < 50 && hi[1] - ground > 1.6) { target = [eye[0] + 5 * d[0], eye[1], eye[2] + 5 * d[1]]; mode = 'inside'; } else {
    target = centre.slice();
    eye = [centre[0] + d[1] * radius * 1.3, centre[1] + radius * 0.45, centre[2] - d[0] * radius * 1.3];
    mode = 'outside';
  }
  const r4 = (v) => Math.round(v * 1e4) / 1e4;
  return { eye: eye.map(r4), target: target.map(r4), centre: centre.map(r4), radius: r4(radius), ground: r4(ground), mode };
}

/** Rough cover: nearest opaque splat per pixel from the start view, holes filled from neighbours. */
async function thumb(P, C, view, W = 640, H = 360, hfov = 70) {
  if (typeof OffscreenCanvas === 'undefined') return null;
  const e = view.eye, t = view.target;
  let f = [t[0] - e[0], t[1] - e[1], t[2] - e[2]]; let L = Math.hypot(...f); f = f.map((v) => v / L);
  let r = [-f[2], 0, f[0]]; L = Math.hypot(...r) || 1; r = r.map((v) => v / L);           // f x Y
  const u = [r[1] * f[2] - r[2] * f[1], r[2] * f[0] - r[0] * f[2], r[0] * f[1] - r[1] * f[0]];
  const fx = (W / 2) / Math.tan(hfov * Math.PI / 360);
  const depth = new Float32Array(W * H).fill(Infinity), img = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < P.length / 3; i++) {
    const qx = P[3 * i] - e[0], qy = P[3 * i + 1] - e[1], qz = P[3 * i + 2] - e[2];
    const z = qx * f[0] + qy * f[1] + qz * f[2];
    if (z < 0.3) continue;
    const px = Math.floor((qx * r[0] + qy * r[1] + qz * r[2]) / z * fx + W / 2);
    const py = Math.floor(-(qx * u[0] + qy * u[1] + qz * u[2]) / z * fx + H / 2);
    if (px < 0 || py < 0 || px >= W || py >= H) continue;
    const k = py * W + px;
    if (z < depth[k]) { depth[k] = z; img[4 * k] = C[3 * i]; img[4 * k + 1] = C[3 * i + 1]; img[4 * k + 2] = C[3 * i + 2]; img[4 * k + 3] = 255; }
  }
  for (let pass = 0; pass < 6; pass++) {                // fill holes from filled neighbours
    const src = img.slice();
    let holes = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const k = y * W + x;
      if (src[4 * k + 3]) continue;
      let R = 0, G = 0, B = 0, cnt = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
        const j = (yy * W + xx) * 4;
        if (src[j + 3]) { R += src[j]; G += src[j + 1]; B += src[j + 2]; cnt++; }
      }
      if (cnt) { img[4 * k] = R / cnt; img[4 * k + 1] = G / cnt; img[4 * k + 2] = B / cnt; img[4 * k + 3] = 255; } else holes++;
    }
    if (!holes) break;
  }
  for (let k = 0; k < W * H; k++) if (!img[4 * k + 3]) { img[4 * k] = img[4 * k + 1] = img[4 * k + 2] = 13; img[4 * k + 3] = 255; }
  const cv = new OffscreenCanvas(W, H);
  cv.getContext('2d').putImageData(new ImageData(img, W, H), 0, 0);
  return await cv.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
}

async function convert(file, progress) {
  const t0 = performance.now();
  const h = await header(file);
  const { n, o } = h;

  // up axis from ~300k rows spread through the file (small reads)
  const xs = [], ys = [], zs = [];
  for (let c = 0; c < 120; c++) {
    const first = Math.floor(Math.max(n - 2500, 0) * c / 119);
    const cnt = Math.min(2500, n);
    const dv = new DataView(await file.slice(h.dataStart + first * h.stride, h.dataStart + (first + cnt) * h.stride).arrayBuffer());
    for (let i = 0, off = 0; i < cnt; i++, off += h.stride) {
      const x = dv.getFloat32(off + o.x, true), y = dv.getFloat32(off + o.y, true), z = dv.getFloat32(off + o.z, true);
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) { xs.push(x); ys.push(y); zs.push(z); }
    }
  }
  const { up, key: upKey } = guessUp(xs, ys, zs);
  const qR = upQuat(up), M = rotMat(qR);

  // pass 1: which splats to keep, and their importance bucket (opacity x area of the two largest axes)
  const bucket = new Uint16Array(n);
  const KEEP = BUCKETS;           // bucket value meaning "dropped"
  const counts = new Uint32Array(BUCKETS);
  const LMIN = -20, LMAX = 6;     // log importance range covered by the buckets
  await eachRow(file, h, (dv, off, i) => {
    const op = dv.getFloat32(off + o.opacity, true), a = 1 / (1 + Math.exp(-op));
    const x = dv.getFloat32(off + o.x, true), y = dv.getFloat32(off + o.y, true), z = dv.getFloat32(off + o.z, true);
    const l0 = dv.getFloat32(off + o.scale_0, true), l1 = dv.getFloat32(off + o.scale_1, true), l2 = dv.getFloat32(off + o.scale_2, true);
    const r0 = dv.getFloat32(off + o.rot_0, true), r1 = dv.getFloat32(off + o.rot_1, true), r2 = dv.getFloat32(off + o.rot_2, true), r3 = dv.getFloat32(off + o.rot_3, true);
    if (!(a >= ALPHA_MIN) || !Number.isFinite(x + y + z + l0 + l1 + l2) || r0 * r0 + r1 * r1 + r2 * r2 + r3 * r3 < 1e-16) { bucket[i] = KEEP; return; }
    const c0 = Math.min(Math.max(l0, -20), 6), c1 = Math.min(Math.max(l1, -20), 6), c2 = Math.min(Math.max(l2, -20), 6);
    const li = Math.log(a) + c0 + c1 + c2 - Math.min(c0, c1, c2);                 // log of importance
    const b = Math.min(BUCKETS - 1, Math.max(0, Math.floor((LMAX - li) / (LMAX - LMIN) * BUCKETS)));   // big first
    bucket[i] = b; counts[b]++;
  }, (f) => progress(0.05 + 0.4 * f, '변환 중 (1/2)'));
  const start = new Uint32Array(BUCKETS);
  let m = 0;
  for (let b = 0; b < BUCKETS; b++) { start[b] = m; m += counts[b]; }
  if (!m) throw new Error('보이는 스플랫이 없습니다');

  // pass 2: write each kept splat at its rank position; keep a sample for the start view and cover
  const out = new ArrayBuffer(m * 32), F = new Float32Array(out), U = new Uint8Array(out);
  const every = Math.max(1, Math.floor(m / 1_000_000));
  const SP = [], SC = [];
  let seen = 0;
  const [qw, qx, qy, qz] = qR;
  await eachRow(file, h, (dv, off, i) => {
    const b = bucket[i];
    if (b === KEEP) return;
    const r = start[b]++, fo = r * 8, bo = r * 32;
    const x = dv.getFloat32(off + o.x, true), y = dv.getFloat32(off + o.y, true), z = dv.getFloat32(off + o.z, true);
    const X = M[0] * x + M[1] * y + M[2] * z, Y = M[3] * x + M[4] * y + M[5] * z, Z = M[6] * x + M[7] * y + M[8] * z;
    F[fo] = X; F[fo + 1] = Y; F[fo + 2] = Z;
    F[fo + 3] = Math.exp(Math.min(Math.max(dv.getFloat32(off + o.scale_0, true), -20), 6));
    F[fo + 4] = Math.exp(Math.min(Math.max(dv.getFloat32(off + o.scale_1, true), -20), 6));
    F[fo + 5] = Math.exp(Math.min(Math.max(dv.getFloat32(off + o.scale_2, true), -20), 6));
    const cr = 255 * (0.5 + C0 * dv.getFloat32(off + o.f_dc_0, true));
    const cg = 255 * (0.5 + C0 * dv.getFloat32(off + o.f_dc_1, true));
    const cb = 255 * (0.5 + C0 * dv.getFloat32(off + o.f_dc_2, true));
    const a = 1 / (1 + Math.exp(-dv.getFloat32(off + o.opacity, true)));
    U[bo + 24] = Math.min(255, Math.max(0, Math.round(cr)));
    U[bo + 25] = Math.min(255, Math.max(0, Math.round(cg)));
    U[bo + 26] = Math.min(255, Math.max(0, Math.round(cb)));
    U[bo + 27] = Math.min(255, Math.max(0, Math.round(a * 255)));
    // rotation: qR * q, normalised, w >= 0, stored as bytes w x y z
    let w = dv.getFloat32(off + o.rot_0, true), vx = dv.getFloat32(off + o.rot_1, true), vy = dv.getFloat32(off + o.rot_2, true), vz = dv.getFloat32(off + o.rot_3, true);
    const L = Math.hypot(w, vx, vy, vz); w /= L; vx /= L; vy /= L; vz /= L;
    let nw = qw * w - qx * vx - qy * vy - qz * vz;
    let nx = qw * vx + qx * w + qy * vz - qz * vy;
    let ny = qw * vy - qx * vz + qy * w + qz * vx;
    let nz = qw * vz + qx * vy - qy * vx + qz * w;
    if (nw < 0) { nw = -nw; nx = -nx; ny = -ny; nz = -nz; }
    U[bo + 28] = Math.min(255, Math.max(0, Math.round(nw * 128 + 128)));
    U[bo + 29] = Math.min(255, Math.max(0, Math.round(nx * 128 + 128)));
    U[bo + 30] = Math.min(255, Math.max(0, Math.round(ny * 128 + 128)));
    U[bo + 31] = Math.min(255, Math.max(0, Math.round(nz * 128 + 128)));
    if (a > 0.5 && (seen++ % every) === 0) { SP.push(X, Y, Z); SC.push(U[bo + 24], U[bo + 25], U[bo + 26]); }
  }, (f) => progress(0.45 + 0.45 * f, '변환 중 (2/2)'));

  progress(0.92, '표지 만드는 중');
  const view = startView(SP);
  let cover = null;
  try { cover = await thumb(SP, SC, view); } catch (e) { cover = null; }
  progress(1, '변환 완료');
  return {
    splat: out, thumb: cover,
    info: { splats_source: n, splats: m, sh_degree: h.sh, up: upKey, view, light_size: m * 32, convert_secs: Math.round((performance.now() - t0) / 100) / 10 },
  };
}

self.onmessage = async (e) => {
  try {
    let last = 0;
    const r = await convert(e.data.file, (frac, step) => {
      const now = performance.now();
      if (now - last > 150 || frac >= 1) { last = now; self.postMessage({ type: 'progress', frac, step }); }
    });
    self.postMessage({ type: 'done', ...r }, [r.splat]);
  } catch (err) {
    self.postMessage({ type: 'error', message: err && err.message ? err.message : String(err) });
  }
};
