// Scene library API, the same for the local server (server.py) and the online one (worker/worker.js on Cloudflare).
//
//   GET    /api/info                       { backend: 'local' | 'cloud', write: bool, user }  (write: an approved account, not the guest)
//   POST   /api/auth/login {id, password} -> { token, user } · /api/auth/signup {id, password, name, role, project} (waits for the admin)
//   GET    /api/auth/me · POST /api/auth/password {old, new} · GET /api/users · POST /api/users/<uid> {status} · DELETE /api/users/<uid> (admin)
//   GET    /api/scenes                     all scenes, newest first (logged in);  GET /api/scenes/<id>  one (anyone)
//   GET    /api/scenes/<id>/designs        designs I may open by my account
//   GET    /api/scenes/<id>/designs/<uid>?k=<key>   one design { owner, owner_name, shots, people, notes, can_edit, is_owner, share? }
//   POST   /api/scenes/<id>/designs/<uid>?k=        { shots?, people?, notes?, share? { link none|view|edit, editors [uid] } }
//   POST   /api/scenes/<id>/designs/<uid>/shots/<sid>?k=   JPEG of a saved camera angle
//   POST   /api/scenes                     { name, file_name, info }  -> new scene (status 'uploading')
//   PUT    /api/scenes/<id>/files/<path>   one file of the scene: lod-meta.json or <level>_<n>/<name>.webp|json
//   POST   /api/scenes/<id>/complete       { files: [path, ...] }     -> status 'ready'
//   POST   /api/scenes/<id>/thumb          JPEG  (?auto=1: the viewer's first render; kept only if no cover was chosen)
//   POST   /api/scenes/<id>                { name } rename (who uploaded it, or the admin), { view: { eye, target } } start view, { geo }, { ground }
//   DELETE /api/scenes/<id>
//   GET    /files/<id>/scene/<path> · /files/<id>/thumb.jpg    (scene.splat: scenes from the first version)
// The login token goes in the Authorization header (Bearer).
import { API_BASE_DEFAULT } from './config.js';

const q = new URLSearchParams(location.search);
if (q.get('api') != null) sessionStorage.setItem('previz:api', q.get('api'));
const stored = sessionStorage.getItem('previz:api');
export const API_BASE = (stored != null ? stored : API_BASE_DEFAULT).replace(/\/+$/, '');

const TOKEN = 'previz:token';
const getToken = () => localStorage.getItem(TOKEN) || '';
const auth = (h) => { const t = getToken(); if (t) h.Authorization = `Bearer ${t}`; return h; };

/** Absolute URL for an API path or a path the API returned (file / thumb). */
export function url(p) {
  if (!p) return p;
  if (/^https?:/.test(p)) return p;
  return `${API_BASE}/${p.replace(/^\/+/, '')}`;
}

async function call(method, path, body, { raw = false, type } = {}) {
  const headers = auth({});
  if (body != null && !(body instanceof Blob) && !(body instanceof ArrayBuffer)) { body = JSON.stringify(body); headers['Content-Type'] = 'application/json'; }
  else if (type) headers['Content-Type'] = type;
  const r = await fetch(url(path), { method, headers, body });
  if (raw) return r;
  let data = null;
  try { data = await r.json(); } catch (e) { /* not json */ }
  if (r.status === 401 && path !== 'api/auth/login') localStorage.removeItem(TOKEN);   // expired or removed account: log in again
  if (!r.ok) { const err = new Error((data && data.error) || `HTTP ${r.status}`); err.status = r.status; throw err; }
  return data;
}

export const info = () => call('GET', 'api/info');
export const list = () => call('GET', 'api/scenes');
export const get = (id) => call('GET', `api/scenes/${encodeURIComponent(id)}`);
export const update = (id, changes) => call('POST', `api/scenes/${encodeURIComponent(id)}`, changes);
export const remove = (id) => call('DELETE', `api/scenes/${encodeURIComponent(id)}`);

// accounts
export async function login(id, password) {
  const r = await call('POST', 'api/auth/login', { id, password });
  localStorage.setItem(TOKEN, r.token);
  return r.user;
}
export const logout = () => localStorage.removeItem(TOKEN);
export const signup = (f) => call('POST', 'api/auth/signup', f);
export const changePassword = (old, nw) => call('POST', 'api/auth/password', { old, new: nw });
export const users = () => call('GET', 'api/users');
export const setUserStatus = (uid, status) => call('POST', `api/users/${encodeURIComponent(uid)}`, { status });
export const removeUser = (uid) => call('DELETE', `api/users/${encodeURIComponent(uid)}`);

// designs: one per account per scene; k = the share link's key (when opened by link)
const dpath = (id, uid, rest = '', k = '') => `api/scenes/${encodeURIComponent(id)}/designs${uid ? `/${encodeURIComponent(uid)}` : ''}${rest}${k ? `?k=${encodeURIComponent(k)}` : ''}`;
export const designs = (id) => call('GET', dpath(id));
export const getDesign = (id, uid, k) => call('GET', dpath(id, uid, '', k));
export const saveDesign = (id, uid, k, changes) => call('POST', dpath(id, uid, '', k), changes);
export const putDesignShot = (id, uid, k, sid, blob) => call('POST', dpath(id, uid, `/shots/${sid}`, k), blob, { type: 'image/jpeg' });
export const designShotUrl = (id, uid, s) => url(`files/${encodeURIComponent(id)}/designs/${encodeURIComponent(uid)}/shots/${s.id}.jpg?v=${s.v}`);
export const putThumb =(id, blob, auto = false) => call('POST', `api/scenes/${encodeURIComponent(id)}/thumb${auto ? '?auto=1' : ''}`, blob, { type: 'image/jpeg' });

/**
 * Store a converted scene: create it, send its files (a few at a time, each retried), add the cover, finish.
 * files: [[path, ArrayBuffer]] (lod-meta.json and its <level>_<n>/ SOG files). onProgress(frac) follows the bytes sent.
 */
export async function uploadScene({ name, fileName, files, thumb, info: sceneInfo }, onProgress) {
  const created = await call('POST', 'api/scenes', { name, file_name: fileName, info: sceneInfo });
  const id = created.id;
  const total = files.reduce((s, [, b]) => s + b.byteLength, 0), inFlight = new Map();
  let done = 0;
  const report = () => onProgress((done + [...inFlight.values()].reduce((s, v) => s + v, 0)) / total);
  const sendOne = async ([path, buf]) => {
    for (let attempt = 1; ; attempt++) {
      try {
        await putWithProgress(`api/scenes/${encodeURIComponent(id)}/files/${path}`, new Blob([buf]), (b) => { inFlight.set(path, b); report(); });
        break;
      } catch (e) {
        if (attempt >= 4 || e.status === 400 || e.status === 401 || e.status === 403 || e.status === 413) throw e;
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
    inFlight.delete(path);
    done += buf.byteLength;
    report();
  };
  try {
    const queue = files.slice();
    await Promise.all(Array.from({ length: 4 }, async () => { while (queue.length) await sendOne(queue.shift()); }));
    // rough cover before finishing: the viewer's first real render may still replace it
    if (thumb) await putThumb(id, thumb).catch(() => {});
    await call('POST', `api/scenes/${encodeURIComponent(id)}/complete`, { files: files.map(([p]) => p) });
    return id;
  } catch (e) {
    await remove(id).catch(() => {});
    throw e;
  }
}

function putWithProgress(path, blob, onBytes) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('PUT', url(path));
    const t = getToken(); if (t) x.setRequestHeader('Authorization', `Bearer ${t}`);
    x.upload.onprogress = (e) => e.lengthComputable && onBytes(e.loaded);
    x.onload = () => {
      let d = null; try { d = JSON.parse(x.responseText); } catch (e) { /* */ }
      if (x.status >= 200 && x.status < 300) resolve(d || {});
      else { const err = new Error((d && d.error) || `HTTP ${x.status}`); err.status = x.status; reject(err); }
    };
    x.onerror = () => reject(new Error('네트워크 오류'));
    x.send(blob);
  });
}
