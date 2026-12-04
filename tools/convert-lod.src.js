// PLY -> streamed LOD scene (SuperSplat's format: lod-meta.json + SOG chunks), in the browser (a module Web Worker),
// so the PLY never leaves this computer: only the compressed scene is uploaded.
// Built into ../vendor/st/convert-lod.js with `node tools/build.mjs` (bundles splat-transform + PlayCanvas, MIT).
//
//  - the PLY is read straight from the File in slices (never whole)
//  - up axis guessed (smallest spread; the ground side holds the median) and turned to the viewer's frame
//  - levels: full detail, then halves (like SuperSplat), as many as the size needs (up to 4)
//  - base colour only (no view-dependent SH colour), like the light .splat before
//  - a start view (standing height near the middle, looking along the long side) and a rough cover image
//
// in:  { file: File, base: string }  (base: the page URL, to find webp.wasm and the worker script)
// out: { type: 'progress', frac, step } ... { type: 'done', files: [[path, ArrayBuffer]], thumb: Blob|null, info }
//      | { type: 'error', message }

import {
  readPly, decimateSource, materializeToDataTable, dataTableToChunkSource, processSource, stackLods, bakeTransform,
  writeLodSource, createChunkDataPool, MemoryFileSystem, ReadStream, WebPCodec, WorkerQueue, Transform, logger,
} from '@playcanvas/splat-transform';
import { Vec3, WebgpuGraphicsDevice } from 'playcanvas';

const C0 = 0.28209479177387814;
const SIZES = { char: 1, uchar: 1, int8: 1, uint8: 1, short: 2, ushort: 2, int16: 2, uint16: 2, int: 4, uint: 4, int32: 4,
  uint32: 4, float: 4, float32: 4, double: 8, float64: 8 };
const NEEDED = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3'];
const LEVEL_MIN = 600_000;     // a coarser level is added while the previous one holds more than this
const MAX_LEVELS = 4;

// ================================================================= reading the File in slices
const SLICE = 16 << 20;
class FileStream extends ReadStream {
  constructor(file, start, end) { super(end - start); this.file = file; this.pos = start; this.end = end; this.buf = null; this.at = 0; }
  async pull(target) {
    if (!this.buf || this.at >= this.buf.length) {
      if (this.pos >= this.end) return 0;
      const len = Math.min(SLICE, this.end - this.pos);
      this.buf = new Uint8Array(await this.file.slice(this.pos, this.pos + len).arrayBuffer());
      this.pos += len; this.at = 0;
    }
    const n = Math.min(target.length, this.buf.length - this.at);
    target.set(this.buf.subarray(this.at, this.at + n));
    this.at += n; this.bytesRead += n;
    return n;
  }
  close() { this.buf = null; this.pos = this.end; }
}
class FileSource {
  constructor(file) { this.file = file; this.size = file.size; this.seekable = true; }
  read(start = 0, end = this.size) { return new FileStream(this.file, Math.max(0, start), Math.min(end, this.size)); }
  close() {}
}

/** Test hook: a PLY on a server that answers Range requests, read like a File (slice().arrayBuffer()). */
class UrlFile {
  static async open(url) {
    const r = await fetch(url, { headers: { Range: 'bytes=0-0' } });
    const size = +(/\/(\d+)$/.exec(r.headers.get('Content-Range') || '') || [])[1];
    if (!size) throw new Error('Range 요청을 받지 않는 서버입니다');
    return Object.assign(new UrlFile(), { url, size });
  }
  slice(a, b) {
    const { url } = this;
    return { arrayBuffer: async () => (await fetch(url, { headers: { Range: `bytes=${a}-${b - 1}` } })).arrayBuffer() };
  }
}

// ================================================================= header, up axis, start view, cover (our own)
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

const pct = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)))];

function guessUp(xs, ys, zs) {
  const ax = [xs, ys, zs].map((a) => Float32Array.from(a).sort());
  const spread = ax.map((a) => pct(a, 0.95) - pct(a, 0.05));
  const k = spread.indexOf(Math.min(...spread)), a = ax[k];
  const sign = pct(a, 0.5) - pct(a, 0.05) <= pct(a, 0.95) - pct(a, 0.5) ? 1 : -1;
  return (sign > 0 ? '' : '-') + 'xyz'[k];
}

// Turn the up axis onto +Y (shortest arc), as one rotation about a single axis (degrees), and the same as a matrix.
const UP_EULER = { y: null, '-y': [180, 0, 0], z: [-90, 0, 0], '-z': [90, 0, 0], x: [0, 0, 90], '-x': [0, 0, -90] };
function upMatrix(key) {
  const e = UP_EULER[key];
  if (!e) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const [ax, , az] = e, a = (ax || az) * Math.PI / 180, c = Math.round(Math.cos(a)), s = Math.round(Math.sin(a));
  return ax ? [1, 0, 0, 0, c, -s, 0, s, c] : [c, -s, 0, s, c, 0, 0, 0, 1];
}

function startView(P) {
  // P: sample of opaque splat positions (Y-up), flat [x, y, z, ...]
  const n = P.length / 3, X = new Float32Array(n), Yv = new Float32Array(n), Z = new Float32Array(n);
  for (let i = 0; i < n; i++) { X[i] = P[3 * i]; Yv[i] = P[3 * i + 1]; Z[i] = P[3 * i + 2]; }
  const sx = X.slice().sort(), sy = Yv.slice().sort(), sz = Z.slice().sort();
  const centre = [pct(sx, 0.5), pct(sy, 0.5), pct(sz, 0.5)];
  const lo = [pct(sx, 0.05), pct(sy, 0.05), pct(sz, 0.05)], hi = [pct(sx, 0.95), pct(sy, 0.95), pct(sz, 0.95)];
  const radius = Math.max(hi[0] - lo[0], hi[2] - lo[2]) / 2;
  let cxx = 0, cxz = 0, czz = 0;
  for (let i = 0; i < n; i++) { const a = X[i] - centre[0], b = Z[i] - centre[2]; cxx += a * a; cxz += a * b; czz += b * b; }
  const th = 0.5 * Math.atan2(2 * cxz, cxx - czz), d = [Math.cos(th), Math.sin(th)];
  let ground = lo[1];
  for (const r of [2, 4, 8]) {
    const near = [];
    for (let i = 0; i < n; i++) if (Math.hypot(X[i] - centre[0], Z[i] - centre[2]) < r) near.push(Yv[i]);
    if (near.length > 100) { near.sort((a, b) => a - b); ground = pct(near, 0.03); break; }
  }
  let eye = [centre[0], ground + 1.6, centre[2]], target, mode;
  let crowd = 0;
  for (let i = 0; i < n; i++) if (Math.hypot(X[i] - eye[0], Yv[i] - eye[1], Z[i] - eye[2]) < 0.6) crowd++;
  if (crowd < 15 && hi[1] - ground > 1.6) { target = [eye[0] + 5 * d[0], eye[1], eye[2] + 5 * d[1]]; mode = 'inside'; } else {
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
  let r = [-f[2], 0, f[0]]; L = Math.hypot(...r) || 1; r = r.map((v) => v / L);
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
  for (let pass = 0; pass < 8; pass++) {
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

/** ~360k rows spread through the file (small reads): up axis, then a sample of opaque splats for view + cover. */
async function sample(file, h) {
  const { n, o } = h, rows = [];
  const blocks = 144, per = Math.min(2500, n);
  for (let c = 0; c < blocks; c++) {
    const first = Math.floor(Math.max(n - per, 0) * c / (blocks - 1));
    const dv = new DataView(await file.slice(h.dataStart + first * h.stride, h.dataStart + (first + per) * h.stride).arrayBuffer());
    for (let i = 0, off = 0; i < per; i++, off += h.stride) {
      const x = dv.getFloat32(off + o.x, true), y = dv.getFloat32(off + o.y, true), z = dv.getFloat32(off + o.z, true);
      if (!Number.isFinite(x + y + z)) continue;
      const a = 1 / (1 + Math.exp(-dv.getFloat32(off + o.opacity, true)));
      rows.push([x, y, z, a, dv.getFloat32(off + o.f_dc_0, true), dv.getFloat32(off + o.f_dc_1, true), dv.getFloat32(off + o.f_dc_2, true)]);
    }
  }
  const upKey = guessUp(rows.map((r) => r[0]), rows.map((r) => r[1]), rows.map((r) => r[2]));
  const M = upMatrix(upKey), P = [], C = [];
  const byte = (v) => Math.min(255, Math.max(0, Math.round(255 * (0.5 + C0 * v))));
  for (const [x, y, z, a, r, g, b] of rows) {
    if (a <= 0.5) continue;
    P.push(M[0] * x + M[1] * y + M[2] * z, M[3] * x + M[4] * y + M[5] * z, M[6] * x + M[7] * y + M[8] * z);
    C.push(byte(r), byte(g), byte(b));
  }
  return { upKey, P, C };
}

// ================================================================= GPU (WebGPU in this worker), optional
let devicePromise = null;
const createDevice = () => {
  devicePromise ??= (async () => {
    if (!self.navigator?.gpu || !(await navigator.gpu.requestAdapter())) throw new Error('WebGPU 없음');
    const device = new WebgpuGraphicsDevice(new OffscreenCanvas(1024, 512), { antialias: false, depth: false, stencil: false });
    await device.createDevice();
    return device;
  })();
  return devicePromise;
};

// ================================================================= conversion
async function convert(file, base, progress, opts = {}) {
  const t0 = performance.now();
  WebPCodec.wasmUrl = new URL('vendor/st/webp.wasm', base).href;
  WorkerQueue.workerUrl = new URL('vendor/st/worker.mjs', base).href;

  progress(0.01, '파일 확인 중');
  const h = await header(file);
  const { upKey, P, C } = await sample(file, h);
  const view = startView(P);
  let cover = null;
  try { cover = await thumb(P, C, view); } catch (e) { cover = null; }

  let gpu = null;
  if (!opts.noGpu) { try { await createDevice(); gpu = createDevice; } catch (e) { gpu = null; } }

  // our up axis onto +Y, then 180 deg about Z: the viewer turns -Y-up files (every 3DGS PLY) upright that way,
  // so its world is our Y-up frame and the start view needs no change
  // processSource composes the list so that the LAST entry acts first: data = Rz180 · U · original (checked on sample.ply)
  const turn = [[0, 0, 180], UP_EULER[upKey]].filter(Boolean).map((e) => ({ kind: 'rotate', value: new Vec3(e[0], e[1], e[2]) }));
  const pool = createChunkDataPool();
  // view-dependent colour (SH bands) is dropped: its palette clustering takes minutes per chunk in a browser,
  // and without it the scene is a third of the size (the base colour stays exact)
  const flat = [{ kind: 'filterBands', value: 0 }];
  // splat-transform reports its own progress through the logger: bars inside a phase, numbered units when writing
  let phase = { a: 0.04, b: 0.04, step: '' };
  const setPhase = (a, b, step) => { phase = { a, b, step }; progress(a, step); };
  logger.setRenderer({
    handle(ev) {
      if (opts.debug && ev.kind !== 'barTick') self.postMessage({ type: 'log', ev });
      if (ev.kind === 'scopeStart' && ev.total > 1 && phase.units) {
        progress(phase.a + (phase.b - phase.a) * (ev.index - 1) / ev.total, `${phase.step} (${ev.index}/${ev.total})`);
      } else if (ev.kind === 'barTick' && ev.total > 0 && !phase.units) {
        progress(phase.a + (phase.b - phase.a) * Math.min(1, ev.current / ev.total), phase.step);
      }
    },
  });

  // read once, in order, into memory (14 numbers per splat): every level is built from this table, so the
  // PLY is never read at random (slow for a big file)
  setPhase(0.04, 0.12, '읽는 중');
  const plySource = await processSource(await readPly(new FileSource(file), pool), flat, pool, {});
  const full = await materializeToDataTable(plySource, pool);
  await plySource.close();

  const counts = [h.n];
  while (counts.length < MAX_LEVELS && counts[counts.length - 1] > LEVEL_MIN) counts.push(Math.round(counts[counts.length - 1] / 2));
  // coarser levels cost about as much as the rest together: give them the first half of the bar
  const tables = [];
  let prev = null;
  for (let l = 1; l < counts.length; l++) {
    const w = 0.42 / (counts.length - 1);
    setPhase(0.12 + w * (l - 1), 0.12 + w * l, `단순화 중 (${l}/${counts.length - 1})`);
    const input = dataTableToChunkSource(prev || full);
    const dec = await decimateSource(input, pool, { targetCount: counts[l], createDevice: gpu || undefined });
    prev = await materializeToDataTable(dec, pool);
    await dec.close();
    tables.push(prev);
  }

  setPhase(counts.length > 1 ? 0.54 : 0.04, 0.98, '압축 중');
  phase.units = true;
  let levels = [full, ...tables].map((t) => dataTableToChunkSource(t));
  levels = await Promise.all(levels.map((s) => processSource(s, turn, pool, { createDevice: gpu || undefined })));
  if (levels.length > 1 && !levels.every((s) => s.meta.transform.equals(levels[0].meta.transform))) {
    levels = levels.map((s) => bakeTransform(s, Transform.IDENTITY));
  }
  const main = levels.length === 1 ? levels[0] : stackLods(levels);
  const fs = new MemoryFileSystem();
  await writeLodSource({
    filename: 'lod-meta.json', mainSource: main, envSource: null, iterations: 10, createDevice: gpu || undefined,
    chunkCount: 512, chunkExtent: 16, chunkMin: 8,
  }, fs);
  await main.close();

  const files = [...fs.results.entries()].map(([p, data]) => [p.replace(/\\/g, '/').replace(/^\/+/, ''), data.buffer.byteLength === data.byteLength ? data.buffer : data.slice().buffer]);
  const total = files.reduce((s, [, b]) => s + b.byteLength, 0);
  progress(1, '변환 완료');
  return {
    files, thumb: cover,
    info: {
      format: 'lod', splats_source: h.n, splats: h.n, lod_counts: counts, sh_degree: h.sh, up: upKey, view,
      light_size: total, files: files.length, gpu: !!gpu, convert_secs: Math.round((performance.now() - t0) / 100) / 10,
    },
  };
}

self.onmessage = async (e) => {
  try {
    let last = 0, lastStep = '';
    const file = e.data.file || await UrlFile.open(e.data.url);
    const r = await convert(file, e.data.base, (frac, step) => {
      const now = performance.now();
      if (now - last > 150 || frac >= 1 || step !== lastStep) { last = now; lastStep = step; self.postMessage({ type: 'progress', frac, step }); }
    }, { noGpu: e.data.noGpu, debug: e.data.debug });
    self.postMessage({ type: 'done', ...r }, r.files.map(([, b]) => b));
  } catch (err) {
    console.error(err);
    self.postMessage({ type: 'error', message: err && err.message ? err.message : String(err) });
  }
};
