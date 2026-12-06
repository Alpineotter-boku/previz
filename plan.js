// Plan, side and quarter views, and the compass.
// All three are orthographic views of the scene, set apart from the viewer's own camera (which is left alone
// underneath and comes back on exit). No extra file is needed: each view's camera sits at a cut distance from its
// pivot, so what is behind the camera (sky, tree tops, ceilings above the plan; walls in front of a side view) is not
// drawn.
//   평면 (top): straight down, cut at a height above the floor, north up by default (turn in 15° steps)
//   측면 (side): level, looking north / east / south / west (90° steps), cut at a distance in front of the pivot
//   쿼터 (quarter): from 35° above, turn in 45° steps
// Drag to pan, wheel / pinch to zoom. Clicks and drags go first to the set-design tools (design.js, setHandler).
// Compass: bottom left, always; N points to the scene's north (sun path: 위치 · 북쪽 맞추기).
import { PROJECTION_ORTHOGRAPHIC, PROJECTION_PERSPECTIVE } from 'playcanvas';

const RAD = Math.PI / 180;
const ICON = '<svg viewBox="0 0 20 20"><path d="M2.5 4.5l5-2 5 2 5-2v13l-5 2-5-2-5 2z"/><path d="M7.5 2.5v13M12.5 4.5v13"/></svg>';
const MOVE_KEYS = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space', 'ShiftLeft', 'ShiftRight']);
const VIEWS = {
  top: { name: '평면', step: 15, cut: [0.5, 30, 3], cutName: '자르는 높이' },
  side: { name: '측면', step: 90, cut: [0.5, 150, 20], cutName: '앞 자르기' },
  quarter: { name: '쿼터', step: 45, cut: [5, 400, 60], cutName: '거리' },
};
const DIR_NAME = ['북쪽', '북동쪽', '동쪽', '남동쪽', '남쪽', '남서쪽', '서쪽', '북서쪽'];

export function createPlan({ root, ui, bar, id, getViewer, getCam, getGeo, getGround, onEnter, toast }) {
  const saved = JSON.parse(localStorage.getItem(`previz:plan:${id}`) || '{}');
  const st = { view: 'top', rot: 0, half: 15, ...saved, cut: { top: 3, side: 20, quarter: 60, ...(saved.cut || {}) } };
  let on = false, cx = 0, cy = 0, cz = 0, lastKey = '', lastBearing = NaN, handler = null;
  const save = () => localStorage.setItem(`previz:plan:${id}`, JSON.stringify({ view: st.view, rot: st.rot, half: st.half, cut: st.cut }));

  // ---------------------------------------------------------------- DOM
  const panel = document.createElement('div');
  panel.className = 'plan-bar'; panel.hidden = true;
  panel.innerHTML = `<span class="plan-views" role="group" aria-label="보기">${Object.entries(VIEWS).map(([k, v]) => `<button data-view="${k}">${v.name}</button>`).join('')}</span>
    <label><span id="planCutName"></span> <input type="range" id="planCut"><span id="planCutVal"></span></label>
    <button class="sun-chip" id="planL" title="왼쪽으로 돌리기">↺</button><button class="sun-chip" id="planR" title="오른쪽으로 돌리기">↻</button>
    <button class="sun-chip" id="planN"></button><span id="planNote" class="plan-note"></span>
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
  btn.className = 'sse-controlButton pv-btn'; btn.id = 'planBtn'; btn.title = '평면도 · 측면 · 쿼터 (P)'; btn.innerHTML = ICON;
  bar.appendChild(btn);

  btn.addEventListener('click', () => toggle());
  q('#planX').addEventListener('click', () => toggle(false));
  q('#planL').addEventListener('click', () => turn(-VIEWS[st.view].step));
  q('#planR').addEventListener('click', () => turn(VIEWS[st.view].step));
  q('#planN').addEventListener('click', () => { st.rot = 0; save(); refreshBar(); kick(); });
  q('#planCut').addEventListener('input', (e) => { st.cut[st.view] = +e.target.value; save(); refreshBar(); kick(); });
  q('.plan-views').addEventListener('click', (e) => { const b = e.target.closest('[data-view]'); if (b) setView(b.dataset.view); });
  compass.addEventListener('click', () => { if (on) { st.rot = 0; save(); refreshBar(); kick(); } else if (!northSet()) toast('해 동선 → 위치 · 북쪽 맞추기에서 북쪽을 정하면 나침반이 맞습니다'); });
  for (const t of ['keydown', 'keyup']) panel.addEventListener(t, (e) => e.stopPropagation());

  const northSet = () => !!getGeo()?.north_set;
  const scale = () => getGround()?.scale || 1;
  const floorY = () => { const g = getGround(); return g ? g.y : baseY; };
  let baseY = 0;
  /** north and east in the scene (unit vectors on the floor), per the sun path's heading */
  function axes() {
    const th = (getGeo()?.north || 0) * RAD;
    return { n: [Math.sin(th), 0, -Math.cos(th)], e: [Math.cos(th), 0, Math.sin(th)] };
  }
  /** the horizontal direction at bearing st.rot (north turned clockwise) */
  function horiz() { const { n, e } = axes(), r = st.rot * RAD; return [n[0] * Math.cos(r) + e[0] * Math.sin(r), 0, n[2] * Math.cos(r) + e[2] * Math.sin(r)]; }
  /** this view's camera: forward D, an up hint, and where it sits */
  function pose() {
    const s = scale(), h = horiz(), cut = st.cut[st.view] / s;
    if (st.view === 'top') return { D: [0, -1, 0], up: h, pos: [cx, floorY() + cut, cz] };
    if (st.view === 'side') return { D: h, up: [0, 1, 0], pos: [cx - h[0] * cut, cy, cz - h[2] * cut] };
    const ce = Math.cos(35 * RAD), se = Math.sin(35 * RAD), D = [h[0] * ce, -se, h[2] * ce];
    return { D, up: [0, 1, 0], pos: [cx - D[0] * cut, floorY() - D[1] * cut, cz - D[2] * cut] };
  }
  const dirName = () => DIR_NAME[Math.round((((st.rot % 360) + 360) % 360) / 45) % 8];
  function refreshBar() {
    const v = VIEWS[st.view], [lo, hi] = v.cut;
    for (const b of q('.plan-views').children) b.setAttribute('aria-pressed', b.dataset.view === st.view);
    q('#planCutName').textContent = v.cutName;
    Object.assign(q('#planCut'), { min: lo, max: hi, step: hi > 50 ? 1 : 0.5 });
    q('#planCut').value = st.cut[st.view];
    q('#planCutVal').textContent = `${(+st.cut[st.view]).toFixed(1)} m`;
    q('#planN').textContent = st.view === 'top' ? '북쪽 위로' : `${dirName()}을 봄`;
    q('#planNote').textContent = northSet() ? '' : '북쪽 미설정 (해 동선에서 맞추기)';
    panel.dataset.view = st.view;
    document.body.dataset.planView = on ? st.view : '';
  }
  function turn(d) { st.rot = (((st.rot + d) % 360) + 360) % 360; save(); refreshBar(); kick(); }
  function setView(v) {
    st.view = v;
    st.rot = Math.round(st.rot / VIEWS[v].step) * VIEWS[v].step % 360;
    save(); refreshBar(); kick(); handler?.('view', null, null);
  }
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
      baseY = getGround() ? getGround().y : p.y - 1.6 / scale();     // no floor yet: assume eye height above it
      cy = floorY() + 1.5 / scale();
      on = true;
      if (!getGround()) toast('바닥을 찍어 두면(컷 목록 → 바닥 찍기) 자르는 높이와 배치 높이가 정확해집니다');
    } else {
      on = false;
      if (c) c.camera.projection = PROJECTION_PERSPECTIVE;   // the viewer puts its own pose, fov and clips back next frame
    }
    panel.hidden = !on;
    btn.classList.toggle('pv-on', on);
    document.body.classList.toggle('plan-on', on);
    refreshBar(); kick(); handler?.('view', null, null);
  }

  // ---------------------------------------------------------------- each frame, after the viewer placed its camera
  function apply() {
    const c = getCam();
    if (!c) return;
    if (on) {
      const s = scale(), { D, up, pos } = pose(), cc = c.camera;
      c.setPosition(pos[0], pos[1], pos[2]);
      c.lookAt(pos[0] + D[0], pos[1] + D[1], pos[2] + D[2], up[0], up[1], up[2]);
      cc.projection = PROJECTION_ORTHOGRAPHIC;
      cc.orthoHeight = st.half / s;
      cc.nearClip = 0.01;
      cc.farClip = (st.cut[st.view] + 1000) / s;
      const key = [...pos, ...D, ...up, st.half].join(',');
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

  // ---------------------------------------------------------------- screen <-> scene
  const perPx = () => (2 * st.half / scale()) / root.clientHeight;       // scene units per CSS pixel
  /** the point of the floor plane (or the plane y = atY) under a screen point (CSS px in the viewer) */
  function floorAt(x, y, atY = floorY()) {
    const c = getCam(); if (!c || !on) return null;
    const { D, pos } = pose(), r = c.right, u = c.up, k = perPx();
    const ox = (x - root.clientWidth / 2) * k, oy = -(y - root.clientHeight / 2) * k;
    const o = [pos[0] + r.x * ox + u.x * oy, pos[1] + r.y * ox + u.y * oy, pos[2] + r.z * ox + u.z * oy];
    if (Math.abs(D[1]) < 1e-3) return null;                              // side view: the floor is edge-on
    const t = (atY - o[1]) / D[1];
    return [o[0] + D[0] * t, atY, o[2] + D[2] * t];
  }

  // ---------------------------------------------------------------- pan / zoom (after the design tools had their say)
  const pts = new Map(), owned = new Set();
  let pinch = 0;
  function pan(dx, dy) {
    const c = getCam(), r = c.right, u = c.up, k = perPx();
    cx += -r.x * dx * k + u.x * dy * k; cy += -r.y * dx * k + u.y * dy * k; cz += -r.z * dx * k + u.z * dy * k;
  }
  function zoom(f, x, y) {
    const half = Math.min(2000, Math.max(0.5, st.half * f));
    const ox = x - root.clientWidth / 2, oy = y - root.clientHeight / 2, k = 1 - half / st.half;
    pan(-ox * k, -oy * k);                                              // keep the point under the cursor where it is
    st.half = half; save(); kick();
  }
  const stop = (e) => { e.stopImmediatePropagation(); e.preventDefault(); };
  const local = (e) => { const b = root.getBoundingClientRect(); return { x: e.clientX - b.left, y: e.clientY - b.top }; };
  const info = (e) => { const l = local(e); return { ...l, floor: floorAt(l.x, l.y), perPx: perPx() }; };
  root.addEventListener('pointerdown', (e) => {
    if (!on || e.target.tagName !== 'CANVAS') return;
    stop(e); e.target.setPointerCapture?.(e.pointerId);
    if (e.button === 0 && pts.size === 0 && handler?.('down', e, info(e))) { owned.add(e.pointerId); return; }
    pts.set(e.pointerId, [e.clientX, e.clientY]); pinch = 0;
  }, true);
  root.addEventListener('pointermove', (e) => {
    if (!on) return;
    if (owned.has(e.pointerId)) { stop(e); handler?.('move', e, info(e)); return; }
    if (!pts.has(e.pointerId)) { if (e.target.tagName === 'CANVAS') handler?.('hover', e, info(e)); return; }
    stop(e);
    const prev = pts.get(e.pointerId);
    pts.set(e.pointerId, [e.clientX, e.clientY]);
    if (pts.size === 1) { pan(e.clientX - prev[0], e.clientY - prev[1]); kick(); return; }
    const [a, b] = [...pts.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]);
    const box = root.getBoundingClientRect();
    if (pinch) zoom(pinch / d, (a[0] + b[0]) / 2 - box.left, (a[1] + b[1]) / 2 - box.top);
    pinch = d;
  }, true);
  for (const t of ['pointerup', 'pointercancel']) {
    root.addEventListener(t, (e) => {
      if (owned.delete(e.pointerId)) { stop(e); handler?.('up', e, info(e)); return; }
      if (pts.delete(e.pointerId)) { stop(e); pinch = 0; }
    }, true);
  }
  for (const t of ['click', 'contextmenu']) root.addEventListener(t, (e) => { if (on && e.target.tagName === 'CANVAS') stop(e); }, true);
  root.addEventListener('dblclick', (e) => { if (on && e.target.tagName === 'CANVAS') { stop(e); handler?.('dblclick', e, info(e)); } }, true);
  root.addEventListener('wheel', (e) => {
    if (!on || e.target.tagName !== 'CANVAS') return;
    stop(e);
    const l = local(e);
    zoom(Math.exp(e.deltaY * 0.0015), l.x, l.y);
  }, { capture: true, passive: false });
  window.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.ctrlKey || e.metaKey || e.altKey) return;
    if (on && handler?.('key', e, null)) { e.stopImmediatePropagation(); e.preventDefault(); return; }
    if (e.code === 'KeyP') { toggle(); e.stopImmediatePropagation(); }
    else if (on && e.code === 'Escape') { toggle(false); e.stopImmediatePropagation(); }
    else if (on && MOVE_KEYS.has(e.code)) e.stopImmediatePropagation();   // the hidden viewer camera stays put
  }, true);

  refreshBar();
  return {
    apply, toggle, exit: () => toggle(false), floorAt, kick,
    setHandler: (h) => { handler = h; },
    get on() { return on; }, get view() { return st.view; }, get perPx() { return perPx(); }, get floorY() { return floorY(); },
    get up() { return horiz(); },
  };
}
