/**
 * Geraete-Knopf in der Notch: iPhone, Maus, Headset, Controller und AirPods tropfen als Kreise mit Akkuring heraus, auch wenn sie
 * aus sind (dann grau mit dem letzten Stand). Ein Klick laesst aus dem Kreis die Karte des Geraets entstehen: der Koerper
 * waechst (layCard, airpods.css), das Bild fliegt an seinen Platz in der Karte. Beim Schliessen geht es denselben Weg zurueck.
 *
 * Federn und Faden wie beim Einstellungsfenster (detach.ts); weichgezeichnet wird nur, solange sich etwas bewegt.
 */
import "./devices.css";
import { art, type AirPods } from "./airpods";
import { aim, calm, spring, step } from "./detach";
import type { DeviceInfo } from "./devicecard";
import { GAP, type Box, type Origin } from "./origin";
import type { PadInfo } from "./padcard";
import { PHONE_ART, type PhoneInfo } from "./phonecard";

export type Known = { phone?: PhoneInfo; mouse?: DeviceInfo; headset?: DeviceInfo; pad?: PadInfo; pods?: AirPods };
export type DevId = keyof Known;
const IDS: DevId[] = ["phone", "mouse", "headset", "pad", "pods"];

/** Durchmesser und Abstand der Kreise */
const D = 72, STEP = D + GAP;
const STAY_MS = 6000;
const PACE = 1.2;
/** Bild im Kreis: gleich gross wie in der Karte (w, h an der Stelle x, y), nur verkleinert (f) und auf die Mitte des Geraets gesetzt */
const PIC = {
  phone: { x: 16, y: 64, w: 288, h: 152, f: 0.27, cx: 0, cy: 0 },
  mouse: { x: 16, y: 64, w: 288, h: 152, f: 0.36, cx: -2.5, cy: -4 },
  headset: { x: 16, y: 64, w: 288, h: 152, f: 0.33, cx: -2, cy: 0 },
  pad: { x: 16, y: 64, w: 288, h: 152, f: 0.27, cx: 0, cy: 1 },
  pods: { x: 16, y: 16, w: 112, h: 112, f: 0.5, cx: 0, cy: 14 },
};
/** Mitte des Bilds liegt ueber der Kreismitte, darunter steht der Akkustand */
const UP = 6;

type Face = { name: string; on: boolean; /** 0..1 */ level: number | null; low: boolean; text: string };

function face(id: DevId, k: Known): Face {
  if (id === "pad") {
    const d = k.pad!, b = d.battery;
    return { name: d.name, on: d.on, level: b == null ? null : Math.max(0.08, b / 3), low: b != null && b <= 1, text: b == null ? "" : ["leer", "niedrig", "mittel", "voll"][b] ?? "" };
  }
  let name: string, on: boolean, pct: number | null, charging = false;
  if (id === "pods") {
    const d = k.pods!, buds = [d.left, d.right].filter((n): n is number => n != null);
    [name, on, pct] = [d.name, d.connected || d.open, buds.length ? Math.min(...buds) : d.case];
  } else if (id === "phone") {
    const d = k.phone!;
    [name, on, pct] = [d.name, d.on, d.battery];
  } else {
    const d = k[id]!;
    [name, on, pct, charging] = [d.name, d.on, d.battery, d.charging];
  }
  return { name, on, level: pct == null ? null : pct / 100, low: pct != null && pct <= 15 && !charging, text: pct == null ? "" : `${pct} %` };
}

function picture(id: DevId, k: Known) {
  const el = document.createElement("span"), p = PIC[id];
  el.className = "gr-pic";
  el.style.width = `${p.w}px`;
  el.style.height = `${p.h}px`;
  if (id === "phone") el.innerHTML = PHONE_ART;
  else if (id === "pods") el.innerHTML = art();
  else el.innerHTML = `<img src="/controller/${id === "pad" ? k.pad!.kind : id}.webp" alt="" draggable="false">`;
  return el;
}

const load = (): Known => {
  try { return JSON.parse(localStorage.getItem("devices") ?? "{}") as Known; } catch { return {}; }
};

type Item = {
  id: DevId; el: HTMLButtonElement; blob: HTMLElement; thread: HTMLElement;
  /** Abstand von der Notch, Lage an ihr entlang, Durchmesser, Dicke des Fadens */
  d: ReturnType<typeof spring>; a: ReturnType<typeof spring>; s: ReturnType<typeof spring>; k: ReturnType<typeof spring>;
  steps: [number, () => void][];
  /** Karte offen: der Kreis ist gerade die Karte */
  away: boolean;
};

export class Devices {
  readonly known: Known = load();
  /** Kreise sind draussen (oder eine Karte aus ihnen) */
  open = false;
  private active: DevId | null = null;
  private box = document.createElement("div");
  private goo: HTMLElement;
  private edge: HTMLElement;
  private items: Item[] = [];
  private dock = "top";
  /** Mitte der Notch-Kante im Fenster, halbe Laenge der Kante */
  private at = { x: 0, y: 0, half: 0 };
  private raf = 0;
  private stay = 0;
  private flight = 0;

  constructor(private notch: HTMLElement, private io: {
    changed: () => void;
    /** Karte zu diesem Geraet oeffnen */
    show: (id: DevId, from: Origin, k: Known) => void;
    /** Kreise da: Geraete oefter abfragen */
    watch: (on: boolean) => void;
  }) {
    this.box.className = "gr";
    this.box.innerHTML = '<svg width="0" height="0" aria-hidden="true"><filter id="gr-goo" x="0" y="0" width="1" height="1" color-interpolation-filters="sRGB"><feGaussianBlur in="SourceGraphic" stdDeviation="7"/><feColorMatrix values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 24 -12"/></filter></svg><div class="gr-goo" aria-hidden="true"><i></i></div>';
    this.goo = this.box.querySelector<HTMLElement>(".gr-goo")!;
    this.edge = this.goo.querySelector("i")!;
    notch.before(this.box);
    this.box.addEventListener("pointermove", () => this.arm());
    // beim Start weiss noch niemand, ob sie da sind
    for (const id of IDS) if (this.known[id]) id === "pods" ? Object.assign(this.known.pods!, { open: false, connected: false }) : (this.known[id]!.on = false);
  }

  /** neuer Stand eines Geraets */
  update<K extends DevId>(id: K, d: NonNullable<Known[K]>) {
    if (!d.name) return;
    const old = this.known[id];
    if (id === "pods" && old) {
      // die Staende kommen nur bei offenem Case: sonst gelten die letzten weiter
      const o = old as AirPods, n = d as AirPods;
      d = { ...n, left: n.left ?? o.left, right: n.right ?? o.right, case: n.case ?? o.case } as unknown as NonNullable<Known[K]>;
    }
    this.known[id] = d as Known[K];
    this.save();
    const it = this.items.find((i) => i.id === id);
    if (it) this.paint(it);
  }

  private save() {
    try { localStorage.setItem("devices", JSON.stringify(this.known)); } catch { /* dann eben ohne Gedaechtnis */ }
  }

  /** entkoppelt: nicht mehr zeigen (haengt der Kreis gerade, erst beim naechsten Mal) */
  forget(id: DevId) {
    if (!this.known[id] || this.open) return;
    delete this.known[id];
    this.save();
  }

  /** ein Kreis, der schon an seinem Platz haengt: aus der Kapsel geworden (capsule.ts, Koppeln) */
  hang(id: DevId) {
    if (this.open) return;
    this.show([id], true);
  }

  /** schon einmal ein Geraet gesehen? */
  get any() { return IDS.some((id) => this.known[id]); }

  /** Karte ist aus einem Kreis entstanden */
  get card() { return this.active != null; }

  toggle() {
    if (this.open) this.close(); else this.show();
  }

  private show(ids = IDS.filter((id) => this.known[id]), there = false) {
    if (!ids.length) return;
    clearTimeout(this.stay);
    this.open = true;
    this.active = null;
    this.items.forEach((i) => { i.el.remove(); i.blob.remove(); i.thread.remove(); });
    this.items = ids.map((id) => this.make(id));
    if (there) for (const it of this.items) { Object.assign(it, { d: spring(GAP + D / 2), a: spring(0), s: spring(D) }); it.el.classList.add("here"); }
    this.box.classList.add("live");
    this.io.watch(true);
    this.io.changed(); // Lage setzen, bevor sich etwas bewegt
    this.enter();
    this.arm();
  }

  close() {
    if (!this.open) return;
    clearTimeout(this.stay);
    this.open = false;
    this.active = null;
    this.io.watch(false);
    this.leave(this.items.filter((i) => !i.away));
    this.io.changed();
  }

  private arm(ms = STAY_MS) {
    clearTimeout(this.stay);
    if (this.open && !this.active) this.stay = window.setTimeout(() => this.close(), ms);
  }

  private make(id: DevId): Item {
    const el = document.createElement("button"), blob = document.createElement("i"), thread = document.createElement("i");
    el.className = "gr-i";
    el.innerHTML = '<svg class="gr-ring" viewBox="0 0 72 72" aria-hidden="true"><circle cx="36" cy="36" r="32.5"/><circle class="v" cx="36" cy="36" r="32.5" pathLength="100"/></svg><span class="gr-t"></span>';
    const p = PIC[id], pic = picture(id, this.known);
    pic.style.setProperty("--t", `translate(${-p.w / 2 - p.cx * p.f}px, ${-p.h / 2 - p.cy * p.f - UP}px)`);
    pic.style.setProperty("--f", String(p.f));
    el.append(pic);
    el.addEventListener("click", () => this.pick(id));
    this.goo.append(blob, thread);
    this.box.append(el);
    const it: Item = { id, el, blob, thread, d: spring(-26), a: spring(0), s: spring(22), k: spring(0), steps: [], away: false };
    this.paint(it);
    return it;
  }

  private paint({ id, el }: Item) {
    const f = face(id, this.known);
    el.classList.toggle("off", !f.on);
    el.classList.toggle("low", f.low);
    el.style.setProperty("--v", String(Math.round((f.level ?? 0) * 100)));
    el.querySelector(".gr-t")!.textContent = f.text;
    const say = `${f.name}${f.on ? "" : ", aus"}${f.text ? `, ${f.on ? "" : "zuletzt "}Akku ${f.text}` : ""}`;
    el.setAttribute("aria-label", say);
    el.title = say;
  }

  private spot(i: number) { return (i - (this.items.length - 1) / 2) * STEP; }

  /** heraustropfen, einer nach dem anderen */
  private enter() {
    this.items.forEach((it, i) => {
      if (it.away) return;
      const a = this.spot(i), start = Math.max(-this.at.half, Math.min(this.at.half, a));
      if (calm()) {
        Object.assign(it, { d: spring(GAP + D / 2), a: spring(a), s: spring(D), k: spring(0), steps: [] });
        it.el.classList.add("in");
        return;
      }
      // der Kreis, aus dem gerade die Karte zurueckkam, haengt schon
      if (it.d.to > 0 && Math.abs(it.d.x - it.d.to) < 1) { it.steps = []; it.el.classList.add("in"); return; }
      // war er noch auf dem Rueckweg, geht es von dort aus weiter
      if (!it.el.classList.contains("here")) Object.assign(it, { d: spring(-26), a: spring(start), s: spring(22), k: spring(0) });
      const t = i * 0.055;
      it.steps = [
        // haengt am Faden ...
        [t, () => { it.el.classList.add("here"); it.k.x = 46; aim(it.k, 0, 11, 1); aim(it.s, 56, 19, 0.8); aim(it.d, 34, 17, 0.8); aim(it.a, a, 13, 0.8); }],
        // ... reisst ab und federt aus
        [t + 0.17, () => { aim(it.d, GAP + D / 2, 15, 0.5); aim(it.s, D, 16, 0.55); }],
        [t + 0.2, () => it.el.classList.add("in")],
      ];
    });
    this.run();
  }

  /** zurueck in die Notch */
  private leave(items: Item[]) {
    items.forEach((it, i) => {
      it.el.classList.remove("in");
      if (calm()) { it.el.classList.remove("here"); it.steps = []; return; }
      const near = Math.max(-this.at.half, Math.min(this.at.half, it.a.x));
      it.steps = [[(items.length - 1 - i) * 0.035, () => {
        aim(it.d, -26, 13, 1); aim(it.s, 26, 13, 1); aim(it.a, near, 13, 1); aim(it.k, 34, 14, 1);
      }]];
    });
    this.run();
  }

  private run() {
    cancelAnimationFrame(this.raf);
    this.goo.classList.add("live");
    let last = 0, t = 0;
    const frame = (now: number) => {
      const dt = (Math.min(50, last ? now - last : 16) / 1000) * PACE;
      last = now;
      t += dt;
      let still = true;
      for (const it of this.items) {
        while (it.steps[0] && t >= it.steps[0][0]) it.steps.shift()![1]();
        still = step([it.d, it.a, it.s, it.k], dt) && !it.steps.length && still;
      }
      this.draw();
      if (still) this.rest(); else this.raf = requestAnimationFrame(frame);
    };
    if (calm()) { this.draw(); this.rest(); return; }
    this.draw();
    this.raf = requestAnimationFrame(frame);
  }

  private rest() {
    this.goo.classList.remove("live");
    for (const it of this.items) {
      for (const s of [it.d, it.a, it.s, it.k]) { s.x = s.to; s.v = 0; }
      if (it.d.to < 0) it.el.classList.remove("here");
    }
    this.draw();
    if (!this.open) this.box.classList.remove("live");
  }

  /** Abstand/Lage in Punkte neben der Kante */
  private point(d: number, a: number) {
    return this.dock === "top" ? { x: a, y: d } : { x: this.dock === "left" ? d : -d, y: a };
  }

  private draw() {
    const top = this.dock === "top", put = (e: HTMLElement, x: number, y: number, w: number, h: number, r: number) => {
      e.style.cssText = `left:${x - w / 2}px;top:${y - h / 2}px;width:${w}px;height:${h}px;border-radius:${r}px`;
    };
    const e = this.point(-20, 0), long = this.at.half * 2 + 40;
    put(this.edge, e.x, e.y, top ? long : 40, top ? 40 : long, 0);
    for (const it of this.items) {
      const p = this.point(it.d.x, it.a.x), s = Math.max(0, it.s.x), k = it.away ? 0 : Math.max(0, it.k.x);
      put(it.blob, p.x, p.y, it.away ? 0 : s, it.away ? 0 : s, s / 2);
      const len = Math.max(0, it.d.x + 10), m = this.point(it.d.x - len / 2, it.a.x);
      put(it.thread, m.x, m.y, top ? k : len, top ? len : k, 0);
      it.el.style.transform = `translate(${p.x - D / 2}px, ${p.y - D / 2}px) scale(${s / D})`;
      it.el.classList.toggle("away", it.away);
    }
  }

  /** Kreis im Fenster */
  private rect(it: Item): Box {
    const p = this.point(GAP + D / 2, this.spot(this.items.indexOf(it)));
    return { x: this.at.x + p.x - D / 2, y: this.at.y + p.y - D / 2, w: D, h: D };
  }

  private pick(id: DevId) {
    const it = this.items.find((i) => i.id === id)!;
    if (!this.open || this.active) return;
    clearTimeout(this.stay);
    this.active = id;
    this.io.show(id, {
      at: () => this.rect(it),
      go: (card) => {
        it.away = true;
        it.el.classList.remove("in");
        this.fly(it, card, true);
        this.leave(this.items.filter((i) => i !== it));
      },
      leave: (card) => this.fly(it, card, false),
      back: () => {
        // schon neue Kreise (Knopf zweimal gedrueckt)
        if (!this.items.includes(it)) { this.landed(); return; }
        it.away = false;
        this.active = null;
        this.landed();
        // inzwischen alles zu: der Kreis geht gleich weiter in die Notch
        if (!this.open) { this.box.classList.add("live"); this.leave([it]); return; }
        // das Bild ist gerade hier gelandet: sofort uebernehmen, nur Ring und Akkustand blenden ein
        const pic = it.el.querySelector<HTMLElement>(".gr-pic")!;
        pic.style.transition = "none";
        it.el.classList.add("in");
        void pic.offsetWidth;
        pic.style.transition = "";
        this.enter();
        this.arm(4000);
      },
    }, this.known);
  }

  private landed() {
    clearTimeout(this.flight);
    this.notch.parentElement!.querySelector(".gr-fly")?.remove();
  }

  /** Bild des Geraets zwischen Kreis und Karte; Zeiten wie der Koerper in airpods.css */
  private fly(it: Item, card: { x: number; y: number }, out: boolean) {
    this.landed();
    if (calm()) return;
    const p = PIC[it.id], c = this.rect(it), el = picture(it.id, this.known);
    el.classList.add("gr-fly");
    el.classList.toggle("off", !face(it.id, this.known).on);
    const x = card.x + p.x, y = card.y + p.y;
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
    const small = `translate(${c.x + D / 2 - x - p.w / 2 - p.cx * p.f}px, ${c.y + D / 2 - y - p.h / 2 - p.cy * p.f - UP}px) scale(${p.f})`;
    el.style.setProperty("--small", small);
    if (!out) el.classList.add("big");
    // ueber der Karte
    this.notch.parentElement!.append(el);
    void el.offsetWidth;
    el.classList.toggle("big", out);
    this.flight = window.setTimeout(() => this.landed(), out ? 720 : 620);
  }

  /** Lage zur Notch; gibt die Flaeche der Kreise zurueck, solange sie zu sehen sind */
  place(notch: Box & { r: number }, dock: string, allowed: boolean): Box | null {
    const top = dock === "top";
    this.dock = dock;
    this.at = {
      x: top ? innerWidth / 2 : dock === "left" ? notch.x + notch.w : notch.x, y: top ? notch.y + notch.h : innerHeight / 2,
      half: Math.max(0, (top ? notch.w : notch.h) / 2 - notch.r - 20),
    };
    this.box.style.left = `${this.at.x}px`;
    this.box.style.top = `${this.at.y}px`;
    this.box.classList.toggle("side", !top);
    this.box.classList.toggle("hidden", !allowed);
    if (!this.open || this.active || !allowed) return null;
    const all = this.items.map((i) => this.rect(i)), l = all[0], r = all[all.length - 1];
    return { x: l.x, y: l.y, w: r.x + D - l.x, h: r.y + D - l.y };
  }
}
