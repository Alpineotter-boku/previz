// Scene viewer: opens a library scene (light .splat, already Y-up), orbit / fly controls like the SuperSplat
// viewer, and a camera mode that works like a director's viewfinder (Cadrage, Artemis): pick an aspect ratio and a
// lens, the screen shows exactly that frame.
// Rendering: GaussianSplats3D (mkkellogg, MIT) on three.js, both in ./vendor.
import * as THREE from 'three';
import * as GS from '@mkkellogg/gaussian-splats-3d';
import * as api from './api.js';

const $ = (id) => document.getElementById(id);
const root = $('viewer');
const id = new URLSearchParams(location.search).get('id');
let meta = null, viewer = null, ready = false, fullyLoaded = false, canWrite = false;

// ================================================================= small helpers
const fmtCount = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}K` : String(n || 0));
let toastT = 0;
function toast(text) { const t = $('toast'); t.textContent = text; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, 2600); }
function loading(text, frac, error = false) {
  $('loadText').textContent = text || '';
  $('loadText').classList.toggle('error', error);
  $('loadBar').style.width = frac == null ? '0' : `${Math.round(frac * 100)}%`;
  $('load').style.opacity = frac == null || frac >= 1 ? 0 : 1;
}

// ================================================================= quality: half resolution while moving
// splats are fill-rate bound: draw at 1 pixel per CSS pixel at most (like SuperSplat), half while moving
const MAX_RATIO = Math.min(window.devicePixelRatio || 1, 1), MOVING_RATIO = 0.5, SETTLE_MS = 250;
let appliedRatio = 0, lastMove = 0, holdFull = false;
const lastCam = { p: new THREE.Vector3(), q: new THREE.Quaternion() };
function setPixelRatio(r) {
  if (!viewer || Math.abs(r - appliedRatio) < 1e-3) return;
  appliedRatio = r;
  viewer.devicePixelRatio = r;
  if (viewer.splatMesh) viewer.splatMesh.devicePixelRatio = r;
  viewer.renderer.setPixelRatio(r);
  viewer.forceRenderNextFrame();
}
function updateQuality(now) {
  if (!viewer || !viewer.camera) return;
  const c = viewer.camera;
  if (c.position.distanceToSquared(lastCam.p) > 1e-10 || Math.abs(c.quaternion.dot(lastCam.q)) < 1 - 1e-9) lastMove = now;
  lastCam.p.copy(c.position); lastCam.q.copy(c.quaternion);
  setPixelRatio(holdFull || now - lastMove > SETTLE_MS ? MAX_RATIO : MOVING_RATIO);
}

// ================================================================= open the scene
async function openScene() {
  if (!id) { loading('장면이 지정되지 않았습니다', null, true); return; }
  try { meta = await api.get(id); } catch (e) { meta = null; }
  api.info().then((i) => { canWrite = !!i.write; $('cover').hidden = !canWrite; }).catch(() => {});
  if (!meta) { loading('장면을 찾을 수 없습니다', null, true); return; }
  if (meta.status !== 'ready') { loading('아직 변환 중입니다. 라이브러리에서 끝난 뒤 열어 주세요', null, true); return; }
  document.title = `${meta.name} — Previz`;
  $('name').textContent = meta.name;
  const lite = quality === 'lite';
  const count = lite ? Math.ceil(meta.splats * LITE_SHARE) : meta.splats;
  $('sub').textContent = `${fmtCount(count)} 스플랫 · ${Math.round(count * 32 / 1e6)} MB${lite ? ' · 가볍게' : ''}`;

  // after switching quality the page reloads: come back to the same place
  let v = meta.view, reopenCam = false;
  try {
    const p = JSON.parse(sessionStorage.getItem(`previz:pose:${id}`) || 'null');
    sessionStorage.removeItem(`previz:pose:${id}`);
    if (p && p.eye && p.target) { v = { ...v, eye: p.eye, target: p.target }; reopenCam = !!p.cam; }
  } catch (e) { /* ignore */ }
  viewer = new GS.Viewer({
    rootElement: root,
    cameraUp: [0, 1, 0],
    initialCameraPosition: v.eye,
    initialCameraLookAt: v.target,
    sharedMemoryForWorkers: false,          // plain static hosting works (no COOP/COEP headers needed)
    sphericalHarmonicsDegree: 0,
    halfPrecisionCovariancesOnGPU: true,
    dynamicScene: false,
    logLevel: GS.LogLevel ? GS.LogLevel.None : 0,
  });
  const c = viewer.controls;
  if (c) {
    c.rotateSpeed = 0.5; c.zoomSpeed = 0.8; c.maxPolarAngle = Math.PI * 0.92; c.minPolarAngle = 0.05;
    c.enableDamping = false;                // no drift: the view stops the moment the mouse stops
  }
  appliedRatio = viewer.devicePixelRatio;
  baseFov = viewer.camera.fov;
  const t0 = performance.now();
  viewer.start();                           // draw while the scene streams in
  loading('불러오는 중 0%', 0);
  try {
    let src = api.url(meta.file);
    if (lite) src = await firstSplats(src, count, (f) => loading(`불러오는 중 ${Math.round(f * 100)}%`, f));
    await viewer.addSplatScene(src, {
      format: GS.SceneFormat.Splat,
      showLoadingUI: false,
      progressiveLoad: true,                // shows the scene while it streams in (big splats come first)
      splatAlphaRemovalThreshold: 5,
      onProgress: (p) => {
        if (fullyLoaded) return;
        if (p < 100) { loading(`불러오는 중 ${Math.round(p)}%`, p / 100); return; }
        fullyLoaded = true;
        loading(null, 1);
        console.log(`loaded in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
        // first open: replace the converter's rough cover with a real render once every splat is in and sorted
        if (meta.thumb_auto && canWrite && !lite) {
          const wait = () => (viewer.getSplatMesh().getSplatCount() >= meta.splats ? setTimeout(() => saveCover({ auto: true }), 1500) : setTimeout(wait, 300));
          wait();
        }
      },
    });
  } catch (e) {
    console.error(e);
    loading(`열 수 없습니다: ${e && e.message ? e.message : e}`, null, true);
    return;
  }
  ready = true;                             // viewable now; the rest keeps streaming in
  window.__viewer = viewer; window.__viewerReady = true;
  if (reopenCam) enterCam();
}

/**
 * 'Light' quality: only the first share of scene.splat. The file stores the splats that show most first
 * (opacity x size), so its first half is the scene with the finest, faintest detail left out: no extra file needed.
 * Reads the stream and stops once enough bytes are in (works on any server, no range requests needed).
 */
async function firstSplats(src, count, onProgress) {
  const want = count * 32;
  const r = await fetch(src);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const reader = r.body.getReader(), chunks = [];
  let got = 0;
  while (got < want) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); got += value.length;
    onProgress(Math.min(got / want, 0.99));
  }
  reader.cancel().catch(() => {});
  return URL.createObjectURL(new Blob(chunks).slice(0, Math.min(got, want) - (Math.min(got, want) % 32)));
}

// ================================================================= quality: all splats or the lighter half
const LITE_SHARE = 0.5;
let quality = localStorage.getItem('previz:quality') === 'lite' ? 'lite' : 'full';
function setQualityButtons() {
  $('qFull').setAttribute('aria-pressed', quality === 'full');
  $('qLite').setAttribute('aria-pressed', quality === 'lite');
}
function switchQuality(q) {
  if (q === quality) return;
  localStorage.setItem('previz:quality', q);
  if (ready) {
    const cam = viewer.camera; cam.getWorldDirection(fwd);
    const target = viewer.controls ? viewer.controls.target.toArray() : cam.position.clone().addScaledVector(fwd, 5).toArray();
    sessionStorage.setItem(`previz:pose:${id}`, JSON.stringify({ eye: cam.position.toArray(), target, cam: camState.on }));
  }
  location.reload();
}

// ================================================================= movement: orbit (library controls) or fly
let mode = localStorage.getItem('previz:mode') || 'orbit';
const keys = new Set();
const MOVE_KEYS = ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE', 'ShiftLeft', 'ShiftRight'];
// The splat library has debug keys (roll the horizon, change focal length, points, overlays): keep them out.
const LIB_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'KeyF', 'KeyG', 'KeyO', 'KeyP', 'KeyC', 'KeyU', 'KeyI', 'Equal', 'Minus']);
const fwd = new THREE.Vector3(), right = new THREE.Vector3(), step = new THREE.Vector3(), Y = new THREE.Vector3(0, 1, 0);
const speed = () => THREE.MathUtils.clamp((meta && meta.view.radius || 10) * 0.1, 1.2, 10);

function setMode(m) {
  mode = m; localStorage.setItem('previz:mode', m);
  $('modeOrbit').setAttribute('aria-pressed', m === 'orbit');
  $('modeFly').setAttribute('aria-pressed', m === 'fly');
  if (viewer && viewer.controls && m === 'orbit') {
    // orbit around what is straight ahead, a few metres away
    viewer.camera.getWorldDirection(fwd);
    viewer.controls.target.copy(viewer.camera.position).addScaledVector(fwd, 4);
    viewer.controls.update();
  }
}

function moveBy(v3) { viewer.camera.position.add(v3); if (viewer.controls) viewer.controls.target.add(v3); viewer.transitioningCameraTarget = false; }

function updateKeys(dt) {
  if (!ready || !keys.size) return;
  const cam = viewer.camera;
  cam.getWorldDirection(fwd); fwd.y = 0;
  if (fwd.lengthSq() < 1e-6) fwd.set(0, 0, -1);
  fwd.normalize(); right.crossVectors(fwd, Y).normalize();
  step.set(0, 0, 0);
  if (keys.has('KeyW')) step.add(fwd);
  if (keys.has('KeyS')) step.sub(fwd);
  if (keys.has('KeyD')) step.add(right);
  if (keys.has('KeyA')) step.sub(right);
  if (keys.has('KeyE')) step.add(Y);      // E up, Q down
  if (keys.has('KeyQ')) step.sub(Y);
  if (!step.lengthSq()) return;
  moveBy(step.normalize().multiplyScalar(speed() * (keys.has('ShiftLeft') || keys.has('ShiftRight') ? 3 : 1) * dt));
}

// fly: drag looks around in place, right-drag slides, wheel steps forward / back
const fly = { on: false, button: 0, x: 0, y: 0 };
const flying = () => mode === 'fly' && ready && viewer.controls;
function keepTargetAhead() {
  const cam = viewer.camera, d = Math.max(cam.position.distanceTo(viewer.controls.target), 0.5);
  cam.getWorldDirection(fwd);
  viewer.controls.target.copy(cam.position).addScaledVector(fwd, d);
  viewer.transitioningCameraTarget = false;
}
root.addEventListener('pointerdown', (e) => {
  if (!flying()) return;
  e.stopPropagation();
  Object.assign(fly, { on: true, button: e.button, x: e.clientX, y: e.clientY });
  root.setPointerCapture(e.pointerId);
}, true);
root.addEventListener('pointermove', (e) => {
  if (!fly.on || !flying()) return;
  e.stopPropagation();
  const dx = e.clientX - fly.x, dy = e.clientY - fly.y; fly.x = e.clientX; fly.y = e.clientY;
  const cam = viewer.camera;
  if (fly.button === 0) {
    const k = 0.0042 * (cam.fov / 50);                       // long lenses turn slower, like a fluid head
    const eu = new THREE.Euler().setFromQuaternion(cam.quaternion, 'YXZ');
    eu.y -= dx * k; eu.x = THREE.MathUtils.clamp(eu.x - dy * k, -1.5, 1.5); eu.z = 0;
    cam.quaternion.setFromEuler(eu);
    keepTargetAhead();
  } else {
    const k = speed() * 0.004;
    cam.getWorldDirection(fwd); right.crossVectors(fwd, Y).normalize();
    moveBy(step.copy(right).multiplyScalar(-dx * k).addScaledVector(Y, dy * k));
  }
}, true);
root.addEventListener('pointerup', (e) => {
  if (!fly.on) return;
  fly.on = false;
  try { root.releasePointerCapture(e.pointerId); } catch (_) { /* fine */ }
  if (flying()) e.stopPropagation();
}, true);
root.addEventListener('wheel', (e) => {
  if (!flying()) return;
  e.stopPropagation(); e.preventDefault();
  viewer.camera.getWorldDirection(fwd);
  moveBy(step.copy(fwd).multiplyScalar(-Math.sign(e.deltaY) * speed() * 0.25));
}, { capture: true, passive: false });
root.addEventListener('contextmenu', (e) => e.preventDefault());

/** Horizon always level: no roll from any control. */
function keepLevel() {
  const cam = viewer.camera, up = cam.up;
  if (Math.abs(up.x) > 1e-6 || Math.abs(up.z) > 1e-6 || up.y < 0.999999) { up.set(0, 1, 0); if (viewer.controls) viewer.controls.update(); }
  const eu = new THREE.Euler().setFromQuaternion(cam.quaternion, 'YXZ');
  if (Math.abs(eu.z) > 1e-4) { eu.z = 0; cam.quaternion.setFromEuler(eu); }
}

function goHome() {
  if (!ready) return;
  const v = meta.view;
  viewer.camera.position.fromArray(v.eye);
  viewer.camera.up.set(0, 1, 0);
  viewer.controls.target.fromArray(v.target);
  viewer.transitioningCameraTarget = false;
  viewer.camera.lookAt(viewer.controls.target);
  viewer.controls.update();
}

// ================================================================= camera mode (viewfinder)
// One sensor for now: Super 35 (24.89 mm wide), the usual cinema format. Lens mm -> horizontal angle of the frame.
const SENSOR_W = 24.89;
const ASPECTS = [['2.39', '2.39'], ['2.00', '2:1'], ['1.85', '1.85'], ['1.78', '16:9'], ['1.33', '4:3'], ['1.00', '1:1'], ['0.5625', '9:16']];
const LENSES = [14, 18, 21, 25, 32, 35, 40, 50, 65, 75, 85, 100, 135];
const DEG = Math.PI / 180;
let baseFov = 50;
const camState = Object.assign({ on: false, aspect: '2.39', lens: 35 }, JSON.parse(localStorage.getItem('previz:cam') || '{}'));
camState.on = false;
const saveCamState = () => localStorage.setItem('previz:cam', JSON.stringify({ aspect: camState.aspect, lens: camState.lens }));
let frameRect = null;

function buildStrips() {
  $('aspects').innerHTML = ASPECTS.map(([v, l]) => `<button data-a="${v}">${l}</button>`).join('');
  $('lenses').innerHTML = LENSES.map((mm) => `<button data-l="${mm}">${mm}<small>mm</small></button>`).join('');
  $('aspects').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { camState.aspect = b.dataset.a; saveCamState(); layoutCam(); } });
  $('lenses').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { camState.lens = +b.dataset.l; saveCamState(); layoutCam(); } });
}

function layoutCam() {
  if (!camState.on || !viewer) return;
  const W = innerWidth, H = innerHeight, a = parseFloat(camState.aspect);
  // the frame fills the space between the title / lens label (top) and the aspect + lens strips (bottom)
  const top = 100, bottom = H - $('aspects').getBoundingClientRect().top + 12, mx = Math.max(20, W * 0.03);
  const availW = W - 2 * mx, availH = Math.max(80, H - top - bottom);
  const fw = Math.min(availW, availH * a), fh = fw / a;
  const x = (W - fw) / 2, y = top + (availH - fh) / 2;
  frameRect = { x, y, w: fw, h: fh };
  Object.assign($('frame').style, { left: `${x}px`, top: `${y}px`, width: `${fw}px`, height: `${fh}px` });
  // Lens axis through the frame's centre: render the screen as a window into a larger, centred image
  // (three.js view offset). The lens's horizontal angle spans exactly the frame's width.
  const cx = x + fw / 2, cy = y + fh / 2;
  const fullW = 2 * Math.max(cx, W - cx), fullH = 2 * Math.max(cy, H - cy);
  const hf = 2 * Math.atan(SENSOR_W / (2 * camState.lens));
  const cam = viewer.camera;
  cam.fov = 2 * Math.atan(Math.tan(hf / 2) * fullH / fw) / DEG;
  cam.aspect = fullW / fullH;
  cam.setViewOffset(fullW, fullH, fullW / 2 - cx, fullH / 2 - cy, W, H);
  cam.updateProjectionMatrix();
  viewer.forceRenderNextFrame();
  const label = $('camLabel');
  const al = ASPECTS.find((p) => p[0] === camState.aspect)[1];
  label.innerHTML = `<b>${camState.lens}mm</b><span>${al.includes(':') ? al : `${al} : 1`}</span><em>Super 35 · 수평 화각 ${(hf / DEG).toFixed(0)}°</em>`;
  Object.assign(label.style, { left: `${x}px`, top: `${y - 34}px` });
  for (const b of $('aspects').children) b.setAttribute('aria-pressed', b.dataset.a === camState.aspect);
  for (const b of $('lenses').children) b.setAttribute('aria-pressed', +b.dataset.l === camState.lens);
  const sel = $('lenses').querySelector('[aria-pressed="true"]');
  if (sel) sel.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function enterCam() {
  camState.on = true;
  $('cam').hidden = false;
  $('camBtn').setAttribute('aria-pressed', 'true');
  layoutCam();
}
function exitCam() {
  camState.on = false;
  $('cam').hidden = true;
  $('camBtn').setAttribute('aria-pressed', 'false');
  if (viewer) {
    const cam = viewer.camera;
    cam.clearViewOffset(); cam.fov = baseFov; cam.aspect = innerWidth / innerHeight;
    cam.updateProjectionMatrix(); viewer.forceRenderNextFrame();
  }
}
function toggleCam() { if (camState.on) exitCam(); else if (ready) enterCam(); }
function stepLens(d) {
  const i = LENSES.indexOf(camState.lens);
  camState.lens = LENSES[THREE.MathUtils.clamp((i < 0 ? 5 : i) + d, 0, LENSES.length - 1)];
  saveCamState(); layoutCam();
}

// ================================================================= cover image + start view
function grab(w, h) {
  // draw one full-resolution frame and copy it right away (the WebGL buffer is cleared after it is shown)
  holdFull = true; setPixelRatio(MAX_RATIO);
  viewer.update(); viewer.render();
  const src = viewer.renderer.domElement, sx = src.width / innerWidth;
  let r = camState.on && frameRect ? { ...frameRect } : { x: 0, y: 0, w: innerWidth, h: innerHeight };
  const a = w / h;                                       // crop the region to the cover's 16:9
  if (r.w / r.h > a) { const nw = r.h * a; r.x += (r.w - nw) / 2; r.w = nw; } else { const nh = r.w / a; r.y += (r.h - nh) / 2; r.h = nh; }
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const g = c.getContext('2d');
  g.fillStyle = '#0d0d0d'; g.fillRect(0, 0, w, h);
  g.drawImage(src, r.x * sx, r.y * sx, r.w * sx, r.h * sx, 0, 0, w, h);
  holdFull = false;
  return new Promise((res) => c.toBlob(res, 'image/jpeg', 0.86));
}

async function saveCover({ auto = false } = {}) {
  if (!ready) return;
  try {
    const blob = await grab(640, 360);
    await api.putThumb(id, blob, auto);
    if (auto) { meta.thumb_auto = false; return; }
    const cam = viewer.camera; cam.getWorldDirection(fwd);
    const target = mode === 'orbit' ? viewer.controls.target.toArray() : cam.position.clone().addScaledVector(fwd, 5).toArray();
    meta.view = (await api.update(id, { view: { eye: cam.position.toArray(), target } })).view || meta.view;
    toast('지금 화면을 표지와 시작 시점으로 저장했습니다');
  } catch (e) {
    if (!auto) toast(e.status === 401 ? '라이브러리에서 업로드 키를 입력해야 저장할 수 있습니다' : `저장하지 못했습니다: ${e.message}`);
  }
}

// ================================================================= wiring
window.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLInputElement) return;
  if (LIB_KEYS.has(e.code)) e.stopImmediatePropagation();
  if (e.code === 'KeyC' && !e.ctrlKey && !e.metaKey) toggleCam();
  else if (e.code === 'Escape' && camState.on) exitCam();
  else if (camState.on && (e.code === 'ArrowLeft' || e.code === 'ArrowRight')) { stepLens(e.code === 'ArrowRight' ? 1 : -1); e.preventDefault(); }
  else if (e.code === 'KeyF' && !e.ctrlKey) toggleFull();
  else if (MOVE_KEYS.includes(e.code)) { keys.add(e.code); e.preventDefault(); }
}, true);
window.addEventListener('keyup', (e) => keys.delete(e.code));
window.addEventListener('blur', () => keys.clear());
window.addEventListener('resize', () => { if (camState.on) requestAnimationFrame(layoutCam); });

function toggleFull() { if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen().catch(() => {}); }
$('modeOrbit').addEventListener('click', () => setMode('orbit'));
$('qFull').addEventListener('click', () => switchQuality('full'));
$('qLite').addEventListener('click', () => switchQuality('lite'));
$('modeFly').addEventListener('click', () => setMode('fly'));
$('camBtn').addEventListener('click', toggleCam);
$('home').addEventListener('click', goHome);
$('cover').addEventListener('click', () => saveCover());
$('helpBtn').addEventListener('click', () => { $('help').hidden = !$('help').hidden; });
$('full').addEventListener('click', toggleFull);

let frames = 0, lastFps = performance.now(), lastTick = performance.now();
function tick() {
  const now = performance.now(), dt = Math.min((now - lastTick) / 1000, 0.1); lastTick = now;
  if (ready) { updateKeys(dt); keepLevel(); updateQuality(now); }
  frames++;
  if (now - lastFps > 1000) { $('fps').textContent = ready ? `${Math.round(frames * 1000 / (now - lastFps))} fps` : ''; frames = 0; lastFps = now; }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);

buildStrips();
setMode(mode);
setQualityButtons();
openScene();
window.__cam = { enter: enterCam, exit: exitCam, state: camState, layout: layoutCam };
