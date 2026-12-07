// Field map (현장 지도): every camera of a scene on a satellite map, for the crew on location. Each camera is its label
// in its colour with a wedge for which way it looks and how wide (lens); tap it for height, lens, coordinates, its
// picture, and Google / Naver Maps or "copy coordinates". People (their blocking) and plan-view notes are drawn too.
// Positions come from the scene's GPS location + north (sun path) and the ground (scale, anchor): geo.js sceneToGps.
// Read only: anyone with the link can look.
import * as api from './api.js';
import { sceneToGps, sceneBearing, googleMapsUrl, naverMapUrl, levelDesign } from './geo.js';

// shortcut: Esri World Imagery needs no key, but its terms allow free use only for non-commercial work; for paid work
// switch to a licensed provider (an ArcGIS plan, VWorld, Kakao, Google) here
const LAYERS = {
  위성: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', { maxZoom: 21, maxNativeZoom: 19, attribution: 'Imagery © Esri, Maxar, Earthstar Geographics' }],
  지도: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 21, maxNativeZoom: 19, attribution: '© OpenStreetMap contributors' }],
};
const SENSOR_W = 24.89;
const COLORS = ['#ff5a5f', '#ffb020', '#3ecf8e', '#3fa7ff', '#a77bff', '#ff7ac6', '#2dd4cf', '#c6e04a'];
const $ = (id) => document.getElementById(id);
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const ink = (hex) => { const v = parseInt(hex.slice(1), 16); return ((v >> 16) * 299 + ((v >> 8) & 255) * 587 + (v & 255) * 114) / 1000 > 150 ? '#111' : '#fff'; };
const colorOf = (s) => s.color || COLORS[((parseInt(s.n, 10) || 1) - 1) % COLORS.length];
const hfov = (mm) => 2 * Math.atan(SENSOR_W / (2 * mm)) * 180 / Math.PI;
let toastT = 0;
function toast(t) { const el = $('toast'); el.textContent = t; el.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => { el.hidden = true; }, 2400); }
async function copy(text, done) { try { await navigator.clipboard.writeText(text); toast(done); } catch (e) { prompt('복사해서 쓰세요', text); } }
/** the point `m` metres from (lat, lon) toward bearing `b` (deg) */
function offset(lat, lon, b, m) {
  const r = b * Math.PI / 180;
  return [lat + Math.cos(r) * m / 111320, lon + Math.sin(r) * m / (111320 * Math.cos(lat * Math.PI / 180))];
}

const qs = new URLSearchParams(location.search), id = qs.get('id');
const dOwner = qs.get('d'), dKey = qs.get('k') || '';      // whose design (cameras, people, notes) and the share link's key
const map = L.map('map', { zoomControl: false, attributionControl: true }).setView([37.5665, 126.978], 17);
L.control.zoom({ position: 'bottomright' }).addTo(map);
const base = Object.fromEntries(Object.entries(LAYERS).map(([k, [u, o]]) => [k, L.tileLayer(u, o)]));
base.위성.addTo(map);
L.control.layers(base, null, { position: 'bottomright' }).addTo(map);
$('share').addEventListener('click', () => copy(location.href, '현장 지도 링크를 복사했습니다'));
$('ar').href = `ar.html${location.search}`;

let meDot = null;
$('me').addEventListener('click', () => map.locate({ watch: true, enableHighAccuracy: true, setView: !meDot, maxZoom: 19 }));
map.on('locationfound', (e) => {
  if (!meDot) meDot = L.circleMarker(e.latlng, { radius: 8, color: '#fff', weight: 3, fillColor: '#2a7df4', fillOpacity: 1 }).addTo(map).bindTooltip('내 위치');
  else meDot.setLatLng(e.latlng);
});
map.on('locationerror', (e) => toast(`내 위치를 찾지 못했습니다: ${e.message}`));

async function load() {
  let meta = null;
  try { meta = await api.get(id); } catch (e) { /* below */ }
  if (!meta) { $('name').textContent = '장면을 찾을 수 없습니다'; return; }
  document.title = `${meta.name} — 현장 지도`;
  $('name').textContent = meta.name;
  const geo = meta.geo, ground = meta.ground || null, sc = (ground && ground.scale) || 1;
  if (!geo || !Number.isFinite(geo.lat)) { $('list').innerHTML = '<p class="m-empty">이 장면의 위도·경도가 아직 없습니다 (북쪽과는 따로 한 번만 정하면 됩니다).<br>뷰어 → 해 동선 → 위치 · 북쪽 맞추기 → 1. 위치에서 원본 영상·사진의 GPS를 읽거나 위도, 경도를 넣어 주세요.</p>'; return; }
  let doc = null;
  if (dOwner) { try { doc = await api.getDesign(id, dOwner, dKey); } catch (e) { toast(e.status === 403 ? '이 설계를 볼 권한이 없습니다 (로그인하거나 공유 링크로 여세요)' : '설계를 불러오지 못했습니다'); } }
  const lv = doc && levelDesign(doc, ground?.level); if (lv) Object.assign(doc, lv);     // drawn before the scene was levelled
  Object.assign(meta, { shots: doc?.shots || [], people: doc?.people || [], notes: doc?.notes || [] });
  const gps = (p) => { const g = sceneToGps(p, geo, ground); return [g.lat, g.lon]; };
  const bounds = L.latLngBounds([[geo.lat, geo.lon]]);

  // notes: areas, arrows, rulers, text
  for (const n of meta.notes || []) {
    const ll = n.pts.map(gps); ll.forEach((x) => bounds.extend(x));
    if (n.kind === 'area') L.polygon(ll, { color: n.color, weight: 2, fillOpacity: 0.18 }).addTo(map).bindTooltip(n.text || '영역');
    else if (n.kind === 'arrow' || n.kind === 'ruler') {
      L.polyline(ll, { color: n.color, weight: 3, dashArray: n.kind === 'ruler' ? '2 6' : null }).addTo(map);
      if (n.kind === 'arrow') L.marker(ll[1], { icon: L.divIcon({ className: '', html: `<div class="m-arrow" style="--c:${n.color};transform:rotate(${Math.atan2(-(ll[1][0] - ll[0][0]), (ll[1][1] - ll[0][1]) * Math.cos(ll[0][0] * Math.PI / 180))}rad)"></div>`, iconSize: [0, 0] }), interactive: false }).addTo(map);
    } else L.marker(ll[0], { icon: L.divIcon({ className: '', html: `<div class="m-text" style="--c:${n.color}">${esc(n.text)}</div>`, iconSize: [0, 0] }) }).addTo(map);
  }
  // people: blocking path and where they stand
  for (const p of meta.people || []) {
    const ll = p.path.map(gps); ll.forEach((x) => bounds.extend(x));
    if (ll.length > 1) L.polyline(ll, { color: p.color, weight: 3, dashArray: '8 6' }).addTo(map);
    ll.forEach((x, i) => L.marker(x, { icon: L.divIcon({ className: '', html: i === p.at ? `<div class="m-person" style="--c:${p.color};--ink:${ink(p.color)}">${esc(p.name)}</div>` : `<div class="m-pt" style="--c:${p.color}">${i + 1}</div>`, iconSize: [0, 0] }) }).addTo(map).bindTooltip(`${esc(p.name)} · 위치 ${i + 1}`));
  }
  // cameras
  const items = [];
  for (const s of meta.shots || []) {
    const c = colorOf(s), g = sceneToGps(s.eye, geo, ground), b = Math.round(sceneBearing([s.target[0] - s.eye[0], s.target[1] - s.eye[1], s.target[2] - s.eye[2]], geo)) % 360;
    const hf = hfov(s.lens), R = 14, wedge = [[g.lat, g.lon]];
    for (let a = -hf / 2; a <= hf / 2 + 0.01; a += hf / 12) wedge.push(offset(g.lat, g.lon, b + a, R));
    L.polygon(wedge, { color: c, weight: 1.5, fillColor: c, fillOpacity: 0.3, interactive: false }).addTo(map);
    const h = ground ? `${((s.eye[1] - ground.y) * sc).toFixed(2)} m` : '—';
    const coords = `${g.lat.toFixed(6)}, ${g.lon.toFixed(6)}`;
    const html = `<div class="m-pop"><img src="${esc(api.designShotUrl(id, dOwner, s))}" alt=""><b style="--c:${c};--ink:${ink(c)}">${esc(s.n)}</b>
      <p>${s.lens}mm · 높이 ${h} · 방향 ${b.toFixed(0)}°<br><span>${coords}</span></p>
      <div><a href="${googleMapsUrl(g.lat, g.lon)}" target="_blank" rel="noopener">Google 지도</a><a href="${naverMapUrl(g.lat, g.lon)}" target="_blank" rel="noopener">네이버 지도</a><button data-copy="${coords}">좌표 복사</button></div></div>`;
    const mk = L.marker([g.lat, g.lon], { icon: L.divIcon({ className: '', html: `<div class="m-cam" style="--c:${c};--ink:${ink(c)}">${esc(s.n)}</div>`, iconSize: [0, 0] }) }).addTo(map).bindPopup(html, { maxWidth: 260 });
    bounds.extend([g.lat, g.lon]); bounds.extend(wedge[Math.floor(wedge.length / 2)]);
    items.push({ s, c, h, mk, g, b });
  }
  map.on('popupopen', (e) => e.popup.getElement().querySelector('[data-copy]')?.addEventListener('click', (ev) => copy(ev.target.dataset.copy, '좌표를 복사했습니다')));
  $('list').innerHTML = items.length
    ? `<b class="m-head">카메라 ${items.length}대</b>` + items.map((it, i) => `<button data-i="${i}" style="--c:${it.c};--ink:${ink(it.c)}"><b>${esc(it.s.n)}</b><span>${it.s.lens}mm · ${it.h} · ${it.b.toFixed(0)}°</span></button>`).join('')
      + `<button class="m-all">모든 좌표 복사</button>`
    : '<p class="m-empty">저장된 카메라가 없습니다.</p>';
  $('list').addEventListener('click', (e) => {
    if (e.target.closest('.m-all')) { copy(items.map((it) => `컷 ${it.s.n}: ${it.g.lat.toFixed(6)}, ${it.g.lon.toFixed(6)} (높이 ${it.h}, ${it.s.lens}mm, 방향 ${it.b.toFixed(0)}°)`).join('\n'), '모든 카메라 좌표를 복사했습니다'); return; }
    const b = e.target.closest('[data-i]'); if (!b) return;
    const it = items[+b.dataset.i];
    map.setView(it.mk.getLatLng(), Math.max(map.getZoom(), 19)); it.mk.openPopup();
  });
  map.fitBounds(bounds.pad(0.25), { maxZoom: 20 });
}
load();
