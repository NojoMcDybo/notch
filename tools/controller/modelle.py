"""Baut die 3D-Controller der Controller-Karte. Aufruf:
blender -b --python tools/controller/modelle.py -- <Zielordner> [name ...]
Einheit cm, x rechts, y oben, z zum Betrachter. Jede Form ist eine Abstandsfunktion;
daraus kommen Netz, Normalen und Verschattung. Ausgabe je Controller: <name>.json + <name>.bin"""
import bpy, bmesh, json, sys, os, time
import numpy as np, openvdb

def smooth(a, b, v):
    t = np.clip((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t)
def cut(a, b, r):
    """Schnittmenge mit gerundeter Kante"""
    return np.minimum(np.maximum(a, b), -r) + np.sqrt(np.maximum(a + r, 0) ** 2 + np.maximum(b + r, 0) ** 2)
def box2(x, y, cx, cy, w, h, r):
    qx, qy = np.abs(x - cx) - w / 2 + r, np.abs(y - cy) - h / 2 + r
    return np.minimum(np.maximum(qx, qy), 0) + np.hypot(np.maximum(qx, 0), np.maximum(qy, 0)) - r
def slab(z, a, b): return np.maximum(a - z, z - b)

class Poly:
    """Abstand zu einem spiegelgleichen Umriss (rechte Haelfte, oben Mitte bis unten Mitte)"""
    H = .04; X0, X1, Y0, Y1 = -9.5, 9.5, -8.5, 7.5
    def __init__(s, half, spline):
        p = np.array(half, float)
        if spline:
            full = np.vstack([p, (p * [-1, 1])[::-1][1:-1]]); n = len(full); out = []
            for i in range(n):
                a, b, c, d = full[i - 1], full[i], full[(i + 1) % n], full[(i + 2) % n]
                for t in np.arange(0, 1, .1):
                    out.append(.5 * (2 * b + (c - a) * t + (2 * a - 5 * b + 4 * c - d) * t * t + (3 * b - a - 3 * c + d) * t ** 3))
            q = np.array(out)
        else: q = np.vstack([p, (p * [-1, 1])[::-1]])
        gx, gy = np.arange(s.X0, s.X1, s.H), np.arange(s.Y0, s.Y1, s.H)
        X, Y = np.meshgrid(gx, gy, indexing="ij"); D = np.full(X.shape, 1e9); In = np.zeros(X.shape, bool)
        for a, b in zip(q, np.roll(q, -1, 0)):
            e = b - a; L = e @ e
            if L < 1e-9: continue
            t = np.clip(((X - a[0]) * e[0] + (Y - a[1]) * e[1]) / L, 0, 1)
            D = np.minimum(D, np.hypot(X - a[0] - t * e[0], Y - a[1] - t * e[1]))
            if a[1] != b[1]: In ^= ((a[1] > Y) != (b[1] > Y)) & (X < (b[0] - a[0]) * (Y - a[1]) / (b[1] - a[1]) + a[0])
        s.g = np.where(In, -D, D).astype(np.float32)
    def __call__(s, x, y):
        u = np.clip((x - s.X0) / s.H, 0, s.g.shape[0] - 1.001); v = np.clip((y - s.Y0) / s.H, 0, s.g.shape[1] - 1.001)
        i, j = u.astype(int), v.astype(int); u, v = u - i, v - j; g = s.g
        return (g[i, j] * (1 - u) + g[i + 1, j] * u) * (1 - v) + (g[i, j + 1] * (1 - u) + g[i + 1, j + 1] * u) * v

# Die Front steht schraeg zu den Griffen (am GameSir gemessen: 27 Grad). Die Modelle liegen im
# Bild der Front (z = senkrecht aus der Front); Umriss und Griffe gelten in der Fotoansicht.
CA, SA, YS = .894, .447, 1.118
def photo(y, z): return y * CA + z * SA, z * CA - y * SA
def front(x, y): return -.010 * x * x - .006 * (y - .5) ** 2
def at(c): return float(front(c[0], c[1]))
def soft(a, b, k):
    h = np.clip(.5 + .5 * (a - b) / k, 0, 1); return b + (a - b) * h + k * h * (1 - h)

def rim(P, x, y):
    """Oberkante mit Schultern, gerade nach hinten gezogen; unterhalb der Schultern ohne Wirkung"""
    return P(x, y / YS) - 4 * smooth(2.6, .6, y)

def body(P, x, y, z, off=0.):
    v, w = photo(y, z); ax = np.abs(x)
    m = smooth(2.6, -1.4, v) * smooth(2.4, 4.6, ax)
    d = soft(P(x, v), rim(P, x, y), .2) - off - .2 * smooth(-1.2, -4, v)
    grip = .78 + 1.3 * smooth(4.2, 2.4, ax) - .09 * np.maximum(ax - 5, 0) ** 2 - .03 * np.maximum(-3.2 - v, 0) ** 2
    f = cut(d, soft(z - front(x, y), w - grip, .55) - off * .3, .40 + .85 * m)
    mid = np.maximum(-4.1 - 1.17 * (v - .25), -4.9); out = -3.7 - .10 * v - 1.1 * smooth(0, 2.5, v)
    k = smooth(3., 4.8, ax)
    return cut(f, (mid + (out - mid) * k - w) * (1 - .25 * (1 - k)), .7 + .85 * m)
def disc(x, y, z, cx, cy, r, a, b, e): return cut(np.hypot(x - cx, y - cy) - r, slab(z, a, b), e)
def pill(x, y, z, cx, cy, w, h, a, b, e): return cut(box2(x, y, cx, cy, w, h, min(w, h) / 2 - .001), slab(z, a, b), e)

def build(cfg):
    P = Poly([(a, b if b > -2.6 else -2.6 + (b + 2.6) * 1.16) for a, b in cfg["outline"]], True); parts = []           # (name, fn, bounds, h, tris, pivot)
    regs = [(n, Poly([(a, b * YS) for a, b in p], False) if p else None) for n, p in cfg["regions"]]
    S, R = [(a, b * YS) for a, b in cfg["stick"]], cfg.get("hole", 1.12)
    bx0, bx1 = cfg.get("bumper", (2.35, 5.85))
    def bumper(s):
        def f(x, y, z):
            u = x * s; q = np.maximum(np.maximum(bx0 - u - .18 * (z + .7), u - 6.6), 3.7 - y)
            return cut(cut(rim(P, x, y) - .17, np.maximum(-1.16 - z, z - front(x, y) + .34), .14), q, .12)
        return f
    def trigger(s, pocket=False):
        """Sitzt buendig unter der Schultertaste, laeuft nach hinten schmal zu, das Ende schwingt nach aussen.
        pocket: die Aussparung im Gehaeuse, nach oben offen"""
        def f(x, y, z):
            u = x * s; k = np.clip((-1.22 - z) / 2.6, 0, 1)
            side = np.maximum(tx0 + .5 * k ** 1.3 - u, u - (tx1 - .85 * k ** 2))
            if pocket: return np.maximum(np.maximum(side, 2.6 - y), np.maximum(z + 1.2, -3.8 - z))
            top = rim(P, x, y) - .06 + .20 * np.sin(k * 3.14159) - .58 * k ** 2.4
            return cut(cut(top, side, .34), np.maximum(np.maximum(z + 1.22, -3.8 - z), 2.6 - y), .22)
        return f
    tx0, tx1 = cfg.get("trigger", (3.1, 5.95))
    dp = cfg["dpad"]; dp = (dp[0], dp[1] * YS, *dp[2:])
    btn = {n: (c[0], c[1] * YS, *c[2:]) for n, c in cfg["buttons"].items()}                                   # name: (cx, cy, r) oder (cx, cy, w, h)
    def holes(x, y, z, deep, gap):
        h = np.full(np.broadcast(x, y, z).shape, 9., np.float32)
        for c in S: h = np.minimum(h, np.maximum(np.hypot(x - c[0], y - c[1]) - R - gap, at(c) - deep - z))
        return h
    def small(x, y, z):
        h = np.full(np.broadcast(x, y, z).shape, 9., np.float32)
        for c in btn.values():
            d = np.hypot(x - c[0], y - c[1]) - c[2] if len(c) == 3 else box2(x, y, c[0], c[1], c[2], c[3], min(c[2], c[3]) / 2 - .001)
            h = np.minimum(h, np.maximum(d - .045, at(c) - .28 - z))
        d = dp
        q = np.hypot(x - d[0], y - d[1]) - d[2] if d[3] == "disc" else np.minimum(box2(x, y, d[0], d[1], 2 * d[2], .72, .1), box2(x, y, d[0], d[1], .72, 2 * d[2], .1)) if d[3] == "cross" else 9
        return np.minimum(h, np.maximum(q - .05, at(d) - .28 - z))
    B0 = ((-8.4, 8.4), (-7.2, 5.7), (-7.6, .5))
    parts.append(("core", lambda x, y, z: np.maximum(body(P, x, y, z) + .1, -holes(x, y, z, 1.5, .02)), B0, .07, 2600, None))
    for k, (n, p) in enumerate(regs):
        def f(x, y, z, k=k, p=p):
            d = body(P, x, y, z)
            if p: d = cut(d, p(x, y) + .02, .05)
            for _, q in regs[k + 1:]: d = cut(d, -q(x, y) + .02, .05)
            d = cut(d, -np.minimum(bumper(1)(x, y, z), bumper(-1)(x, y, z)) + .04, .03)
            d = cut(d, -np.minimum(trigger(1, True)(x, y, z), trigger(-1, True)(x, y, z)) + .04, .05)
            return cut(cut(d, -holes(x, y, z, 1.4, 0), .09), -small(x, y, z), .035)
        parts.append((n, f, B0, .05, cfg["tris"][k], None))
    for s, n in ((-1, "l"), (1, "r")):
        b = ((1.5, 7) if s > 0 else (-7, -1.5), (2.2, 6.1), (-4.4, .2))
        parts.append((n + "b", bumper(s), b, .04, 1300, (s * 3, 3.4, -.7)))
        parts.append((n + "t", trigger(s), b, .04, 1700, (s * 4.4, 3.4, -1.2)))
    for i, c in enumerate(S):
        z0 = at(c); b = ((c[0] - 1.5, c[0] + 1.5), (c[1] - 1.5, c[1] + 1.5), (z0 - 1.6, z0 + 1.3)); q = cfg.get("cap", .88)
        def well(x, y, z, c=c, z0=z0):
            r = np.hypot(x - c[0], y - c[1]); return np.maximum(cut(r - R + .03, slab(z, z0 - 1.35, z0 + .05), .06), -(np.sqrt(r * r + (z - z0 - .72) ** 2) - 1.24))
        def neck(x, y, z, c=c, z0=z0):
            r = np.hypot(x - c[0], y - c[1]); return np.minimum(cut(r - .40, slab(z, z0 - 1.2, z0 + .35), .05), np.sqrt(r * r + (z - z0 + 1.08) ** 2) - .84)
        def cap(x, y, z, c=c, z0=z0):
            r = np.hypot(x - c[0], y - c[1]); d = cut(r - q, slab(z, z0 + .22, z0 + .60), .16)
            return cut(d, -(np.sqrt((r / 1.0) ** 2 + (z - z0 - 1.62) ** 2) - 1.16), .07)
        pv = (c[0], c[1], z0 - .9)
        parts += [(f"well{i}", well, b, .035, 900, None), (f"neck{i}", neck, b, .04, 500, pv), (f"cap{i}", cap, b, .03, 1500, pv)]
    for n, c in btn.items():
        z0 = at(c); w = (c[2] if len(c) == 3 else max(c[2], c[3]) / 2) + .15
        up = cfg.get("lift", .16) if n in "abxy" else .07
        def f(x, y, z, c=c, z0=z0, up=up):
            if len(c) == 3:
                r = np.hypot(x - c[0], y - c[1]); return cut(r - c[2], np.maximum(z0 - .3 - z, z - z0 - up + .12 * (r / c[2]) ** 2), .05)
            return pill(x, y, z, c[0], c[1], c[2], c[3], z0 - .3, z0 + up, .05)
        parts.append((n, f, ((c[0] - w, c[0] + w), (c[1] - w, c[1] + w), (z0 - .45, z0 + .35)), .02 if w < .5 else .025, 420 if len(c) == 3 else 300, (c[0], c[1], z0)))
    d = dp; z0 = at(d); b = ((d[0] - 1.5, d[0] + 1.5), (d[1] - 1.5, d[1] + 1.5), (z0 - .5, z0 + .5))
    if d[3] == "petals":
        for n, sx, sy in (("up", 0, 1), ("down", 0, -1), ("left", -1, 0), ("right", 1, 0)):
            cx, cy = d[0] + sx * .72, d[1] + sy * .72
            def f(x, y, z, cx=cx, cy=cy, sx=sx, sy=sy):
                u, w = (x - cx) * sx + (y - cy) * sy, (x - cx) * sy + (y - cy) * sx
                q = np.maximum(np.maximum(np.abs(w) - .34, u - .45), (np.abs(w) - u) * .707 - .42)
                return cut(q, slab(z, z0 - .3, z0 + .17 - .25 * (np.hypot(x - d[0], y - d[1]) - .8) ** 2), .07)
            parts.append((n, f, ((cx - .7, cx + .7), (cy - .7, cy + .7), b[2]), .025, 420, (cx, cy, z0)))
    else:
        def f(x, y, z):
            r = np.hypot(x - d[0], y - d[1]); q = np.minimum(box2(x, y, d[0], d[1], 2 * d[2] - .04, .7, .1), box2(x, y, d[0], d[1], .7, 2 * d[2] - .04, .1))
            if d[3] == "cross": return cut(q, slab(z, z0 - .3, z0 + .2 + .03 * r * r), .06)
            if cfg.get("facet"):                            # Schale mit aufgesetztem Kreuz
                return np.minimum(cut(r - d[2] + .02, slab(z, z0 - .3, z0 + .04 + .16 * (r / d[2]) ** 2), .05), cut(np.maximum(q, r - d[2] + .02), slab(z, z0 - .3, z0 + .17 + .06 * (r / d[2]) ** 2), .05))
            return cut(r - d[2] + .02, slab(z, z0 - .3, z0 + .27 - .05 * (r / d[2]) ** 2), .09)
        parts.append(("dpad", f, b, .03, 1500, (d[0], d[1], z0 - .2)))
    return parts

def mesh(fn, b, h, tris):
    ax = [np.arange(lo, hi + h, h, dtype=np.float32) for lo, hi in b]
    X, Y, Z = np.meshgrid(*ax, indexing="ij", sparse=True)
    F = np.broadcast_to(fn(X, Y, Z), [len(a) for a in ax]).astype(np.float32)
    g = openvdb.FloatGrid(1.); g.copyFromArray(np.clip(F / h, -4, 4)); v, q = g.convertToQuads(0.)
    v = v * h + np.array([a[0] for a in ax]); me = bpy.data.meshes.new("m"); me.from_pydata(v.tolist(), [], q.tolist())
    ob = bpy.data.objects.new("m", me); bpy.context.collection.objects.link(ob); bpy.context.view_layer.objects.active = ob
    m = ob.modifiers.new("d", "DECIMATE"); m.ratio = min(1, tris / (2 * len(q)))
    ev = ob.evaluated_get(bpy.context.evaluated_depsgraph_get()).to_mesh(); bm = bmesh.new(); bm.from_mesh(ev); bmesh.ops.triangulate(bm, faces=bm.faces)
    V = np.array([p.co[:] for p in bm.verts]); T = np.array([[p.index for p in f.verts] for f in bm.faces]); bm.free()
    ob.evaluated_get(bpy.context.evaluated_depsgraph_get()).to_mesh_clear(); bpy.data.objects.remove(ob); bpy.data.meshes.remove(me)
    e = h * .6; N = np.stack([fn(*(V + e * np.eye(3)[i]).T) - fn(*(V - e * np.eye(3)[i]).T) for i in range(3)], 1)
    N /= np.linalg.norm(N, axis=1, keepdims=True) + 1e-9
    n = np.cross(V[T[:, 1]] - V[T[:, 0]], V[T[:, 2]] - V[T[:, 0]]); flip = (n * N[T].mean(1)).sum(1).sum() < 0
    return V, N, (T[:, ::-1] if flip else T)

def shade(V, N, fns):
    """Umgebungsverschattung: 40 Richtungen je Punkt, wie nah kommt die Szene dem Strahl"""
    k = np.arange(40) + .5; ph = np.arccos(1 - k / 40); th = k * 2.39996; a = np.arange(1, 7) ** 1.5 * .085
    t = np.where(np.abs(N[:, :1]) < .8, [[1., 0, 0]], [[0, 1., 0]]); u = np.cross(N, t); u /= np.linalg.norm(u, axis=1, keepdims=True); w = np.cross(N, u)
    acc = np.zeros(len(V)); tot = 0
    for p, q in zip(ph, th):
        c = np.cos(p); D = N * c + (u * np.cos(q) + w * np.sin(q)) * np.sin(p); vis = np.ones(len(V))
        for s in a:
            Q = V + N * .03 + D * s; m = np.full(len(V), 9.)
            for f, b in fns:
                near = np.all([(Q[:, i] > b[i][0]) & (Q[:, i] < b[i][1]) for i in range(3)], 0)
                if near.any(): m[near] = np.minimum(m[near], f(*Q[near].T))
            vis = np.minimum(vis, np.clip(.5 + m / (s * .35), 0, 1))
        acc += vis * c; tot += c
    return acc / tot

def export(name, cfg, out):
    t0 = time.time(); parts = build(cfg); fns = [(p[1], p[2]) for p in parts if p[0] != "core"]; info, vb, ib, vo, io = [], [], [], 0, 0
    for n, f, b, h, tr, pv in parts:
        V, N, T = mesh(f, b, h, tr); ao = shade(V, N, fns)
        if len(V) > 65535: raise SystemExit(f"{name}/{n}: zu viele Punkte")
        r = np.zeros(len(V), np.dtype([("p", "<i2", 3), ("a", "u1"), ("_", "u1"), ("n", "i1", 3), ("_2", "i1")]))
        r["p"] = np.round(V * 3000); r["a"] = np.round(np.clip(ao, 0, 1) * 255); r["n"] = np.round(N * 127)
        info.append(dict(n=n, v=vo, i=io, c=T.size, p=[round(q, 3) for q in pv] if pv else None)); vb.append(r); ib.append(T.astype("<u2").ravel()); vo += len(V); io += T.size
        print(f"  {n}: {len(V)} Punkte, {len(T)} Dreiecke, Licht {ao.mean():.2f}", flush=True)
    vb, ib = np.concatenate(vb).tobytes(), np.concatenate(ib).tobytes()
    open(os.path.join(out, name + ".bin"), "wb").write(vb + ib)
    json.dump(dict(vb=len(vb), parts=info), open(os.path.join(out, name + ".json"), "w"), separators=(",", ":"))
    print(f"{name}: {vo} Punkte, {io // 3} Dreiecke, {(len(vb) + len(ib)) // 1024} KB, {time.time() - t0:.0f} s", flush=True)

def abxy(cx, cy, s, r, swap=False):
    k = dict(a=(0, -1), b=(1, 0), x=(-1, 0), y=(0, 1))     # Lage nach Xbox-Zaehlung (unten = a)
    return {n: (cx + dx * s, cy + dy * s / YS, r) for n, (dx, dy) in k.items()}   # Hoehe wird mit YS gestreckt, deshalb hier geteilt

PADS = dict(
 gamesir=dict(
  outline=[(0,4.24),(1.4,4.25),(2.8,4.27),(4.3,4.15),(5.43,3.57),(5.9,2.8),(6.46,1.45),(7.03,-.26),(7.45,-2.07),(7.7,-3.9),(7.72,-5.07),(7.35,-6.05),(6.36,-6.46),(5.3,-5.9),(4.65,-4.8),(4,-3.5),(3.4,-2.9),(2.5,-2.66),(1.2,-2.64),(0,-2.64)],
  regions=[("grips", None), ("plate", [(0,7),(9,7),(7.2,3.9),(5.9,2.95),(5.74,1.7),(3.15,-2.33),(2.9,-4),(0,-4)])], tris=[6500, 12000],
  stick=[(-3.95,1.6),(2.04,-.57)], dpad=(-2.07,-.3,1.2,"disc"),
  buttons=dict(abxy(3.98,2,1.02,.5), view=(-1.86,3.2,.34), menu=(1.86,3.2,.34), home=(0,2.8,.52), share=(0,1.66,.92,.46), m=(0,-1.3,.92,.46))),
 xbox=dict(
  outline=[(0,4.1),(2.3,4.2),(4.3,4.42),(5.4,3.9),(6.1,2.9),(6.7,1.4),(7.2,-.4),(7.55,-2.4),(7.65,-4.3),(7.3,-5.6),(6.5,-6.05),(5.6,-5.6),(4.9,-4.4),(4.1,-3.3),(3.2,-2.85),(1.6,-2.75),(0,-2.75)],
  regions=[("shell", None), ("bridge", [(0,7),(2.6,7),(2.3,4.05),(1.5,3.75),(1.15,3.1),(.8,2.45),(0,2.3)])], tris=[15000, 2200],
  stick=[(-4.05,1.55),(1.95,-.8)], dpad=(-2,-.8,1.2,"disc"), facet=True, cap=.86,
  buttons=dict(abxy(4.05,1.6,1.02,.52), view=(-1.3,1.55,.3), menu=(1.3,1.55,.3), home=(0,3.15,.56), share=(0,.85,.62,.3))),
 dualsense=dict(
  outline=[(0,4.25),(2.8,4.3),(4.4,4.5),(5.8,4.25),(6.7,3.2),(7.2,1.6),(7.7,-.6),(8,-2.8),(7.95,-4.8),(7.3,-6),(6.4,-6.2),(5.6,-5.6),(5,-4.3),(4.4,-3.2),(3.7,-2.8),(2.2,-2.7),(0,-2.7)],
  regions=[("shell", None), ("mid", [(0,7),(3.35,7),(3.25,1.5),(3.95,.7),(4.3,-.9),(4,-2.3),(4.3,-4.2),(0,-4.2)]), ("bar", [(0,3.95),(3.17,3.95),(2.98,1.42),(0,1.42)]), ("pad", [(0,7),(3.06,7),(2.86,1.7),(2.6,1.36),(0,1.36)])], tris=[11000, 6000, 900, 2200],
  stick=[(-2.5,-.95),(2.5,-.95)], dpad=(-5.15,1.65,1.2,"petals"), hole=1.2, cap=.9, bumper=(3.6, 6.2),
  buttons=dict(abxy(5.15,1.65,.98,.48), view=(-3.72,3.05,.26,.6), menu=(3.72,3.05,.26,.6), home=(0,-.85,.4), share=(0,-1.65,.6,.24))),
 switch=dict(
  outline=[(0,4.1),(2.5,4.25),(4.5,4.4),(5.7,3.9),(6.4,2.8),(6.9,1.2),(7.3,-.8),(7.55,-2.8),(7.5,-4.8),(6.95,-5.9),(6.1,-6.1),(5.3,-5.5),(4.7,-4.3),(4,-3.2),(3.1,-2.7),(1.5,-2.6),(0,-2.6)],
  regions=[("grips", None), ("plate", [(0,7),(9,7),(7.6,3.6),(6.3,2.9),(6.35,1.2),(5.6,-.6),(4.3,-2),(3.5,-4),(0,-4)])], tris=[6000, 11000],
  stick=[(-4.2,1.5),(2.05,-.75)], dpad=(-2.05,-.75,1.08,"cross"), cap=.9,
  buttons=dict(abxy(4.25,1.5,1.06,.53), view=(-1.7,2.75,.28), menu=(1.7,2.75,.28), home=(.95,1.75,.32), share=(-.95,1.75,.44,.44))),
)
if __name__ == "__main__":
    a = sys.argv[sys.argv.index("--") + 1:]; os.makedirs(a[0], exist_ok=True)
    for n in a[1:] or PADS: export(n, PADS[n], a[0])
