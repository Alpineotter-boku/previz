// Scene viewer: the SuperSplat viewer itself (PlayCanvas, MIT; vendor/pc) on a library scene, streamed level by
// level like superspl.at (LOD), with its controls, settings and VR. On top of it:
//  - a camera mode that works like a director's viewfinder (Cadrage, Artemis): pick an aspect ratio and a lens,
//    the screen shows exactly that frame
//  - saved camera angles with their camera markers (shots.js), the sun path (sun.js), plan / side / quarter views (plan.js),
//    set design in the plan view: cameras, people and their blocking, notes (design.js)
//  - the scene name, back to the library, and (with the upload key) "this view as cover and start view"
import { createViewer } from './vendor/pc/viewer.js';
import { defaultSettings } from './vendor/pc/settings.js';
import * as api from './api.js';
import { createSun } from './sun.js';
import { createShots } from './shots.js';
import { createPlan } from './plan.js';
import { createDesign } from './design.js';
import { LEVEL0, levelDesign, levelPoint } from './geo.js';
import { PROJECTION_PERSPECTIVE } from 'playcanvas';

const $ = (id) => document.getElementById(id);
const id = new URLSearchParams(location.search).get('id');
let meta = null, viewer = null, camEntity = null, canWrite = false, sun = null, shots = null, plan = null, design = null;
// whose design is open (?d=<account>, mine by default) and the share link's key (?k=); canDesign: may I edit it
const qs = new URLSearchParams(location.search);
let me = null, dOwner = qs.get('d'), doc = null, canDesign = false;
const dKey = qs.get('k') || '';

// ================================================================= small helpers
const fmtCount = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}K` : String(n || 0));
let toastT = 0;
function toast(text) { const t = $('toast'); t.textContent = text; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, 2600); }
function message(text, error = false) { $('loadText').textContent = text || ''; $('loadText').classList.toggle('error', error); }

const ICON = {
  cam: '<svg viewBox="0 0 20 20"><rect x="2" y="6" width="11" height="9"/><path d="M13 9l5-3v9l-5-3"/><circle cx="5.5" cy="3.5" r="1.8"/><circle cx="10" cy="3.5" r="1.8"/></svg>',
  eye: '<svg viewBox="0 0 20 20"><path d="M1.5 10s3-5.5 8.5-5.5 8.5 5.5 8.5 5.5-3 5.5-8.5 5.5S1.5 10 1.5 10z"/><circle cx="10" cy="10" r="2.6"/></svg>',
  cover: '<svg viewBox="0 0 20 20"><rect x="2.5" y="4" width="15" height="12"/><path d="M2.5 13l4-4 3 3 3-3 5 5"/><circle cx="13.5" cy="7.5" r="1.2"/></svg>',
};

// ================================================================= open the scene
async function openScene() {
  if (!id) { message('장면이 지정되지 않았습니다', true); return; }
  const info = await api.info().catch(() => ({}));
  me = info.user || null; canWrite = !!info.write;
  if (!me && !dKey) { sessionStorage.setItem('previz:after', location.href); location.replace('./'); return; }   // log in first
  try { meta = await api.get(id); } catch (e) { meta = null; }
  if (!meta) { message('장면을 찾을 수 없습니다', true); return; }
  if (meta.status !== 'ready') { message('아직 올리는 중입니다. 라이브러리에서 끝난 뒤 열어 주세요', true); return; }
  document.title = `${meta.name} — Previz`;
  $('name').textContent = meta.name;
  const levels = meta.lod_counts ? ` · ${meta.lod_counts.length}단계` : '';
  $('sub').textContent = `${fmtCount(meta.splats)} 스플랫${levels} · ${Math.round((meta.light_size || 0) / 1e6)} MB`;
  if (meta.format !== 'lod') { message('첫 버전 형식(.splat)의 장면입니다. 원본 PLY를 다시 올려 주세요', true); return; }
  await loadDesign();

  const settings = defaultSettings();
  const v = meta.view || {};
  if (v.eye && v.target) settings.cameras = [{ initial: { position: v.eye, target: v.target, fov: settings.cameras?.[0]?.initial?.fov || 75 } }];

  viewer = await createViewer({
    container: $('viewer'),
    settings,
    contentUrl: api.url(meta.file),
    posterUrl: meta.thumb ? api.url(meta.thumb) : undefined,
    noanim: true,                      // no camera animation: the start view, still, until you move
    lang: 'ko',
  });
  window.__viewer = viewer;
  // no "gaming controls": WASD turns them on (and the browser remembers), then every click locks and hides the cursor
  const noGaming = () => { if (viewer.state.gamingControls) queueMicrotask(() => { viewer.state.gamingControls = false; }); };
  viewer.events.on('gamingControls:changed', noGaming); noGaming();
  // never lock the pointer: each WASD keydown turns gaming controls on for a moment and its lock request would end
  // the mouse drag in progress (lost pointer capture), so you could not turn while moving with the button held
  viewer.app.graphicsDevice.canvas.requestPointerLock = () => {};
  viewer.app.on('update', findSplat);                              // the level goes on the splats as soon as they exist
  viewer.events.on('picker:ready', (pk) => { viewer.picker = pk; });   // not on the handle: shots.js picks the floor with it
  mountOverlays();
  viewer.events.on('loaded:changed', (loaded) => {
    if (!loaded) return;
    camEntity = viewer.app.root.findByName('camera');
    // runs after the viewer has placed the camera each frame: camera mode sets the lens and the frame's offset
    if (plan) viewer.app.on('update', plan.apply);                  // plan view: its own camera, and the compass
    viewer.app.on('update', applyLens);
    viewer.app.on('update', applyForced);                           // a shot's own pose, while its picture renders
    if (sun) viewer.app.on('update', sun.draw);                    // after the lens: draws with this frame's camera
    if (shots) viewer.app.on('update', shots.draw);
    if (design) viewer.app.on('update', design.draw);
    // a few frames of fresh overlays after the view changes (plan / camera mode): the camera settles over frames
    let viewKey = '', burst = 0;
    viewer.app.on('update', () => {
      const k = `${plan?.on}${camState.on}`;
      if (k !== viewKey) { viewKey = k; burst = 30; }
      if (burst > 0) { burst--; shots?.redraw(); design?.redraw(); }
    });
    window.__viewerReady = true;
    if (meta.thumb_auto && canWrite) autoCover();
  });
}

// ================================================================= what is drawn over the scene (eye button)
const MARKS = [['cam', '카메라'], ['person', '인물'], ['path', '동선'], ['text', '메모'], ['arrow', '화살표'], ['ruler', '자'], ['area', '영역']];
const marks = Object.fromEntries(MARKS.map(([k]) => [k, true]));
/** the eye button opens a list: 모두 보기 (all on / off) and a tick for each kind */
function mountMarks(root, btn) {
  const pop = document.createElement('div');
  pop.className = 'marks-pop'; pop.hidden = true;
  pop.innerHTML = '<label class="mk-all"><input type="checkbox" data-k="all" checked> 모두 보기</label>'
    + MARKS.map(([k, t]) => `<label><input type="checkbox" data-k="${k}" checked> ${t}</label>`).join('');
  root.appendChild(pop);
  const boxes = [...pop.querySelectorAll('input')], all = boxes[0];
  pop.addEventListener('change', (e) => {
    const k = e.target.dataset.k;
    if (k === 'all') for (const [m] of MARKS) marks[m] = all.checked;
    else marks[k] = e.target.checked;
    for (const b of boxes.slice(1)) b.checked = marks[b.dataset.k];
    const on = MARKS.filter(([m]) => marks[m]).length;
    all.checked = on === MARKS.length; all.indeterminate = on > 0 && on < MARKS.length;
    btn.classList.toggle('pv-on', on > 0);
    shots?.redraw(); design?.redraw();
  });
  for (const t of ['keydown', 'keyup']) pop.addEventListener(t, (e) => e.stopPropagation());
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    pop.hidden = !pop.hidden;
    if (pop.hidden) return;
    const r = btn.getBoundingClientRect(), rr = root.getBoundingClientRect();
    pop.style.right = `${Math.max(8, rr.right - r.right - 40)}px`;
    pop.style.bottom = `${rr.bottom - r.top + 8}px`;
  });
  document.addEventListener('pointerdown', (e) => { if (!pop.hidden && !pop.contains(e.target) && e.target !== btn && !btn.contains(e.target)) pop.hidden = true; });
}

/** Our overlays inside the viewer (so they stay in fullscreen), and our buttons in its toolbar. */
function mountOverlays() {
  const root = $('viewer').querySelector('.sse-viewer') || $('viewer');
  const ui = root.querySelector('.sse-ui');
  root.insertBefore($('cam'), ui);                                  // under the viewer's controls, over the scene
  for (const el of [...$('overlays').children]) root.appendChild(el);
  const bar = root.querySelector('.sse-buttonsContainer');
  if (!bar) return;
  const group = document.createElement('div');
  group.className = 'sse-buttonGroup';
  group.innerHTML = `<button id="camBtn" class="sse-controlButton pv-btn" title="카메라 모드 (C)">${ICON.cam}</button>`
    + `<button id="coverBtn" class="sse-controlButton pv-btn" title="지금 화면을 표지·시작 시점으로" hidden>${ICON.cover}</button>`
    + `<button id="marksBtn" class="sse-controlButton pv-btn pv-on" title="화면에 보일 것 고르기 (카메라·인물·메모)">${ICON.eye}</button>`;
  const spacer = bar.querySelector('.sse-spacer');
  bar.insertBefore(group, spacer ? spacer.nextSibling : bar.firstChild);
  $('camBtn').addEventListener('click', toggleCam);
  $('coverBtn').addEventListener('click', () => saveCover());
  // annotations on / off: just the space when wanted
  mountMarks(root, $('marksBtn'));
  $('coverBtn').hidden = !canWrite;
  // shots, people and notes are saved into the open design; the rest (start view, geo, ground) into the scene
  const dapi = {
    ...api,
    update: (sid, ch) => ('shots' in ch || 'people' in ch || 'notes' in ch ? api.saveDesign(sid, dOwner, dKey, ch) : api.update(sid, ch)),
    putShot: (sid, shid, blob) => api.putDesignShot(sid, dOwner, dKey, shid, blob),
    shotUrl: (sid, s) => api.designShotUrl(sid, dOwner, s),
  };
  sun = createSun({
    root, ui, bar: group, meta, id, api, toast,
    getViewer: () => viewer, getCam: () => camEntity, canWrite: () => canWrite, getGround: () => shots?.ground,
  });
  window.__sun = sun;
  shots = createShots({
    root, ui, bar: group, meta, id, api: dapi, toast,
    getViewer: () => viewer, getCam: () => camEntity, canWrite: () => canDesign, getGeo: () => sun.geo,
    linkParams: () => ({ d: dOwner || '', k: dKey || doc?.share?.key || '' }),
    cam: { state: camState, enter: enterCam, layout: layoutCam, currentView, flash, renderPose },
    drawPeople: (g, proj) => design?.drawPeople(g, proj), marks, setLevel, calib: sun.calib,
  });
  window.__shots = shots;
  // phones: one floating panel at a time (viewer.css "phones"), and the shot list waits for a tap
  const phone = () => matchMedia('(max-width: 640px), (max-height: 500px)').matches;
  if (phone()) shots.setOpen(false);
  $('sunBtn').addEventListener('click', () => { if (phone() && sun.on) shots.setOpen(false); });
  $('calibBtn').addEventListener('click', () => { if (phone() && sun.calibOpen) shots.setOpen(false); });
  $('shotsBtn').addEventListener('click', () => { if (phone() && shots.open) { sun.toggle(false); sun.setCalib(false); } });
  plan = createPlan({
    root, ui, bar: group, id, toast, getViewer: () => viewer, getCam: () => camEntity, getGeo: () => sun.geo, getGround: () => shots.ground,
    onEnter: () => { exitCam(); if (sun.on) sun.toggle(false); },
  });
  window.__plan = plan;
  design = createDesign({
    root, ui, id, meta, api: dapi, toast, getViewer: () => viewer, getCam: () => camEntity, canWrite: () => canDesign,
    plan, shots, cam: camState, marks, capturing: () => !!forced,
  });
  plan.setHandler(design.handle);
  window.__design = design;
}

// ================================================================= level: a tilted capture set upright (ground.level, shots.js)
let splat = null, splatBase = null, levelNow = null;
function findSplat() {
  if (splat) return;
  splat = viewer.app.root.findByName('gsplat');
  if (!splat) return;
  splatBase = { rot: splat.getLocalRotation().clone(), pos: splat.getLocalPosition().clone() };
  setLevel(levelNow || meta.ground?.level || LEVEL0);
}
/** put the level L [qx, qy, qz, qw, tx, ty, tz] on the splats (also the preview while levelling) */
function setLevel(L) {
  levelNow = L;
  if (!splat) return;
  const r = splatBase.rot.clone(), p = levelPoint(L, [splatBase.pos.x, splatBase.pos.y, splatBase.pos.z]);
  splat.setLocalRotation(r.set(L[0], L[1], L[2], L[3]).mul(splatBase.rot));
  splat.setLocalPosition(p[0], p[1], p[2]);
  viewer.app.renderNextFrame = true;
}

// ================================================================= designs: whose, switch, share
async function loadDesign() {
  if (!dOwner && me && !me.guest) dOwner = me.id;
  if (dOwner) {
    try { doc = await api.getDesign(id, dOwner, dKey); } catch (e) { doc = null; toast(e.status === 403 ? '이 설계를 볼 권한이 없습니다' : `설계를 불러오지 못했습니다: ${e.message}`); }
  }
  canDesign = !!doc?.can_edit;
  // drawn before the scene was levelled (or levelled again): move its points along, and save that when allowed
  const lv = doc && levelDesign(doc, meta.ground?.level);
  if (lv) {
    Object.assign(doc, lv);
    if (canDesign) api.saveDesign(id, dOwner, dKey, { ...lv, level: meta.ground?.level || null }).catch((e) => toast(`설계를 새 수평에 맞춰 저장하지 못했습니다: ${e.message}`));
  }
  Object.assign(meta, { shots: doc?.shots || [], people: doc?.people || [], notes: doc?.notes || [] });
  renderDesignBar();
}
function renderDesignBar() {
  const bar = $('designBar');
  const who = doc ? (doc.is_owner ? '내 설계' : `${esc(doc.owner_name)}${doc.owner_role ? ` · ${esc(doc.owner_role)}` : ''}의 설계`) : '설계 없음';
  bar.innerHTML = `<span>${who}${doc && !doc.can_edit ? ' <em>보기 전용</em>' : ''}</span>`
    + (me ? '<button data-a="list">설계 바꾸기 ▾</button>' : '')
    + (doc?.is_owner ? '<button data-a="share">공유</button>' : '')
    + '<button data-a="map" title="모든 카메라 위치를 위성지도에 표시합니다. 링크를 스태프와 공유하세요">현장 지도</button>'
    + '<button data-a="ar" title="휴대폰 카메라 화면에 설계(카메라 · 인물 · 메모)를 겹쳐 봅니다">현장 AR</button>';
  bar.hidden = false;
}
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const designUrl = (owner, k = '') => {
  const u = new URL(location.href); u.search = '';
  u.searchParams.set('id', id); u.searchParams.set('d', owner); if (k) u.searchParams.set('k', k);
  const a = qs.get('api'); if (a != null) u.searchParams.set('api', a);
  return u.href;
};
$('designBar').addEventListener('click', async (e) => {
  const a = e.target.closest('button')?.dataset.a;
  if (a === 'list') {
    let list = [];
    try { list = await api.designs(id); } catch (err) { toast(err.message); return; }
    if (me && !me.guest && !list.some((x) => x.mine)) list.unshift({ owner: me.id, mine: true, shots: 0, people: 0, notes: 0, can_edit: true });
    const pop = $('designList');
    pop.innerHTML = list.map((x) => `<a href="${esc(designUrl(x.owner))}" class="${x.owner === dOwner ? 'on' : ''}"><b>${x.mine ? '내 설계' : esc(x.owner_name)}</b>
      <span>${x.mine ? '' : `${esc(x.owner_role || '')} · `}컷 ${x.shots} · 인물 ${x.people} · 메모 ${x.notes}${x.can_edit ? '' : ' · 보기 전용'}</span></a>`).join('')
      || '<p>열 수 있는 설계가 없습니다</p>';
    pop.hidden = !pop.hidden;
  }
  if (a === 'share') openShare();
  if (a === 'map' || a === 'ar') shots?.openField(`${a}.html`);
});
document.addEventListener('pointerdown', (e) => { const p = $('designList'); if (!p.hidden && !p.contains(e.target) && !$('designBar').contains(e.target)) p.hidden = true; });
function openShare() {
  const sh = doc.share, d = document.createElement('div');
  d.className = 'pv-ask pv-share';
  d.innerHTML = `<p>설계 공유</p>
    <label>링크가 있는 사람<select name="link">
      <option value="none">열 수 없음 (아래 아이디만)</option><option value="view">누구나 보기만</option><option value="edit">누구나 편집</option></select></label>
    <label>편집할 수 있는 아이디 <small>쉼표로 나눠 적기</small><input name="editors" value="${esc(sh.editors.map((x) => x.id).join(', '))}" placeholder="예: kim, lee" autocapitalize="off"></label>
    <small class="pv-share-who">${sh.editors.length ? `지금 편집 가능: ${sh.editors.map((x) => `${esc(x.name)}(${esc(x.id)})`).join(', ')}` : '아직 편집할 수 있는 사람이 없습니다. 기본은 나만 고칠 수 있습니다.'}</small>
    <div><button data-k="copy">링크 복사</button><button data-k="close">닫기</button><button data-k="save" class="main">저장</button></div>`;
  d.querySelector('select').value = sh.link;
  d.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Escape') d.remove(); });
  d.addEventListener('click', async (e) => {
    const k = e.target.dataset.k;
    if (k === 'close') d.remove();
    if (k === 'copy') {
      try { await navigator.clipboard.writeText(designUrl(dOwner, doc.share.key)); toast(doc.share.link === 'none' ? '링크를 복사했습니다 (링크 공유가 꺼져 있어 지정한 아이디만 열 수 있습니다)' : '링크를 복사했습니다'); }
      catch (err) { prompt('링크를 복사하세요', designUrl(dOwner, doc.share.key)); }
    }
    if (k === 'save') {
      const editors = d.querySelector('[name=editors]').value.split(/[\s,]+/).filter(Boolean);
      try {
        const r = await api.saveDesign(id, dOwner, '', { share: { link: d.querySelector('select').value, editors } });
        doc.share = r.share;
        const dropped = editors.filter((x) => !r.share.editors.some((y) => y.id === x.toLowerCase()));
        toast(dropped.length ? `저장했습니다. 없거나 승인되지 않은 아이디는 뺐습니다: ${dropped.join(', ')}` : '공유 설정을 저장했습니다');
        d.remove();
      } catch (err) { toast(err.message); }
    }
  });
  document.querySelector('.sse-viewer')?.appendChild(d) || document.body.appendChild(d);
  d.querySelector('select').focus();
}

// ================================================================= camera mode (viewfinder)
// One sensor for now: Super 35 (24.89 mm wide), the usual cinema format. Lens mm -> horizontal angle of the frame.
const SENSOR_W = 24.89;
const ASPECTS = [['2.39', '2.39'], ['2.00', '2:1'], ['1.85', '1.85'], ['1.78', '16:9'], ['1.33', '4:3'], ['1.00', '1:1'], ['0.5625', '9:16']];
const LENSES = [14, 18, 21, 25, 32, 35, 40, 50, 65, 75, 85, 100, 135, 150, 200];
const DEG = Math.PI / 180;
const camState = Object.assign({ on: false, aspect: '2.39', lens: 35 }, JSON.parse(localStorage.getItem('previz:cam') || '{}'));
camState.on = false;
const saveCamState = () => localStorage.setItem('previz:cam', JSON.stringify({ aspect: camState.aspect, lens: camState.lens }));
const lens = { fov: 0, ox: 0, oy: 0 };          // vertical fov of the whole view, and the lens axis offset (clip space)
let frameRect = null;                            // the frame on screen (CSS px in the viewer) and the viewer's size
const SHOTS_W = 262;                             // the shot list on the right (viewer.css .shots), kept clear of the frame

function buildStrips() {
  $('aspects').innerHTML = ASPECTS.map(([v, l]) => `<button data-a="${v}">${l}</button>`).join('');
  $('lenses').innerHTML = LENSES.map((mm) => `<button data-l="${mm}">${mm}<small>mm</small></button>`).join('');
  $('aspects').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { camState.aspect = b.dataset.a; saveCamState(); layoutCam(); } });
  $('lenses').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { camState.lens = +b.dataset.l; saveCamState(); layoutCam(); } });
}

function layoutCam() {
  if (!camState.on) return;
  const box = $('viewer').getBoundingClientRect(), W = box.width, H = box.height, a = parseFloat(camState.aspect);
  // short landscape screens (phones turned sideways): aspects down the left edge, lenses down the right,
  // label inside the frame, no title, so the frame gets nearly the whole height
  const compact = W > H && H < 560;
  $('cam').classList.toggle('compact', compact);
  document.body.classList.toggle('cam-compact', compact);
  let top, bottom, mx;
  if (compact) {
    const tb = $('camBtn') ? $('camBtn').getBoundingClientRect().top - box.top : H - 56;
    const left = $('aspects').getBoundingClientRect().right - box.left, right = box.right - $('lenses').getBoundingClientRect().left;
    top = 8; bottom = H - tb + 6; mx = Math.max(left, right) + 8;
  } else {
    // the frame fills the space between the title / lens label (top) and the aspect + lens strips (bottom)
    top = 100; bottom = H - ($('aspects').getBoundingClientRect().top - box.top) + 12; mx = Math.max(20, W * 0.03);
  }
  // right of the frame: the shutter (viewer.css .shutter), and the shot list when it is open
  const rp = compact ? 0 : 84 + (document.body.classList.contains('shots-open') ? SHOTS_W : 0);
  const availW = W - 2 * mx - rp, availH = Math.max(80, H - top - bottom);
  const fw = Math.min(availW, availH * a), fh = fw / a;
  const x = (W - rp - fw) / 2, y = top + (availH - fh) / 2;
  frameRect = { x, y, w: fw, h: fh, W, H };
  Object.assign($('frame').style, { left: `${x}px`, top: `${y}px`, width: `${fw}px`, height: `${fh}px` });
  // the lens's horizontal angle spans exactly the frame's width, its axis through the frame's centre
  const hf = 2 * Math.atan(SENSOR_W / (2 * camState.lens));
  const f = (fw / 2) / Math.tan(hf / 2);                    // focal length in CSS pixels
  lens.fov = 2 * Math.atan((H / 2) / f) / DEG;
  lens.ox = (x + fw / 2 - W / 2) / (W / 2);
  lens.oy = -(y + fh / 2 - H / 2) / (H / 2);
  const label = $('camLabel');
  const al = ASPECTS.find((p) => p[0] === camState.aspect)[1];
  label.innerHTML = `<b>${camState.lens}mm</b><span>${al.includes(':') ? al : `${al} : 1`}</span><em>Super 35 · 수평 화각 ${(hf / DEG).toFixed(0)}°</em>`;
  Object.assign(label.style, compact ? { left: `${x + 10}px`, top: `${y + 6}px` } : { left: `${x}px`, top: `${y - 34}px` });
  for (const b of $('aspects').children) b.setAttribute('aria-pressed', b.dataset.a === camState.aspect);
  for (const b of $('lenses').children) b.setAttribute('aria-pressed', +b.dataset.l === camState.lens);
  const sel = $('lenses').querySelector('[aria-pressed="true"]');
  if (sel) sel.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (viewer) viewer.app.renderNextFrame = true;
}

/** After the viewer has set its camera for this frame: in camera mode, our lens and frame offset instead. */
function applyLens() {
  if (!camEntity || !camState.on || viewer.app.xr?.active) return;
  const c = camEntity.camera;
  c.horizontalFov = false;
  c.fov = lens.fov;
  const off = c.projectionOffset;
  if (off.x !== -lens.ox || off.y !== -lens.oy) { off.set(-lens.ox, -lens.oy); c.projectionOffset = off; }
}

function enterCam() {
  if (!camEntity) return;
  plan?.exit();
  camState.on = true;
  $('cam').hidden = false;
  $('camBtn')?.classList.add('pv-on');
  layoutCam();
}
function exitCam() {
  camState.on = false;
  $('cam').hidden = true;
  document.body.classList.remove('cam-compact');
  $('camBtn')?.classList.remove('pv-on');
  if (camEntity) { const off = camEntity.camera.projectionOffset; off.set(0, 0); camEntity.camera.projectionOffset = off; }
  if (viewer) viewer.app.renderNextFrame = true;             // the viewer puts its own fov back next frame
}
function toggleCam() { if (camState.on) exitCam(); else enterCam(); }
function stepLens(d) {
  const i = LENSES.indexOf(camState.lens);
  camState.lens = LENSES[Math.min(LENSES.length - 1, Math.max(0, (i < 0 ? 5 : i) + d))];
  saveCamState(); layoutCam();
}

// ================================================================= cover image + start view
// ================================================================= a shot's picture from its own pose
let forced = null;                 // { eye, target, lens, aspect } while renderPose runs
/** After everything else this frame: the camera at the forced pose, plain perspective with that lens. */
function applyForced() {
  if (!forced || !camEntity) return;
  const c = camEntity.camera, a = parseFloat(forced.aspect);
  camEntity.setPosition(forced.eye[0], forced.eye[1], forced.eye[2]);
  camEntity.lookAt(forced.target[0], forced.target[1], forced.target[2]);
  c.projection = PROJECTION_PERSPECTIVE;
  c.horizontalFov = false;
  c.fov = 2 * Math.atan(Math.tan(Math.atan(SENSOR_W / (2 * forced.lens))) / a) / DEG;
  const off = c.projectionOffset; off.set(0, 0); c.projectionOffset = off;
  c.nearClip = 0.02; c.farClip = 2000;
}
/** Render a pose offscreen (1600 px on the long side) and return the canvas; the screen keeps its own view. */
async function renderPose(pose) {
  const a = parseFloat(pose.aspect), w = a >= 1 ? 1600 : Math.round(1600 * a), h = Math.round(w / a);
  forced = pose;
  viewer.app.renderNextFrame = true;
  try { return await grab(w, h); } finally { forced = null; viewer.app.renderNextFrame = true; }
}

async function grab(w, h) {
  // the viewer renders one frame offscreen at this size (supersampled), with this frame's lens
  const r = await viewer.captureFrame({ width: w, height: h });
  const bytes = Uint8Array.from(atob(r.data), (c) => c.charCodeAt(0));
  const c = document.createElement('canvas'); c.width = r.width; c.height = r.height;
  c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(bytes.buffer, 0, r.width * r.height * 4), r.width, r.height), 0, 0);
  return c;
}
const jpeg = (c) => new Promise((res) => c.toBlob(res, 'image/jpeg', 0.86));
function flash() { const f = $('frame'); f.classList.remove('flash'); void f.offsetWidth; f.classList.add('flash'); }

function currentView() {
  const p = camEntity.getPosition(), f = camEntity.forward, mv = meta.view || {};
  // keep the old start view's distance to its target, so orbiting still turns around something sensible
  const d = mv.eye && mv.target ? Math.max(1, Math.hypot(mv.target[0] - mv.eye[0], mv.target[1] - mv.eye[1], mv.target[2] - mv.eye[2])) : 5;
  const r4 = (v) => Math.round(v * 1e4) / 1e4;
  return { eye: [p.x, p.y, p.z].map(r4), target: [p.x + f.x * d, p.y + f.y * d, p.z + f.z * d].map(r4) };
}

async function saveCover({ auto = false } = {}) {
  if (!camEntity) return;
  try {
    const blob = await jpeg(await grab(640, 360));
    await api.putThumb(id, blob, auto);
    if (auto) { meta.thumb_auto = false; return; }
    meta.view = (await api.update(id, { view: currentView() })).view || meta.view;
    toast('지금 화면을 표지와 시작 시점으로 저장했습니다');
  } catch (e) {
    if (!auto) toast(e.status === 401 || e.status === 403 ? '로그인한 회원만 표지를 바꿀 수 있습니다' : `저장하지 못했습니다: ${e.message}`);
  }
}

/** First open: replace the converter's rough cover with a real render, once the detail has streamed in. */
function autoCover() {
  let waited = 0;
  const tick = () => {
    waited += 500;
    if (viewer.state.progress >= 100 || waited > 20000) setTimeout(() => saveCover({ auto: true }), 2500);
    else setTimeout(tick, 500);
  };
  tick();
}

// ================================================================= wiring
window.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLInputElement || e.ctrlKey || e.metaKey || e.altKey) return;
  // ours first (capture), so the viewer does not also act on them
  if (e.code === 'KeyC') { toggleCam(); e.stopImmediatePropagation(); }
  else if (e.code === 'Enter' && camState.on && shots && !(e.target instanceof HTMLButtonElement)) { shots.snap(); e.preventDefault(); e.stopImmediatePropagation(); }
  else if (e.code === 'Escape' && camState.on && !shots?.picking && !document.pointerLockElement) { exitCam(); e.stopImmediatePropagation(); }
  else if (camState.on && (e.code === 'ArrowLeft' || e.code === 'ArrowRight')) {
    stepLens(e.code === 'ArrowRight' ? 1 : -1); e.preventDefault(); e.stopImmediatePropagation();
  }
}, true);
// back (top left): one step back — plan view or camera mode to the normal view, then to the library
document.querySelector('.back').addEventListener('click', (e) => {
  if (plan?.on) { e.preventDefault(); plan.exit(); }
  else if (camState.on) { e.preventDefault(); exitCam(); }
});
window.addEventListener('resize', () => { if (camState.on) requestAnimationFrame(layoutCam); });
document.addEventListener('fullscreenchange', () => { if (camState.on) requestAnimationFrame(layoutCam); });

buildStrips();
openScene().catch((e) => { console.error(e); message(`열 수 없습니다: ${e && e.message ? e.message : e}`, true); });
window.__cam = { enter: enterCam, exit: exitCam, state: camState, layout: layoutCam, lens };
