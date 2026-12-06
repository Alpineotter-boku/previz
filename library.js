// Scene library: list (thumbnails or rows), add PLY files (button or drag and drop), rename, delete.
// A PLY is converted here in the browser (vendor/st/convert-lod.js: SuperSplat's streamed LOD format) and only
// the converted files are sent; the PLY stays on this computer.
import * as api from './api.js';

const $ = (id) => document.getElementById(id);
const box = $('scenes');
let scenes = [];
let server = { backend: 'local', write: false, user: null };
const jobs = new Map();          // temp id -> { name, size, step, frac }
let layout = localStorage.getItem('previz:layout') || 'grid';
let pollT = 0;

const fmtCount = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}K` : String(n || 0));
const fmtSize = (b) => (!b ? '—' : b >= 1e9 ? `${(b / 1e9).toFixed(2)} GB` : `${Math.round(b / 1e6)} MB`);
const fmtDate = (s) => (s ? s.slice(0, 10).replace(/-/g, '.') : '');
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const viewerLink = (id) => `viewer.html?id=${encodeURIComponent(id)}`;

function setLayout(l) {
  layout = l;
  localStorage.setItem('previz:layout', l);
  $('asGrid').setAttribute('aria-pressed', l === 'grid');
  $('asList').setAttribute('aria-pressed', l === 'list');
  render();
}

function stateHtml(s) {
  if (s.status === 'ready') return '';
  if (s.status === 'error') return `<div class="state error">실패<br>${esc(s.error || '')}</div>`;
  const label = s.step || (s.status === 'uploading' ? '올리는 중' : s.status === 'queued' ? '변환 대기' : '변환 중');
  const f = s.progress || 0;
  return `<div class="state"><span>${esc(label)} ${Math.round(f * 100)}%</span><div class="pbar"><i style="width:${f * 100}%"></i></div></div>`;
}

function card(s) {
  const ready = s.status === 'ready';
  const tag = ready ? 'a' : 'div';
  const href = ready ? ` href="${viewerLink(s.id)}"` : '';
  const sub = ready ? `${fmtCount(s.splats)} 스플랫 · ${fmtSize(s.light_size)} · ${fmtDate(s.created)}` : `${fmtSize(s.source_size)} · ${fmtDate(s.created)}`;
  const menu = s.temp || !canManage(s) ? '<span></span>' : '<button class="more" title="더 보기" aria-label="더 보기">⋯</button>';
  return `<${tag} class="card" data-id="${esc(s.id)}"${href}>
    <div class="thumb">${s.thumb ? `<img src="${esc(api.url(s.thumb))}" alt="" loading="lazy">` : ''}${ready ? `<span class="badge">${fmtCount(s.splats)}</span>` : ''}${stateHtml(s)}</div>
    <div class="meta"><h3 title="${esc(s.name)}">${esc(s.name)}</h3><p class="sub">${sub}</p></div>
    <span class="col">${ready ? `${fmtCount(s.splats)} 스플랫` : '—'}</span>
    <span class="col size">${ready ? fmtSize(s.light_size) : fmtSize(s.source_size)}</span>
    <span class="col date">${fmtDate(s.created)}</span>
    ${menu}
  </${tag}>`;
}

function render() {
  const temp = [...jobs.entries()].map(([id, j]) => ({ id, temp: true, name: j.name, source_size: j.size, status: 'uploading', step: j.step, progress: j.frac, created: new Date().toISOString() }));
  // a scene being uploaded by this tab is shown by its job card only
  const busy = new Set([...jobs.values()].map((j) => j.sceneId).filter(Boolean));
  const all = [...temp, ...scenes.filter((s) => !busy.has(s.id))];
  $('count').textContent = all.length ? `${all.length}개 장면` : '';
  if (!all.length) {
    box.className = 'wrap scenes';
    box.innerHTML = `<div class="empty"><h3>아직 장면이 없습니다</h3><p>3DGS <b>.ply</b> 파일을 이 창에 끌어다 놓거나 <b>PLY 올리기</b>를 누르세요.</p>
      <label class="btn primary">PLY 올리기<input type="file" accept=".ply" multiple hidden></label></div>`;
    box.querySelector('input').addEventListener('change', onPick);
    return;
  }
  box.className = `wrap scenes ${layout}`;
  box.innerHTML = (layout === 'list' ? '<div class="list-head"><span></span><span>이름</span><span>스플랫</span><span>크기</span><span>올린 날짜</span><span></span></div>' : '') + all.map(card).join('');
}

async function refresh() {
  try { scenes = await api.list(); } catch (e) { toast('장면 목록을 불러올 수 없습니다 (서버 연결 확인)'); return; }
  render();
  clearTimeout(pollT);
  if (scenes.some((s) => s.status === 'queued' || s.status === 'converting')) pollT = setTimeout(refresh, 1000);
}

// ------------------------------------------------------------------ accounts: approved people only; the guest looks
const me = () => server.user;
/** rename / delete: who uploaded it (scenes from before accounts: the admin), or the admin */
const canManage = (s) => server.write && (me().admin || (s.owner || 'admin') === me().id);
async function checkServer() {
  try { server = await api.info(); } catch (e) { server = { backend: '?', write: false, user: null }; }
  $('where').textContent = server.backend === 'cloud' ? '온라인 라이브러리' : server.backend === 'local' ? '이 컴퓨터의 라이브러리' : '서버에 연결할 수 없음';
  const u = me();
  $('authBox').hidden = !!u; $('libMain').hidden = !u;
  document.body.classList.toggle('can-upload', !!server.write);
  $('who').innerHTML = !u ? '' : `<b class="who-name">${esc(u.name)}${u.role ? ` · ${esc(u.role)}` : ''}</b>`
    + (u.admin ? '<button class="linkbtn" data-a="users">회원 관리</button>' : '')
    + (u.guest ? '' : '<button class="linkbtn" data-a="pw">비밀번호 바꾸기</button>')
    + '<button class="linkbtn" data-a="logout">로그아웃</button>';
}
function ensureWrite() {
  if (!server.write) toast('손님 계정은 둘러보기만 할 수 있습니다');
  return server.write;
}
$('who').addEventListener('click', async (e) => {
  const a = e.target.dataset.a;
  if (a === 'logout') { api.logout(); location.reload(); }
  if (a === 'pw') { $('pwForm').reset(); $('pwDlg').showModal(); }
  if (a === 'users') { await renderUsers(); $('usersDlg').showModal(); }
});
for (const b of document.querySelectorAll('.auth-tabs button')) {
  b.addEventListener('click', () => {
    for (const x of document.querySelectorAll('.auth-tabs button')) x.setAttribute('aria-pressed', x === b);
    $('loginForm').hidden = b.dataset.tab !== 'login'; $('signupForm').hidden = b.dataset.tab !== 'signup';
  });
}
$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try { await api.login(f.get('id').trim().toLowerCase(), f.get('password')); } catch (err) { toast(err.message); return; }
  const after = sessionStorage.getItem('previz:after');           // came from a viewer link that needed a login
  if (after) { sessionStorage.removeItem('previz:after'); location.href = after; return; }
  await checkServer(); setLayout(layout); refresh();
});
$('signupForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  if (f.password !== f.password2) { toast('비밀번호 확인이 맞지 않습니다'); return; }
  try { await api.signup({ ...f, id: f.id.trim().toLowerCase() }); } catch (err) { toast(err.message); return; }
  e.target.reset();
  document.querySelector('.auth-tabs [data-tab=login]').click();
  toast('가입 신청을 보냈습니다. 관리자가 승인하면 로그인할 수 있습니다');
});
$('pwForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  if (f.new !== f.new2) { toast('새 비밀번호 확인이 맞지 않습니다'); return; }
  try { await api.changePassword(f.old, f.new); $('pwDlg').close(); toast('비밀번호를 바꿨습니다'); } catch (err) { toast(err.message); }
});
$('pwForm').querySelector('[data-close]').addEventListener('click', () => $('pwDlg').close());
async function renderUsers() {
  let list = [];
  try { list = await api.users(); } catch (err) { toast(err.message); }
  $('usersList').innerHTML = list.map((u) => `<div class="user-row" data-id="${esc(u.id)}">
    <div><b>${esc(u.name)}</b> <span>${esc(u.id)}${u.role ? ` · ${esc(u.role)}` : ''}${u.project ? ` · ${esc(u.project)}` : ''}</span></div>
    ${u.admin ? '<em>관리자</em>' : u.guest ? '<em>손님</em>' : u.status === 'pending'
      ? '<em class="pending">승인 대기</em><button type="button" class="btn primary" data-s="ok">승인</button><button type="button" class="btn" data-s="del">거절</button>'
      : '<em>승인됨</em><button type="button" class="btn" data-s="pending">보류</button><button type="button" class="btn" data-s="del">삭제</button>'}</div>`).join('') || '<p>계정이 없습니다</p>';
}
$('usersList').addEventListener('click', async (e) => {
  const s = e.target.dataset.s, row = e.target.closest('.user-row');
  if (!s || !row) return;
  const uid = row.dataset.id;
  try {
    if (s === 'del') { if (!confirm(`'${uid}' 계정을 지울까요? (그 사람의 설계는 남습니다)`)) return; await api.removeUser(uid); }
    else await api.setUserStatus(uid, s);
  } catch (err) { toast(err.message); }
  renderUsers();
});

// ------------------------------------------------------------------ add a PLY: convert here, send the converted files
// src: { file } or, for automated checks, { url } of a PLY on a server that answers Range requests
function convertInWorker(src, onProgress) {
  return new Promise((resolve, reject) => {
    const w = new Worker('vendor/st/convert-lod.js', { type: 'module' });
    w.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'progress') onProgress(m.frac, m.step);
      else { w.terminate(); if (m.type === 'done') resolve(m); else reject(new Error(m.message)); }
    };
    w.onerror = (e) => { w.terminate(); reject(new Error(e.message || '변환 오류')); };
    w.postMessage({ ...src, base: new URL('./', location.href).href });
  });
}

async function addFile(file, src = { file }) {
  if (!/\.ply$/i.test(file.name)) { toast(`${file.name}: .ply 파일만 올릴 수 있습니다`); return; }
  const tid = `job-${Math.random().toString(36).slice(2)}`;
  const job = { name: file.name.replace(/\.ply$/i, ''), size: file.size, step: '변환 중', frac: 0 };
  jobs.set(tid, job);
  render();
  let lastDraw = 0;
  const draw = () => { const now = performance.now(); if (now - lastDraw > 200) { lastDraw = now; render(); } };
  try {
    const r = await convertInWorker(src, (f, step) => { job.frac = f; job.step = step; draw(); });
    job.step = '올리는 중'; job.frac = 0; render();
    await api.uploadScene({
      name: job.name, fileName: file.name, files: r.files, thumb: r.thumb,
      info: { ...r.info, source_size: file.size },
    }, (f) => { job.frac = f; draw(); });
  } catch (e) {
    toast(`${file.name}: ${e.message || e}`);
  } finally {
    jobs.delete(tid);
    await refresh();
  }
}
async function addAll(files) {
  files = files.filter((f) => /\.ply$/i.test(f.name));
  if (!files.length || !(await ensureWrite())) return;
  for (const f of files) await addFile(f);         // one at a time: each needs memory for its converted copy
}
function onPick(e) { addAll([...e.target.files]); e.target.value = ''; }
window.__addFile = addFile;     // for automated checks
window.__addUrl = (url, size) => addFile({ name: decodeURIComponent(url.split('/').pop()), size }, { url: new URL(url, location.href).href });

$('file').addEventListener('change', onPick);
let depth = 0;
window.addEventListener('dragenter', (e) => { e.preventDefault(); if (++depth === 1) document.body.classList.add('dragging'); });
window.addEventListener('dragleave', (e) => { e.preventDefault(); if (--depth <= 0) { depth = 0; document.body.classList.remove('dragging'); } });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault(); depth = 0; document.body.classList.remove('dragging');
  const files = [...(e.dataTransfer.files || [])];
  if (files.length && !files.some((f) => /\.ply$/i.test(f.name))) toast('.ply 파일만 올릴 수 있습니다');
  addAll(files);
});
window.addEventListener('beforeunload', (e) => { if (jobs.size) { e.preventDefault(); e.returnValue = ''; } });

// ------------------------------------------------------------------ menu: rename / delete
let menu = null;
function closeMenu() { if (menu) { menu.remove(); menu = null; } }
box.addEventListener('click', (e) => {
  const btn = e.target.closest('.more');
  if (!btn) return;
  e.preventDefault(); e.stopPropagation();
  const id = btn.closest('.card').dataset.id, s = scenes.find((x) => x.id === id);
  closeMenu();
  menu = document.createElement('div');
  menu.className = 'menu';
  menu.innerHTML = `${s.status === 'ready' ? '<button data-a="open">열기</button>' : ''}<button data-a="rename">이름 바꾸기</button><button data-a="delete" class="danger">삭제</button>`;
  document.body.appendChild(menu);
  const r = btn.getBoundingClientRect();
  menu.style.left = `${Math.min(r.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 8)}px`;
  menu.style.top = `${r.bottom + 4}px`;
  menu.addEventListener('click', async (ev) => {
    const a = ev.target.dataset.a; closeMenu();
    if (a === 'open') { location.href = viewerLink(id); return; }
    if (!a || !(await ensureWrite())) return;
    try {
      if (a === 'rename') {
        const name = prompt('새 이름', s.name);
        if (name && name.trim()) { await api.update(id, { name }); refresh(); }
      }
      if (a === 'delete') {
        const where = server.backend === 'local' ? '\n(파일은 library/_trash 폴더로 옮겨져 다시 꺼낼 수 있습니다)' : '\n온라인 저장소에서 지워지며 되돌릴 수 없습니다.';
        if (confirm(`'${s.name}' 장면을 삭제할까요?${where}`)) { await api.remove(id); refresh(); }
      }
    } catch (err) { toast(err.message || String(err)); }
  });
});
document.addEventListener('click', (e) => { if (menu && !menu.contains(e.target)) closeMenu(); });
window.addEventListener('scroll', closeMenu, { passive: true });

let toastT = 0;
function toast(text) {
  let t = document.querySelector('.toast');
  if (!t) { t = document.createElement('div'); t.className = 'toast'; document.body.appendChild(t); }
  t.textContent = text; t.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, 4000);
}

$('asGrid').addEventListener('click', () => setLayout('grid'));
$('asList').addEventListener('click', () => setLayout('list'));
await checkServer();
if (me()) { setLayout(layout); refresh(); }
