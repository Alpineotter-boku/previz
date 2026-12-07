// Location and sun, for the sun-path overlay.
//  - readGps(file): the capture's GPS from an original video or photo, read here in the browser (only small parts of
//    the file; nothing is uploaded). Insta360 .insv/.mp4 (its metadata trailer), phone .mov/.mp4 (ISO 6709 in moov),
//    JPEG/HEIC/INSP/DNG photos (EXIF GPS).
//  - sunPos(date, lat, lon): azimuth (deg from north, clockwise) and elevation (deg) of the sun, NOAA-style formulas,
//    good to about 0.01 deg for these years.

const latin1 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 65536) s += String.fromCharCode.apply(null, u8.subarray(i, i + 65536)); return s; };
const slice = async (file, a, b) => new Uint8Array(await file.slice(Math.max(0, a), Math.min(file.size, b)).arrayBuffer());
const MAX_READ = 64 << 20;

/** Capture date / time from names like VID_20261110_133401_00_024.insv or IMG_20250101_120000.jpg */
function nameDate(name) {
  const m = /(20\d{2})(\d{2})(\d{2})[_-]?(\d{2})(\d{2})(\d{2})/.exec(name || '');
  return m ? { date: `${m[1]}-${m[2]}-${m[3]}`, time: `${m[4]}:${m[5]}` } : {};
}

/** Insta360: [ ... records ... ][78-byte tail: ... trailer size at 38, version, 32-char id]; GPS fixes are 53 bytes:
 *  u64 time, 'A'|'V', f64 lat, 'N'|'S', f64 lon, 'E'|'W', f64 speed, f64 track, f64 altitude */
async function insta360(file) {
  if (file.size < 200) return null;
  const tail = await slice(file, file.size - 78, file.size);
  if (latin1(tail.subarray(46)) !== '8db42d694ccc418790edff439fe026bf') return null;
  const len = new DataView(tail.buffer).getUint32(38, true);
  if (!len || len > file.size) return null;
  const b = await slice(file, file.size - Math.min(len, 160 << 20), file.size);
  const dv = new DataView(b.buffer);
  const ok = (p) => p + 53 <= b.length && (b[p + 8] === 65 || b[p + 8] === 86) && (b[p + 17] === 78 || b[p + 17] === 83) && (b[p + 26] === 69 || b[p + 26] === 87);
  const pts = [];
  for (let p = 0; p + 106 <= b.length; p++) {
    if (!(ok(p) && ok(p + 53))) continue;
    for (let q = p; ok(q); q += 53) {
      if (b[q + 8] !== 65) continue;                                      // 'A' = valid fix
      const lat = dv.getFloat64(q + 9, true) * (b[q + 17] === 83 ? -1 : 1);
      const lon = dv.getFloat64(q + 18, true) * (b[q + 26] === 87 ? -1 : 1);
      const alt = dv.getFloat64(q + 43, true);
      if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && (lat || lon)) pts.push([lat, lon, alt]);
    }
    break;
  }
  if (!pts.length) return { none: true };
  const mean = (k) => pts.reduce((s, x) => s + x[k], 0) / pts.length;
  return { lat: mean(0), lon: mean(1), alt: mean(2), points: pts.length, source: 'Insta360' };
}

/** MP4 / MOV: the moov box holds ISO 6709 location (©xyz or com.apple.quicktime.location.ISO6709) */
async function quicktime(file) {
  let pos = 0;
  for (let i = 0; i < 64 && pos + 8 <= file.size; i++) {
    const h = await slice(file, pos, pos + 16), dv = new DataView(h.buffer);
    let size = dv.getUint32(0); const type = latin1(h.subarray(4, 8));
    if (!/^[\x20-\x7e]{4}$/.test(type)) return null;
    if (size === 1) size = Number(dv.getBigUint64(8)); else if (size === 0) size = file.size - pos;
    if (size < 8) return null;
    if (type === 'moov') {
      const s = latin1(await slice(file, pos, pos + Math.min(size, MAX_READ)));
      const m = /([+-]\d{1,2}\.\d+)([+-]\d{1,3}\.\d+)([+-]\d+(?:\.\d+)?)?/.exec(s);
      const d = /(20\d{2}-\d{2}-\d{2})T(\d{2}:\d{2}):\d{2}/.exec(s);
      if (!m) return { none: true };
      return { lat: +m[1], lon: +m[2], alt: m[3] ? +m[3] : undefined, source: '영상', ...(d ? { date: d[1], time: d[2] } : {}) };
    }
    pos += size;
  }
  return null;
}

/** JPEG / HEIC / INSP / DNG: EXIF GPS IFD (+ DateTimeOriginal) */
async function exif(file) {
  const b = await slice(file, 0, Math.min(file.size, MAX_READ));
  let at = -1;
  for (let i = 0; i + 10 < b.length; i++) if (b[i] === 0x45 && b[i + 1] === 0x78 && b[i + 2] === 0x69 && b[i + 3] === 0x66 && b[i + 4] === 0 && b[i + 5] === 0) { at = i + 6; break; }
  // DNG / TIFF files are a TIFF themselves
  if (at < 0 && ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 42) || (b[0] === 0x4d && b[1] === 0x4d && b[3] === 42))) at = 0;
  if (at < 0) return null;
  const dv = new DataView(b.buffer, at), le = b[at] === 0x49;
  const u16 = (o) => dv.getUint16(o, le), u32 = (o) => dv.getUint32(o, le);
  const ifd = (o) => { const out = {}; const n = u16(o); for (let i = 0; i < n; i++) { const e = o + 2 + i * 12; out[u16(e)] = { type: u16(e + 2), count: u32(e + 4), at: e + 8 }; } return out; };
  const rat = (e, k) => { const o = u32(e.at) + k * 8; return u32(o) / (u32(o + 4) || 1); };
  const ascii = (e) => { const o = e.count > 4 ? u32(e.at) : e.at; return latin1(new Uint8Array(dv.buffer, dv.byteOffset + o, Math.max(0, e.count - 1))); };
  try {
    const i0 = ifd(u32(4));
    let date;
    if (i0[0x8769]) { const ex = ifd(u32(i0[0x8769].at)); if (ex[0x9003]) { const m = /(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2})/.exec(ascii(ex[0x9003])); if (m) date = { date: `${m[1]}-${m[2]}-${m[3]}`, time: `${m[4]}:${m[5]}` }; } }
    if (!i0[0x8825]) return { none: true, ...date };
    const g = ifd(u32(i0[0x8825].at));
    if (!g[2] || !g[4]) return { none: true, ...date };
    const dms = (e) => rat(e, 0) + rat(e, 1) / 60 + rat(e, 2) / 3600;
    const lat = dms(g[2]) * (g[1] && ascii(g[1]).startsWith('S') ? -1 : 1);
    const lon = dms(g[4]) * (g[3] && ascii(g[3]).startsWith('W') ? -1 : 1);
    const alt = g[6] ? rat(g[6], 0) * (g[5] && (g[5].count <= 4 ? dv.getUint8(g[5].at) : 0) === 1 ? -1 : 1) : undefined;
    return { lat, lon, alt, source: '사진', ...date };
  } catch (e) { return null; }
}

/** -> { lat, lon, alt?, points?, source, date?, time? }; throws with a readable message when there is no GPS */
export async function readGps(file) {
  const fromName = nameDate(file.name);
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  const order = ['jpg', 'jpeg', 'heic', 'heif', 'insp', 'dng', 'tif', 'tiff', 'png', 'webp'].includes(ext) ? [exif, insta360, quicktime] : [insta360, quicktime, exif];
  let sawFile = false, dateOnly = null;
  for (const fn of order) {
    const r = await fn(file);
    if (!r) continue;
    sawFile = true;
    if (r.none) { if (r.date) dateOnly = r; continue; }
    return { ...fromName, ...r, date: r.date || fromName.date, time: r.time || fromName.time };
  }
  const why = sawFile ? '이 파일에는 GPS 기록이 없습니다 (촬영할 때 휴대폰 위치 연결이 꺼져 있었을 수 있습니다)' : 'GPS를 읽을 수 없는 파일입니다';
  const err = new Error(why); err.date = (dateOnly && dateOnly.date) || fromName.date; err.time = (dateOnly && dateOnly.time) || fromName.time;
  throw err;
}

/** "37.5447, 127.0385" or "37.5447 127.0385" or "37°32'41"N 127°02'19"E" -> { lat, lon } | null */
export function parseLatLon(text) {
  const s = String(text || '').trim();
  const dms = [...s.matchAll(/(\d+(?:\.\d+)?)\s*°\s*(?:(\d+(?:\.\d+)?)\s*['′]\s*)?(?:(\d+(?:\.\d+)?)\s*["″]\s*)?([NSEW])/gi)];
  if (dms.length === 2) {
    const v = dms.map((m) => (+m[1] + (+m[2] || 0) / 60 + (+m[3] || 0) / 3600) * (/[SW]/i.test(m[4]) ? -1 : 1));
    const [a, b] = /[NS]/i.test(dms[0][4]) ? v : [v[1], v[0]];
    return { lat: a, lon: b };
  }
  const m = /(-?\d+(?:\.\d+)?)\s*[,\s]\s*(-?\d+(?:\.\d+)?)/.exec(s);
  if (!m) return null;
  const lat = +m[1], lon = +m[2];
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : null;
}

// ------------------------------------------------------------------ the sun
const RAD = Math.PI / 180;
/** date: a moment (Date); -> { az: deg from north clockwise, el: deg above the horizon (with refraction near it) } */
export function sunPos(date, lat, lon) {
  const n = date.getTime() / 86400000 + 2440587.5 - 2451545.0;     // days since J2000
  const L = (280.460 + 0.9856474 * n) % 360;
  const g = ((357.528 + 0.9856003 * n) % 360) * RAD;
  const lambda = (L + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * RAD;
  const eps = (23.439 - 0.0000004 * n) * RAD;
  const ra = Math.atan2(Math.cos(eps) * Math.sin(lambda), Math.cos(lambda));
  const dec = Math.asin(Math.sin(eps) * Math.sin(lambda));
  const gmst = (((18.697374558 + 24.06570982441908 * n) % 24) + 24) % 24;
  const H = (gmst * 15 + lon) * RAD - ra;
  const la = lat * RAD;
  let el = Math.asin(Math.sin(la) * Math.sin(dec) + Math.cos(la) * Math.cos(dec) * Math.cos(H)) / RAD;
  const az = Math.atan2(-Math.sin(H), Math.tan(dec) * Math.cos(la) - Math.sin(la) * Math.cos(H)) / RAD;
  if (el > -1) el += 1.02 / Math.tan((el + 10.3 / (el + 5.11)) * RAD) / 60;   // refraction (Saemundsson), arcminutes
  return { az: (az + 360) % 360, el };
}

/** Sunrise and sunset on that local day (first and last crossing of the horizon), as Dates, or null */
export function sunTimes(day0, lat, lon) {
  const at = (m) => new Date(day0.getTime() + m * 60000);
  const h = (m) => sunPos(at(m), lat, lon).el + 0.833;
  let rise = null, set = null, prev = h(0);
  for (let m = 2; m <= 1440; m += 2) {
    const cur = h(m);
    if (prev < 0 && cur >= 0 && !rise) rise = at(m - 2 + 2 * (-prev / (cur - prev)));
    if (prev >= 0 && cur < 0) set = at(m - 2 + 2 * (prev / (prev - cur)));
    prev = cur;
  }
  return { rise, set };
}

// ---------------------------------------------------------------------------------------------------------------
// Scene ↔ map. The scene's GPS location (geo.lat / lon) is at ground.anchor [x, z] (default the origin), north is the
// heading geo.north (north = (sin θ, 0, −cos θ), east = (cos θ, 0, sin θ)), ground.scale is metres per scene unit.
// Flat-earth offsets: fine over a film set (well under 0.1 % error within a few km).

/** A scene point in metres from the geo point: [east, north, up above the ground]. */
export function sceneToEnu(p, geo, ground) {
  const a = (ground && ground.anchor) || [0, 0], s = (ground && ground.scale) || 1, th = ((geo && geo.north) || 0) * Math.PI / 180;
  const dx = (p[0] - a[0]) * s, dz = (p[2] - a[1]) * s;
  return [dx * Math.cos(th) + dz * Math.sin(th), dx * Math.sin(th) - dz * Math.cos(th), (p[1] - ((ground && ground.y) || 0)) * s];
}

/** Latitude / longitude of a scene point, or null if the scene has no location. */
export function sceneToGps(p, geo, ground) {
  if (!geo || !Number.isFinite(geo.lat)) return null;
  const [east, north] = sceneToEnu(p, geo, ground);
  const lat = geo.lat + north / 111320;
  return { lat, lon: geo.lon + east / (111320 * Math.cos(lat * Math.PI / 180)) };
}

/** Compass bearing (deg from north, clockwise) of a scene direction. */
export function sceneBearing(d, geo) {
  const th = ((geo && geo.north) || 0) * Math.PI / 180;
  const n = d[0] * Math.sin(th) - d[2] * Math.cos(th), e = d[0] * Math.cos(th) + d[2] * Math.sin(th);
  return ((Math.atan2(e, n) * 180 / Math.PI) + 360) % 360;
}

/** Google Maps at a point: on phones this opens the Google Maps app when it is installed. */
export const googleMapsUrl = (lat, lon) => `https://www.google.com/maps/search/?api=1&query=${lat.toFixed(6)},${lon.toFixed(6)}`;
export const naverMapUrl = (lat, lon) => `https://map.naver.com/p/search/${lat.toFixed(6)},${lon.toFixed(6)}`;

// ---------------------------------------------------------------------------------------------------------------
// Levelling: a tilted capture is set upright by a turn about a point on it, put on the splats as ground.level
// [qx, qy, qz, qw, tx, ty, tz] (point → q·point + t). Designs keep the level their points were drawn under
// (doc.level); levelDesign moves them to the scene's current one.
const qmul = (a, b) => [a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1], a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]];
const qinv = (q) => [-q[0], -q[1], -q[2], q[3]];
/** the point p turned by the rotation q */
export function qrot(q, p) {
  const r = qmul(qmul(q, [p[0], p[1], p[2], 0]), qinv(q));
  return [r[0], r[1], r[2]];
}
export const LEVEL0 = [0, 0, 0, 1, 0, 0, 0];
/** the point p under the level L */
export const levelPoint = (L, p) => qrot(L, p).map((x, i) => x + L[4 + i]);
/** the smallest turn taking direction d (any length) to straight up (+Y) */
export function qToUp(d) {
  const l = Math.hypot(...d), u = d.map((x) => x / l);
  const q = [-u[2], 0, u[0], 1 + u[1]], n = Math.hypot(...q);         // axis u × Y, angle acos(u·Y), half-angle form
  return n < 1e-9 ? [1, 0, 0, 0] : q.map((x) => x / n);
}
/** degrees the rotation q tilts by */
export const qAngle = (q) => 2 * Math.acos(Math.min(1, Math.abs(q[3]))) * 180 / Math.PI;
/** the level L followed by a turn q about the point c */
export function levelThen(L, q, c) {
  const t = qrot(q, [L[4] - c[0], L[5] - c[1], L[6] - c[2]]).map((x, i) => x + c[i]);
  return [...qmul(q, L), ...t];
}
/** the map taking points under level A to points under level B */
export function levelMove(A, B) {
  const qi = qinv(A);
  return (p) => levelPoint(B, qrot(qi, [p[0] - A[4], p[1] - A[5], p[2] - A[6]]));
}
/** a design's points moved from the level they were drawn under to the scene's: { shots, people, notes } or null if already there */
export function levelDesign(doc, level) {
  const from = (doc && doc.level) || LEVEL0, to = level || LEVEL0;
  if (from.every((x, i) => Math.abs(x - to[i]) < 1e-9)) return null;
  const mv = levelMove(from, to), r = (p) => mv(p).map((x) => Math.round(x * 1e4) / 1e4);
  return {
    shots: (doc.shots || []).map((s) => ({ ...s, eye: r(s.eye), target: r(s.target) })),
    people: (doc.people || []).map((p) => ({ ...p, path: p.path.map(r) })),
    notes: (doc.notes || []).map((n) => ({ ...n, pts: n.pts.map(r) })),
  };
}
