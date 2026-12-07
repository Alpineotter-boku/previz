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
Accounts: library/_users/<uid>.json; designs: library/<id>/designs/<uid>.json (+ <uid>/shots/<sid>.jpg). See worker/worker.js.
The first login as "admin" sets its password (or set PREVIZ_ADMIN_PASSWORD).
"""
import base64
import hashlib
import hmac
import http.server
import json
import math
import os
import random
import re
import secrets
import shutil
import socketserver
import sys
import threading
import time
import urllib.parse

ROOT = os.path.dirname(os.path.abspath(__file__))
LIB = os.environ.get("PREVIZ_LIB") or os.path.join(ROOT, "library")   # tests point it at a folder under _test/
LIB_URL = "/" + os.path.relpath(LIB, ROOT).replace(os.sep, "/")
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
    m = {k: v for k, v in m.items() if k not in ("upload", "shots", "people", "notes")}   # designs live apart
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

    def _me(self):
        return user_from(self.headers)

    def _reply(self, res):
        return self._json(res[0], res[1])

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
        parts, qs = self._parts()
        me = self._me() if parts[:1] == ["api"] else None
        if parts == ["api", "info"]:
            return self._json({"backend": "local", "write": bool(me) and not me.get("guest"), "user": pub_user(me)})
        if parts[:2] in (["api", "auth"], ["api", "users"]):
            return self._reply(accounts("GET", parts, {}, me))
        if parts[:2] == ["api", "scenes"] and len(parts) >= 4 and parts[3] == "designs" and valid_id(parts[2]):
            return self._reply(designs("GET", parts[2], parts, me, (qs.get("k") or [""])[0], b""))
        if parts[:2] == ["api", "scenes"]:
            if len(parts) == 2:
                if not me:
                    return self._json({"error": "로그인이 필요합니다"}, 401)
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
            shot = len(parts) == 6 and parts[2] == "designs" and UID.match(parts[3]) and parts[4] == "shots" and parts[5].endswith(".jpg") and SHOT_ID.match(parts[5][:-4])
            if rest in ("scene.splat", "thumb.jpg") or shot or (parts[2] == "scene" and SCENE_FILE.match("/".join(parts[3:]))):
                self.path = f"{LIB_URL}/{parts[1]}/{rest}"
                return super().do_GET()
            return self.send_error(404)
        if parts[:1] in (["library"], LIB_URL.split("/")[1:2]):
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
        me = self._me()
        if not me or me.get("guest"):
            return self._json({"error": "로그인이 필요합니다"}, 401)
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
        me = self._me()
        if parts[:2] in (["api", "auth"], ["api", "users"]):
            try:
                body = json.loads(self._body(1 << 16) or b"{}")
            except ValueError:
                return self._json({"error": "JSON 오류"}, 400)
            return self._reply(accounts("POST", parts, body if isinstance(body, dict) else {}, me))
        if parts[:2] == ["api", "scenes"] and len(parts) >= 5 and parts[3] == "designs" and valid_id(parts[2]):
            try:
                body = self._body(8 << 20)
            except ValueError:
                return self._json({"error": "너무 큽니다"}, 413)
            return self._reply(designs("POST", parts[2], parts, me, (qs.get("k") or [""])[0], body))
        if not me or me.get("guest"):
            return self._json({"error": "손님 계정은 볼 수만 있습니다" if me else "로그인이 필요합니다"}, 403 if me else 401)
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
                           created=time.strftime("%Y-%m-%dT%H:%M:%S"), status="uploading", thumb_auto=True, owner=me["id"])
            return self._json({**public(m), "part_size": PART_SIZE})
        if parts[:2] != ["api", "scenes"] or len(parts) < 3 or not valid_id(parts[2]):
            return self.send_error(404)
        sid = parts[2]
        mine = me.get("admin") or (read_meta(sid) or {}).get("owner", "admin") == me["id"]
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
            if not mine:
                return self._json({"error": "올린 사람이나 관리자만 이름을 바꿀 수 있습니다"}, 403)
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
        return self._json(public(write_meta(sid, **changes)))

    def do_DELETE(self):
        parts, _ = self._parts()
        me = self._me()
        if parts[:2] == ["api", "users"]:
            return self._reply(accounts("DELETE", parts, {}, me))
        if parts[:2] != ["api", "scenes"] or len(parts) != 3 or not valid_id(parts[2]):
            return self.send_error(404)
        if not me or not (me.get("admin") or (read_meta(parts[2]) or {}).get("owner", "admin") == me["id"]):
            return self._json({"error": "올린 사람이나 관리자만 지울 수 있습니다"}, 403)
        os.makedirs(TRASH, exist_ok=True)
        shutil.move(os.path.join(LIB, parts[2]), os.path.join(TRASH, parts[2]))
        return self._json({"ok": True})


def clean_geo(g):
    """Scene location for the sun path: lat / lon (degrees), north (the scene's heading of north, degrees),
    and optionally the capture date / time and where the location came from."""
    out = {"north_set": bool(g.get("north_set"))}
    if g.get("lat") is not None and g.get("lon") is not None:
        try:
            lat, lon = float(g["lat"]), float(g["lon"])
        except (TypeError, ValueError):
            return None
        if not (-90 <= lat <= 90 and -180 <= lon <= 180):
            return None
        out.update(lat=round(lat, 7), lon=round(lon, 7))
    elif not out["north_set"]:
        return None                  # north alone is kept, so it is not lost before the location is set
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
    q = clean_level(g.get("level"))                             # the turn that levels a tilted capture
    if q:
        out["level"] = q
    return out


def clean_level(q):
    """A level: rotation then move [qx, qy, qz, qw, tx, ty, tz] (rotation normalised), or None."""
    try:
        q = [float(x) for x in q] if isinstance(q, list) and len(q) == 7 else None
    except (TypeError, ValueError):
        return None
    if not q or not all(math.isfinite(x) and abs(x) < 1e7 for x in q):
        return None
    n = math.sqrt(sum(x * x for x in q[:4]))
    return [round(x / n, 8) for x in q[:4]] + [round(x, 4) for x in q[4:]] if n > 1e-6 else None


INFO_KEYS = {"splats_source", "splats", "sh_degree", "up", "view", "light_size", "convert_secs", "source_size",
             "format", "lod_counts", "files", "gpu"}


# ------------------------------------------------------------------ accounts (same rules as worker/worker.js)
USERS = os.path.join(LIB, "_users")
UID = re.compile(r"^[a-z0-9_]{3,20}$")
ITER = 100000


def _secret():
    p = os.path.join(LIB, "_secret")
    with LOCK:
        if not os.path.exists(p):
            with open(p, "w") as f:
                f.write(secrets.token_hex(32))
        with open(p) as f:
            return f.read().strip().encode()


def hash_pass(pw):
    salt = secrets.token_hex(16)
    return f"pbkdf2${ITER}${salt}${hashlib.pbkdf2_hmac('sha256', pw.encode(), bytes.fromhex(salt), ITER).hex()}"


def check_pass(pw, stored):
    try:
        kind, it, salt, h = str(stored or "").split("$")
        got = hashlib.pbkdf2_hmac("sha256", pw.encode(), bytes.fromhex(salt), int(it)).hex()
    except ValueError:
        return False
    return kind == "pbkdf2" and hmac.compare_digest(got, h)


def make_token(uid):
    body = base64.b64encode(json.dumps({"u": uid, "exp": int(time.time() * 1000) + 12 * 3600000}).encode()).decode()
    return body + "." + hmac.new(_secret(), body.encode(), hashlib.sha256).hexdigest()


def read_user(uid):
    if not isinstance(uid, str) or not UID.match(uid):
        return None
    try:
        with open(os.path.join(USERS, uid + ".json"), encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def write_user(u):
    os.makedirs(USERS, exist_ok=True)
    tmp = os.path.join(USERS, u["id"] + ".json.tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(u, f, ensure_ascii=False)
    os.replace(tmp, os.path.join(USERS, u["id"] + ".json"))
    return u


def user_from(headers):
    t = (headers.get("Authorization") or "")
    t = t[7:] if t.lower().startswith("bearer ") else t
    body, _, sig = t.partition(".")
    if not body or not sig or not hmac.compare_digest(hmac.new(_secret(), body.encode(), hashlib.sha256).hexdigest(), sig):
        return None
    try:
        d = json.loads(base64.b64decode(body))
    except ValueError:
        return None
    if not d.get("exp", 0) > time.time() * 1000:
        return None
    u = read_user(d.get("u"))
    return u if u and u.get("status") == "ok" else None


def pub_user(u):
    if not u:
        return None
    return {"id": u["id"], "name": u.get("name", ""), "role": u.get("role", ""), "project": u.get("project", ""), "status": u.get("status"),
            "admin": bool(u.get("admin")), "guest": bool(u.get("guest")), "created": u.get("created")}


def text(v, n):
    return str(v if v is not None else "").strip()[:n]


def accounts(method, parts, body, me):
    """-> (object, status)"""
    if method == "POST" and parts[1:] == ["auth", "login"]:
        uid, pw = text(body.get("id"), 40).lower(), str(body.get("password") or "")
        u = read_user(uid)
        if not u and uid == "guest" and pw == "guest":
            u = write_user({"id": "guest", "pass": hash_pass("guest"), "name": "손님", "role": "", "project": "", "status": "ok", "guest": True, "created": now()})
        elif not u and uid == "admin" and len(pw) >= 4 and pw == os.environ.get("PREVIZ_ADMIN_PASSWORD", pw):
            # on this computer the first admin login sets the password (unless PREVIZ_ADMIN_PASSWORD says which)
            u = write_user({"id": "admin", "pass": hash_pass(pw), "name": "관리자", "role": "관리자", "project": "", "status": "ok", "admin": True, "created": now()})
            print("관리자 계정을 만들었습니다 (아이디 admin)")
        elif not u or not check_pass(pw, u.get("pass")):
            return {"error": "아이디 또는 비밀번호가 맞지 않습니다"}, 401
        if u.get("status") != "ok":
            return {"error": "관리자 승인을 기다리는 중입니다"}, 403
        return {"token": make_token(u["id"]), "user": pub_user(u)}, 200
    if method == "POST" and parts[1:] == ["auth", "signup"]:
        uid, pw, name = text(body.get("id"), 40).lower(), str(body.get("password") or ""), text(body.get("name"), 40)
        if not UID.match(uid):
            return {"error": "아이디는 영문 소문자·숫자·_ 3~20자입니다"}, 400
        if not 4 <= len(pw) <= 100:
            return {"error": "비밀번호는 4자 이상입니다"}, 400
        if not name:
            return {"error": "이름을 적어 주세요"}, 400
        if uid in ("admin", "guest") or read_user(uid):
            return {"error": "이미 있는 아이디입니다"}, 409
        write_user({"id": uid, "pass": hash_pass(pw), "name": name, "role": text(body.get("role"), 40), "project": text(body.get("project"), 80),
                    "status": "pending", "created": now()})
        return {"ok": True}, 200
    if not me:
        return {"error": "로그인이 필요합니다"}, 401
    if method == "GET" and parts[1:] == ["auth", "me"]:
        return pub_user(me), 200
    if method == "POST" and parts[1:] == ["auth", "password"]:
        if me.get("guest"):
            return {"error": "손님 계정은 바꿀 수 없습니다"}, 403
        pw = str(body.get("new") or "")
        if not check_pass(str(body.get("old") or ""), me.get("pass")):
            return {"error": "지금 비밀번호가 맞지 않습니다"}, 400
        if not 4 <= len(pw) <= 100:
            return {"error": "새 비밀번호는 4자 이상입니다"}, 400
        write_user({**me, "pass": hash_pass(pw)})
        return {"ok": True}, 200
    if not me.get("admin"):
        return {"error": "관리자만 할 수 있습니다"}, 403
    if method == "GET" and parts[1:] == ["users"]:
        users = [read_user(n[:-5]) for n in (os.listdir(USERS) if os.path.isdir(USERS) else []) if n.endswith(".json")]
        users = sorted((u for u in users if u), key=lambda u: u.get("created", ""), reverse=True)
        users.sort(key=lambda u: u.get("status") != "pending")
        return [pub_user(u) for u in users], 200
    u = read_user(parts[2]) if parts[1] == "users" and len(parts) == 3 else None
    if not u:
        return {"error": "없는 계정"}, 404
    if u.get("admin") or u.get("guest"):
        return {"error": "관리자·손님 계정은 바꿀 수 없습니다"}, 400
    if method == "POST":
        if body.get("status") not in ("ok", "pending"):
            return {"error": "상태가 맞지 않습니다"}, 400
        return pub_user(write_user({**u, "status": body["status"]})), 200
    if method == "DELETE":
        os.remove(os.path.join(USERS, u["id"] + ".json"))
        return {"ok": True}, 200
    return {"error": "없는 주소"}, 404


# ------------------------------------------------------------------ designs: one per account per scene
def design_path(sid, uid):
    return os.path.join(LIB, sid, "designs", uid + ".json")


def new_design(uid):
    return {"owner": uid, "key": secrets.token_hex(8), "share": {"link": "none", "editors": []}, "shots": [], "people": [], "notes": [], "updated": now()}


def write_design(sid, d):
    p = design_path(sid, d["owner"])
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p + ".tmp", "w", encoding="utf-8") as f:
        json.dump(d, f, ensure_ascii=False)
    os.replace(p + ".tmp", p)


def read_design(sid, uid):
    try:
        with open(design_path(sid, uid), encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def migrate_designs(sid):
    """A scene from before accounts: its shots, people and notes become its owner's design (the admin when unknown)."""
    with LOCK:
        m = read_meta(sid) or {}
        if not any(k in m for k in ("shots", "people", "notes")):
            return
        uid = m.get("owner") or "admin"
        if not read_design(sid, uid):
            d = {**new_design(uid), "shots": m.get("shots") or [], "people": m.get("people") or [], "notes": m.get("notes") or []}
            old, new = os.path.join(LIB, sid, "shots"), os.path.join(LIB, sid, "designs", uid, "shots")
            if os.path.isdir(old):
                os.makedirs(os.path.dirname(new), exist_ok=True)
                shutil.move(old, new)
            write_design(sid, d)
        for k in ("shots", "people", "notes"):
            m.pop(k, None)
        with open(meta_path(sid) + ".tmp", "w", encoding="utf-8") as f:
            json.dump(m, f, ensure_ascii=False, indent=1)
        os.replace(meta_path(sid) + ".tmp", meta_path(sid))


def access(d, me, k):
    """'edit' | 'view' | None: the owner and named editors edit; the link (key) gives what share.link says; the admin looks."""
    if me and not me.get("guest") and (me["id"] == d["owner"] or me["id"] in d["share"]["editors"]):
        return "edit"
    if k and hmac.compare_digest(k, d.get("key", "")) and d["share"]["link"] in ("view", "edit"):
        return d["share"]["link"]
    if me and me.get("admin"):
        return "view"
    return None


def design_out(d, acc, me):
    o = read_user(d["owner"])
    out = {"owner": d["owner"], "owner_name": o["name"] if o else d["owner"], "owner_role": (o or {}).get("role", ""),
           "shots": d["shots"], "people": d["people"], "notes": d["notes"], "level": d.get("level"), "can_edit": acc == "edit",
           "is_owner": bool(me) and me["id"] == d["owner"], "updated": d.get("updated")}
    if out["is_owner"]:
        out["share"] = {"link": d["share"]["link"], "key": d["key"],
                        "editors": [{"id": e, "name": (read_user(e) or {}).get("name", e)} for e in d["share"]["editors"]]}
    return out


def designs(method, sid, parts, me, k, body_bytes):
    """-> (object, status)"""
    migrate_designs(sid)
    if method == "GET" and len(parts) == 4:
        if not me:
            return {"error": "로그인이 필요합니다"}, 401
        out = []
        d_dir = os.path.join(LIB, sid, "designs")
        for n in os.listdir(d_dir) if os.path.isdir(d_dir) else []:
            d = read_design(sid, n[:-5]) if n.endswith(".json") else None
            acc = d and access(d, me, "")
            if not acc:
                continue
            o = read_user(d["owner"]) or {}
            out.append({"owner": d["owner"], "owner_name": o.get("name", d["owner"]), "owner_role": o.get("role", ""), "shots": len(d["shots"]),
                        "people": len(d["people"]), "notes": len(d["notes"]), "updated": d.get("updated"), "can_edit": acc == "edit", "mine": d["owner"] == me["id"]})
        out.sort(key=lambda x: x.get("updated") or "", reverse=True)
        out.sort(key=lambda x: not x["mine"])
        return out, 200
    uid = parts[4]
    if not UID.match(uid):
        return {"error": "없는 설계"}, 404
    own = bool(me) and not me.get("guest") and me["id"] == uid
    d = read_design(sid, uid)
    if not d:
        if not own:
            return {"error": "없는 설계"}, 404
        d = new_design(uid)                                   # my design, not saved yet
    acc = access(d, me, k)
    if method == "GET" and len(parts) == 5:
        return (design_out(d, acc, me), 200) if acc else ({"error": "이 설계를 볼 권한이 없습니다"}, 403)
    if acc != "edit":
        return {"error": "이 설계를 고칠 권한이 없습니다"}, 403
    if method == "POST" and len(parts) == 7 and parts[5] == "shots" and SHOT_ID.match(parts[6]):
        if not body_bytes.startswith(b"\xff\xd8"):
            return {"error": "JPEG가 아닙니다"}, 400
        d_dir = os.path.join(LIB, sid, "designs", uid, "shots")
        os.makedirs(d_dir, exist_ok=True)
        with open(os.path.join(d_dir, parts[6] + ".jpg"), "wb") as f:
            f.write(body_bytes)
        return {"ok": True}, 200
    if method != "POST" or len(parts) != 5:
        return {"error": "없는 주소"}, 404
    try:
        body = json.loads(body_bytes or b"{}")
    except ValueError:
        return {"error": "JSON 오류"}, 400
    if isinstance(body.get("shots"), list):
        d["shots"] = [s for s in map(clean_shot, body["shots"][:200]) if s]
        keep = {s["id"] + ".jpg" for s in d["shots"]}
        d_dir = os.path.join(LIB, sid, "designs", uid, "shots")
        for name in os.listdir(d_dir) if os.path.isdir(d_dir) else []:
            if name not in keep:                               # the image of a shot that was deleted
                os.remove(os.path.join(d_dir, name))
    if isinstance(body.get("people"), list):
        d["people"] = [p for p in map(clean_person, body["people"][:100]) if p]
    if isinstance(body.get("notes"), list):
        d["notes"] = [n for n in map(clean_note, body["notes"][:300]) if n]
    if "level" in body:                                        # the scene level its points were drawn under
        d["level"] = clean_level(body["level"])
    if isinstance(body.get("share"), dict):
        if not own:
            return {"error": "설계 주인만 공유를 바꿀 수 있습니다"}, 403
        sh = body["share"]
        link = sh.get("link") if sh.get("link") in ("none", "view", "edit") else d["share"]["link"]
        editors = d["share"]["editors"]
        if isinstance(sh.get("editors"), list):
            want = list(dict.fromkeys(text(e, 40).lower() for e in sh["editors"]))
            editors = [e for e in want if UID.match(e) and e != uid and (read_user(e) or {}).get("status") == "ok" and not read_user(e).get("guest")][:50]
        d["share"] = {"link": link, "editors": editors}
    d["updated"] = now()
    write_design(sid, d)
    return design_out(d, "edit", me), 200


def now():
    return time.strftime("%Y-%m-%dT%H:%M:%S")


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


if __name__ == "__main__":
    tidy_on_start()
    print(f"Previz studio: http://localhost:{PORT}")
    Server(("", PORT), Handler).serve_forever()
