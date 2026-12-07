// Previz scene library on Cloudflare: this Worker in front of an R2 bucket. Same API as the local server.py
// (see ../api.js). Pages (GitHub Pages) call it from the browser.
//
// Bindings (Cloudflare dashboard -> Worker -> Settings, or wrangler.toml):
//   BUCKET          R2 bucket
//   UPLOAD_KEY      secret: signs login tokens (SESSION_SECRET instead, if set)
//   ADMIN_PASSWORD  secret: the first password of the account "admin" (only read until that account exists)
//
// Accounts: users/<uid>.json { id, pass (PBKDF2), name, role, project, status pending|ok, admin?, guest? }.
// Sign-up makes a pending account; the admin approves it. "guest" / "guest" is a shared look-only account.
// Designs: one per account per scene, scenes/<id>/designs/<uid>.json { owner, key, share { link none|view|edit,
// editors [uid] }, shots, people, notes } and scenes/<id>/designs/<uid>/shots/<sid>.jpg. The owner edits; editors
// (approved accounts the owner named) edit; with the link (it carries the key) anyone views or edits, as share.link says.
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
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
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
  const { upload, shots, people, notes, ...rest } = m;          // designs live apart from the scene (designs/<uid>.json)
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

// ---------------------------------------------------------------- accounts
const UID = /^[a-z0-9_]{3,20}$/;
const ITER = 100000;                                  // PBKDF2 rounds (the most Workers allow)
const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const unhex = (h) => new Uint8Array((h.match(/../g) || []).map((x) => parseInt(x, 16)));
const randHex = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
/** constant-time string comparison */
function same(a, b) {
  a = String(a); b = String(b);
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function pbkdf2(pw, salt, iter) {
  const k = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: unhex(salt), iterations: iter }, k, 256));
}
async function hashPass(pw) { const salt = randHex(16); return `pbkdf2$${ITER}$${salt}$${await pbkdf2(pw, salt, ITER)}`; }
async function checkPass(pw, stored) {
  const [kind, iter, salt, h] = String(stored || '').split('$');
  return kind === 'pbkdf2' && !!h && same(await pbkdf2(pw, salt, +iter), h);
}
const secret = (env) => env.SESSION_SECRET || env.UPLOAD_KEY || '';
async function hmac(env, s) {
  const k = await crypto.subtle.importKey('raw', enc.encode(secret(env)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', k, enc.encode(s)));
}
/** a login token: { u, exp } signed; good for 12 hours */
async function makeToken(env, uid) {
  const body = btoa(JSON.stringify({ u: uid, exp: Date.now() + 12 * 3600e3 }));
  return `${body}.${await hmac(env, body)}`;
}
/** the approved account behind the request's token, or null */
async function userFrom(req, env) {
  const [body, sig] = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').split('.');
  if (!body || !sig || !secret(env) || !same(await hmac(env, body), sig)) return null;
  let d; try { d = JSON.parse(atob(body)); } catch (e) { return null; }
  if (!(d.exp > Date.now())) return null;
  const u = await readUser(env, d.u);
  return u && u.status === 'ok' ? u : null;
}
async function readUser(env, uid) {
  if (!UID.test(uid || '')) return null;
  const o = await env.BUCKET.get(`users/${uid}.json`);
  return o ? await o.json() : null;
}
async function writeUser(env, u) {
  await env.BUCKET.put(`users/${u.id}.json`, JSON.stringify(u), { httpMetadata: { contentType: 'application/json' } });
  return u;
}
const pubUser = (u) => (u ? { id: u.id, name: u.name, role: u.role || '', project: u.project || '', status: u.status, admin: !!u.admin, guest: !!u.guest, created: u.created } : null);
const text = (v, n) => String(v ?? '').trim().slice(0, n);

async function accounts(req, env, p, me) {
  const m = req.method, body = m === 'POST' ? await req.json().catch(() => ({})) : {};
  if (!secret(env)) return fail('서버 설정에 UPLOAD_KEY(또는 SESSION_SECRET)가 없습니다', 500);
  if (m === 'POST' && p[1] === 'auth' && p[2] === 'login') {
    const uid = text(body.id, 40).toLowerCase(), pw = String(body.password || '');
    let u = await readUser(env, uid);
    if (!u && uid === 'guest' && pw === 'guest') {
      u = await writeUser(env, { id: 'guest', pass: await hashPass('guest'), name: '손님', role: '', project: '', status: 'ok', guest: true, created: nowKst() });
    } else if (!u && uid === 'admin' && env.ADMIN_PASSWORD && same(pw, env.ADMIN_PASSWORD)) {
      u = await writeUser(env, { id: 'admin', pass: await hashPass(pw), name: '관리자', role: '관리자', project: '', status: 'ok', admin: true, created: nowKst() });
    } else if (!u || !(await checkPass(pw, u.pass))) return fail('아이디 또는 비밀번호가 맞지 않습니다', 401);
    if (u.status !== 'ok') return fail('관리자 승인을 기다리는 중입니다', 403);
    return json({ token: await makeToken(env, u.id), user: pubUser(u) });
  }
  if (m === 'POST' && p[1] === 'auth' && p[2] === 'signup') {
    const uid = text(body.id, 40).toLowerCase(), pw = String(body.password || ''), name = text(body.name, 40);
    if (!UID.test(uid)) return fail('아이디는 영문 소문자·숫자·_ 3~20자입니다', 400);
    if (pw.length < 4 || pw.length > 100) return fail('비밀번호는 4자 이상입니다', 400);
    if (!name) return fail('이름을 적어 주세요', 400);
    if (uid === 'admin' || uid === 'guest' || await readUser(env, uid)) return fail('이미 있는 아이디입니다', 409);
    await writeUser(env, { id: uid, pass: await hashPass(pw), name, role: text(body.role, 40), project: text(body.project, 80), status: 'pending', created: nowKst() });
    return json({ ok: true });
  }
  if (!me) return fail('로그인이 필요합니다', 401);
  if (m === 'GET' && p[1] === 'auth' && p[2] === 'me') return json(pubUser(me));
  if (m === 'POST' && p[1] === 'auth' && p[2] === 'password') {
    if (me.guest) return fail('손님 계정은 바꿀 수 없습니다', 403);
    const pw = String(body.new || '');
    if (!(await checkPass(String(body.old || ''), me.pass))) return fail('지금 비밀번호가 맞지 않습니다', 400);
    if (pw.length < 4 || pw.length > 100) return fail('새 비밀번호는 4자 이상입니다', 400);
    await writeUser(env, { ...me, pass: await hashPass(pw) });
    return json({ ok: true });
  }
  // ------------------------------------------------ the admin: approve, hold, remove accounts
  if (!me.admin) return fail('관리자만 할 수 있습니다', 403);
  if (m === 'GET' && p[1] === 'users' && p.length === 2) {
    const keys = (await listAll(env, 'users/')).map((o) => o.key);
    const all = (await Promise.all(keys.map(async (k) => (await env.BUCKET.get(k))?.json()))).filter(Boolean);
    all.sort((a, b) => (a.status === b.status ? (a.created < b.created ? 1 : -1) : a.status === 'pending' ? -1 : 1));
    return json(all.map(pubUser));
  }
  const u = p[1] === 'users' && p.length === 3 ? await readUser(env, p[2]) : null;
  if (!u) return fail('없는 계정', 404);
  if (u.admin || u.guest) return fail('관리자·손님 계정은 바꿀 수 없습니다', 400);
  if (m === 'POST') {
    if (body.status !== 'ok' && body.status !== 'pending') return fail('상태가 맞지 않습니다', 400);
    return json(pubUser(await writeUser(env, { ...u, status: body.status })));
  }
  if (m === 'DELETE') { await env.BUCKET.delete(`users/${u.id}.json`); return json({ ok: true }); }
  return fail('없는 주소', 404);
}

// ---------------------------------------------------------------- designs: one per account per scene
const designKey = (id, uid) => `scenes/${id}/designs/${uid}.json`;
const newDesign = (uid) => ({ owner: uid, key: randHex(8), share: { link: 'none', editors: [] }, shots: [], people: [], notes: [], updated: nowKst() });
async function writeDesign(env, id, d) {
  await env.BUCKET.put(designKey(id, d.owner), JSON.stringify(d), { httpMetadata: { contentType: 'application/json' } });
}
async function readDesign(env, id, uid, meta) {
  const o = await env.BUCKET.get(designKey(id, uid));
  if (o) return await o.json();
  // a scene from before accounts: its shots, people and notes become its owner's design (the admin when unknown)
  if (uid === (meta.owner || 'admin') && (meta.shots?.length || meta.people?.length || meta.notes?.length)) {
    const d = { ...newDesign(uid), shots: meta.shots || [], people: meta.people || [], notes: meta.notes || [] };
    for (const s of d.shots) {
      const img = await env.BUCKET.get(`scenes/${id}/shots/${s.id}.jpg`);
      if (img) await env.BUCKET.put(`scenes/${id}/designs/${uid}/shots/${s.id}.jpg`, await img.arrayBuffer(), { httpMetadata: { contentType: 'image/jpeg' } });
    }
    await writeDesign(env, id, d);
    const old = (await listAll(env, `scenes/${id}/shots/`)).map((x) => x.key);
    if (old.length) await env.BUCKET.delete(old);
    const { shots, people, notes, ...rest } = meta;
    await env.BUCKET.put(`scenes/${id}/meta.json`, JSON.stringify(rest), { httpMetadata: { contentType: 'application/json' } });
    return d;
  }
  return null;
}
/** 'edit' | 'view' | null: the owner and named editors edit; the link (key) gives what share.link says; the admin looks */
function access(d, me, k) {
  if (me && !me.guest && (me.id === d.owner || d.share.editors.includes(me.id))) return 'edit';
  if (k && same(k, d.key) && (d.share.link === 'edit' || d.share.link === 'view')) return d.share.link;
  if (me && me.admin) return 'view';
  return null;
}
async function designOut(env, d, acc, me) {
  const o = await readUser(env, d.owner);
  const out = { owner: d.owner, owner_name: o ? o.name : d.owner, owner_role: o ? o.role || '' : '', shots: d.shots, people: d.people, notes: d.notes, level: d.level || null,
    can_edit: acc === 'edit', is_owner: !!me && me.id === d.owner, updated: d.updated };
  if (out.is_owner) {
    out.share = { link: d.share.link, key: d.key,
      editors: await Promise.all(d.share.editors.map(async (e) => ({ id: e, name: (await readUser(env, e))?.name || e }))) };
  }
  return out;
}

async function designs(req, env, p, me, k) {
  const m = req.method, id = p[2];
  const meta = validId(id) && await readMeta(env, id);
  if (!meta) return fail('없는 장면', 404);
  if (m === 'GET' && p.length === 4) {                                   // the designs I may open by my account
    if (!me) return fail('로그인이 필요합니다', 401);
    if (meta.shots || meta.people || meta.notes) await readDesign(env, id, meta.owner || 'admin', meta);
    const keys = (await listAll(env, `scenes/${id}/designs/`)).map((o) => o.key).filter((x) => /\/designs\/[a-z0-9_]+\.json$/.test(x));
    const out = [];
    for (const key of keys) {
      const d = await (await env.BUCKET.get(key)).json(), acc = access(d, me, '');
      if (!acc) continue;
      const o = await readUser(env, d.owner);
      out.push({ owner: d.owner, owner_name: o ? o.name : d.owner, owner_role: o ? o.role || '' : '', shots: d.shots.length,
        people: d.people.length, notes: d.notes.length, updated: d.updated, can_edit: acc === 'edit', mine: d.owner === me.id });
    }
    out.sort((a, b) => (a.mine !== b.mine ? (a.mine ? -1 : 1) : a.updated < b.updated ? 1 : -1));
    return json(out);
  }
  const uid = p[4];
  if (!UID.test(uid || '')) return fail('없는 설계', 404);
  let d = await readDesign(env, id, uid, meta);
  const own = !!me && !me.guest && me.id === uid;
  if (!d) { if (!own) return fail('없는 설계', 404); d = newDesign(uid); }       // my design, not saved yet
  const acc = access(d, me, k);
  if (m === 'GET' && p.length === 5) return acc ? json(await designOut(env, d, acc, me)) : fail('이 설계를 볼 권한이 없습니다', 403);
  if (acc !== 'edit') return fail('이 설계를 고칠 권한이 없습니다', 403);
  if (m === 'POST' && p.length === 7 && p[5] === 'shots' && SHOT_ID.test(p[6])) {
    const buf = await req.arrayBuffer(), b = new Uint8Array(buf);
    if (b.length > 8 << 20 || b[0] !== 0xff || b[1] !== 0xd8) return fail('JPEG가 아닙니다', 400);
    await env.BUCKET.put(`scenes/${id}/designs/${uid}/shots/${p[6]}.jpg`, buf, { httpMetadata: { contentType: 'image/jpeg' } });
    return json({ ok: true });
  }
  if (m !== 'POST' || p.length !== 5) return fail('없는 주소', 404);
  // shortcut: whole lists are saved, so two editors at once overwrite each other; merge per item if that bites
  const body = await req.json().catch(() => ({}));
  if (Array.isArray(body.shots)) {
    d.shots = body.shots.slice(0, 200).map(cleanShot).filter(Boolean);
    const keep = new Set(d.shots.map((s) => `scenes/${id}/designs/${uid}/shots/${s.id}.jpg`));
    const gone = (await listAll(env, `scenes/${id}/designs/${uid}/shots/`)).map((o) => o.key).filter((x) => !keep.has(x));
    if (gone.length) await env.BUCKET.delete(gone);                 // images of shots that were deleted
  }
  if (Array.isArray(body.people)) d.people = body.people.slice(0, 100).map(cleanPerson).filter(Boolean);
  if (Array.isArray(body.notes)) d.notes = body.notes.slice(0, 300).map(cleanNote).filter(Boolean);
  if ('level' in body) d.level = cleanLevel(body.level);           // the scene level its points were drawn under
  if (body.share && typeof body.share === 'object') {
    if (!own) return fail('설계 주인만 공유를 바꿀 수 있습니다', 403);
    const link = ['none', 'view', 'edit'].includes(body.share.link) ? body.share.link : d.share.link;
    const want = Array.isArray(body.share.editors) ? [...new Set(body.share.editors.map((e) => text(e, 40).toLowerCase()))].filter((e) => UID.test(e) && e !== uid).slice(0, 50) : d.share.editors;
    const ok = await Promise.all(want.map(async (e) => { const u = await readUser(env, e); return u && u.status === 'ok' && !u.guest; }));
    d.share = { link, editors: want.filter((e, i) => ok[i]) };
  }
  d.updated = nowKst();
  await writeDesign(env, id, d);
  return json(await designOut(env, d, 'edit', me));
}


async function handle(req, env) {
  const u = new URL(req.url);
  const p = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  const m = req.method;
  if (m === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

  // ------------------------------------------------------------ reads (anyone)
  const me = p[0] === 'api' ? await userFrom(req, env) : null;
  const member = !!me && !me.guest;
  if (m === 'GET' && p[0] === 'api' && p[1] === 'info' && p.length === 2) return json({ backend: 'cloud', write: member, user: pubUser(me) });
  if (p[0] === 'api' && (p[1] === 'auth' || p[1] === 'users')) return accounts(req, env, p, me);
  if (m === 'GET' && p[0] === 'api' && p[1] === 'scenes' && p.length === 2) {
    if (!me) return fail('로그인이 필요합니다', 401);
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
      && (rest === 'scene.splat' || rest === 'thumb.jpg' || (p.length === 6 && p[2] === 'designs' && UID.test(p[3]) && p[4] === 'shots' && /^[a-z0-9]{4,12}\.jpg$/.test(p[5])) || (p[2] === 'scene' && SCENE_FILE.test(p.slice(3).join('/'))))) {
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

  if (p[0] !== 'api' || p[1] !== 'scenes') return fail('없는 주소', 404);
  // ------------------------------------------------------------ designs (their own rights: owner, editors, link)
  if (p.length >= 4 && p[3] === 'designs') return designs(req, env, p, me, u.searchParams.get('k') || '');

  // ------------------------------------------------------------ writes (approved accounts; rename / delete: who uploaded it, or the admin)
  if (!member) return fail(me ? '손님 계정은 볼 수만 있습니다' : '로그인이 필요합니다', me ? 403 : 401);
  if (m === 'POST' && p.length === 2) {
    const body = await req.json().catch(() => ({}));
    const id = newId();
    const info = Object.fromEntries(Object.entries(body.info || {}).filter(([k]) => INFO_KEYS.includes(k)));
    // a streamed LOD scene comes file by file; the first version's single .splat in multipart pieces
    const mp = info.format === 'lod' ? null : await env.BUCKET.createMultipartUpload(`scenes/${id}/scene.splat`, { httpMetadata: { contentType: 'application/octet-stream' } });
    const meta = await writeMeta(env, id, {
      ...info, id, name: String(body.name || 'scene').slice(0, 120), file_name: String(body.file_name || '').slice(0, 200),
      created: nowKst(), status: 'uploading', thumb_auto: true, upload: mp ? mp.uploadId : null, owner: me.id,
    });
    return json({ ...pub(meta), part_size: PART_SIZE });
  }
  const id = p[2];
  if (!validId(id)) return fail('없는 장면', 404);
  const meta = await readMeta(env, id);
  if (!meta) return fail('없는 장면', 404);
  const mine = me.admin || (meta.owner || 'admin') === me.id;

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
    if (typeof body.name === 'string' && body.name.trim()) {
      if (!mine) return fail('올린 사람이나 관리자만 이름을 바꿀 수 있습니다', 403);
      changes.name = body.name.trim().slice(0, 120);
    }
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
    return json(pub(await writeMeta(env, id, changes)));
  }
  if (m === 'DELETE' && p.length === 3) {
    if (!mine) return fail('올린 사람이나 관리자만 지울 수 있습니다', 403);
    if (meta.upload) { try { await env.BUCKET.resumeMultipartUpload(`scenes/${id}/scene.splat`, meta.upload).abort(); } catch (e) { /* gone */ } }
    const keys = (await listAll(env, `scenes/${id}/`)).map((o) => o.key);
    for (let i = 0; i < keys.length; i += 1000) await env.BUCKET.delete(keys.slice(i, i + 1000));
    return json({ ok: true });
  }
  return fail('없는 주소', 404);
}

/** Scene location for the sun path: lat / lon, north (the scene's heading of north, degrees), capture date / time */
function cleanGeo(g) {
  const lat = Number(g.lat), lon = Number(g.lon), hasLL = g.lat != null && g.lon != null;
  if (hasLL && (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180)) return null;
  if (!hasLL && !g.north_set) return null;      // north alone is kept, so it is not lost before the location is set
  const north = Number(g.north) || 0;
  const out = { north: +((((north + 180) % 360) + 360) % 360 - 180).toFixed(2), north_set: !!g.north_set };
  if (hasLL) Object.assign(out, { lat: +lat.toFixed(7), lon: +lon.toFixed(7) });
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
  const q = cleanLevel(g.level);                                 // the turn that levels a tilted capture
  if (q) out.level = q;
  return out;
}
/** a level: rotation then move [qx, qy, qz, qw, tx, ty, tz] (rotation normalised), or null */
function cleanLevel(q) {
  if (!Array.isArray(q) || q.length !== 7 || !q.every((x) => Number.isFinite(+x) && Math.abs(+x) < 1e7)) return null;
  const n = Math.hypot(...q.slice(0, 4).map(Number));
  return n > 1e-6 ? [...q.slice(0, 4).map((x) => Math.round(+x / n * 1e8) / 1e8), ...q.slice(4).map((x) => Math.round(+x * 1e4) / 1e4)] : null;
}

export default {
  async fetch(req, env) {
    try { return await handle(req, env); } catch (e) { return fail(`서버 오류: ${e && e.message ? e.message : e}`, 500); }
  },
};
