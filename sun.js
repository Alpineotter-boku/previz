// Sun path overlay (like Sun Seeker): the sun's track across the sky on a chosen day, hour marks, where the sun is
// at the chosen time, the horizon with N/E/S/W, and the solstice tracks for reference.
// A scene needs two things once: where it is (GPS from an original video/photo, or typed) and which way is north
// in the scene (face north and press the button, then fine-tune). Both are saved with the scene (meta.geo).
// The scene's own light is baked in the capture: this shows where the sun will be, it does not relight the scene.
import { readGps, parseLatLon, sunPos, sunTimes } from './geo.js';

const RAD = Math.PI / 180;
const pad = (n) => String(n).padStart(2, '0');
const hm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const norm180 = (a) => ((((a + 180) % 360) + 360) % 360) - 180;

const CALIB_ICON = '<svg viewBox="0 0 20 20"><path d="M2 14h16M4 14v-2M7 14v-3M10 14v-2M13 14v-3M16 14v-2"/><path d="M5 6.5h10"/><circle cx="10" cy="6.5" r="1.6"/></svg>';
const ICON = '<svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="3.4"/><path d="M10 1.8v2.4M10 15.8v2.4M1.8 10h2.4M15.8 10h2.4M4.2 4.2l1.7 1.7M14.1 14.1l1.7 1.7M4.2 15.8l1.7-1.7M14.1 5.9l1.7-1.7"/></svg>';

export function createSun({ root, ui, bar, getViewer, getCam, getGround, meta, id, api, canWrite, toast }) {
  // ---------------------------------------------------------------- state
  const local = JSON.parse(localStorage.getItem(`previz:geo:${id}`) || 'null');
  let geo = meta.geo || local || null;                    // { lat, lon, north, north_set, date, time, source }
  const now = new Date();
  let day = geo && geo.date ? geo.date : ymd(now);
  let minutes = geo && geo.time && geo.date === day ? toMin(geo.time) : now.getHours() * 60 + now.getMinutes();
  let on = false, dirty = true, lastKey = '';
  function toMin(t) { const [h, m] = t.split(':').map(Number); return h * 60 + m; }

  // ---------------------------------------------------------------- DOM
  const canvas = document.createElement('canvas');
  canvas.className = 'sun-canvas'; canvas.hidden = true;
  root.insertBefore(canvas, ui);
  const panel = document.createElement('div');
  panel.className = 'sun-panel'; panel.hidden = true;
  panel.innerHTML = `
    <div class="sun-head"><b>해 동선</b><span id="sunWhere"></span><button class="sun-x" title="닫기" aria-label="닫기">✕</button></div>
    <div class="sun-body">
      <div class="sun-row"><input type="date" id="sunDate"><b id="sunClock" class="sun-clock"></b>
        <button id="sunNow" class="sun-chip">지금</button><button id="sunShot" class="sun-chip" hidden>촬영 시각</button></div>
      <input type="range" id="sunTime" min="0" max="1439" step="5" aria-label="시각">
      <div id="sunInfo" class="sun-info"></div>
    </div>`;
  root.appendChild(panel);
  // 장면 보정: what sets the scene (PLY) itself to the real place. Location and north live here; shots.js adds level,
  // floor, scale and the GPS anchor into the two slots
  const calib = document.createElement('div');
  calib.className = 'sun-panel calib-panel'; calib.hidden = true;
  calib.innerHTML = `
    <div class="sun-head"><b>장면 보정</b><span>장면을 실제 장소에 맞춥니다</span><button class="sun-x" title="닫기" aria-label="닫기">✕</button></div>
    <div id="calibGround"></div>
    <details name="calib" class="sun-setup">
      <summary>위치 (위도 · 경도)<span id="locSum"></span></summary>
      <label class="sun-btn">원본 영상·사진에서 GPS 읽기<input type="file" id="sunFile" hidden
        accept=".insv,.insp,.mp4,.mov,.m4v,.jpg,.jpeg,.heic,.heif,.dng,video/*,image/*"></label>
      <p class="sun-note">파일은 올라가지 않습니다. 이 브라우저에서 GPS 값만 읽고, 위도·경도만 저장합니다.</p>
      <div class="sun-row"><input id="sunLatLon" placeholder="또는 위도, 경도 (예: 37.5447, 127.0385)"><button id="sunLL" class="sun-chip">적용</button></div>
    </details>
    <details name="calib" class="sun-setup" id="northSec">
      <summary>북쪽<span id="northSum"></span></summary>
      <p class="sun-note">바닥의 <b class="north-red">빨간 화살표</b>가 지금 북쪽입니다. 화살표를 끌어 돌리거나, 북쪽을 바라본 뒤 아래 버튼을 누르세요 (지도에서 남북 방향인 길이나 건물 면을 기준으로). 막대로 미세 조정.</p>
      <button id="sunNorthHere" class="sun-btn">지금 보는 방향을 북쪽으로</button>
      <div class="sun-row"><button id="northSun" class="sun-chip" title="해의 길을 보면서 북쪽을 맞춥니다">해 동선 같이 보기</button></div>
      <div class="sun-row"><input type="range" id="sunNorth" min="-180" max="180" step="0.5" aria-label="북쪽 방향"><span id="sunNorthVal" class="sun-val"></span></div>
    </details>
    <div id="calibAnchor"></div>`;
  root.appendChild(calib);
  const q = (s) => panel.querySelector(s) || calib.querySelector(s);
  // keys typed in the panels are not camera moves
  for (const el of [panel, calib]) for (const t of ['keydown', 'keyup']) el.addEventListener(t, (e) => e.stopPropagation());
  const calibBtn = document.createElement('button');
  calibBtn.className = 'sse-controlButton pv-btn'; calibBtn.id = 'calibBtn'; calibBtn.title = '장면 보정 (수평 · 바닥 · 거리 · 위치 · 북쪽)'; calibBtn.innerHTML = CALIB_ICON;
  bar.appendChild(calibBtn);
  calibBtn.addEventListener('click', () => setCalib(calib.hidden));
  calib.querySelector('.sun-x').addEventListener('click', () => setCalib(false));
  // both top-right panels at once, 장면 보정 under the sun panel (north is set to read the sun); one at a time on phones
  const narrow = () => matchMedia('(max-width: 900px), (max-height: 500px)').matches;
  function layout() {
    const both = on && !calib.hidden, top = panel.offsetTop + panel.offsetHeight + 8;
    calib.style.top = both ? top + 'px' : ''; calib.style.maxHeight = both ? 'calc(100% - ' + (top + 80) + 'px)' : '';
    q('#northSun').textContent = on ? '해 동선 끄기' : '해 동선 같이 보기';
  }
  function setCalib(v) {
    if (v && on && narrow()) toggle(false);
    calib.hidden = !v; calibBtn.classList.toggle('pv-on', v);
    if (v) refresh();
    showCanvas(); layout();
  }
  // the red north arrow on the floor: while the 북쪽 menu is open
  const northSec = calib.querySelector('#northSec');
  const northOn = () => !calib.hidden && northSec.open;
  northSec.addEventListener('toggle', showCanvas);
  function showCanvas() { canvas.hidden = !(on || northOn()); dirty = true; request(); }

  const btn = document.createElement('button');
  btn.className = 'sse-controlButton pv-btn'; btn.id = 'sunBtn'; btn.title = '해 동선'; btn.innerHTML = ICON;
  bar.appendChild(btn);
  btn.addEventListener('click', () => toggle());
  q('.sun-x').addEventListener('click', () => toggle(false));

  // ---------------------------------------------------------------- saving
  let saveT = 0, warned = false;
  function save() {
    localStorage.setItem(`previz:geo:${id}`, JSON.stringify(geo));
    clearTimeout(saveT);
    saveT = setTimeout(async () => {
      if (!canWrite()) { if (!warned) { warned = true; toast('로그인한 회원만 위치를 저장할 수 있습니다 (이 화면에서만 바뀝니다)'); } return; }
      try { const m = await api.update(id, { geo }); if (m.geo) meta.geo = m.geo; } catch (e) { toast(`위치를 저장하지 못했습니다: ${e.message}`); }
    }, 700);
  }
  // set on this device but never reached the server (older versions dropped north without a location): send it now
  if (!meta.geo && local && canWrite()) save();
  function setGeo(changes) { geo = { north: 0, north_set: false, ...(geo || {}), ...changes }; save(); refresh(); }

  // ---------------------------------------------------------------- panel events
  q('#sunDate').addEventListener('change', (e) => { if (e.target.value) { day = e.target.value; refresh(); } });
  q('#sunTime').addEventListener('input', (e) => { minutes = +e.target.value; refresh(); });
  q('#sunNow').addEventListener('click', () => { const d = new Date(); day = ymd(d); minutes = d.getHours() * 60 + d.getMinutes(); refresh(); });
  q('#sunShot').addEventListener('click', () => { if (geo && geo.date) { day = geo.date; minutes = geo.time ? toMin(geo.time) : 720; refresh(); } });
  q('#sunFile').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) fromFile(f); });
  async function fromFile(f) {
    toast('GPS를 읽는 중…');
    try {
      const r = await readGps(f);
      setGeo({ lat: +r.lat.toFixed(7), lon: +r.lon.toFixed(7), source: `${r.source}${r.points ? ` · ${r.points}개 기록 평균` : ''}`, ...(r.date ? { date: r.date } : {}), ...(r.time ? { time: r.time } : {}) });
      if (r.date) { day = r.date; minutes = r.time ? toMin(r.time) : minutes; }
      refresh();
      toast(`위치: ${r.lat.toFixed(5)}, ${r.lon.toFixed(5)}${r.date ? ` · 촬영 ${r.date} ${r.time || ''}` : ''}`);
    } catch (err) { toast(err.message); }
  }
  q('#sunLL').addEventListener('click', () => {
    const p = parseLatLon(q('#sunLatLon').value);
    if (!p) { toast('위도, 경도를 읽을 수 없습니다 (예: 37.5447, 127.0385)'); return; }
    setGeo({ lat: +p.lat.toFixed(7), lon: +p.lon.toFixed(7), source: '직접 입력' });
  });
  q('#sunLatLon').addEventListener('keydown', (e) => { if (e.key === 'Enter') q('#sunLL').click(); });
  q('#sunNorthHere').addEventListener('click', () => {
    const cam = getCam(); if (!cam) return;
    const f = cam.forward;
    if (Math.hypot(f.x, f.z) < 0.2) { toast('수평에 가깝게 바라본 뒤 눌러 주세요'); return; }
    setGeo({ north: +(Math.atan2(f.x, -f.z) / RAD).toFixed(1), north_set: true });
  });
  q('#northSun').addEventListener('click', () => toggle());
  q('#sunInfo').addEventListener('click', (e) => { if (e.target.closest('[data-calib]')) setCalib(true); });
  q('#sunNorth').addEventListener('input', (e) => setGeo({ north: +e.target.value, north_set: true }));

  // ---------------------------------------------------------------- panel text
  function dayStart() { const [y, m, d] = day.split('-').map(Number); return new Date(y, m - 1, d); }
  function moment() { return new Date(dayStart().getTime() + minutes * 60000); }
  function refresh() {
    const has = !!(geo && Number.isFinite(geo.lat));
    q('#sunDate').value = day;
    q('#sunTime').value = minutes;
    q('#sunClock').textContent = `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
    q('#sunShot').hidden = !(geo && geo.date);
    q('#sunWhere').textContent = has ? `${geo.lat.toFixed(4)}, ${geo.lon.toFixed(4)}` : '';
    q('#sunNorth').value = geo ? norm180(geo.north || 0) : 0;
    q('#sunNorthVal').textContent = geo && geo.north_set ? `${norm180(geo.north).toFixed(1)}°` : '맞추지 않음';
    q('#northSum').textContent = q('#sunNorthVal').textContent;
    q('#locSum').textContent = has ? `${geo.lat.toFixed(4)}, ${geo.lon.toFixed(4)}` : '없음';
    if (!has) {
      q('#sunInfo').innerHTML = '<span class="sun-warn">위치를 먼저 정해 주세요</span> <button class="sun-chip" data-calib>장면 보정 열기</button>';
    } else {
      const p = sunPos(moment(), geo.lat, geo.lon), t = sunTimes(dayStart(), geo.lat, geo.lon);
      const sun = p.el > -0.833 ? `방위 ${p.az.toFixed(0)}° · 고도 ${p.el.toFixed(1)}°` : '해가 진 시각';
      q('#sunInfo').innerHTML = `일출 ${t.rise ? hm(t.rise) : '—'} · 일몰 ${t.set ? hm(t.set) : '—'} · <b>${sun}</b>`
        + (geo.north_set ? '' : '<br><span class="sun-warn">북쪽을 아직 맞추지 않아 방향이 틀릴 수 있습니다</span>');
    }
    dirty = true; request(); layout();
  }

  // ---------------------------------------------------------------- drawing
  const request = () => { const v = getViewer(); if (v) v.app.renderNextFrame = true; };
  function dirOf(az, el) {
    const th = ((geo && geo.north) || 0) * RAD, a = az * RAD, e = el * RAD;
    const nx = Math.sin(th), nz = -Math.cos(th), ex = Math.cos(th), ez = Math.sin(th);
    const h = Math.cos(e);
    return [h * (Math.sin(a) * ex + Math.cos(a) * nx), Math.sin(e), h * (Math.sin(a) * ez + Math.cos(a) * nz)];
  }
  function draw() {
    const cam = getCam(), v = getViewer();
    if (!(on || northOn()) || !cam || !v) return;
    const r = canvas.getBoundingClientRect(), W = r.width, H = r.height, dpr = Math.min(2, window.devicePixelRatio || 1);
    const m = cam.getWorldTransform().data, c = cam.camera;
    const key = [W, H, c.fov, c.projectionOffset?.x, c.projectionOffset?.y, ...Array.from(m, (x) => x.toFixed(4))].join(',');
    if (!dirty && key === lastKey) return;
    dirty = false; lastKey = key;
    if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) { canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr); }
    const g = canvas.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    if (northOn()) drawNorth(g, cam);
    if (!on || !geo || !Number.isFinite(geo.lat)) return;
    const pos = cam.getPosition(), fw = cam.forward;
    const tmp = new pos.constructor(), out = new pos.constructor();
    const proj = (d) => {
      if (d[0] * fw.x + d[1] * fw.y + d[2] * fw.z < 0.05) return null;
      tmp.set(pos.x + d[0] * 500, pos.y + d[1] * 500, pos.z + d[2] * 500);
      c.worldToScreen(tmp, out);
      return [out.x, out.y];
    };
    const line = (pts, style, width, dash) => {
      g.strokeStyle = style; g.lineWidth = width; g.setLineDash(dash || []); g.beginPath();
      let prev = null;
      for (const p of pts) {
        if (p && prev && Math.hypot(p[0] - prev[0], p[1] - prev[1]) < W) g.lineTo(p[0], p[1]); else if (p) g.moveTo(p[0], p[1]);
        prev = p;
      }
      g.stroke(); g.setLineDash([]);
    };
    const label = (p, text, color, font, dy = 0) => {
      if (!p) return;
      g.font = font; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.lineWidth = 3; g.strokeStyle = 'rgba(0,0,0,.55)'; g.strokeText(text, p[0], p[1] + dy);
      g.fillStyle = color; g.fillText(text, p[0], p[1] + dy);
    };
    const font = (px, w = 600) => `${w} ${px}px Pretendard, -apple-system, "Segoe UI", sans-serif`;

    // horizon + compass
    const hz = []; for (let a = 0; a <= 360; a += 2) hz.push(proj(dirOf(a, 0)));
    line(hz, 'rgba(255,255,255,.35)', 1);
    for (let a = 0; a < 360; a += 15) {
      const p0 = proj(dirOf(a, 0)), p1 = proj(dirOf(a, a % 45 ? 0.8 : 1.6));
      if (p0 && p1) line([p0, p1], 'rgba(255,255,255,.45)', 1);
    }
    const names = [['N', 0, '#ff6b5e'], ['NE', 45], ['E', 90], ['SE', 135], ['S', 180], ['SW', 225], ['W', 270], ['NW', 315]];
    for (const [t, a, col] of names) label(proj(dirOf(a, 0)), t, col || 'rgba(255,255,255,.85)', font(t.length > 1 ? 11 : 14, 700), 14);

    // tracks: solstices (reference) and the chosen day
    const track = (d0) => { const pts = []; for (let mm = 0; mm <= 1440; mm += 4) { const p = sunPos(new Date(d0.getTime() + mm * 60000), geo.lat, geo.lon); pts.push(p.el > -1 ? proj(dirOf(p.az, p.el)) : null); } return pts; };
    const y = dayStart().getFullYear();
    for (const [mo, dd, name] of [[5, 21, '하지'], [11, 21, '동지']]) {
      const d0 = new Date(y, mo, dd), pts = track(d0);
      line(pts, 'rgba(255,214,120,.38)', 1.2, [5, 5]);
      const noon = sunPos(new Date(d0.getTime() + 12.5 * 3600e3), geo.lat, geo.lon);
      label(proj(dirOf(noon.az, noon.el)), name, 'rgba(255,220,150,.75)', font(11), -12);
    }
    const d0 = dayStart();
    line(track(d0), 'rgba(255,190,60,.95)', 2.2);
    for (let h = 0; h < 24; h++) {
      const p = sunPos(new Date(d0.getTime() + h * 3600e3), geo.lat, geo.lon);
      if (p.el < 0) continue;
      const s = proj(dirOf(p.az, p.el));
      if (!s) continue;
      g.fillStyle = '#ffbe3c'; g.beginPath(); g.arc(s[0], s[1], 3.2, 0, 7); g.fill();
      label(s, String(h), '#ffe3a6', font(12, 700), -13);
    }

    // the sun now
    const sp = sunPos(moment(), geo.lat, geo.lon), sd = dirOf(sp.az, sp.el), s = proj(sd);
    const up = sp.el > -0.833;
    if (s && s[0] > -20 && s[0] < W + 20 && s[1] > -20 && s[1] < H + 20) {
      const grd = g.createRadialGradient(s[0], s[1], 2, s[0], s[1], 34);
      grd.addColorStop(0, up ? 'rgba(255,236,170,.95)' : 'rgba(160,170,190,.6)'); grd.addColorStop(1, 'rgba(255,200,80,0)');
      g.fillStyle = grd; g.beginPath(); g.arc(s[0], s[1], 34, 0, 7); g.fill();
      g.fillStyle = up ? '#fff3c4' : '#9aa3b5'; g.beginPath(); g.arc(s[0], s[1], 9, 0, 7); g.fill();
      label(s, `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`, '#fff', font(13, 700), 24);
    } else {
      // off screen: an arrow at the edge pointing to it
      const vm = cam.getWorldTransform().clone().invert();
      tmp.set(sd[0], sd[1], sd[2]); vm.transformVector(tmp, out);
      let dx = out.x, dy = -out.y; const len = Math.hypot(dx, dy) || 1; dx /= len; dy /= len;
      if (Math.hypot(out.x, out.y) < 1e-3) { dx = 0; dy = 1; }
      const cx = W / 2, cy = H / 2, k = Math.min((W / 2 - 34) / Math.abs(dx || 1e-6), (H / 2 - 34) / Math.abs(dy || 1e-6));
      let px = cx + dx * k, py = cy + dy * k;
      // not under the panel: slide along the edge to just past it
      const pr = panel.getBoundingClientRect(), cr = canvas.getBoundingClientRect();
      const L = pr.left - cr.left - 12, T = pr.top - cr.top - 12, R = pr.right - cr.left + 12, B = pr.bottom - cr.top + 12;
      if (!panel.hidden && px > L && px < R && py > T && py < B) { if (px > W - 40 || px < 40) py = B + 10; else px = L - 10; }
      g.save(); g.translate(px, py); g.rotate(Math.atan2(dy, dx));
      g.fillStyle = up ? '#ffd27a' : '#9aa3b5';
      g.beginPath(); g.moveTo(14, 0); g.lineTo(-4, -9); g.lineTo(-4, 9); g.closePath(); g.fill();
      g.restore();
      const sx = px - dx * 18, sy = py - dy * 18;
      g.fillStyle = up ? '#fff3c4' : '#9aa3b5'; g.beginPath(); g.arc(sx, sy, 6, 0, 7); g.fill();
      label([sx - dx * 22, sy - dy * 16], `해 ${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`, up ? '#ffe3a6' : '#c3c9d6', font(12, 700));
    }
  }

  // ---------------------------------------------------------------- north arrow (drawn on the floor, dragged round)
  /** where the arrow sits: on the floor (or 1.6 below the eye) where the view meets it, near enough to see; L = its size */
  function northBase(cam) {
    const p = cam.getPosition(), f = cam.forward, gy = getGround()?.y;
    const y = Number.isFinite(gy) ? gy : p.y - 1.6, hd = Math.hypot(f.x, f.z) || 1, maxD = Math.max(2, Math.abs(p.y - y) * 4);
    const d = Math.min(Math.max(f.y < -0.05 ? ((y - p.y) / f.y) * hd : maxD, 1), maxD);
    return { c: [p.x + (f.x / hd) * d, y, p.z + (f.z / hd) * d], L: Math.max(0.5, Math.hypot(d, p.y - y) * 0.5) };
  }
  // the arrow's outline in (along north, along east) units of L
  const ARROW = [[-0.45, -0.06], [0.25, -0.06], [0.25, -0.17], [0.6, 0], [0.25, 0.17], [0.25, 0.06], [-0.45, 0.06]];
  let northDrag = null, hover = false;
  /** screen points of the arrow (null where behind the camera) */
  function northShape(cam, base) {
    const c = cam.camera, pos = cam.getPosition(), fw = cam.forward, th = ((geo && geo.north) || 0) * RAD;
    const n = [Math.sin(th), -Math.cos(th)], e = [Math.cos(th), Math.sin(th)];
    const tmp = new pos.constructor(), out = new pos.constructor();
    const at = (u, w) => {
      const x = base.c[0] + (n[0] * u + e[0] * w) * base.L, z = base.c[2] + (n[1] * u + e[1] * w) * base.L;
      if ((x - pos.x) * fw.x + (base.c[1] - pos.y) * fw.y + (z - pos.z) * fw.z < 0.05) return null;
      c.worldToScreen(tmp.set(x, base.c[1], z), out); return [out.x, out.y];
    };
    const ring = []; for (let a = 0; a <= 360; a += 7.5) ring.push(at(0.6 * Math.cos(a * RAD), 0.6 * Math.sin(a * RAD)));
    return { arrow: ARROW.map(([u, w]) => at(u, w)), ring, tip: at(0.6, 0), tail: at(-0.45, 0), label: at(0.78, 0) };
  }
  function drawNorth(g, cam) {
    const s = northShape(cam, northDrag || northBase(cam));
    g.strokeStyle = 'rgba(255,90,80,.75)'; g.lineWidth = 2; g.setLineDash([8, 6]); g.beginPath();
    s.ring.forEach((p, i) => { if (p) (i && s.ring[i - 1] ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])); });
    g.stroke(); g.setLineDash([]);
    if (s.arrow.every(Boolean)) {
      g.beginPath(); s.arrow.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1]))); g.closePath();
      g.fillStyle = northDrag ? 'rgba(255,45,35,.6)' : 'rgba(255,45,35,.42)'; g.fill();
      g.strokeStyle = 'rgba(255,110,100,.95)'; g.lineWidth = 1.5; g.stroke();
    }
    if (s.label) {
      g.font = '700 16px Pretendard, -apple-system, "Segoe UI", sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.lineWidth = 3; g.strokeStyle = 'rgba(0,0,0,.55)'; g.strokeText('N', s.label[0], s.label[1]);
      g.fillStyle = '#ff6b5e'; g.fillText('N', s.label[0], s.label[1]);
    }
  }
  /** is the pointer on the arrow (within 22 px of its shaft)? */
  function onArrow(cam, x, y) {
    const { tip: a, tail: b } = northShape(cam, northBase(cam));
    if (!a || !b) return false;
    const dx = a[0] - b[0], dy = a[1] - b[1], t = Math.max(0, Math.min(1, ((x - b[0]) * dx + (y - b[1]) * dy) / (dx * dx + dy * dy || 1)));
    return Math.hypot(x - b[0] - t * dx, y - b[1] - t * dy) < 22;
  }
  const atPtr = (e) => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  // ours before the viewer's (capture on its root): a drag on the arrow turns north instead of the view
  root.addEventListener('pointerdown', (e) => {
    const cam = getCam();
    if (!northOn() || !cam || e.target.tagName !== 'CANVAS' || e.button !== 0 || !onArrow(cam, ...atPtr(e))) return;
    e.stopImmediatePropagation(); e.preventDefault();
    northDrag = northBase(cam);
    const move = (ev) => {
      const [x, y] = atPtr(ev), c = cam.camera, pos = cam.getPosition(), far = c.screenToWorld(x, y, 1000);
      const dy = far.y - pos.y, t = (northDrag.c[1] - pos.y) / dy;
      if (!(Math.abs(dy) > 1e-6 && t > 0)) return;
      const hx = pos.x + (far.x - pos.x) * t - northDrag.c[0], hz = pos.z + (far.z - pos.z) * t - northDrag.c[2];
      if (Math.hypot(hx, hz) > 1e-3) setGeo({ north: +(Math.atan2(hx, -hz) / RAD).toFixed(1), north_set: true });
    };
    const up = (ev) => {
      ev.stopImmediatePropagation();
      window.removeEventListener('pointermove', move, true); window.removeEventListener('pointerup', up, true);
      northDrag = null; dirty = true; request();
    };
    window.addEventListener('pointermove', move, true); window.addEventListener('pointerup', up, true);
  }, true);
  root.addEventListener('pointermove', (e) => {
    if (northDrag || !northOn() || e.target.tagName !== 'CANVAS' || !getCam()) return;
    const hit = onArrow(getCam(), ...atPtr(e));
    if (hit !== hover) { hover = hit; e.target.style.cursor = hit ? 'grab' : ''; }
  });

  // ---------------------------------------------------------------- on / off
  function toggle(force) {
    on = force === undefined ? !on : force;
    if (on && narrow()) setCalib(false);
    panel.hidden = !on; showCanvas();
    btn.classList.toggle('pv-on', on); layout();
    if (on) refresh(); else { request(); }
  }
  window.addEventListener('resize', () => { dirty = true; request(); });

  return { draw, toggle, fromFile, calib, setCalib, get calibOpen() { return !calib.hidden; }, get on() { return on; }, get geo() { return geo; } };
}
