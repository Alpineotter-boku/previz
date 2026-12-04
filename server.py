"""Previz studio — local server: the pages, and the scene library API on this computer.

usage: python server.py [port]          then open http://localhost:8090

It speaks the same API as the online library (worker/worker.js on Cloudflare R2; see api.js), so the pages work
the same here and on GitHub Pages. The browser converts a PLY to a light .splat itself (convert-worker.js) and
sends that in pieces; this server only stores.

Library on disk: library/<id>/
  scene.splat    the light copy the viewer opens
  thumb.jpg      cover image
  meta.json      name, sizes, splat counts, status, start view
  source.ply     only for scenes added with the older whole-PLY upload (PUT /api/upload, converted by convert.py)
Deleting moves a scene to library/_trash (not erased).
"""
import http.server
import json
import os
import queue
import random
import shutil
import socketserver
import sys
import threading
import time
import traceback
import urllib.parse

ROOT = os.path.dirname(os.path.abspath(__file__))
LIB = os.path.join(ROOT, "library")
TRASH = os.path.join(LIB, "_trash")
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8090
PART_SIZE = 50 * 1024 * 1024
os.makedirs(LIB, exist_ok=True)
sys.path.insert(0, ROOT)

LOCK = threading.Lock()
JOBS = queue.Queue()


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
    m["file"] = f"files/{sid}/scene.splat" if m.get("status") == "ready" else None
    return m


def new_id():
    return time.strftime("%Y%m%d-%H%M%S") + "-" + "".join(random.choices("abcdefghjkmnpqrstuvwxyz23456789", k=4))


def valid_id(sid):
    return bool(sid) and sid != "_trash" and all(ch.isalnum() or ch == "-" for ch in sid) and os.path.isdir(os.path.join(LIB, sid))


def worker():
    """Server-side conversion, only for the older whole-PLY upload."""
    import convert
    while True:
        sid = JOBS.get()
        d = os.path.join(LIB, sid)
        try:
            write_meta(sid, status="converting", progress=0.0, step="변환 중")
            last = [0.0]

            def prog(f, msg=""):
                if f - last[0] >= 0.02 or f >= 1:
                    last[0] = f
                    write_meta(sid, progress=round(f, 3), step=msg)

            info = convert.convert(os.path.join(d, "source.ply"), d, prog)
            write_meta(sid, status="ready", progress=1.0, step="", thumb_auto=True, **info)
        except Exception as e:
            traceback.print_exc()
            write_meta(sid, status="error", error=str(e))


def tidy_on_start():
    for sid in sorted(os.listdir(LIB)):
        m = read_meta(sid) if sid != "_trash" else None
        if not m:
            continue
        if m.get("status") in ("queued", "converting") and os.path.exists(os.path.join(LIB, sid, "source.ply")):
            write_meta(sid, status="queued", progress=0.0)
            JOBS.put(sid)
        elif m.get("status") in ("uploading", "queued", "converting"):
            write_meta(sid, status="error", error="업로드가 끝나지 않았습니다")


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map,
                      ".js": "text/javascript", ".splat": "application/octet-stream", ".ply": "application/octet-stream"}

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
        if parts[:1] == ["files"] and len(parts) == 3 and valid_id(parts[1]) and parts[2] in ("scene.splat", "thumb.jpg"):
            self.path = f"/library/{parts[1]}/{parts[2]}"
            return super().do_GET()
        if parts[:1] == ["library"]:
            return self.send_error(404)
        return super().do_GET()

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
        if parts == ["api", "upload"]:
            return self._legacy_upload(qs)
        return self.send_error(404)

    def _legacy_upload(self, qs):
        name = (qs.get("name") or ["scene.ply"])[0]
        n = int(self.headers.get("Content-Length") or 0)
        if n <= 0:
            return self._json({"error": "빈 파일"}, 400)
        sid = new_id()
        d = os.path.join(LIB, sid)
        os.makedirs(d)
        write_meta(sid, id=sid, name=os.path.splitext(os.path.basename(name))[0], file_name=os.path.basename(name),
                   created=time.strftime("%Y-%m-%dT%H:%M:%S"), source_size=n, status="uploading", progress=0.0)
        got = 0
        try:
            with open(os.path.join(d, "source.ply.part"), "wb") as f:
                while got < n:
                    buf = self.rfile.read(min(8 << 20, n - got))
                    if not buf:
                        break
                    if got == 0 and not buf.startswith(b"ply"):
                        raise ValueError("PLY 파일이 아닙니다")
                    f.write(buf)
                    got += len(buf)
            if got < n:
                raise ValueError("업로드가 중간에 끊겼습니다")
            os.replace(os.path.join(d, "source.ply.part"), os.path.join(d, "source.ply"))
        except Exception as e:
            shutil.rmtree(d, ignore_errors=True)
            return self._json({"error": str(e)}, 400)
        m = write_meta(sid, status="queued", progress=0.0)
        JOBS.put(sid)
        return self._json(public(m))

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
            req = json.loads(self._body(1 << 20) or b"{}")
            d = os.path.join(LIB, sid)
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
            changes["name"] = req["name"].strip()[:120]
        if isinstance(req.get("view"), dict):
            v = dict((read_meta(sid) or {}).get("view") or {})
            for k in ("eye", "target"):
                if isinstance(req["view"].get(k), list) and len(req["view"][k]) == 3:
                    v[k] = [float(x) for x in req["view"][k]]
            changes["view"] = v
        return self._json(public(write_meta(sid, **changes)))

    def do_DELETE(self):
        parts, _ = self._parts()
        if parts[:2] != ["api", "scenes"] or len(parts) != 3 or not valid_id(parts[2]):
            return self.send_error(404)
        os.makedirs(TRASH, exist_ok=True)
        shutil.move(os.path.join(LIB, parts[2]), os.path.join(TRASH, parts[2]))
        return self._json({"ok": True})


INFO_KEYS = {"splats_source", "splats", "sh_degree", "up", "view", "light_size", "convert_secs", "source_size"}


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


if __name__ == "__main__":
    threading.Thread(target=worker, daemon=True).start()
    tidy_on_start()
    print(f"Previz studio: http://localhost:{PORT}")
    Server(("", PORT), Handler).serve_forever()
