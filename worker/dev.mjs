// Run worker.js on this computer with a stand-in R2 bucket (a folder), to try the online setup before deploying.
// usage: node worker/dev.mjs [port] [folder]      default 8787, worker/.r2-local
//        UPLOAD_KEY=test ADMIN_PASSWORD=... node worker/dev.mjs   (token signing key; the first admin password)
// then open the pages with ?api=http://localhost:8787
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import crypto from 'node:crypto';

const here = path.dirname(fileURLToPath(import.meta.url));
const port = +(process.argv[2] || 8787);
const root = path.resolve(process.argv[3] || path.join(here, '.r2-local'));
fs.mkdirSync(root, { recursive: true });
const worker = (await import(pathToFileURL(path.join(here, 'worker.js')).href)).default;

const file = (key) => path.join(root, ...key.split('/'));
async function bytes(v) {
  if (v == null) return Buffer.alloc(0);
  if (typeof v === 'string') return Buffer.from(v);
  if (v instanceof ArrayBuffer) return Buffer.from(v);
  if (ArrayBuffer.isView(v)) return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
  const chunks = []; for await (const c of v) chunks.push(Buffer.from(c)); return Buffer.concat(chunks);
}
function obj(key) {
  const f = file(key);
  if (!fs.existsSync(f)) return null;
  const st = fs.statSync(f), metaF = `${f}.__meta`;
  const ct = fs.existsSync(metaF) ? fs.readFileSync(metaF, 'utf8') : 'application/octet-stream';
  return {
    key, size: st.size, httpEtag: `"${st.size}-${st.mtimeMs}"`,
    get body() { return Readable.toWeb(fs.createReadStream(f)); },
    json: async () => JSON.parse(fs.readFileSync(f, 'utf8')),
    arrayBuffer: async () => { const b = fs.readFileSync(f); return b.buffer.slice(b.byteOffset, b.byteOffset + b.length); },
    writeHttpMetadata: (h) => h.set('Content-Type', ct),
  };
}
const uploads = new Map();
const BUCKET = {
  async get(key) { return obj(key); },
  async put(key, value, opts = {}) {
    const f = file(key); fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, await bytes(value));
    if (opts.httpMetadata && opts.httpMetadata.contentType) fs.writeFileSync(`${f}.__meta`, opts.httpMetadata.contentType);
    return obj(key);
  },
  async delete(keys) { for (const k of [].concat(keys)) { for (const f of [file(k), `${file(k)}.__meta`]) if (fs.existsSync(f)) fs.rmSync(f); } },
  async list({ prefix = '', delimiter, cursor } = {}) {
    const dir = file(prefix.replace(/\/$/, ''));
    if (delimiter) {
      const out = new Set();
      if (fs.existsSync(dir)) for (const d of fs.readdirSync(dir, { withFileTypes: true })) if (d.isDirectory()) out.add(`${prefix}${d.name}/`);
      return { objects: [], delimitedPrefixes: [...out], truncated: false };
    }
    const objects = [];
    const walk = (f, key) => {
      if (!fs.existsSync(f)) return;
      for (const d of fs.readdirSync(f, { withFileTypes: true })) {
        if (d.name.endsWith('.__meta')) continue;
        if (d.isDirectory()) walk(path.join(f, d.name), `${key}${d.name}/`);
        else objects.push({ key: `${key}${d.name}`, size: fs.statSync(path.join(f, d.name)).size });
      }
    };
    walk(dir, prefix.endsWith('/') ? prefix : `${prefix}/`);
    return { objects, delimitedPrefixes: [], truncated: false };
  },
  async createMultipartUpload(key, opts) {
    const uploadId = crypto.randomUUID(); uploads.set(uploadId, { key, opts, parts: new Map() });
    return { key, uploadId };
  },
  resumeMultipartUpload(key, uploadId) {
    const u = uploads.get(uploadId);
    return {
      async uploadPart(n, body) {
        if (!u) throw new Error('no such upload');
        const b = await bytes(body);
        const etag = crypto.createHash('md5').update(b).digest('hex');
        u.parts.set(n, { b, etag });
        return { partNumber: n, etag };
      },
      async complete(parts) {
        const bufs = parts.map((p) => { const x = u.parts.get(p.partNumber); if (!x || x.etag !== p.etag) throw new Error(`part ${p.partNumber} missing`); return x.b; });
        const sizes = bufs.slice(0, -1).map((b) => b.length);
        if (new Set(sizes).size > 1) throw new Error('parts must be the same size (R2 rule)');
        const o = await BUCKET.put(key, Buffer.concat(bufs), u.opts); uploads.delete(uploadId); return o;
      },
      async abort() { uploads.delete(uploadId); },
    };
  },
};
const env = { BUCKET, UPLOAD_KEY: process.env.UPLOAD_KEY || 'test', ADMIN_PASSWORD: process.env.ADMIN_PASSWORD || '' };

http.createServer(async (req, res) => {
  const hasBody = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
  const request = new Request(`http://localhost:${port}${req.url}`, {
    method: req.method, headers: req.headers, body: hasBody ? Readable.toWeb(req) : undefined, duplex: 'half',
  });
  const r = await worker.fetch(request, env);
  res.writeHead(r.status, Object.fromEntries(r.headers));
  if (r.body) for await (const c of r.body) res.write(c);
  res.end();
}).listen(port, () => console.log(`worker (local R2 in ${root}): http://localhost:${port}  upload key: ${env.UPLOAD_KEY}`));
