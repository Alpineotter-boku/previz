"""Turn an uploaded 3DGS .ply into what the previz viewer opens: a light .splat file, a start view and a cover image.

usage: python convert.py <source.ply> <out_dir>        (writes scene.splat, thumb.jpg, info.json into out_dir)

Why lighter: a 3DGS PLY stores 62 floats per splat (248 bytes), most of them view-dependent colour (SH degree 3).
The .splat format keeps position, size, rotation and one RGBA colour: 32 bytes, about 1/8 of the download and
memory. Splats the viewer would never draw (opacity below 5/255) are dropped. The rest are ordered biggest and most
opaque first, so a scene that streams in shows its overall shape at once and fills in detail.

The scene is turned Y-up here (the file's up axis is guessed: scenes are wider than tall, the ground holds the most
splats), so the viewer needs no rotation.
"""
import json
import os
import sys
import time

import numpy as np
from scipy.spatial.transform import Rotation

C0 = 0.28209479177387814
TYPES = {"char": "i1", "uchar": "u1", "int8": "i1", "uint8": "u1", "short": "<i2", "ushort": "<u2", "int16": "<i2",
         "uint16": "<u2", "int": "<i4", "uint": "<u4", "int32": "<i4", "uint32": "<u4", "float": "<f4",
         "float32": "<f4", "double": "<f8", "float64": "<f8"}
NEEDED = ["x", "y", "z", "f_dc_0", "f_dc_1", "f_dc_2", "opacity", "scale_0", "scale_1", "scale_2",
          "rot_0", "rot_1", "rot_2", "rot_3"]
ALPHA_MIN = 5 / 255
CHUNK = 1_000_000


def read_header(path):
    with open(path, "rb") as f:
        head = f.read(64 * 1024)
    end = head.find(b"end_header")
    if not head.startswith(b"ply") or end < 0:
        raise ValueError("PLY 파일이 아닙니다")
    data_start = head.index(b"\n", end) + 1
    lines = head[:end].decode("latin1").splitlines()
    fmt, elements, el = None, [], None
    for line in lines:
        p = line.split()
        if not p:
            continue
        if p[0] == "format":
            fmt = p[1]
        elif p[0] == "element":
            el = {"name": p[1], "count": int(p[2]), "props": []}
            elements.append(el)
        elif p[0] == "property" and el is not None:
            if p[1] == "list":
                raise ValueError("목록형 속성이 있는 PLY는 지원하지 않습니다")
            el["props"].append((p[2], TYPES[p[1]]))
    if fmt != "binary_little_endian":
        raise ValueError(f"binary_little_endian PLY만 지원합니다 (이 파일: {fmt})")
    if any(e["name"] == "chunk" for e in elements):
        raise ValueError("이미 압축된 PLY(SuperSplat 압축)입니다. 원본 PLY를 올려 주세요")
    if not elements or elements[0]["name"] != "vertex":
        raise ValueError("vertex 요소가 없습니다")
    v = elements[0]
    names = [n for n, _ in v["props"]]
    missing = [n for n in NEEDED if n not in names]
    if missing:
        raise ValueError("3DGS PLY가 아닙니다 (없는 속성: " + ", ".join(missing) + ")")
    rest = sum(n.startswith("f_rest_") for n in names)
    sh = 3 if rest >= 45 else 2 if rest >= 24 else 1 if rest >= 9 else 0
    return np.dtype(v["props"]), v["count"], data_start, sh


def guess_up(P):
    """Smallest spread = up/down; the ground side holds the most splats (median sits nearer to it)."""
    lo, mid, hi = np.percentile(P, [5, 50, 95], axis=0)
    k = int(np.argmin(hi - lo))
    sign = 1.0 if (mid[k] - lo[k]) <= (hi[k] - mid[k]) else -1.0
    up = np.zeros(3); up[k] = sign
    return up, ("" if sign > 0 else "-") + "xyz"[k]


def up_rotation(up):
    if np.allclose(up, [0, 1, 0]):
        return Rotation.identity()
    if np.allclose(up, [0, -1, 0]):
        return Rotation.from_euler("x", 180, degrees=True)
    r, _ = Rotation.align_vectors([[0, 1, 0]], [up])
    return r


def start_view(P, alpha):
    """Eye at standing height near the middle of the place, looking along its long side; outside if that is solid."""
    S = P[alpha > 0.5]
    if len(S) > 2_000_000:
        S = S[np.random.default_rng(0).choice(len(S), 2_000_000, replace=False)]
    lo, hi = np.percentile(S, [5, 95], axis=0)
    centre = np.median(S, axis=0)
    radius = float(max(hi[0] - lo[0], hi[2] - lo[2]) / 2)
    xz = S[:, [0, 2]] - centre[[0, 2]]
    w, vec = np.linalg.eigh(np.cov(xz.T))
    d = vec[:, np.argmax(w)]
    ground = float(lo[1])
    for r in (2.0, 4.0, 8.0):
        near = np.hypot(xz[:, 0], xz[:, 1]) < r
        if near.sum() > 300:
            ground = float(np.percentile(S[near, 1], 3))
            break
    eye = np.array([centre[0], ground + 1.6, centre[2]])
    crowd = np.linalg.norm(S - eye, axis=1) < 0.6
    if crowd.sum() < 50 and hi[1] - ground > 1.6:
        target = eye + 5.0 * np.array([d[0], 0, d[1]])
        mode = "inside"
    else:                                                   # an object, or eye inside something: look at it from outside
        target = centre.copy()
        eye = centre + np.array([d[1], 0, -d[0]]) * radius * 1.3 + np.array([0, radius * 0.45, 0])
        mode = "outside"
    return {"eye": eye.round(4).tolist(), "target": np.asarray(target).round(4).tolist(),
            "centre": centre.round(4).tolist(), "radius": round(radius, 3), "ground": round(ground, 3), "mode": mode}


def render_thumb(P, rgb, alpha, view, path, W=640, H=360, hfov=70.0):
    """Quick cover image: nearest opaque splat per pixel, holes filled from neighbours. The viewer replaces it
    with a real render the first time the scene is opened."""
    from PIL import Image, ImageFilter
    eye, tgt = np.array(view["eye"]), np.array(view["target"])
    f = tgt - eye; f /= np.linalg.norm(f)
    r = np.cross(f, [0, 1, 0]); r /= max(np.linalg.norm(r), 1e-9); u = np.cross(r, f)
    m = alpha > 0.3
    Q = P[m] - eye; c = rgb[m]
    z = Q @ f
    ok = z > 0.3
    Q, c, z = Q[ok], c[ok], z[ok]
    S = 2  # supersample
    fx = (W * S / 2) / np.tan(np.radians(hfov) / 2)
    px = (Q @ r) / z * fx + W * S / 2
    py = -(Q @ u) / z * fx + H * S / 2
    ok = (px >= 0) & (py >= 0) & (px < W * S) & (py < H * S)
    px, py, z, c = px[ok].astype(int), py[ok].astype(int), z[ok], c[ok]
    k = py * W * S + px
    o = np.lexsort((z, k))
    first = np.r_[True, k[o][1:] != k[o][:-1]]
    img = np.zeros((H * S * W * S, 3), np.uint8)
    have = np.zeros(H * S * W * S, bool)
    img[k[o][first]] = c[o][first]
    have[k[o][first]] = True
    img = img.reshape(H * S, W * S, 3); have = have.reshape(H * S, W * S)
    from scipy import ndimage
    for _ in range(4):                                     # fill holes from filled neighbours
        if have.all():
            break
        acc = np.zeros(img.shape, np.float32); cnt = np.zeros(have.shape, np.float32)
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                acc += np.roll(np.roll(img * have[..., None], dy, 0), dx, 1)
                cnt += np.roll(np.roll(have, dy, 0), dx, 1)
        fill = ~have & (cnt > 0)
        img[fill] = (acc[fill] / cnt[fill, None]).astype(np.uint8)
        have = have | fill
    img[~have] = (13, 13, 13)
    im = Image.fromarray(img).resize((W, H), Image.LANCZOS).filter(ImageFilter.SMOOTH)
    im.save(path, quality=85)


def convert(src, out_dir, progress=lambda f, msg="": None):
    t0 = time.time()
    dtype, n, start, sh = read_header(src)
    if os.path.getsize(src) < start + n * dtype.itemsize:
        raise ValueError("파일이 잘렸습니다 (헤더보다 데이터가 짧음)")
    A = np.memmap(src, dtype=dtype, mode="r", offset=start, shape=(n,))

    # up axis from a spread-out sample
    idx = np.linspace(0, n - 1, min(n, 300_000)).astype(np.int64)
    smp = np.stack([A["x"][idx], A["y"][idx], A["z"][idx]], 1).astype(np.float64)
    smp = smp[np.isfinite(smp).all(1)]
    up, up_key = guess_up(smp)
    R = up_rotation(up)
    Rm = R.as_matrix().astype(np.float32)

    pos, scl, col, rot, imp = [], [], [], [], []
    for a in range(0, n, CHUNK):
        b = min(n, a + CHUNK)
        c = A[a:b]
        alpha = 1 / (1 + np.exp(-c["opacity"].astype(np.float32)))
        P = np.stack([c["x"], c["y"], c["z"]], 1).astype(np.float32)
        ls = np.stack([c["scale_0"], c["scale_1"], c["scale_2"]], 1).astype(np.float32)
        q = np.stack([c["rot_1"], c["rot_2"], c["rot_3"], c["rot_0"]], 1).astype(np.float64)   # x y z w
        qn = np.linalg.norm(q, axis=1)
        keep = (alpha >= ALPHA_MIN) & np.isfinite(P).all(1) & np.isfinite(ls).all(1) & (qn > 1e-8)
        P, ls, q, alpha, qn = P[keep], ls[keep], q[keep], alpha[keep], qn[keep]
        dc = np.stack([c["f_dc_0"], c["f_dc_1"], c["f_dc_2"]], 1)[keep].astype(np.float32)
        pos.append(P @ Rm.T)
        scl.append(np.exp(np.clip(ls, -20, 6)))
        qr = (R * Rotation.from_quat(q / qn[:, None])).as_quat()          # x y z w, rotated into Y-up
        qr *= np.where(qr[:, 3:4] < 0, -1, 1)
        rot.append(np.clip(np.round(qr[:, [3, 0, 1, 2]] * 128 + 128), 0, 255).astype(np.uint8))   # w x y z
        rgba = np.empty((len(P), 4), np.uint8)
        rgba[:, :3] = np.clip(np.round((0.5 + C0 * dc) * 255), 0, 255)
        rgba[:, 3] = np.clip(np.round(alpha * 255), 0, 255)
        col.append(rgba)
        # what a splat adds on screen: opacity x area of its two largest axes
        lc = np.clip(ls, -20, 6); imp.append(alpha * np.exp(lc.sum(1) - lc.min(1)))
        progress(0.75 * b / n, "변환 중")
    pos = np.concatenate(pos); scl = np.concatenate(scl); col = np.concatenate(col)
    rot = np.concatenate(rot); imp = np.concatenate(imp)
    order = np.argsort(-imp, kind="stable")
    m = len(order)

    rec = np.empty(m, np.dtype([("p", "<f4", 3), ("s", "<f4", 3), ("c", "u1", 4), ("r", "u1", 4)]))
    rec["p"] = pos[order]; rec["s"] = scl[order]; rec["c"] = col[order]; rec["r"] = rot[order]
    tmp = os.path.join(out_dir, "scene.splat.part")
    rec.tofile(tmp)
    os.replace(tmp, os.path.join(out_dir, "scene.splat"))
    progress(0.88, "시작 시점 계산 중")

    alpha = col[:, 3] / 255.0
    view = start_view(pos, alpha)
    progress(0.92, "표지 만드는 중")
    try:
        render_thumb(pos, col[:, :3], alpha, view, os.path.join(out_dir, "thumb.jpg"))
    except Exception as e:  # a cover image is nice to have, never a reason to fail
        print("thumbnail failed:", e)
    info = {"splats_source": int(n), "splats": int(m), "sh_degree": sh, "up": up_key, "view": view,
            "light_size": os.path.getsize(os.path.join(out_dir, "scene.splat")),
            "convert_secs": round(time.time() - t0, 1)}
    progress(1.0, "완료")
    return info


if __name__ == "__main__":
    src, out = sys.argv[1], sys.argv[2]
    os.makedirs(out, exist_ok=True)
    info = convert(src, out, lambda f, msg="": print(f"\r{msg} {f:.0%}", end="", flush=True))
    print()
    json.dump(info, open(os.path.join(out, "info.json"), "w"), ensure_ascii=False, indent=1)
    print(json.dumps(info, ensure_ascii=False))
