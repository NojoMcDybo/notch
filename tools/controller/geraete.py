"""Baut Maus und Headset fuer ihre Karten, mit demselben Verfahren wie die Controller (modelle.py). Aufruf:
blender -b --python tools/controller/geraete.py -- <Zielordner> [name ...]
Einheit cm, x rechts, y oben (Maus: vorn), z zum Betrachter (Maus: Oberseite). Alles innerhalb +-10,9 cm."""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
import modelle
from modelle import Poly, box2, cut, disc, slab, smooth, soft


def oval(x, y, a, b):
    k = np.hypot(x / a, y / b) + 1e-6
    return k * (k - 1) / (np.hypot(x / a ** 2, y / b ** 2) + 1e-6)


def mouse():
    # Verhaeltnisse von Produktbildern abgelesen: Umriss von oben, Ruecken von der Seite
    P = Poly([(0, 6.3), (1.2, 6.15), (2.45, 5.5), (2.92, 4.7), (2.95, 3), (2.92, .5), (2.98, -1.5), (3.08, -3), (2.9, -4.5), (2.2, -5.7), (1.1, -6.22), (0, -6.3)], True)
    BACK = np.polyfit([6.3, 4.7, 3.15, .9, 0, -1.2, -2.5, -4.4, -5.5, -6.3], [-.42, .24, .95, 1.84, 1.98, 1.95, 1.66, .86, .1, -.72], 6)
    def top(x, y): return np.polyval(BACK, np.clip(y, -6.6, 6.6)) - .05 * x * x - .0085 * x ** 4
    def floor(y): return -1.95 + .15 * np.maximum(y - 4.1, 0) ** 2      # der Boden laeuft vorn zu den Tasten hin hoch
    def hull(x, y, z, off=0.):
        y6 = smooth(4.4, 5.8, y)
        d = P(x, y) + .34 * smooth(-.66, -.9, z) * y6 + .1 * smooth(-.6, -1.9, z) - off     # vorn unter den Tasten eingezogen, gleicher Bogen
        return cut(cut(d, (z - top(x, y)) * .93 - off * .4, .8 - .55 * y6), floor(y) - z, .3)
    wheel = (0, 3.95, .34)
    slot = lambda x, y: box2(x, y, 0, 3.95, .94, 2.62, .44)
    side = {"view": (1.33, 1.74), "menu": (-.62, 1.74)}     # Daumentasten, links; steigen nach hinten leicht an
    def thumb(y, z, c, off=0.): return box2(y, z + .05 + .13 * y, c[0], 0, c[1] + 2 * off, .56 + 2 * off, .25 + off)
    def split(x, y, z, off=0.):                              # Tasten: hinten gerade Fuge, seitlich schraeg hinab bis zur Lippe vorn
        return cut(.86 - y + off, (np.maximum(.95 - .37 * (y - .9), -.62) - z) * .93 + off, .55)
    def key(s):
        def f(x, y, z):
            d = cut(hull(x, y, z), np.maximum(split(x, y, z, .035), .035 - s * x), .06)
            return cut(d, -slot(x, y) + .02, .06)
        return f
    def shell(x, y, z):
        d = cut(hull(x, y, z), -split(x, y, z, -.03), .05)
        for c in side.values(): d = cut(d, -np.maximum(np.maximum(thumb(y, z, c, .07), x + 2.3), -4 - x), .05)
        d = cut(d, -np.maximum(slot(x, y), -.9 - z), .05)
        d = cut(d, -np.maximum(box2(x, z, 0, -1.12, 1.25, .5, .16), 5.2 - y), .05)                                  # Ladeanschluss
        r, t = np.hypot(x, y + 3.3), np.hypot(x + 1.72, y + .15)                                                   # unten: Deckel, Schalter
        d = cut(d, -np.maximum(np.abs(r - 1.5) - .05, z + 1.85), .02)
        return cut(d, -np.maximum(t - .42, z + 1.8), .03)
    def under(d, y, z, h): return cut(d, np.maximum(floor(y) - h - z, z - floor(y) - .12), .03)
    def feet(x, y, z):                                       # Gleitfuesse: grosses Feld vorn, Ring um den Sensor, Bogen hinten
        a = np.maximum(box2(x, y, 0, 3.3, 4.7, 2.5, .5), np.abs(x) - 2.02 - .13 * (y - 2))
        b = np.abs(np.hypot(x, (y - .35) * 1.08) - .72) - .2
        g = np.maximum(np.maximum(P(x, y) + .3, -P(x, y) - .84), y + 2.75)
        return under(np.minimum(a, np.minimum(b, g)), y, z, .05)
    def lens(x, y, z): return under(np.hypot(x, y - .35) - .3, y, z, -.02)
    def knob(x, y, z): return cut(np.hypot(x + 1.72, y + .15) - .33, slab(z, -1.93, -1.6), .04)
    def inner(x, y, z): return np.maximum(np.maximum(hull(x, y, z) + .24, -1.6 - z), np.where(slot(x, y) < .1, z + .5, -9))
    def polar(y, z): return np.hypot(y - wheel[1], z - wheel[2]), np.arctan2(z - wheel[2], y - wheel[1])
    def roll(x, y, z):
        r, a = polar(y, z)
        return cut(cut(r - 1.16 + .028 * (1 + np.cos(a * 40)) * (np.abs(x) < .3), .86 - r, .04), np.abs(x) - .34, .1)
    def rim(x, y, z):                                        # helle Felge mit Speichen
        r, a = polar(y, z); spoke = np.maximum(np.abs(np.sin(a * 2.5)) * r * .4 - .09, r - .8)
        return cut(np.minimum(np.abs(r - .84) - .1, spoke), np.abs(x) - .36, .04)
    B = ((-3.6, 3.6), (-6.8, 6.8), (-2.2, 2.4)); K = ((-3.6, 3.6), (.6, 6.8), (-1, 2.3)); W = ((-.55, .55), (2.6, 5.3), (-1, 1.7))
    parts = [("core", inner, B, .07, 1500, None), ("shell", shell, B, .045, 10000, None),
             ("a", key(-1), K, .04, 4200, (-1.6, 3.5, .8)), ("b", key(1), K, .04, 4200, (1.6, 3.5, .8)),
             ("foot", feet, ((-2.8, 2.8), (-6.4, 4.9), (-2.1, -1.6)), .04, 1800, None), ("lens", lens, ((-.5, .5), (-.2, .9), (-2.1, -1.7)), .03, 120, None),
             ("knob", knob, ((-2.2, -1.2), (-.7, .4), (-2.05, -1.5)), .03, 200, None),
             ("x", roll, W, .03, 3000, wheel), ("rim", rim, W, .03, 1400, None)]
    for n, c in side.items():
        def f(x, y, z, c=c): return cut(np.maximum(hull(x, y, z, .06), x + 2.3), thumb(y, z, c), .07)
        parts.append((n, f, ((-3.6, -2.1), (c[0] - 1.3, c[0] + 1.3), (-.9, .8)), .03, 900, (-2.9, c[0], 0)))
    return parts


def headset():
    # Verhaeltnisse von Produktbildern abgelesen. +z ist vorn (Arme und Tasten), 1 Einheit = gut 1,2 cm
    Y, PX, TOE = -4.1, 5.05, .16                             # Mitte der Muscheln, Lage des Gelenks, Muscheln leicht nach vorn geoeffnet
    BY = 2.2                                                 # Buegel: oben halbe Ellipse, darunter gerade
    def arch(x, y, a, b): return np.where(y > BY, oval(x, y - BY, a, b), np.abs(x) - a)
    def wide(y): return 1.1 + .32 * smooth(1, 6.5, y)
    def body(x, y, z, w=0.): return cut(cut(arch(x, y, 5.95, 5.8), -arch(x, y, 4.62 + .1 * smooth(2, 5, y), 5.05), .16), np.maximum(np.abs(z) - wide(y) + w, .6 - y), .2)
    def soft(x, y, z): return np.maximum(4.1 + .75 * (np.abs(x) - 4.6) - y, arch(x, y, 5.72, 5.57))     # Bereich des Lederpolsters
    def band(x, y, z): return cut(body(x, y, z), -np.maximum(soft(x, y, z) - .04, -9), .05)
    def liner(x, y, z): return cut(body(x, y, z, .07), soft(x, y, z), .07)
    def frame(x, y, z):                                      # innerer Rahmen mit dem Stoffband, unten drei Loecher
        d = cut(np.abs(arch(x, y, 4.3, 4.6)) - .1, np.maximum(np.abs(z) - 1.02, 1.55 - y), .08)
        h = np.minimum(np.hypot(y - 3.05, z) - .36, np.minimum(np.hypot(y - 2.4, z) - .2, np.hypot(y - 1.9, z) - .2))
        return cut(d, -h, .05)
    def strap(x, y, z):
        q = .05 * np.abs(((z * .9 + np.abs(x) * .5 + y * .2) % 1.) - .5) * 2       # gefaltetes Muster
        return cut(np.abs(arch(x, y, 4.08 + q, 4.38 + q)) - .09, np.maximum(np.abs(z) - .9, 3.6 - y), .06)
    def post(x, y, z):
        r = np.hypot(np.abs(x) - PX, z)
        return cut(np.minimum(r - .25, np.minimum(cut(r - .36, slab(y, -.62, -.1), .08), cut(r - .33, slab(y, .3, .7), .06))), slab(y, -1.2, .75), .05)
    def loc(s, x, z):                                        # in die Muschel: x nach aussen, z nach vorn
        x = s * x - PX; c, n = np.cos(TOE), np.sin(TOE); return PX + c * x - n * z, n * x + c * z
    def cup(s, fn):
        def f(x, y, z): u, w = loc(s, x, z); return fn(u, y - Y, w)
        return f
    ov = lambda y, z, a, b: oval(z * .985 + y * .17, y * .985 - z * .17, a, b)       # leicht geneigtes Oval
    def shell(x, y, z):
        d = cut(ov(y, z, 3.12, 3.5), slab(x, 4.05, 5.2), .3)
        d = np.minimum(d, cut(np.hypot(y - .1, z) - 2.86, slab(x, 5, 6.02), .16))    # aufgesetzte Trommel
        return cut(d, -cut(np.hypot(y - .1, z) - 2.64, 5.9 - x, .02), .04)
    def plate(x, y, z):                                      # runde Metallscheibe mit feiner Rille
        r = np.hypot(y - .1, z); return cut(cut(r - 2.6, slab(x, 5.5, 6.1), .07), .06 - np.hypot(r - 2.12, x - 6.1), .02)
    def pad(x, y, z):
        d = ov(y, z, 2.35, 2.72); return cut(np.abs(d) - 1.02, slab(x, 2.15, 4.12), .88)
    def mesh(x, y, z): return cut(ov(y, z, 2.0, 2.4), slab(x, 3.5, 4.1), .1)
    def arm(x, y, z):                                        # Arm vom Gelenk nach vorn um die Muschel
        a = np.clip(np.arctan2(y, z), .42, 1.62); R = 3.2 + .28 * smooth(.9, 1.6, a)
        return np.sqrt((z - R * np.cos(a)) ** 2 + (y - R * np.sin(a)) ** 2 + ((x - 5.02) * .8) ** 2) - .33
    def pill(x, y, z, x0, a, l=.2): return np.sqrt((np.hypot(z, y - .1) - 2.86) ** 2 + (x - x0) ** 2 + np.maximum(np.abs(np.arctan2(y, z) - a) * 2.86 - l, 0) ** 2) - .11
    parts = [("band", band, ((-6.1, 6.1), (.4, 8.2), (-1.6, 1.6)), .05, 4600, None), ("liner", liner, ((-6.1, 6.1), (3.6, 8), (-1.6, 1.6)), .05, 3000, None),
             ("frame", frame, ((-4.6, 4.6), (1.4, 7), (-1.2, 1.2)), .035, 3200, None), ("strap", strap, ((-4.4, 4.4), (3.4, 6.8), (-1.1, 1.1)), .04, 2600, None),
             ("post", post, ((-5.6, 5.6), (-1.3, .9), (-.5, .5)), .035, 1400, None)]
    for s, e in ((-1, "0"), (1, "1")):
        b = lambda p, q, r=3.9: ((s * p, s * q) if s > 0 else (s * q, s * p), (Y - 4.1, Y + 4.1), (-r - .4, r + .4))
        parts += [("cup" + e, cup(s, shell), b(3.2, 6.8), .05, 3200, None), ("plate" + e, cup(s, plate), b(4.8, 6.8, 2.8), .03, 2600, None),
                  ("pad" + e, cup(s, pad), b(1.3, 4.9), .055, 3000, None), ("mesh" + e, cup(s, mesh), b(2.8, 4.8, 2.6), .06, 400, None),
                  ("arm" + e, cup(s, arm), b(4, 6), .04, 1100, None),
                  ("taste" + e, cup(s, lambda x, y, z: pill(x, y, z, 5.5, .02)), ((s * 5.2, s * 6.7) if s > 0 else (s * 6.7, s * 5.2), (Y - .6, Y + .8), (2.1, 3.3)), .025, 300, None)]
    parts.append(("led", cup(1, lambda x, y, z: pill(x, y, z, 5.5, -.28, .02)), ((5.2, 6.7), (Y - 1.4, Y - .2), (2, 3.3)), .02, 200, None))
    return parts


if __name__ == "__main__":
    a = sys.argv[sys.argv.index("--") + 1:]; os.makedirs(a[0], exist_ok=True)
    modelle.build = lambda parts: parts
    todo = dict(mouse=mouse, headset=headset)
    for n in a[1:] or todo: modelle.export(n, todo[n](), a[0])
