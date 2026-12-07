// Field AR (현장 AR), "stand and look around": the phone's back camera fills the screen and the design (cameras with
// their frames, people and their blocking, notes) is drawn over it at its real place. The phone's own sensors give only
// which way it points (gyro + compass), not where it is, so the crew picks where they stand: a camera's spot, a person's
// mark, a text note, or rough GPS. Turning the phone follows; walking does not (pick the new spot). Dragging sideways
// corrects the compass. Works in Safari on iPhone and Chrome on Android, no app.
// Everything is in metres around the scene's GPS point: x east, y north, z up (geo.js sceneToEnu).
import * as api from './api.js';
import { sceneToEnu, levelDesign } from './geo.js';

// shortcut: Korea's magnetic declination (about 9° west); other countries are off by their own, dragging corrects it
const DECL = -9;
// shortcut: assumed field of view of the phone's main camera across the long side (26 mm-equivalent lens, 4:3 sensor);
// phones that crop or use another lens draw slightly too big or small: add a calibration step if it shows
const HFOV_LONG = 67 * Math.PI / 180;
const PHONE_H = 1.5;                 // the phone is held at about eye height (m)
const SENSOR_W = 24.89;              // Super 35, as the viewer's camera mode
const COLORS = ['#ff5a5f', '#ffb020', '#3ecf8e', '#3fa7ff', '#a77bff', '#ff7ac6', '#2dd4cf', '#c6e04a'];
const RAD = Math.PI / 180;
const $ = (id) => document.getElementById(id);
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const ink = (hex) => { const v = parseInt(hex.slice(1), 16); return ((v >> 16) * 299 + ((v >> 8) & 255) * 587 + (v & 255) * 114) / 1000 > 150 ? '#111' : '#fff'; };
const colorOf = (s) => s.color || COLORS[((parseInt(s.n, 10) || 1) - 1) % COLORS.length];
const wrap = (d) => ((d % 360) + 540) % 360 - 180;           // degrees into -180..180
let toastT = 0;
function toast(t, ms = 3000) { const el = $('toast'); el.textContent = t; el.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => { el.hidden = true; }, ms); }

// ------------------------------------------------------------------ small 3-vector / 3×3 helpers
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => mul(a, 1 / (Math.hypot(...a) || 1));
const mm = (A, B) => A.map((r) => [0, 1, 2].map((j) => r[0] * B[0][j] + r[1] * B[1][j] + r[2] * B[2][j]));
const rz = (t) => [[Math.cos(t), -Math.sin(t), 0], [Math.sin(t), Math.cos(t), 0], [0, 0, 1]];
const rx = (t) => [[1, 0, 0], [0, Math.cos(t), -Math.sin(t)], [0, Math.sin(t), Math.cos(t)]];
const ry = (t) => [[Math.cos(t), 0, Math.sin(t)], [0, 1, 0], [-Math.sin(t), 0, Math.cos(t)]];
/** compass heading (deg) the back camera looks toward, for a device→earth rotation */
const headingOf = (R) => Math.atan2(-R[0][2], -R[1][2]) / RAD;

// ------------------------------------------------------------------ state
const qs = new URLSearchParams(location.search), id = qs.get('id');
const dOwner = qs.get('d'), dKey = qs.get('k') || '';
let design = { shots: [], people: [], notes: [] }, geo = null, ground = null;
let spots = [];                      // where one can stand: { key, label, enu }
let R0 = null;                       // device → earth (magnetic north for Android, arbitrary heading on iPhone)
let absolute = false, cal = null;    // iPhone: compass heading minus the gyro's heading, smoothed
let userOff = 0;                     // the crew's own correction (deg), from dragging
let gps = null;
const enu = (p) => sceneToEnu(p, geo, ground);

// ------------------------------------------------------------------ load the scene and design
async function load() {
  let meta = null;
  try { meta = await api.get(id); } catch (e) { /* below */ }
  if (!meta) { $('name').textContent = '장면을 찾을 수 없습니다'; return; }
  document.title = `${meta.name} — 현장 AR`;
  $('name').textContent = meta.name;
  geo = meta.geo; ground = meta.ground || null;
  if (!geo || !Number.isFinite(geo.lat)) { $('sub').textContent = '장면의 위도·경도가 아직 없습니다 (뷰어 → 해 동선 → 1. 위치에서 한 번만 정하면 됩니다)'; return; }
  if (!geo.north_set) toast('북쪽이 아직 맞춰지지 않은 장면입니다. 방향이 크게 틀릴 수 있습니다');
  if (dOwner) { try { design = Object.assign(design, await api.getDesign(id, dOwner, dKey)); } catch (e) { toast(e.status === 403 ? '이 설계를 볼 권한이 없습니다' : '설계를 불러오지 못했습니다'); } }
  const lv = levelDesign(design, ground?.level); if (lv) Object.assign(design, lv);   // drawn before the scene was levelled
  const atGround = (p) => { const q = enu(p); return [q[0], q[1], PHONE_H]; };
  spots = [
    ...design.shots.map((s) => ({ key: `s:${s.id}`, label: `카메라 ${s.n} 자리`, enu: atGround(s.eye) })),
    ...design.people.filter((p) => p.path.length).map((p) => ({ key: `p:${p.id}`, label: `인물 ${p.name} 자리`, enu: atGround(p.path[p.at] || p.path[0]) })),
    ...design.notes.filter((n) => n.kind === 'text').map((n) => ({ key: `n:${n.id}`, label: `메모 "${n.text}"`, enu: atGround(n.pts[0]) })),
    { key: 'gps', label: '내 위치 (GPS, 수 m 오차)' },
  ];
  $('at').innerHTML = spots.map((s) => `<option value="${esc(s.key)}">${esc(s.label)}</option>`).join('');
  $('at').addEventListener('change', onSpot);
  $('go').disabled = false;
}

function onSpot() {
  if ($('at').value === 'gps' && !gps) {
    navigator.geolocation.watchPosition((p) => { gps = p.coords; }, (e) => toast(`내 위치를 찾지 못했습니다: ${e.message}`), { enableHighAccuracy: true });
    gps = gps || {};
  }
}
function eye() {
  const k = $('at').value;
  if (k !== 'gps') return (spots.find((s) => s.key === k) || spots[0]).enu;
  if (!gps || !Number.isFinite(gps.latitude)) return null;
  return [(gps.longitude - geo.lon) * 111320 * Math.cos(gps.latitude * RAD), (gps.latitude - geo.lat) * 111320, PHONE_H];
}

// ------------------------------------------------------------------ sensors
function onOrient(e) {
  if (e.alpha == null) return;
  R0 = mm(mm(rz(e.alpha * RAD), rx(e.beta * RAD)), ry(e.gamma * RAD));
  if (absolute || !Number.isFinite(e.webkitCompassHeading)) return;
  if (Math.abs(R0[2][2]) > 0.8) return;              // pointing at the sky or the ground: compass heading is unreliable
  const d = wrap(e.webkitCompassHeading - headingOf(R0));
  cal = cal == null ? d : cal + wrap(d - cal) * 0.05;
}

async function start() {
  try {
    if (typeof DeviceOrientationEvent !== 'undefined' && DeviceOrientationEvent.requestPermission) {
      if (await DeviceOrientationEvent.requestPermission() !== 'granted') { toast('동작 센서 사용을 허용해야 방향을 알 수 있습니다'); return; }
    }
    if ('ondeviceorientationabsolute' in window) { absolute = true; addEventListener('deviceorientationabsolute', onOrient); }
    else addEventListener('deviceorientation', onOrient);
    const v = $('cam');
    v.srcObject = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false });
    await v.play();
  } catch (e) { toast(`카메라를 열 수 없습니다: ${e.message}`); }
  $('start').hidden = true;
  $('reset').hidden = false;
  onSpot();
  setTimeout(() => { if (!R0) toast('동작 센서가 없는 기기입니다 (휴대폰에서 여세요)'); }, 2500);
  requestAnimationFrame(frame);
}
$('go').addEventListener('click', start);
$('reset').addEventListener('click', () => { userOff = 0; });

// fullscreen: Android / iPad hide the browser bars; iPhone Safari allows it only for a video, so it says how to open as a home-screen app
const standalone = navigator.standalone || matchMedia('(display-mode: fullscreen), (display-mode: standalone)').matches;
$('full').hidden = standalone;
$('full').addEventListener('click', () => {
  const d = document, el = d.documentElement;
  if (d.fullscreenElement || d.webkitFullscreenElement) { (d.exitFullscreen || d.webkitExitFullscreen).call(d); return; }
  const req = el.requestFullscreen || el.webkitRequestFullscreen;
  if (req) { Promise.resolve(req.call(el, { navigationUI: 'hide' })).catch(() => toast('전체화면을 열 수 없습니다')); return; }
  toast('아이폰 사파리는 웹페이지 전체화면을 지원하지 않습니다. 공유 버튼 → 홈 화면에 추가 → 그 아이콘으로 열면 주소창 없이 꽉 찬 화면이 됩니다', 9000);
});
const fsLabel = () => { $('full').textContent = document.fullscreenElement || document.webkitFullscreenElement ? '전체화면 끝' : '전체화면'; };
document.addEventListener('fullscreenchange', fsLabel); document.addEventListener('webkitfullscreenchange', fsLabel);

// drag sideways: turn the drawing to match the real place
let dragX = null;
addEventListener('pointerdown', (e) => { if (!e.target.closest('select, button')) dragX = e.clientX; });
addEventListener('pointermove', (e) => { if (dragX == null) return; userOff -= (e.clientX - dragX) / focal() / RAD; dragX = e.clientX; });
addEventListener('pointerup', () => { dragX = null; });
addEventListener('pointercancel', () => { dragX = null; });

// ------------------------------------------------------------------ projection
const cv = $('ov'), ctx = cv.getContext('2d');
let W = 0, H = 0, view = null;
function focal() {
  const v = $('cam'), vw = v.videoWidth, vh = v.videoHeight;
  if (!vw || !vh) return Math.max(W, H) / (2 * Math.tan(HFOV_LONG / 2));
  return Math.max(vw, vh) / (2 * Math.tan(HFOV_LONG / 2)) * Math.max(W / vw, H / vh);   // the video covers the screen
}
/** world point → [x, y, depth] on screen axes before dividing by depth */
function toCam(P) {
  const { R, E, sa } = view, d = sub(P, E);
  const vx = R[0][0] * d[0] + R[1][0] * d[1] + R[2][0] * d[2];
  const vy = R[0][1] * d[0] + R[1][1] * d[1] + R[2][1] * d[2];
  const vz = R[0][2] * d[0] + R[1][2] * d[1] + R[2][2] * d[2];
  return [vx * Math.cos(sa) - vy * Math.sin(sa), vx * Math.sin(sa) + vy * Math.cos(sa), -vz];
}
const NEAR = 0.3;
const scr = (c) => [W / 2 + view.f * c[0] / c[2], H / 2 - view.f * c[1] / c[2]];
const proj = (P) => { const c = toCam(P); return c[2] > NEAR ? scr(c) : null; };
/** a world polyline, cut where it passes behind the phone */
function line(pts, color, width = 3, dash = null) {
  ctx.strokeStyle = color; ctx.lineWidth = width; ctx.setLineDash(dash || []);
  ctx.beginPath();
  for (let i = 1; i < pts.length; i++) {
    let a = toCam(pts[i - 1]), b = toCam(pts[i]);
    if (a[2] < NEAR && b[2] < NEAR) continue;
    if (a[2] < NEAR) a = add(a, mul(sub(b, a), (NEAR - a[2]) / (b[2] - a[2])));
    if (b[2] < NEAR) b = add(b, mul(sub(a, b), (NEAR - b[2]) / (a[2] - b[2])));
    const p = scr(a), q = scr(b);
    ctx.moveTo(p[0], p[1]); ctx.lineTo(q[0], q[1]);
  }
  ctx.stroke(); ctx.setLineDash([]);
}
function label(P, text, bg, fg = ink(bg), size = 14) {
  const p = proj(P); if (!p) return;
  ctx.font = `750 ${size}px Pretendard, -apple-system, sans-serif`;
  const w = ctx.measureText(text).width + 12, h = size + 10;
  ctx.fillStyle = bg; ctx.beginPath(); ctx.roundRect(p[0] - w / 2, p[1] - h, w, h, 5); ctx.fill();
  ctx.fillStyle = fg; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(text, p[0], p[1] - h / 2);
}
const dist = (P) => Math.hypot(P[0] - view.E[0], P[1] - view.E[1]);
const up = (P, h) => [P[0], P[1], P[2] + h];

// ------------------------------------------------------------------ drawing
function frame() {
  requestAnimationFrame(frame);
  const dpr = devicePixelRatio || 1;
  if (cv.width !== Math.round(innerWidth * dpr) || cv.height !== Math.round(innerHeight * dpr)) { cv.width = Math.round(innerWidth * dpr); cv.height = Math.round(innerHeight * dpr); }
  W = innerWidth; H = innerHeight;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
  const E = eye();
  if (!R0 || !E) { $('hint').textContent = !E ? '내 위치(GPS)를 찾는 중…' : '방향 센서를 기다리는 중…'; return; }
  const corr = (absolute ? DECL : (cal || 0) + DECL) + userOff;     // degrees added to the heading
  view = { R: mm(rz(-corr * RAD), R0), E, f: focal(), sa: ((screen.orientation && screen.orientation.angle) || window.orientation || 0) * RAD };
  $('hint').textContent = `방향 ${Math.round((headingOf(view.R) + 360) % 360)}° · 보정 ${userOff >= 0 ? '+' : ''}${userOff.toFixed(0)}° — 좌우로 밀어 맞추세요`;
  if ($('at').value === 'gps' && gps && gps.accuracy) $('sub').textContent = `내 위치 오차 약 ${Math.round(gps.accuracy)} m`;

  // compass letters on the horizon
  for (const [t, b] of [['N', 0], ['E', 90], ['S', 180], ['W', 270]]) label([E[0] + Math.sin(b * RAD) * 1000, E[1] + Math.cos(b * RAD) * 1000, E[2]], t, 'rgba(0,0,0,.55)', '#fff', 13);

  for (const n of design.notes) {
    const P = n.pts.map(enu);
    if (n.kind === 'area') {
      const sp = P.map(proj);
      if (sp.every(Boolean)) { ctx.fillStyle = n.color + '33'; ctx.beginPath(); sp.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1]))); ctx.closePath(); ctx.fill(); }
      line([...P, P[0]], n.color, 2.5);
      if (n.text) label(P.reduce((a, b) => add(a, mul(b, 1 / P.length)), [0, 0, 0]), n.text, n.color);
    } else if (n.kind === 'arrow' || n.kind === 'ruler') {
      line(P, n.color, 4, n.kind === 'ruler' ? [3, 7] : null);
      if (n.kind === 'arrow') {
        const d = norm(sub(P[1], P[0])), s = cross(d, [0, 0, 1]), L = Math.min(1, Math.hypot(...sub(P[1], P[0])) * 0.3);
        line([add(add(P[1], mul(d, -L)), mul(s, L * 0.5)), P[1], add(add(P[1], mul(d, -L)), mul(s, -L * 0.5))], n.color, 4);
      } else label(mul(add(P[0], P[1]), 0.5), `${Math.hypot(...sub(P[1], P[0])).toFixed(2)} m`, n.color);
    } else {
      line([P[0], up(P[0], 1.2)], n.color, 2);
      label(up(P[0], 1.2), n.text, n.color);
    }
  }

  for (const p of design.people) {
    const P = p.path.map(enu);
    if (P.length > 1) line(P, p.color, 3, [10, 8]);
    P.forEach((q, i) => { if (i !== p.at) label(q, String(i + 1), p.color, ink(p.color), 12); });
    const at = P[p.at] || P[0]; if (!at) continue;
    const c = toCam(up(at, p.h / 2));
    if (c[2] > NEAR) {
      const k = view.f / c[2];
      line([at, up(at, p.h - 0.25)], p.color + 'cc', Math.max(2, 0.42 * k));
      const hd = proj(up(at, p.h - 0.12)); if (hd) { ctx.fillStyle = p.color + 'cc'; ctx.beginPath(); ctx.arc(hd[0], hd[1], Math.max(2, 0.12 * k), 0, 7); ctx.fill(); }
    }
    label(up(at, p.h + 0.15), `${p.name} · ${dist(at).toFixed(0)}m`, p.color);
  }

  const k = $('at').value;
  for (const s of design.shots) {
    const c = colorOf(s), A = enu(s.eye), T = enu(s.target);
    const fw = norm(sub(T, A)), rt = norm(cross(fw, [0, 0, 1])), uv = cross(rt, fw);
    const th = SENSOR_W / (2 * s.lens), tv = th / (parseFloat(s.aspect) || 1.78);
    const mine = k === `s:${s.id}`;
    const D = mine ? 30 : 2.5;                       // standing there: its frame far out; elsewhere: a small pyramid
    const cn = [[1, 1], [-1, 1], [-1, -1], [1, -1]].map(([a, b]) => add(A, add(mul(fw, D), add(mul(rt, a * th * D), mul(uv, b * tv * D)))));
    line([...cn, cn[0]], c, mine ? 3 : 2);
    if (mine) { label(add(A, mul(fw, D)), `컷 ${s.n} · ${s.lens}mm`, c); continue; }
    cn.forEach((q) => line([A, q], c, 1.5));
    line([[A[0], A[1], 0], A], c + 'aa', 2);
    label(A, `${s.n} · ${dist(A).toFixed(0)}m`, c);
  }
}

if (!id) $('name').textContent = '장면 id가 없습니다';
else load();
