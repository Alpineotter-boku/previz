// Plan view (평면도) and compass.
// Plan view: the scene seen straight down with an orthographic camera, north up by default (turnable), to see where
// the cameras (shot markers) and the action are. No extra file is needed: the camera sits a set height above the
// floor ("자르는 높이") and looks down, so everything above it (sky, tree tops, ceilings) is behind it and not drawn.
// Drag to pan, wheel / pinch to zoom. The viewer's own camera is left alone underneath and comes back on exit.
// Compass: bottom left, always; N points to the scene's north (sun path: 위치 · 북쪽 맞추기).
import { PROJECTION_ORTHOGRAPHIC, PROJECTION_PERSPECTIVE } from 'playcanvas';

const RAD = Math.PI / 180;
const ICON = '<svg viewBox="0 0 20 20"><path d="M2.5 4.5l5-2 5 2 5-2v13l-5 2-5-2-5 2z"/><path d="M7.5 2.5v13M12.5 4.5v13"/></svg>';
const MOVE_KEYS = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space', 'ShiftLeft', 'ShiftRight']);

export function createPlan({ root, ui, bar, id, getViewer, getCam, getGeo, getGround, onEnter, toast }) {
  const st = Object.assign({ rot: 0, cut: 3, half: 15 }, JSON.parse(localStorage.getItem(`previz:plan:${id}`) || '{}'));
  let on = false, cx = 0, cz = 0, baseY = 0, lastKey = '', lastBearing = NaN;
  const save = () => localStorage.setItem(`previz:plan:${id}`, JSON.stringify({ rot: st.rot, cut: st.cut, half: st.half }));

  // ---------------------------------------------------------------- DOM
  const panel = document.createElement('div');
  panel.className = 'plan-bar'; panel.hidden = true;
  panel.innerHTML = `<b>평면도</b>
    <label>자르는 높이 <input type="range" id="planCut" min="0.5" max="30" step="0.5"><span id="planCutVal"></span></label>
    <button class="sun-chip" id="planL" title="왼쪽으로 15° 돌리기">↺</button><button class="sun-chip" id="planR" title="오른쪽으로 15° 돌리기">↻</button>
    <button class="sun-chip" id="planN">북쪽 위로</button><span id="planNote" class="plan-note"></span>
    <button class="sun-x" id="planX" title="닫기 (Esc)" aria-label="닫기">✕</button>`;
  root.appendChild(panel);
  const q = (s) => panel.querySelector(s);
  const compass = document.createElement('button');
  compass.className = 'compass';
  compass.innerHTML = `<svg viewBox="-50 -50 100 100"><g id="rose">
    <circle r="46" class="c-ring"/>${Array.from({ length: 24 }, (_, i) => `<line y1="-46" y2="${i % 6 ? -41 : -37}" transform="rotate(${i * 15})"/>`).join('')}
    <path d="M0-34L7 0H-7z" class="c-n"/><path d="M0 34L7 0H-7z" class="c-s"/>
    ${[['N', 0], ['E', 90], ['S', 180], ['W', 270]].map(([t, a]) => `<text transform="rotate(${a}) translate(0 -22)" class="${t === 'N' ? 'c-nt' : ''}">${t}</text>`).join('')}
  </g></svg>`;
  root.appendChild(compass);
  const rose = compass.querySelector('#rose');
  const btn = document.createElement('button');
  btn.className = 'sse-controlButton pv-btn'; btn.id = 'planBtn'; btn.title = '평면도 (P)'; btn.innerHTML = ICON;
  bar.appendChild(btn);

  btn.addEventListener('click', () => toggle());
  q('#planX').addEventListener('click', () => toggle(false));
  q('#planL').addEventListener('click', () => turn(-15));
  q('#planR').addEventListener('click', () => turn(15));
  q('#planN').addEventListener('click', () => { st.rot = 0; save(); kick(); });
  q('#planCut').addEventListener('input', (e) => { st.cut = +e.target.value; save(); showCut(); kick(); });
  compass.addEventListener('click', () => { if (on) { st.rot = 0; save(); kick(); } else if (!northSet()) toast('해 동선 → 위치 · 북쪽 맞추기에서 북쪽을 정하면 나침반이 맞습니다'); });
  for (const t of ['keydown', 'keyup']) panel.addEventListener(t, (e) => e.stopPropagation());

  const northSet = () => !!getGeo()?.north_set;
  const scale = () => getGround()?.scale || 1;
  /** north and east in the scene (unit vectors on the floor), per the sun path's heading */
  function axes() {
    const th = (getGeo()?.north || 0) * RAD;
    return { n: [Math.sin(th), 0, -Math.cos(th)], e: [Math.cos(th), 0, Math.sin(th)] };
  }
  /** the direction at the top of the plan: north turned by st.rot (clockwise) */
  function upDir() { const { n, e } = axes(), r = st.rot * RAD; return [n[0] * Math.cos(r) + e[0] * Math.sin(r), 0, n[2] * Math.cos(r) + e[2] * Math.sin(r)]; }
  function showCut() { q('#planCut').value = st.cut; q('#planCutVal').textContent = `${st.cut.toFixed(1)} m`; }
  function turn(d) { st.rot = (((st.rot + d) % 360) + 360) % 360; save(); kick(); }
  function kick() { lastKey = ''; const v = getViewer(); if (v) v.app.renderNextFrame = true; }

  // ---------------------------------------------------------------- on / off
  function toggle(force) {
    const next = force === undefined ? !on : force;
    if (next === on) return;
    const c = getCam();
    if (next) {
      if (!c) return;
      onEnter();
      const p = c.getPosition();
      cx = p.x; cz = p.z;
      const g = getGround();
      baseY = g ? g.y : p.y - 1.6 / scale();               // no floor yet: assume eye height above it
      on = true;
      q('#planNote').textContent = northSet() ? '' : '북쪽 미설정 (해 동선에서 맞추기)';
      if (!g) toast('바닥을 찍어 두면(컷 목록 → 바닥 찍기) 자르는 높이가 정확해집니다');
    } else {
      on = false;
      if (c) c.camera.projection = PROJECTION_PERSPECTIVE;   // the viewer puts its own pose, fov and clips back next frame
    }
    panel.hidden = !on;
    btn.classList.toggle('pv-on', on);
    document.body.classList.toggle('plan-on', on);
    showCut(); kick();
  }

  // ---------------------------------------------------------------- each frame, after the viewer placed its camera
  function apply() {
    const c = getCam();
    if (!c) return;
    if (on) {
      const s = scale(), u = upDir(), top = baseY + st.cut / s, cc = c.camera;
      c.setPosition(cx, top, cz);
      c.lookAt(cx, top - 1, cz, u[0], 0, u[2]);
      cc.projection = PROJECTION_ORTHOGRAPHIC;
      cc.orthoHeight = st.half / s;
      cc.nearClip = 0.01;
      cc.farClip = (st.cut + 500) / s;
      const key = [cx, cz, top, u[0], u[2], st.half].join(',');
      if (key !== lastKey) { lastKey = key; getViewer().app.renderNextFrame = true; }
    }
    // compass: the bearing of the view's "up the screen" (looking down) or its forward direction
    const f = c.forward, v = Math.abs(f.y) > 0.95 ? c.up : f, { n, e } = axes();
    const bearing = Math.atan2(v.x * e[0] + v.z * e[2], v.x * n[0] + v.z * n[2]) / RAD;
    if (!(Math.abs(bearing - lastBearing) < 0.1)) {
      lastBearing = bearing;
      rose.setAttribute('transform', `rotate(${-bearing})`);
      compass.classList.toggle('unset', !northSet());
      compass.title = northSet() ? `보는 방향 ${(((bearing % 360) + 360) % 360).toFixed(0)}°` : '북쪽을 아직 맞추지 않았습니다 (해 동선 → 위치 · 북쪽 맞추기)';
    }
  }

  // ---------------------------------------------------------------- pan / zoom (ours, before the viewer's)
  const pts = new Map();
  let pinch = 0;
  const perPx = () => (2 * st.half / scale()) / root.clientHeight;      // scene units per CSS pixel
  function pan(dx, dy) {
    const u = upDir(), r = [-u[2], 0, u[0]], k = perPx();             // screen right, looking down with u at the top
    cx += -r[0] * dx * k + u[0] * dy * k; cz += -r[2] * dx * k + u[2] * dy * k;
  }
  function zoom(f, x, y) {
    const half = Math.min(2000, Math.max(1, st.half * f));
    // keep the point under the cursor where it is
    const ox = x - root.clientWidth / 2, oy = y - root.clientHeight / 2, k = 1 - half / st.half;
    pan(-ox * k, -oy * k);
    st.half = half; save(); kick();
  }
  const stop = (e) => { e.stopImmediatePropagation(); e.preventDefault(); };
  root.addEventListener('pointerdown', (e) => {
    if (!on || e.target.tagName !== 'CANVAS') return;
    stop(e); e.target.setPointerCapture?.(e.pointerId);
    pts.set(e.pointerId, [e.clientX, e.clientY]); pinch = 0;
  }, true);
  root.addEventListener('pointermove', (e) => {
    if (!on || !pts.has(e.pointerId)) return;
    stop(e);
    const prev = pts.get(e.pointerId);
    pts.set(e.pointerId, [e.clientX, e.clientY]);
    if (pts.size === 1) { pan(e.clientX - prev[0], e.clientY - prev[1]); kick(); return; }
    const [a, b] = [...pts.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]);
    const box = root.getBoundingClientRect();
    if (pinch) zoom(pinch / d, (a[0] + b[0]) / 2 - box.left, (a[1] + b[1]) / 2 - box.top);
    pinch = d;
  }, true);
  for (const t of ['pointerup', 'pointercancel']) root.addEventListener(t, (e) => { if (pts.delete(e.pointerId)) { stop(e); pinch = 0; } }, true);
  for (const t of ['click', 'dblclick', 'contextmenu']) root.addEventListener(t, (e) => { if (on && e.target.tagName === 'CANVAS') stop(e); }, true);
  root.addEventListener('wheel', (e) => {
    if (!on || e.target.tagName !== 'CANVAS') return;
    stop(e);
    const box = root.getBoundingClientRect();
    zoom(Math.exp(e.deltaY * 0.0015), e.clientX - box.left, e.clientY - box.top);
  }, { capture: true, passive: false });
  window.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.code === 'KeyP') { toggle(); e.stopImmediatePropagation(); }
    else if (on && e.code === 'Escape') { toggle(false); e.stopImmediatePropagation(); }
    else if (on && MOVE_KEYS.has(e.code)) e.stopImmediatePropagation();   // the hidden viewer camera stays put
  }, true);

  showCut();
  return { apply, toggle, exit: () => toggle(false), get on() { return on; } };
}
