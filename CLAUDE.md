# Previz Studio — notes for working on this repo (any computer)

A previz tool for 3DGS scenes: upload a .ply, browse a library (thumbnails / list), view it like superspl.at,
frame shots with a camera mode (aspect + lens mm), and see the sun's path over the scene.
Talk to the owner in Korean; keep UI text Korean.

- Live site: https://alpineotter-boku.github.io/previz/ (GitHub Pages, branch `main`, root)
- Online library API: https://previz-api.filmbybok.workers.dev (Cloudflare Worker `previz-api` + R2 bucket `previz-scenes`)
- Pushing to `main` deploys the site. Commit / push only when the owner asks ("올려줘", "push it").

## How it fits together

| Piece | What it does |
|---|---|
| index.html · library.js · style.css | library page: list, upload, rename, delete |
| vendor/st/convert-lod.js (from tools/convert-lod.src.js) | PLY → SuperSplat LOD + SOG, **in the browser** (Web Worker, WebGPU decimation). Only the converted files are uploaded |
| viewer.html · viewer.js · viewer.css | the SuperSplat viewer (`@playcanvas/supersplat-viewer`, PlayCanvas) + our camera mode, cover save, sun button |
| shots.js | saved camera angles ("컷"): shutter in camera mode (after entering a shot from the list: overwrite / new / cancel), label + colour (editable), list on the right, camera markers with height, GPS → Naver map; the info bar is drawn at download |
| (viewer.js) | eye button in the toolbar: a list of what is drawn (모두 보기 + 카메라 / 인물 / 동선 / 메모 / 화살표 / 자 / 영역); shot pictures still include people |
| plan.js | 평면도 (P; side / quarter views were removed for now): orthographic top camera cut at a height, north up (turnable), pan / zoom; compass bottom left |
| design.js | set design in the plan view: edit / add cameras (move, lock, boom, pan, tilt, aim handle), people (silhouette + blocking path), notes (text, arrow, ruler, area); click = drag, double-click = edit; Ctrl+Z / Ctrl+Shift+Z undo (people, notes, shot poses; not adding / deleting cameras) |
| people3d.js | people's bodies as cut-outs in the PlayCanvas scene (turn to the camera about the vertical; alpha-test, so they write depth and splats in front hide them). Names, paths and the plan view stay 2D in design.js; shot pictures get bodies from the render, names drawn on |
| map.html · map.js · map.css | field map for the crew (Leaflet + Esri imagery, read only): cameras with view wedges, people, notes; Google / Naver links, copy coordinates |
| ar.html · ar.js · ar.css | field AR for phones (Safari / Chrome, no app; from the field map): camera video + gyro / compass, design drawn at real size from a chosen standing spot (camera, person, text note, GPS); turning follows, walking does not; drag sideways = compass correction |
| sun.js · geo.js | sun path overlay; GPS from original video/photo (read locally, never uploaded); NOAA sun position |
| api.js · config.js | one API for both backends; config picks local (`''` on localhost) or the Worker |
| server.py | local backend on http://localhost:8090 (`library/` folder, gitignored; `PREVIZ_LIB` points it elsewhere for tests) |
| worker/worker.js | online backend (R2), accounts and designs. `worker/dev.mjs` runs it locally with a folder as R2 (port 8787) |
| tools/build.mjs | rebuilds vendor/ from `_deps/node_modules` (gitignored) |

Accounts: users/<uid>.json {id, pass (PBKDF2), name, role, project, status pending|ok, admin?, guest?} (local: library/_users/).
Sign-up waits for the admin (회원 관리 on the library page). guest / guest looks only. Login token: HMAC-signed (Worker: UPLOAD_KEY
or SESSION_SECRET; local: library/_secret), sent as Authorization: Bearer. Scenes: any approved account uploads; rename / delete =
meta.owner (old scenes: admin) or the admin; geo / ground / start view / cover = any approved account.

Designs (one per account per scene): scenes/<id>/designs/<uid>.json {owner, key, share {link none|view|edit, editors [uid]},
shots, people, notes, updated} + designs/<uid>/shots/<sid>.jpg. Owner and named editors edit; the link (viewer.html?id&d=<uid>&k=<key>)
views or edits as share.link says; the admin views all. Old scenes' meta shots/people/notes move to the owner's (admin) design
on first read. Whole lists are saved: two editors at once overwrite each other (shortcut in worker.js).

Scene meta (meta.json): name, splats, lod_counts, light_size, view {eye, target} (start view), thumb, owner,
format 'lod', geo {lat, lon, north, north_set, date, time, source} (north may be saved before lat / lon: check Number.isFinite(geo.lat)), ground (below). In a design:
shots [{id, n (label, e.g. "3" or "3A"), color, eye, target, lens, aspect, v (saved at, ms)}] (pictures = the frame only, designs/<uid>/shots/<id>.jpg;
images of shots dropped from the list are deleted), ground {y, scale (m per scene unit, default 1 = scene units are metres), scale_set,
anchor [x, z] (scene point at geo lat/lon; default origin), level [qx,qy,qz,qw,tx,ty,tz] (turn + move put on the splats to set a tilted capture upright: 3 floor points or a pillar, previewed; viewer.js setLevel)}. A design keeps the level its points were drawn under (doc.level); geo.js levelDesign moves them on load (viewer saves it). Shot GPS = geo + north + scale + anchor (geo.js sceneToGps).
people [{id, name, color, h (m), sex m|f, at, path [[x,y,z]…]}], notes [{id, kind text|arrow|ruler|area, color, text, pts}]; shots may have locked.

## Run on a new computer

```
git clone https://github.com/Alpineotter-boku/previz.git
cd previz
python server.py            # any Python 3, no packages; then http://localhost:8090
```
- The local library starts empty (scenes in `library/` stay on the computer that made them). The online library is shared.
- Only to change the converter or update PlayCanvas: `mkdir _deps; cd _deps; npm init -y; npm install playcanvas@2.24.3 @playcanvas/splat-transform@3.13.1 @playcanvas/supersplat-viewer@1.44.0 esbuild@0.25.12`, then `node tools/build.mjs` from the repo root.
- Try the online setup locally: `ADMIN_PASSWORD=... node worker/dev.mjs` and open `http://localhost:8090/?api=http://localhost:8787`.

## Keep it movable (owner plans to leave GitHub Pages for paid hosting)

- The front end stays plain static files with relative paths: no build step for pages, no `/previz/` base path, no GitHub-only features.
- Host names live only in config.js (`ONLINE`). Never hard-code the Worker or Pages URL elsewhere.
- Storage goes through the Worker's small API (api.js) and plain R2 keys (`scenes/<id>/...`), so the data can be copied to any S3-compatible store and server.py / worker.js can be ported.
- New features: no lock-in to one vendor's special service unless the owner agrees.

## Things that bite

- **worker/worker.js changes need a manual redeploy**: Cloudflare dashboard → Workers & Pages → previz-api → Edit code → paste the whole file → Deploy. Tell the owner every time it changes (copy it to their clipboard if on their machine).
- Worker secrets `UPLOAD_KEY` (now signs login tokens) and `ADMIN_PASSWORD` (first password of "admin") are never written anywhere
  in the repo or notes. Locally the first login as admin sets its password (or env PREVIZ_ADMIN_PASSWORD).
- Orientation: PLYs are converted so the viewer (which turns non-SOG content by Euler 0,0,180) shows them upright.
  splat-transform's `processSource` applies its action list **last entry first**: `[[0,0,180], UP_EULER[up]]` = Rz180 · U · original.
- SH bands are dropped (filterBands 0): palette k-means for SH is far too slow in the browser.
- World up in the viewer is +Y. North in a scene = heading `geo.north` (deg): north = (sin θ, 0, −cos θ), east = (cos θ, 0, sin θ).
- Camera mode moves the lens axis to the frame centre with `camera.projectionOffset` and sets a vertical fov each frame after the viewer's own update.
- Files are CRLF in the working copy (core.autocrlf), except worker/worker.js (LF). In node edit scripts normalise `\r\n` first.
  Writing regexes through a bash heredoc + JS template literal eats backslashes (`\d` → `d`): use the Edit tool for those lines.
- Node's `fs.openAsBlob` reports wrong sizes for files over 8 GB; in tests read with `fs.readSync` instead.
- The viewer's handle (createViewer) has no picker or "fly to pose": the picker comes from the `picker:ready` event,
  and shots.js flies to a shot by lending `viewer.annotations` a one-off annotation (shortcut, see the comment there).
- Plan view overrides the camera pose / projection each frame after the viewer's update (like camera mode) and swallows
  pointer / wheel / move keys in capture on the viewer root; exit restores PROJECTION_PERSPECTIVE and the viewer re-applies its pose.
- Shot pictures are rendered from the shot's own pose (viewer.js renderPose: a forced pose applied last in 'update', then
  captureFrame), with people drawn in (design.drawPeople + shots.js projector). Edits save the local list without taking
  the server's reply (a slow reply would undo newer edits).
- Field map tiles: Esri World Imagery is free for non-commercial use only (shortcut comment in map.js) — swap before paid work.
- Naver map: desktop https://map.naver.com/p/search/<lat>,<lon> (pin at the point); phones try nmap://place?lat&lng&name&appname first.
- WASD puts the viewer in fly mode with pointer lock: clicks go to the canvas until Esc.
- Never modify the owner's original PLY / video files; tests use hard links under `_test/` (gitignored).

## Where things stand (2026-12-09)

Done 2026-12-09 (live, checked by the owner): 장면 보정 panel (folding menus, red north arrow dragged on the floor, opens
together with the sun panel), cut list cleaned up, turning with the mouse while moving with WASD.
Not checked: dragging the north arrow by touch on a phone.

Done and live:
- PlayCanvas switch (LOD/SOG streaming); Gangnam 8.7M splats: 2 GB PLY → 203 MB, converted in ~2 min, ~48 fps on Intel Xe.
- Camera mode: 7 aspects, 14–200 mm (Super 35); landscape phones get side strips.
- Sun path: Insta360 .insv GPS works (Seoul Forest 024/025/026 have GPS, 023 has none); north set by hand.
- Shots (컷) with overwrite, plan view (top only; side / quarter views removed for now), set design (cameras, people m/f + blocking,
  notes), undo, eye-button list of what is drawn, field map.
- Accounts + per-account designs with sharing (2026-12-06), checked online by the owner: ADMIN_PASSWORD secret set, Worker deployed.

Not yet checked:
- Phone video (.mov/.mp4 ISO 6709) and photo (EXIF) GPS reading with real files.
- On a real iPhone (camera mode landscape, sun panel).
- The online library may still hold an old-format (.splat) scene that the new viewer can't open; re-upload its PLY.

Ideas / next:
- Sign-up notification to the owner (owner still deciding): email through Resend (free, API key as a Worker secret; the owner's
  address also as a secret, never in the repo) or a Telegram bot. SMS needs a paid Korean sender + registered number: not advised.
- Two editors on one design overwrite each other (whole lists saved); merge per item if it bites.
- VR: the SuperSplat viewer has WebXR (`viewer.startXR`); try on a Quest browser first, Unity only if needed.
- Automatic north: match the Insta360 GPS track (thousands of fixes) with the capture's camera path.
- The browser uses the Intel GPU on the owner's laptop; Windows graphics setting → browser "high performance" uses the RTX.
