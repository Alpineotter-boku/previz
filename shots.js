// Saved camera angles ("컷"), like a director's viewfinder app (Artemis, Cadrage): in camera mode the shutter saves
// the frame as a numbered picture with an info bar (lens, aspect, camera height). The list on the right shows them;
// a click flies the camera back there with that lens and aspect. In the scene each shot is a camera marker: its
// number, which way it looks (the frame's corners), and a dashed line down to the floor with its height.
// Heights need the floor (one click on it); metres need the scale (two clicks on a known length).
// Stored with the scene: meta.shots [{ id, n, eye, target, lens, aspect, v }], meta.ground { y, scale, scale_set },
// pictures as shots/<id>.jpg.

const SENSOR_W = 24.89;                       // Super 35, as camera mode
const ASPECT_NAME = { '2.39': '2.39 : 1', '2.00': '2 : 1', '1.85': '1.85 : 1', '1.78': '16 : 9', '1.33': '4 : 3', '1.00': '1 : 1', '0.5625': '9 : 16' };
const ICON = '<svg viewBox="0 0 20 20"><rect x="2.5" y="3" width="9" height="6"/><rect x="2.5" y="11" width="9" height="6"/><path d="M14 6h4M14 14h4"/></svg>';
const pad2 = (n) => String(n).padStart(2, '0');
const uid = () => (Math.random().toString(36).slice(2) + '00000000').slice(0, 8);
const hfovDeg = (mm) => 2 * Math.atan(SENSOR_W / (2 * mm)) * 180 / Math.PI;
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function createShots({ root, ui, bar, meta, id, api, toast, getViewer, getCam, canWrite, cam }) {
  let shots = Array.isArray(meta.shots) ? meta.shots.slice() : [];
  let ground = meta.ground || null;
  let open = false, active = null, busy = false, picking = null, firstPoint = null, lastKey = '';

  // ---------------------------------------------------------------- DOM
  const canvas = document.createElement('canvas');
  canvas.className = 'shots-canvas';
  root.insertBefore(canvas, ui);
  const panel = document.createElement('aside');
  panel.className = 'shots'; panel.hidden = true;
  panel.innerHTML = `
    <div class="shots-head"><b>컷</b><span id="shotsCount"></span><button class="sun-x" title="닫기" aria-label="닫기">✕</button></div>
    <ol id="shotsList" class="shots-list"></ol>
    <p id="shotsEmpty" class="shots-empty">카메라 모드(C)에서 셔터를 누르면<br>지금 앵글이 번호와 함께 저장됩니다.</p>
    <div class="shots-ground">
      <p id="groundInfo"></p>
      <div class="shots-row" id="groundBtns"><button id="floorBtn" class="sun-chip">바닥 찍기</button><button id="scaleBtn" class="sun-chip">거리 맞추기</button></div>
    </div>`;
  root.appendChild(panel);
  const q = (s) => panel.querySelector(s);
  const shutter = document.createElement('button');
  shutter.className = 'shutter'; shutter.title = '이 앵글 저장 (Enter)'; shutter.setAttribute('aria-label', '이 앵글 저장');
  document.getElementById('cam').appendChild(shutter);
  const btn = document.createElement('button');
  btn.className = 'sse-controlButton pv-btn'; btn.id = 'shotsBtn'; btn.title = '컷 목록'; btn.innerHTML = ICON;
  bar.appendChild(btn);

  btn.addEventListener('click', () => setOpen(!open));
  q('.sun-x').addEventListener('click', () => setOpen(false));
  shutter.addEventListener('click', () => snap());
  q('#floorBtn').addEventListener('click', () => startPick('floor'));
  q('#scaleBtn').addEventListener('click', () => startPick('scale'));
  q('#shotsList').addEventListener('click', (e) => {
    const li = e.target.closest('li'); if (!li) return;
    const s = shots.find((x) => x.id === li.dataset.id); if (!s) return;
    if (e.target.closest('.shot-del')) remove(s);
    else if (e.target.closest('.shot-dl')) download(s);
    else go(s);
  });

  function setOpen(v) {
    open = v;
    panel.hidden = !open;
    btn.classList.toggle('pv-on', open);
    document.body.classList.toggle('shots-open', open);
    if (cam.state.on) cam.layout();
    redraw();
  }
  function redraw() { lastKey = ''; const v = getViewer(); if (v) v.app.renderNextFrame = true; }

  // ---------------------------------------------------------------- heights
  function height(eye) {
    if (!ground) return null;
    const h = (eye[1] - ground.y) * (ground.scale || 1);
    return ground.scale_set ? `${h.toFixed(2)} m` : `${h.toFixed(2)} 단위`;
  }

  // ---------------------------------------------------------------- list
  function renderList() {
    const w = canWrite();
    q('#shotsCount').textContent = shots.length ? `${shots.length}개` : '';
    q('#shotsEmpty').hidden = shots.length > 0;
    q('#shotsList').innerHTML = shots.map((s) => {
      const h = height(s.eye);
      return `<li data-id="${s.id}" class="${s.id === active ? 'on' : ''}">
        <button class="shot-img" title="컷 ${s.n}으로 이동"><img src="${esc(api.shotUrl(id, s))}" alt="컷 ${s.n}" loading="lazy"><b>${s.n}</b></button>
        <div class="shot-meta"><span>${s.lens}mm · ${ASPECT_NAME[s.aspect] || s.aspect}</span><span>${h ? `높이 ${h}` : ''}</span>
          <button class="shot-dl" title="이미지 받기" aria-label="이미지 받기">↓</button>${w ? '<button class="shot-del" title="지우기" aria-label="지우기">✕</button>' : ''}</div>
      </li>`;
    }).join('');
    q('#groundInfo').innerHTML = !ground ? '높이 기준: <b>바닥 미지정</b> — 바닥을 한 번 찍으면 카메라 높이가 표시됩니다.'
      : ground.scale_set ? `높이 기준: 바닥 지정됨 · 1단위 = ${(+ground.scale).toPrecision(3)} m`
      : '높이 기준: 바닥 지정됨 · <b>축척 미보정</b> — 길이를 아는 두 점(문 높이 등)을 찍으면 m로 표시됩니다.';
    q('#groundBtns').hidden = !w;
    q('#scaleBtn').disabled = !ground;
  }

  async function saveList(list) {
    const m = await api.update(id, { shots: list });
    shots = Array.isArray(m.shots) ? m.shots : list;
    meta.shots = shots;
    renderList(); redraw();
  }

  // ---------------------------------------------------------------- save a shot
  async function snap() {
    if (!cam.state.on || busy) return;
    if (!canWrite()) { toast('라이브러리에서 업로드 키를 입력해야 컷을 저장할 수 있습니다'); return; }
    busy = true;
    shutter.classList.add('busy');
    cam.flash();
    try {
      const s = { id: uid(), n: shots.reduce((m, x) => Math.max(m, x.n), 0) + 1, ...cam.currentView(), lens: cam.state.lens, aspect: cam.state.aspect, v: Date.now() };
      await api.putShot(id, s.id, await picture(s));
      await saveList([...shots, s]);
      active = s.id; renderList();
      if (!open) setOpen(true);
      toast(`컷 ${s.n} 저장했습니다`);
    } catch (e) {
      toast(e.status === 401 ? '라이브러리에서 업로드 키를 입력해야 저장할 수 있습니다' : `저장하지 못했습니다: ${e.message}`);
    } finally {
      busy = false; shutter.classList.remove('busy');
    }
  }

  /** The frame as the viewfinder shows it, with an info bar under it (number, lens, aspect, height, scene, time). */
  async function picture(s) {
    const r = cam.frameRect();
    const k = Math.min(1600 / Math.max(r.w, r.h), 4096 / r.W, 4096 / r.H);
    const full = await cam.grabCanvas(Math.round(r.W * k), Math.round(r.H * k));
    const cw = Math.round(r.w * k), ch = Math.round(r.h * k), u = cw / 1600, barH = Math.round(92 * u);
    const c = document.createElement('canvas'); c.width = cw; c.height = ch + barH;
    const g = c.getContext('2d');
    g.drawImage(full, Math.round(r.x * k), Math.round(r.y * k), cw, ch, 0, 0, cw, ch);
    g.fillStyle = '#0b0b0b'; g.fillRect(0, ch, cw, barH);
    const font = (px, w) => `${w} ${Math.round(px * u)}px Pretendard, -apple-system, "Segoe UI", "Malgun Gothic", sans-serif`;
    const mid = ch + barH / 2;
    g.textBaseline = 'middle'; g.textAlign = 'left';
    let x = 30 * u;
    const put = (text, f, color, gap) => { g.font = f; g.fillStyle = color; g.fillText(text, x, mid); x += g.measureText(text).width + gap * u; };
    put(`#${pad2(s.n)}`, font(46, 800), '#fff', 26);
    put(`${s.lens}mm`, font(32, 700), '#fff', 18);
    put(`${ASPECT_NAME[s.aspect] || s.aspect}  ·  Super 35  ·  수평 ${hfovDeg(s.lens).toFixed(0)}°`, font(21, 500), 'rgba(255,255,255,.62)', 0);
    const h = height(s.eye), d = new Date();
    g.textAlign = 'right';
    g.font = font(23, 650); g.fillStyle = '#fff';
    g.fillText(`카메라 높이 ${h || '—'}`, cw - 30 * u, mid - 13 * u);
    g.font = font(17, 500); g.fillStyle = 'rgba(255,255,255,.5)';
    g.fillText(`${meta.name}  ·  ${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`, cw - 30 * u, mid + 15 * u);
    return new Promise((res) => c.toBlob(res, 'image/jpeg', 0.9));
  }

  // ---------------------------------------------------------------- go to / delete / download
  function go(s) {
    const v = getViewer(); if (!v?.annotations) return;
    active = s.id;
    cam.state.aspect = s.aspect; cam.state.lens = s.lens;
    if (cam.state.on) cam.layout(); else cam.enter();
    // shortcut: the viewer's handle has no "fly to this pose", so lend it a one-off annotation (its hotspots are built
    // once at load, so none appears) and take it back; use a real API if a later supersplat-viewer adds one
    const anns = v.annotations;
    anns.push({ position: s.target, camera: { initial: { position: s.eye, target: s.target, fov: 60 } } });
    try { v.selectAnnotation(anns.length - 1); } finally { anns.pop(); v.state.selectedAnnotation = null; }
    renderList(); redraw();
  }
  async function remove(s) {
    if (!confirm(`컷 ${s.n}을 지울까요?`)) return;
    try { await saveList(shots.filter((x) => x.id !== s.id)); } catch (e) { toast(`지우지 못했습니다: ${e.message}`); }
  }
  async function download(s) {
    try {
      const blob = await (await fetch(api.shotUrl(id, s))).blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = `${meta.name}_컷${pad2(s.n)}.jpg`;
      a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    } catch (e) { toast(`받지 못했습니다: ${e.message}`); }
  }

  // ---------------------------------------------------------------- floor and scale: clicks on the scene
  function startPick(kind) {
    picking = kind; firstPoint = null;
    root.classList.add('pv-picking');
    toast(kind === 'floor' ? '바닥을 클릭하세요 (Esc: 취소)' : '길이를 아는 두 점 중 첫 점을 클릭하세요 (Esc: 취소)');
  }
  function stopPick() { picking = null; firstPoint = null; root.classList.remove('pv-picking'); }
  let down = null;
  // ours before the viewer's (capture on its root), so a pick click does not also orbit or fly
  for (const t of ['pointerdown', 'pointerup', 'click', 'dblclick']) {
    root.addEventListener(t, (e) => {
      if (!picking || e.target.tagName !== 'CANVAS') return;
      e.stopImmediatePropagation(); e.preventDefault();
      if (t === 'pointerdown') down = [e.clientX, e.clientY];
      if (t === 'pointerup' && down && Math.hypot(e.clientX - down[0], e.clientY - down[1]) < 6) pickAt(e);
    }, true);
  }
  window.addEventListener('keydown', (e) => { if (picking && e.code === 'Escape') { stopPick(); e.stopImmediatePropagation(); } }, true);

  async function pickAt(e) {
    const r = e.target.getBoundingClientRect();
    const hit = await getViewer()?.picker?.pickSurface((e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height);
    if (!hit) { toast('표면을 찾지 못했습니다. 조금 다른 곳을 클릭해 보세요'); return; }
    const p = [hit.position.x, hit.position.y, hit.position.z];
    if (picking === 'floor') {
      stopPick();
      return saveGround({ scale: 1, scale_set: false, ...(ground || {}), y: p[1] });
    }
    if (!firstPoint) { firstPoint = p; toast('이제 두 번째 점을 클릭하세요'); return; }
    const units = Math.hypot(p[0] - firstPoint[0], p[1] - firstPoint[1], p[2] - firstPoint[2]);
    stopPick();
    const m = parseFloat(String(prompt('찍은 두 점 사이의 실제 거리 (m)', '1') || '').replace(',', '.'));
    if (!(m > 0) || !(units > 1e-6)) return;
    saveGround({ ...ground, scale: m / units, scale_set: true });
  }
  async function saveGround(g) {
    try { const m = await api.update(id, { ground: g }); ground = m.ground || g; meta.ground = ground; toast('높이 기준을 저장했습니다'); }
    catch (e) { toast(`저장하지 못했습니다: ${e.message}`); }
    renderList(); redraw();
  }

  // ---------------------------------------------------------------- camera markers in the scene (each frame, after the lens)
  function draw() {
    const c = getCam();
    if (!c) return;
    const rect = canvas.getBoundingClientRect(), W = rect.width, H = rect.height, dpr = Math.min(2, window.devicePixelRatio || 1);
    const m = c.getWorldTransform().data, cc = c.camera;
    const key = [open, W, H, cc.fov, cc.projectionOffset?.x, cc.projectionOffset?.y, shots.length, active, ground?.y, ground?.scale, ...Array.from(m, (x) => x.toFixed(4))].join(',');
    if (key === lastKey) return;
    lastKey = key;
    if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) { canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr); }
    const g = canvas.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    if (!open || !shots.length) return;
    const pos = c.getPosition(), fw = c.forward, tmp = new pos.constructor(), out = new pos.constructor();
    const proj = (p) => {
      if ((p[0] - pos.x) * fw.x + (p[1] - pos.y) * fw.y + (p[2] - pos.z) * fw.z < 0.02) return null;
      tmp.set(p[0], p[1], p[2]); cc.worldToScreen(tmp, out);
      return [out.x, out.y];
    };
    const seg = (a, b) => { if (a && b) { g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); } };
    const text = (t, x, y, f, color) => { g.font = f; g.lineWidth = 3; g.strokeStyle = 'rgba(0,0,0,.6)'; g.strokeText(t, x, y); g.fillStyle = color; g.fillText(t, x, y); };
    const font = (px, w = 700) => `${w} ${px}px Pretendard, -apple-system, "Segoe UI", sans-serif`;
    const depth = 0.6 / ((ground && ground.scale_set && ground.scale) || 1);   // frame drawn 0.6 m in front of the lens
    for (const s of shots) {
      const e = s.eye;
      if (Math.hypot(e[0] - pos.x, e[1] - pos.y, e[2] - pos.z) < 0.03) continue;   // we are looking through it
      const f = norm(sub(s.target, e)), rt = norm(cross(f, [0, 1, 0])), up = cross(rt, f);
      const tx = Math.tan(hfovDeg(s.lens) * Math.PI / 360), ty = tx / parseFloat(s.aspect);
      const corner = (sx, sy) => proj(e.map((v, i) => v + depth * (f[i] + sx * tx * rt[i] + sy * ty * up[i])));
      const pe = proj(e), cs = [corner(-1, 1), corner(1, 1), corner(1, -1), corner(-1, -1)];
      const on = s.id === active, color = on ? '#ffcf4a' : '#fff';
      // height: dashed line down to the floor
      if (ground) {
        const foot = proj([e[0], ground.y, e[2]]);
        if (pe && foot) {
          g.strokeStyle = on ? 'rgba(255,207,74,.8)' : 'rgba(255,255,255,.6)'; g.lineWidth = 1.2; g.setLineDash([4, 4]);
          g.beginPath(); seg(pe, foot); g.stroke(); g.setLineDash([]);
          g.beginPath(); g.ellipse(foot[0], foot[1], 7, 3, 0, 0, 7); g.stroke();
          g.textAlign = 'left'; g.textBaseline = 'middle';
          text(height(e), (pe[0] + foot[0]) / 2 + 7, (pe[1] + foot[1]) / 2, font(11.5, 600), color);
        }
      }
      // which way it looks: lines to the frame's corners, the frame, a tick on its top edge
      g.strokeStyle = color; g.lineWidth = on ? 1.8 : 1.2;
      g.beginPath();
      for (const k of cs) seg(pe, k);
      for (let i = 0; i < 4; i++) seg(cs[i], cs[(i + 1) % 4]);
      g.stroke();
      if (cs[0] && cs[1]) { const mx = (cs[0][0] + cs[1][0]) / 2, my = (cs[0][1] + cs[1][1]) / 2; g.fillStyle = color; g.beginPath(); g.arc(mx, my, 2.5, 0, 7); g.fill(); }
      // the camera itself: a body with its number
      if (pe) {
        g.fillStyle = on ? '#ffcf4a' : 'rgba(20,20,20,.88)'; g.strokeStyle = color; g.lineWidth = 1.5;
        g.beginPath(); g.roundRect(pe[0] - 13, pe[1] - 10, 26, 20, 4); g.fill(); g.stroke();
        g.textAlign = 'center'; g.textBaseline = 'middle';
        g.font = font(12.5, 800); g.fillStyle = on ? '#111' : '#fff'; g.fillText(String(s.n), pe[0], pe[1] + 0.5);
      }
    }
  }
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const norm = (a) => { const l = Math.hypot(...a) || 1; return a.map((v) => v / l); };

  window.addEventListener('resize', redraw);
  renderList();
  if (shots.length) setOpen(true);
  return { draw, snap, setOpen, refresh: renderList, get open() { return open; }, get picking() { return !!picking; } };
}
