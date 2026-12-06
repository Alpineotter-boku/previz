// Previz scene library on Cloudflare: this Worker in front of an R2 bucket. Same API as the local server.py
// (see ../api.js). Pages (GitHub Pages) call it from the browser.
//
// Bindings (Cloudflare dashboard -> Worker -> Settings, or wrangler.toml):
//   BUCKET      R2 bucket
//   UPLOAD_KEY  secret: the key that allows uploading / renaming / deleting (anyone may look)
//
// R2 layout: scenes/<id>/meta.json · scenes/<id>/thumb.jpg · scenes/<id>/scene/... (SuperSplat's streamed LOD format:
// lod-meta.json + <level>_<n>/*.webp|json, each file well under the 100 MB a Worker request may carry)
// scenes/<id>/shots/<sid>.jpg: saved camera angles (their numbers, poses and lenses are in meta.shots).
// Scenes from the first version have one scenes/<id>/scene.splat, uploaded in pieces (R2 multipart upload).

const PART_SIZE = 50 * 1024 * 1024;
const FILE_MAX = 95 * 1024 * 1024;
const INFO_KEYS = ['splats_source', 'splats', 'sh_degree', 'up', 'view', 'light_size', 'convert_secs', 'source_size',
  'format', 'lod_counts', 'files', 'gpu'];
// a scene's own files: lod-meta.json and <level>_<n>/<name>.webp|json, nothing else
const SCENE_FILE = /^(lod-meta\.json|[0-9]{1,3}_[0-9]{1,6}\/[a-z0-9_]{1,40}\.(webp|json))$/i;
const SHOT_ID = /^[a-z0-9]{4,12}$/;
const TYPES = { webp: 'image/webp', json: 'application/json' };
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Previz-Key',
  'Access-Control-Max-Age': '86400',
};

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
const fail = (msg, status) => json({ error: msg }, status);

function newId() {
  const d = new Date(Date.now() + 9 * 3600e3).toISOString();      // Korea time in the id, like the local server
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
  let r = ''; for (const b of crypto.getRandomValues(new Uint8Array(4))) r += abc[b % abc.length];
  return `${d.slice(0, 10).replace(/-/g, '')}-${d.slice(11, 19).replace(/:/g, '')}-${r}`;
}
const validId = (id) => typeof id === 'string' && /^[0-9a-z-]{6,40}$/.test(id);
const nowKst = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 19);

async function readMeta(env, id) {
  const o = await env.BUCKET.get(`scenes/${id}/meta.json`);
  return o ? await o.json() : null;
}
async function writeMeta(env, id, changes) {
  const m = { ...(await readMeta(env, id) || {}), ...changes };
  await env.BUCKET.put(`scenes/${id}/meta.json`, JSON.stringify(m), { httpMetadata: { contentType: 'application/json' } });
  return m;
}
function pub(m) {
  const { upload, ...rest } = m;
  return {
    ...rest,
    thumb: m.thumb_v ? `files/${m.id}/thumb.jpg?v=${m.thumb_v}` : null,
    file: m.status !== 'ready' ? null : m.format === 'lod' ? `files/${m.id}/scene/lod-meta.json` : `files/${m.id}/scene.splat`,
  };
}

async function listAll(env, prefix) {
  const out = [];
  let cursor;
  do {
    const l = await env.BUCKET.list({ prefix, cursor });
    out.push(...l.objects);
    cursor = l.truncated ? l.cursor : undefined;
  } while (cursor);
  return out;
}

/** Constant-time comparison of the given key with UPLOAD_KEY. */
function canWrite(req, env) {
  const k = req.headers.get('X-Previz-Key') || '', want = env.UPLOAD_KEY || '';
  if (!want || k.length !== want.length) return false;
  let d = 0; for (let i = 0; i < k.length; i++) d |= k.charCodeAt(i) ^ want.charCodeAt(i);
  return d === 0;
}

async function handle(req, env) {
  const u = new URL(req.url);
  const p = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  const m = req.method;
  if (m === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

  // ------------------------------------------------------------ reads (anyone)
  if (m === 'GET' && p[0] === 'api' && p[1] === 'info' && p.length === 2) return json({ backend: 'cloud', write: canWrite(req, env) });
  if (m === 'GET' && p[0] === 'api' && p[1] === 'scenes' && p.length === 2) {
    const ids = [];
    let cursor;
    do {
      const l = await env.BUCKET.list({ prefix: 'scenes/', delimiter: '/', cursor });
      for (const pre of l.delimitedPrefixes) ids.push(pre.split('/')[1]);
      cursor = l.truncated ? l.cursor : undefined;
    } while (cursor);
    const metas = (await Promise.all(ids.map((id) => readMeta(env, id)))).filter(Boolean);
    metas.sort((a, b) => (a.created < b.created ? 1 : -1));
    return json(metas.map(pub));
  }
  if (m === 'GET' && p[0] === 'api' && p[1] === 'scenes' && p.length === 3) {
    const meta = validId(p[2]) && await readMeta(env, p[2]);
    return meta ? json(pub(meta)) : fail('없는 장면', 404);
  }
  const rest = p.slice(2).join('/');
  if ((m === 'GET' || m === 'HEAD') && p[0] === 'files' && validId(p[1])
      && (rest === 'scene.splat' || rest === 'thumb.jpg' || (p.length === 4 && p[2] === 'shots' && /^[a-z0-9]{4,12}\.jpg$/.test(p[3])) || (p[2] === 'scene' && SCENE_FILE.test(p.slice(3).join('/'))))) {
    const o = await env.BUCKET.get(`scenes/${p[1]}/${rest}`);
    if (!o) return new Response('not found', { status: 404, headers: CORS });
    const h = new Headers(CORS);
    o.writeHttpMetadata(h);
    h.set('ETag', o.httpEtag);
    h.set('Content-Length', String(o.size));
    // a scene file never changes (a new upload is a new id); covers change, their URL carries ?v=
    h.set('Cache-Control', 'public, max-age=31536000, immutable');
    return new Response(m === 'HEAD' ? null : o.body, { headers: h });
  }

  // ------------------------------------------------------------ writes (upload key)
  if (p[0] !== 'api' || p[1] !== 'scenes') return fail('없는 주소', 404);
  if (!canWrite(req, env)) return fail('업로드 키가 맞지 않습니다', 401);

  if (m === 'POST' && p.length === 2) {
    const body = await req.json().catch(() => ({}));
    const id = newId();
    const info = Object.fromEntries(Object.entries(body.info || {}).filter(([k]) => INFO_KEYS.includes(k)));
    // a streamed LOD scene comes file by file; the first version's single .splat in multipart pieces
    const mp = info.format === 'lod' ? null : await env.BUCKET.createMultipartUpload(`scenes/${id}/scene.splat`, { httpMetadata: { contentType: 'application/octet-stream' } });
    const meta = await writeMeta(env, id, {
      ...info, id, name: String(body.name || 'scene').slice(0, 120), file_name: String(body.file_name || '').slice(0, 200),
      created: nowKst(), status: 'uploading', thumb_auto: true, upload: mp ? mp.uploadId : null,
    });
    return json({ ...pub(meta), part_size: PART_SIZE });
  }
  const id = p[2];
  if (!validId(id)) return fail('없는 장면', 404);
  const meta = await readMeta(env, id);
  if (!meta) return fail('없는 장면', 404);

  if (m === 'PUT' && p.length === 5 && p[3] === 'parts') {
    const n = parseInt(p[4], 10);
    if (meta.status !== 'uploading' || !meta.upload || !(n >= 1 && n <= 10000)) return fail('올리는 중인 장면이 아닙니다', 400);
    const len = parseInt(req.headers.get('Content-Length') || '0', 10);
    if (!len || len > PART_SIZE) return fail('조각 크기가 맞지 않습니다', 413);
    const mp = env.BUCKET.resumeMultipartUpload(`scenes/${id}/scene.splat`, meta.upload);
    const part = await mp.uploadPart(n, req.body);
    return json({ n: part.partNumber, etag: part.etag });
  }
  if (m === 'PUT' && p.length >= 5 && p[3] === 'files') {
    const rel = p.slice(4).join('/');
    if (meta.status !== 'uploading') return fail('올리는 중인 장면이 아닙니다', 400);
    if (!SCENE_FILE.test(rel)) return fail('장면 파일 이름이 아닙니다', 400);
    const len = parseInt(req.headers.get('Content-Length') || '0', 10);
    if (!len || len > FILE_MAX) return fail('파일 크기가 맞지 않습니다', 413);
    const o = await env.BUCKET.put(`scenes/${id}/scene/${rel}`, req.body, { httpMetadata: { contentType: TYPES[rel.split('.').pop().toLowerCase()] } });
    return json({ path: rel, size: o.size });
  }
  if (m === 'POST' && p.length === 4 && p[3] === 'complete') {
    const body = await req.json().catch(() => ({}));
    if (Array.isArray(body.files)) {
      if (meta.status !== 'uploading') return fail('올리는 중인 장면이 아닙니다', 400);
      const have = new Map((await listAll(env, `scenes/${id}/scene/`)).map((o) => [o.key.slice(`scenes/${id}/scene/`.length), o.size]));
      const names = body.files.map(String);
      if (!names.includes('lod-meta.json') || !names.every((x) => have.has(x))) return fail('빠진 파일이 있습니다', 400);
      const size = names.reduce((s, x) => s + have.get(x), 0);
      return json(pub(await writeMeta(env, id, { status: 'ready', format: 'lod', light_size: size, files: names.length })));
    }
    if (meta.status !== 'uploading' || !meta.upload) return fail('올리는 중인 장면이 아닙니다', 400);
    const parts = (body.parts || []).map((x) => ({ partNumber: +x.n, etag: String(x.etag) })).sort((a, b) => a.partNumber - b.partNumber);
    if (!parts.length) return fail('조각이 없습니다', 400);
    const mp = env.BUCKET.resumeMultipartUpload(`scenes/${id}/scene.splat`, meta.upload);
    const obj = await mp.complete(parts);
    return json(pub(await writeMeta(env, id, { status: 'ready', upload: null, light_size: obj.size })));
  }
  if (m === 'POST' && p.length === 5 && p[3] === 'shots' && SHOT_ID.test(p[4])) {
    const buf = await req.arrayBuffer();
    const b = new Uint8Array(buf);
    if (b.length > 8 << 20 || b[0] !== 0xff || b[1] !== 0xd8) return fail('JPEG가 아닙니다', 400);
    await env.BUCKET.put(`scenes/${id}/shots/${p[4]}.jpg`, buf, { httpMetadata: { contentType: 'image/jpeg' } });
    return json({ ok: true });
  }
  if (m === 'POST' && p.length === 4 && p[3] === 'thumb') {
    const buf = await req.arrayBuffer();
    const b = new Uint8Array(buf);
    if (b.length > 4 << 20 || b[0] !== 0xff || b[1] !== 0xd8) return fail('JPEG가 아닙니다', 400);
    const auto = u.searchParams.get('auto') === '1';
    if (auto && !meta.thumb_auto) return json(pub(meta));            // a cover was chosen already: keep it
    await env.BUCKET.put(`scenes/${id}/thumb.jpg`, buf, { httpMetadata: { contentType: 'image/jpeg' } });
    return json(pub(await writeMeta(env, id, { thumb_v: Date.now(), thumb_auto: !auto && meta.status === 'uploading' })));
  }
  if (m === 'POST' && p.length === 3) {
    const body = await req.json().catch(() => ({}));
    const changes = {};
    if (typeof body.name === 'string' && body.name.trim()) changes.name = body.name.trim().slice(0, 120);
    if (body.view && typeof body.view === 'object') {
      const v = { ...(meta.view || {}) };
      for (const k of ['eye', 'target']) if (Array.isArray(body.view[k]) && body.view[k].length === 3) v[k] = body.view[k].map(Number);
      changes.view = v;
    }
    if (body.geo && typeof body.geo === 'object') {
      const g = cleanGeo(body.geo);
      if (g) changes.geo = g;
    }
    if (body.ground && typeof body.ground === 'object') {
      const g = cleanGround(body.ground);
      if (g) changes.ground = g;
    }
    if (Array.isArray(body.shots)) {
      changes.shots = body.shots.slice(0, 200).map(cleanShot).filter(Boolean);
      const keep = new Set(changes.shots.map((s) => `scenes/${id}/shots/${s.id}.jpg`));
      const gone = (await listAll(env, `scenes/${id}/shots/`)).map((o) => o.key).filter((k) => !keep.has(k));
      if (gone.length) await env.BUCKET.delete(gone);               // images of shots that were deleted
    }
    if (Array.isArray(body.people)) changes.people = body.people.slice(0, 100).map(cleanPerson).filter(Boolean);
    if (Array.isArray(body.notes)) changes.notes = body.notes.slice(0, 300).map(cleanNote).filter(Boolean);
    return json(pub(await writeMeta(env, id, changes)));
  }
  if (m === 'DELETE' && p.length === 3) {
    if (meta.upload) { try { await env.BUCKET.resumeMultipartUpload(`scenes/${id}/scene.splat`, meta.upload).abort(); } catch (e) { /* gone */ } }
    const keys = (await listAll(env, `scenes/${id}/`)).map((o) => o.key);
    for (let i = 0; i < keys.length; i += 1000) await env.BUCKET.delete(keys.slice(i, i + 1000));
    return json({ ok: true });
  }
  return fail('없는 주소', 404);
}

/** Scene location for the sun path: lat / lon, north (the scene's heading of north, degrees), capture date / time */
function cleanGeo(g) {
  const lat = Number(g.lat), lon = Number(g.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  const north = Number(g.north) || 0;
  const out = { lat: +lat.toFixed(7), lon: +lon.toFixed(7), north: +((((north + 180) % 360) + 360) % 360 - 180).toFixed(2), north_set: !!g.north_set };
  if (typeof g.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(g.date)) out.date = g.date;
  if (typeof g.time === 'string' && /^\d{2}:\d{2}$/.test(g.time)) out.time = g.time;
  if (typeof g.source === 'string') out.source = g.source.slice(0, 60);
  return out;
}

const vec3 = (v) => (Array.isArray(v) && v.length === 3 && v.every((x) => Number.isFinite(+x) && Math.abs(+x) < 1e7) ? v.map((x) => Math.round(+x * 1e4) / 1e4) : null);

/** A saved camera angle: its number, where the camera is and looks (eye / target), lens mm, aspect, image version */
function cleanShot(s) {
  if (!s || typeof s.id !== 'string' || !SHOT_ID.test(s.id)) return null;
  const eye = vec3(s.eye), target = vec3(s.target), lens = +s.lens, v = Math.trunc(+s.v || 0);
  const n = String(s.n ?? ''), aspect = String(s.aspect || ''), color = String(s.color || '');
  if (!eye || !target || !/^[0-9A-Za-z-]{1,6}$/.test(n) || !(lens >= 1 && lens <= 2000) || !/^[0-9.]{1,8}$/.test(aspect)) return null;
  const out = { id: s.id, n, eye, target, lens, aspect, v };
  if (/^#[0-9a-fA-F]{6}$/.test(color)) out.color = color.toLowerCase();
  if (s.locked) out.locked = true;
  return out;
}

const colorOf = (v) => (typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v) ? v.toLowerCase() : null);
const points = (v, most = 64) => {
  if (!Array.isArray(v) || v.length < 1 || v.length > most) return null;
  const pts = v.map(vec3);
  return pts.every(Boolean) ? pts : null;
};

/** A person on set: name, colour, height (m), their blocking path (scene points) and which point they stand at */
function cleanPerson(p) {
  if (!p || typeof p.id !== 'string' || !SHOT_ID.test(p.id)) return null;
  const path = points(p.path), h = +(p.h || 1.7), at = Math.trunc(+p.at || 0);
  if (!path || !(h >= 0.3 && h <= 3)) return null;
  return { id: p.id, name: String(p.name || '').slice(0, 40), color: colorOf(p.color) || '#ffffff', h: Math.round(h * 100) / 100, sex: p.sex === 'f' ? 'f' : 'm',
    at: Math.min(Math.max(at, 0), path.length - 1), path };
}

/** A plan-view note: text at a point, an arrow or a ruler (2 points), or an area (3+ points) */
function cleanNote(n) {
  if (!n || typeof n.id !== 'string' || !SHOT_ID.test(n.id)) return null;
  const need = { text: 1, arrow: 2, ruler: 2, area: 3 }[n.kind], pts = points(n.pts);
  if (!need || !pts || pts.length < need) return null;
  return { id: n.id, kind: n.kind, color: colorOf(n.color) || '#ffffff', text: String(n.text || '').slice(0, 120), pts };
}

/** Height reference for camera heights: the floor's y in the scene, and metres per scene unit */
function cleanGround(g) {
  const y = +g.y, scale = +(g.scale || 1);
  if (!Number.isFinite(y) || Math.abs(y) >= 1e7 || !(scale > 1e-6 && scale < 1e6)) return null;
  const out = { y: Math.round(y * 1e4) / 1e4, scale, scale_set: !!g.scale_set };
  const a = g.anchor;                                            // the scene point at the GPS location (x, z)
  if (Array.isArray(a) && a.length === 2 && a.every((x) => Number.isFinite(+x))) out.anchor = a.map((x) => Math.round(+x * 1e4) / 1e4);
  return out;
}

export default {
  async fetch(req, env) {
    try { return await handle(req, env); } catch (e) { return fail(`서버 오류: ${e && e.message ? e.message : e}`, 500); }
  },
};
