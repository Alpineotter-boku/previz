"""Previz studio — local server: the pages, and the scene library API on this computer.

usage: python server.py [port]          then open http://localhost:8090

It speaks the same API as the online library (worker/worker.js on Cloudflare R2; see api.js), so the pages work
the same here and on GitHub Pages. The browser converts a PLY itself (vendor/st/convert-lod.js) into SuperSplat's
streamed LOD format and sends those files one by one; this server only stores.

Library on disk: library/<id>/
  scene/         lod-meta.json + <level>_<n>/ folders of SOG files: what the viewer streams
  thumb.jpg      cover image
  meta.json      name, sizes, splat counts, status, start view, shots (saved camera angles), ground
  shots/<sid>.jpg  one saved camera angle (frame + info bar)
  scene.splat    scenes from the first version (a single light file; the viewer asks for a new upload)
Deleting moves a scene to library/_trash (not erased).
"""
import http.server
import json
import os
import random
import re
import shutil
import socketserver
import sys
import threading
import time
import urllib.parse

ROOT = os.path.dirname(os.path.abspath(__file__))
LIB = os.path.join(ROOT, "library")
TRASH = os.path.join(LIB, "_trash")
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8090
PART_SIZE = 50 * 1024 * 1024
FILE_MAX = 95 * 1024 * 1024            # one file of a scene (the online Worker takes up to 100 MB a request)
os.makedirs(LIB, exist_ok=True)

LOCK = threading.Lock()


def meta_path(sid):
    return os.path.join(LIB, sid, "meta.json")


def read_meta(sid):
    try:
        with open(meta_path(sid), encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def write_meta(sid, **changes):
    with LOCK:
        m = read_meta(sid) or {}
        m.update(changes)
        tmp = meta_path(sid) + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(m, f, ensure_ascii=False, indent=1)
        os.replace(tmp, meta_path(sid))
        return m


def public(m):
    sid = m["id"]
    thumb = os.path.join(LIB, sid, "thumb.jpg")
    m = {k: v for k, v in m.items() if k != "upload"}
    m["thumb"] = f"files/{sid}/thumb.jpg?v={int(os.path.getmtime(thumb))}" if os.path.exists(thumb) else None
    ready = m.get("status") == "ready"
    m["file"] = (f"files/{sid}/scene/lod-meta.json" if m.get("format") == "lod" else f"files/{sid}/scene.splat") if ready else None
    return m


def new_id():
    return time.strftime("%Y%m%d-%H%M%S") + "-" + "".join(random.choices("abcdefghjkmnpqrstuvwxyz23456789", k=4))


def valid_id(sid):
    return bool(sid) and sid != "_trash" and all(ch.isalnum() or ch == "-" for ch in sid) and os.path.isdir(os.path.join(LIB, sid))


# a scene's own files: lod-meta.json and <level>_<n>/<name>.webp|json, nothing else
SCENE_FILE = re.compile(r"^(lod-meta.json|[0-9]{1,3}_[0-9]{1,6}/[a-z0-9_]{1,40}.(webp|json))$", re.I)
SHOT_ID = re.compile(r"^[a-z0-9]{4,12}$")


def tidy_on_start():
    for sid in sorted(os.listdir(LIB)):
        m = read_meta(sid) if sid != "_trash" else None
        if not m:
            continue
        if m.get("status") in ("uploading", "queued", "converting"):
            write_meta(sid, status="error", error="업로드가 끝나지 않았습니다")


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map,
                      ".js": "text/javascript", ".mjs": "text/javascript", ".webp": "image/webp", ".wasm": "application/wasm", ".json": "application/json", ".splat": "application/octet-stream", ".ply": "application/octet-stream"}

    def __init__(self, *a, **k):
        super().__init__(*a, directory=ROOT, **k)

    def log_message(self, fmt, *args):
        if "/api/" not in (self.path or ""):
            super().log_message(fmt, *args)

    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _parts(self):
        u = urllib.parse.urlparse(self.path)
        return [urllib.parse.unquote(p) for p in u.path.split("/") if p], urllib.parse.parse_qs(u.query)

    def _body(self, limit):
        n = int(self.headers.get("Content-Length") or 0)
        if n > limit:
            raise ValueError("too large")
        return self.rfile.read(n) if n > 0 else b""

    # --------------------------------------------------------------- GET
    def do_GET(self):
        parts, _ = self._parts()
        if parts == ["api", "info"]:
            return self._json({"backend": "local", "write": True})
        if parts[:2] == ["api", "scenes"]:
            if len(parts) == 2:
                items = []
                for sid in os.listdir(LIB):
                    m = read_meta(sid) if sid != "_trash" else None
                    if m:
                        items.append(public(m))
                items.sort(key=lambda m: m.get("created", ""), reverse=True)
                return self._json(items)
            if len(parts) == 3 and valid_id(parts[2]) and read_meta(parts[2]):
                return self._json(public(read_meta(parts[2])))
            return self._json({"error": "없는 장면"}, 404)
        if parts[:1] == ["files"] and len(parts) >= 3 and valid_id(parts[1]):
            rest = "/".join(parts[2:])
            shot = len(parts) == 4 and parts[2] == "shots" and parts[3].endswith(".jpg") and SHOT_ID.match(parts[3][:-4])
            if rest in ("scene.splat", "thumb.jpg") or shot or (parts[2] == "scene" and SCENE_FILE.match("/".join(parts[3:]))):
                self.path = f"/library/{parts[1]}/{rest}"
                return super().do_GET()
            return self.send_error(404)
        if parts[:1] == ["library"]:
            return self.send_error(404)
        if self.headers.get("Range", "").startswith("bytes=") and self._range():
            return
        return super().do_GET()

    def _range(self):
        """One byte range of a static file (lets a page read a big local file in pieces)."""
        path = self.translate_path(self.path)
        if not os.path.isfile(path):
            return False
        size = os.path.getsize(path)
        a, _, b = self.headers["Range"][6:].split(",")[0].partition("-")
        try:
            start, end = (int(a), int(b) if b else size - 1) if a else (size - int(b), size - 1)
        except ValueError:
            return False
        if start < 0 or start >= size or end < start:
            self.send_response(416)
            self.send_header("Content-Range", f"bytes */{size}")
            self.end_headers()
            return True
        end = min(end, size - 1)
        self.send_response(206)
        self.send_header("Content-Type", self.guess_type(path))
        self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.send_header("Content-Length", str(end - start + 1))
        self.end_headers()
        with open(path, "rb") as f:
            f.seek(start)
            left = end - start + 1
            while left > 0:
                chunk = f.read(min(left, 1 << 20))
                if not chunk:
                    break
                self.wfile.write(chunk)
                left -= len(chunk)
        return True

    # --------------------------------------------------------------- uploads
    def do_PUT(self):
        parts, qs = self._parts()
        if len(parts) == 5 and parts[:2] == ["api", "scenes"] and parts[3] == "parts" and valid_id(parts[2]):
            sid, n = parts[2], int(parts[4])
            try:
                body = self._body(PART_SIZE + 1024)
            except ValueError:
                return self._json({"error": "조각이 너무 큽니다"}, 413)
            p = os.path.join(LIB, sid, f"part-{n:05d}")
            with open(p + ".tmp", "wb") as f:
                f.write(body)
            os.replace(p + ".tmp", p)
            return self._json({"n": n, "etag": f"{n}-{len(body)}"})
        if len(parts) >= 5 and parts[:2] == ["api", "scenes"] and parts[3] == "files" and valid_id(parts[2]):
            rel = "/".join(parts[4:])
            if not SCENE_FILE.match(rel):
                return self._json({"error": "장면 파일 이름이 아닙니다"}, 400)
            try:
                body = self._body(FILE_MAX)
            except ValueError:
                return self._json({"error": "파일이 너무 큽니다"}, 413)
            p = os.path.join(LIB, parts[2], "scene", *rel.split("/"))
            os.makedirs(os.path.dirname(p), exist_ok=True)
            with open(p + ".tmp", "wb") as f:
                f.write(body)
            os.replace(p + ".tmp", p)
            return self._json({"path": rel, "size": len(body)})
        return self.send_error(404)

    # --------------------------------------------------------------- create / finish / edit
    def do_POST(self):
        parts, qs = self._parts()
        if parts == ["api", "scenes"]:
            try:
                req = json.loads(self._body(1 << 20) or b"{}")
            except ValueError:
                return self._json({"error": "JSON 오류"}, 400)
            sid = new_id()
            os.makedirs(os.path.join(LIB, sid))
            info = req.get("info") if isinstance(req.get("info"), dict) else {}
            m = write_meta(sid, **{k: v for k, v in info.items() if k in INFO_KEYS}, id=sid,
                           name=str(req.get("name") or "scene")[:120], file_name=str(req.get("file_name") or "")[:200],
                           created=time.strftime("%Y-%m-%dT%H:%M:%S"), status="uploading", thumb_auto=True)
            return self._json({**public(m), "part_size": PART_SIZE})
        if parts[:2] != ["api", "scenes"] or len(parts) < 3 or not valid_id(parts[2]):
            return self.send_error(404)
        sid = parts[2]
        if len(parts) == 4 and parts[3] == "complete":
            req = json.loads(self._body(4 << 20) or b"{}")
            d = os.path.join(LIB, sid)
            if "files" in req:                                     # a streamed LOD scene, sent file by file
                names = [str(x) for x in req.get("files") or []]
                if "lod-meta.json" not in names or not all(SCENE_FILE.match(x) and os.path.isfile(os.path.join(d, "scene", *x.split("/"))) for x in names):
                    return self._json({"error": "빠진 파일이 있습니다"}, 400)
                size = sum(os.path.getsize(os.path.join(d, "scene", *x.split("/"))) for x in names)
                return self._json(public(write_meta(sid, status="ready", format="lod", light_size=size, files=len(names))))
            ns = sorted(int(p["n"]) for p in req.get("parts", []))
            if not ns or ns != list(range(1, len(ns) + 1)) or not all(os.path.exists(os.path.join(d, f"part-{n:05d}")) for n in ns):
                return self._json({"error": "빠진 조각이 있습니다"}, 400)
            with open(os.path.join(d, "scene.splat.tmp"), "wb") as out:
                for n in ns:
                    p = os.path.join(d, f"part-{n:05d}")
                    with open(p, "rb") as f:
                        shutil.copyfileobj(f, out, 8 << 20)
            for n in ns:
                os.remove(os.path.join(d, f"part-{n:05d}"))
            os.replace(os.path.join(d, "scene.splat.tmp"), os.path.join(d, "scene.splat"))
            size = os.path.getsize(os.path.join(d, "scene.splat"))
            return self._json(public(write_meta(sid, status="ready", light_size=size)))
        if len(parts) == 5 and parts[3] == "shots" and SHOT_ID.match(parts[4]):
            body = self._body(8 << 20)
            if not body.startswith(b"\xff\xd8"):
                return self._json({"error": "JPEG가 아닙니다"}, 400)
            os.makedirs(os.path.join(LIB, sid, "shots"), exist_ok=True)
            with open(os.path.join(LIB, sid, "shots", parts[4] + ".jpg"), "wb") as f:
                f.write(body)
            return self._json({"ok": True})
        if len(parts) == 4 and parts[3] == "thumb":
            body = self._body(8 << 20)
            if not body.startswith(b"\xff\xd8"):
                return self._json({"error": "JPEG가 아닙니다"}, 400)
            m = read_meta(sid) or {}
            if qs.get("auto") == ["1"] and not m.get("thumb_auto", True):
                return self._json(public(m))                       # a cover was chosen already: keep it
            with open(os.path.join(LIB, sid, "thumb.jpg"), "wb") as f:
                f.write(body)
            # the upload's rough cover may still be replaced by the viewer's first render
            first = qs.get("auto") != ["1"] and m.get("status") == "uploading"
            return self._json(public(write_meta(sid, thumb_auto=first)))
        try:
            req = json.loads(self._body(1 << 20) or b"{}")
        except ValueError:
            return self._json({"error": "JSON 오류"}, 400)
        changes = {}
        if isinstance(req.get("name"), str) and req["name"].strip():
            changes["name"] = req["name"].strip()[:120]
        if isinstance(req.get("view"), dict):
            v = dict((read_meta(sid) or {}).get("view") or {})
            for k in ("eye", "target"):
                if isinstance(req["view"].get(k), list) and len(req["view"][k]) == 3:
                    v[k] = [float(x) for x in req["view"][k]]
            changes["view"] = v
        if isinstance(req.get("geo"), dict):
            g = clean_geo(req["geo"])
            if g:
                changes["geo"] = g
        if isinstance(req.get("ground"), dict):
            g = clean_ground(req["ground"])
            if g:
                changes["ground"] = g
        if isinstance(req.get("shots"), list):
            changes["shots"] = [s for s in map(clean_shot, req["shots"][:200]) if s]
            keep = {s["id"] + ".jpg" for s in changes["shots"]}
            d = os.path.join(LIB, sid, "shots")
            for name in os.listdir(d) if os.path.isdir(d) else []:
                if name not in keep:                               # the image of a shot that was deleted
                    os.remove(os.path.join(d, name))
        if isinstance(req.get("people"), list):
            changes["people"] = [p for p in map(clean_person, req["people"][:100]) if p]
        if isinstance(req.get("notes"), list):
            changes["notes"] = [n for n in map(clean_note, req["notes"][:300]) if n]
        return self._json(public(write_meta(sid, **changes)))

    def do_DELETE(self):
        parts, _ = self._parts()
        if parts[:2] != ["api", "scenes"] or len(parts) != 3 or not valid_id(parts[2]):
            return self.send_error(404)
        os.makedirs(TRASH, exist_ok=True)
        shutil.move(os.path.join(LIB, parts[2]), os.path.join(TRASH, parts[2]))
        return self._json({"ok": True})


def clean_geo(g):
    """Scene location for the sun path: lat / lon (degrees), north (the scene's heading of north, degrees),
    and optionally the capture date / time and where the location came from."""
    try:
        lat, lon = float(g["lat"]), float(g["lon"])
    except (KeyError, TypeError, ValueError):
        return None
    if not (-90 <= lat <= 90 and -180 <= lon <= 180):
        return None
    out = {"lat": round(lat, 7), "lon": round(lon, 7), "north_set": bool(g.get("north_set"))}
    try:
        out["north"] = round(((float(g.get("north") or 0) + 180) % 360) - 180, 2)
    except (TypeError, ValueError):
        out["north"] = 0.0
    if isinstance(g.get("date"), str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", g["date"]):
        out["date"] = g["date"]
    if isinstance(g.get("time"), str) and re.fullmatch(r"\d{2}:\d{2}", g["time"]):
        out["time"] = g["time"]
    if isinstance(g.get("source"), str):
        out["source"] = g["source"][:60]
    return out


def vec3(v):
    if not isinstance(v, list) or len(v) != 3:
        return None
    try:
        out = [round(float(x), 4) for x in v]
    except (TypeError, ValueError):
        return None
    return out if all(abs(x) < 1e7 for x in out) else None


def clean_shot(s):
    """A saved camera angle: its label (number, or like 3A), colour, where the camera is and looks (eye / target),
    lens mm, aspect, image version (= when it was saved, ms)."""
    if not isinstance(s, dict) or not isinstance(s.get("id"), str) or not SHOT_ID.match(s["id"]):
        return None
    eye, target = vec3(s.get("eye")), vec3(s.get("target"))
    try:
        lens, v = float(s.get("lens")), int(s.get("v") or 0)
    except (TypeError, ValueError):
        return None
    n, aspect, color = str(s.get("n") or ""), str(s.get("aspect") or ""), str(s.get("color") or "")
    if not eye or not target or not re.fullmatch(r"[0-9A-Za-z-]{1,6}", n) or not (1 <= lens <= 2000) or not re.fullmatch(r"[0-9.]{1,8}", aspect):
        return None
    out = {"id": s["id"], "n": n, "eye": eye, "target": target, "lens": lens, "aspect": aspect, "v": v}
    if re.fullmatch(r"#[0-9a-fA-F]{6}", color):
        out["color"] = color.lower()
    if s.get("locked"):
        out["locked"] = True
    return out


def color_of(v):
    return v.lower() if isinstance(v, str) and re.fullmatch(r"#[0-9a-fA-F]{6}", v) else None


def points(v, most=64):
    if not isinstance(v, list) or not 1 <= len(v) <= most:
        return None
    pts = [vec3(p) for p in v]
    return pts if all(pts) else None


def clean_person(p):
    """A person on set: name, colour, height (m), their blocking path (scene points) and which point they stand at."""
    if not isinstance(p, dict) or not isinstance(p.get("id"), str) or not SHOT_ID.match(p["id"]):
        return None
    path = points(p.get("path"))
    try:
        h, at = float(p.get("h") or 1.7), int(p.get("at") or 0)
    except (TypeError, ValueError):
        return None
    if not path or not 0.3 <= h <= 3:
        return None
    return {"id": p["id"], "name": str(p.get("name") or "")[:40], "color": color_of(p.get("color")) or "#ffffff",
            "h": round(h, 2), "sex": "f" if p.get("sex") == "f" else "m", "at": min(max(at, 0), len(path) - 1), "path": path}


def clean_note(n):
    """A plan-view note: text at a point, an arrow or a ruler (2 points), or an area (3+ points)."""
    if not isinstance(n, dict) or not isinstance(n.get("id"), str) or not SHOT_ID.match(n["id"]):
        return None
    kind, pts = n.get("kind"), points(n.get("pts"))
    need = {"text": 1, "arrow": 2, "ruler": 2, "area": 3}.get(kind)
    if not need or not pts or len(pts) < need:
        return None
    return {"id": n["id"], "kind": kind, "color": color_of(n.get("color")) or "#ffffff", "text": str(n.get("text") or "")[:120], "pts": pts}


def clean_ground(g):
    """Height reference for camera heights: the floor's y in the scene, and metres per scene unit."""
    try:
        y, scale = float(g.get("y")), float(g.get("scale") or 1)
    except (TypeError, ValueError):
        return None
    if not (abs(y) < 1e7 and 1e-6 < scale < 1e6):
        return None
    out = {"y": round(y, 4), "scale": scale, "scale_set": bool(g.get("scale_set"))}
    a = g.get("anchor")                                        # the scene point at the GPS location (x, z)
    if isinstance(a, list) and len(a) == 2:
        try:
            out["anchor"] = [round(float(a[0]), 4), round(float(a[1]), 4)]
        except (TypeError, ValueError):
            pass
    return out


INFO_KEYS = {"splats_source", "splats", "sh_degree", "up", "view", "light_size", "convert_secs", "source_size",
             "format", "lod_counts", "files", "gpu"}


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


if __name__ == "__main__":
    tidy_on_start()
    print(f"Previz studio: http://localhost:{PORT}")
    Server(("", PORT), Handler).serve_forever()
