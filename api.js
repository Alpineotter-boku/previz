// Scene library API, the same for the local server (server.py) and the online one (worker/worker.js on Cloudflare).
//
//   GET    /api/info                       { backend: 'local' | 'cloud', write: bool }  (write: may this key change things)
//   GET    /api/scenes                     all scenes, newest first;  GET /api/scenes/<id>  one
//   POST   /api/scenes                     { name, file_name, info }  -> new scene (status 'uploading') + part size
//   PUT    /api/scenes/<id>/parts/<n>      one piece of scene.splat (n from 1; all pieces the same size but the last)
//   POST   /api/scenes/<id>/complete       { parts: [{ n, etag }] }   -> status 'ready'
//   POST   /api/scenes/<id>/thumb          JPEG  (?auto=1: the viewer's first render; kept only if no cover was chosen)
//   POST   /api/scenes/<id>                { name } rename, { view: { eye, target } } start view
//   DELETE /api/scenes/<id>
//   GET    /files/<id>/scene.splat · /files/<id>/thumb.jpg
// Writes need the upload key (header X-Previz-Key) online; locally anything goes.
import { API_BASE_DEFAULT } from './config.js';

const q = new URLSearchParams(location.search);
if (q.get('api') != null) sessionStorage.setItem('previz:api', q.get('api'));
const stored = sessionStorage.getItem('previz:api');
export const API_BASE = (stored != null ? stored : API_BASE_DEFAULT).replace(/\/+$/, '');

const KEY = 'previz:key';
export const getKey = () => localStorage.getItem(KEY) || '';
export const setKey = (k) => (k ? localStorage.setItem(KEY, k) : localStorage.removeItem(KEY));

/** Absolute URL for an API path or a path the API returned (file / thumb). */
export function url(p) {
  if (!p) return p;
  if (/^https?:/.test(p)) return p;
  return `${API_BASE}/${p.replace(/^\/+/, '')}`;
}

async function call(method, path, body, { raw = false, type } = {}) {
  const headers = {};
  const k = getKey(); if (k) headers['X-Previz-Key'] = k;
  if (body != null && !(body instanceof Blob) && !(body instanceof ArrayBuffer)) { body = JSON.stringify(body); headers['Content-Type'] = 'application/json'; }
  else if (type) headers['Content-Type'] = type;
  const r = await fetch(url(path), { method, headers, body });
  if (raw) return r;
  let data = null;
  try { data = await r.json(); } catch (e) { /* not json */ }
  if (!r.ok) { const err = new Error((data && data.error) || `HTTP ${r.status}`); err.status = r.status; throw err; }
  return data;
}

export const info = () => call('GET', 'api/info');
export const list = () => call('GET', 'api/scenes');
export const get = (id) => call('GET', `api/scenes/${encodeURIComponent(id)}`);
export const update = (id, changes) => call('POST', `api/scenes/${encodeURIComponent(id)}`, changes);
export const remove = (id) => call('DELETE', `api/scenes/${encodeURIComponent(id)}`);
export const putThumb = (id, blob, auto = false) => call('POST', `api/scenes/${encodeURIComponent(id)}/thumb${auto ? '?auto=1' : ''}`, blob, { type: 'image/jpeg' });

/**
 * Store a converted scene: create it, send scene.splat in pieces (each retried a few times), finish, add the cover.
 * onProgress(frac) follows the bytes sent.
 */
export async function uploadScene({ name, fileName, splat, thumb, info: sceneInfo }, onProgress) {
  const created = await call('POST', 'api/scenes', { name, file_name: fileName, info: sceneInfo });
  const id = created.id, size = created.part_size || 50 * 1024 * 1024;
  const total = splat.byteLength, parts = [];
  let sent = 0;
  try {
    for (let n = 1, off = 0; off < total; n++, off += size) {
      const piece = new Blob([new Uint8Array(splat, off, Math.min(size, total - off))]);
      let res = null;
      for (let attempt = 1; ; attempt++) {
        try { res = await putWithProgress(`api/scenes/${encodeURIComponent(id)}/parts/${n}`, piece, (b) => onProgress((sent + b) / total)); break; } catch (e) {
          if (attempt >= 4 || e.status === 401 || e.status === 403) throw e;
          await new Promise((r) => setTimeout(r, 1000 * attempt));
        }
      }
      parts.push({ n, etag: res.etag });
      sent += piece.size;
      onProgress(sent / total);
    }
    // rough cover before finishing: the viewer's first real render may still replace it
    if (thumb) await putThumb(id, thumb).catch(() => {});
    await call('POST', `api/scenes/${encodeURIComponent(id)}/complete`, { parts });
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
    const k = getKey(); if (k) x.setRequestHeader('X-Previz-Key', k);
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
