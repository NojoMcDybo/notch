/**
 * Einstellungen loesen sich aus der Notch (und fliessen beim Schliessen zurueck) — wie die AirPods-Karte: oben faehrt
 * die Notch auf ihre Leiste ein, unten zieht sich die Fluessigkeit zum Tropfen zusammen, haengt am Faden, reisst ab
 * und springt zum Fenster auf. Gezeichnet wird alles im Fenster der Notch, das immer oben liegt; das echte
 * Einstellungsfenster (lib.rs, `settings_land`) uebernimmt darunter unbemerkt.
 *
 * Federn mit fortlaufender Geschwindigkeit: ein neues Ziel knickt die Bewegung nicht. Weichzeichnung + Schwelle liegen
 * nur auf dem Streifen, in dem der Faden zieht; der Rest der Form ist eine schlichte Flaeche.
 */

import "./detach.css";

/** Masse wie in lib.rs (SET_W, SET_TOP) und settings.css */
const W = 640, TOP = 66, R = 28;
/** Hoehe der Notch, solange die Einstellungen offen sind: nur ihre obere Leiste */
export const BAR = 50;
/** etwas flotter als die AirPods-Karte */
const PACE = 1.25;

export type Spring = { x: number; v: number; to: number; w: number; z: number };
export const spring = (x: number): Spring => ({ x, v: 0, to: x, w: 14, z: 0.7 });
export const aim = (s: Spring, to: number, w: number, z: number) => { s.to = to; s.w = w; s.z = z; };
/** alle Federn um `dt` Sekunden weiter; true, wenn sie stehen */
export function step(all: Spring[], dt: number) {
  const n = Math.ceil(dt / 0.004);
  for (let q = 0; q < n; q++) for (const a of all) {
    a.v += ((-a.w * a.w * (a.x - a.to) - 2 * a.z * a.w * a.v) * dt) / n;
    a.x += (a.v * dt) / n;
  }
  return all.every((a) => Math.abs(a.x - a.to) < 0.4 && Math.abs(a.v) < 6);
}
export const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

export class Detach {
  /** Form unterwegs oder noch vor dem Fenster */
  busy = false;
  /** auf dem Weg zurueck in die Notch */
  folding = false;
  private box = document.createElement("div");
  private goo: HTMLElement[];
  private blob: HTMLElement;
  private raf = 0;
  private h = 484;
  private ready = false;
  private landed = false;
  private m = { w: spring(0), h: spring(0), t: spring(0), r: spring(0), k: spring(0) };

  /** `land`: Fenster zeigen; `drop`: Fenster wegnehmen; `gone`: Form ist wieder in der Notch */
  constructor(private notch: HTMLElement, private on: { land: () => Promise<unknown>; drop: () => void; gone: () => void }) {
    this.box.className = "dt";
    this.box.setAttribute("aria-hidden", "true");
    this.box.innerHTML = '<svg width="0" height="0"><filter id="dt-goo" x="-5%" y="-20%" width="110%" height="140%" color-interpolation-filters="sRGB"><feGaussianBlur in="SourceGraphic" stdDeviation="9"/><feColorMatrix values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 24 -12"/></filter></svg><div class="dt-goo"><i></i><i></i><i></i></div><i class="dt-blob"></i>';
    this.goo = [...this.box.querySelectorAll<HTMLElement>(".dt-goo i")];
    this.blob = this.box.querySelector<HTMLElement>(".dt-blob")!;
    notch.before(this.box);
  }

  /** Loslassen; die Notch faehrt gleichzeitig ueber ihre eigenen Uebergaenge auf die Leiste ein */
  open(animate: boolean) {
    this.ready = this.landed = false;
    if (!animate || calm()) { this.landed = true; return; }
    const { w, h } = this.size(), m = this.m;
    Object.assign(m, h > 90
      ? { w: spring(w - 4), h: spring(h - 48), t: spring(48), r: spring(30), k: spring(210) }
      // aus der kleinen Notch (Tray): die Form kommt hinter ihr hervor
      : { w: spring(Math.min(w, 180)), h: spring(20), t: spring(Math.max(0, h - 22)), r: spring(10), k: spring(120) });
    aim(m.w, 300, 15, 0.8); aim(m.h, 100, 15, 0.8); aim(m.t, BAR + 38, 15, 0.8); aim(m.r, 46, 15, 0.9); aim(m.k, 0, 10.5, 1);
    this.run([[0.15, () => { aim(m.w, W, 13.5, 0.84); aim(m.h, this.h, 13.5, 0.7); aim(m.t, TOP, 13.5, 0.74); aim(m.r, R, 13, 1); }]], () => { this.landed = true; this.handOver(); });
  }

  /** Seite im Fenster steht und ist `h` hoch */
  setReady(h: number) {
    this.h = h;
    this.ready = true;
    if (this.busy && this.m.w.to === W) this.m.h.to = h;
    this.handOver();
  }

  private handOver() {
    if (!this.ready || !this.landed) return;
    this.ready = false;
    if (this.busy) { this.m.h.x = this.h; this.paint(); }
    // die Form deckt das Fenster, bis es sein erstes Bild gezeichnet hat
    void this.on.land().finally(() => setTimeout(() => { if (this.landed) this.clear(); }, 140));
  }

  /** Fenster (an seinem Platz, `h` hoch) zurueck in die Notch ziehen */
  fold(h: number) {
    this.folding = true;
    this.ready = this.landed = false;
    if (calm()) { this.on.drop(); this.clear(); this.on.gone(); return; }
    const m = (this.m = { w: spring(W), h: spring(h), t: spring(TOP), r: spring(R), k: spring(0) });
    aim(m.w, 90, 12.5, 0.95); aim(m.h, 22, 12.5, 0.95); aim(m.r, 11, 12.5, 1); aim(m.t, BAR - 26, 10, 1);
    this.run([], () => { this.clear(); this.on.gone(); });
    // erst wenn die Form sicher gezeichnet ist, verschwindet das Fenster darunter
    setTimeout(() => this.on.drop(), 40);
  }

  /** alles weg (Fenster anders geschlossen) */
  clear() {
    cancelAnimationFrame(this.raf);
    this.busy = this.folding = false;
    this.box.classList.remove("live");
  }

  private size() {
    const s = getComputedStyle(this.notch);
    return { w: parseFloat(s.width) || 0, h: parseFloat(s.height) || 0 };
  }

  private run(steps: [number, () => void][], end: () => void) {
    cancelAnimationFrame(this.raf);
    this.busy = true;
    this.box.classList.add("live");
    let last = 0, t = 0, i = 0;
    const all = Object.values(this.m);
    const frame = (now: number) => {
      const dt = (Math.min(50, last ? now - last : 16) / 1000) * PACE;
      last = now;
      t += dt;
      while (steps[i] && t >= steps[i][0]) steps[i++][1]();
      const still = step(all, dt) && i >= steps.length;
      if (still) for (const a of all) a.x = a.to;
      this.paint();
      if (still) end(); else this.raf = requestAnimationFrame(frame);
    };
    this.paint();
    this.raf = requestAnimationFrame(frame);
  }

  private paint() {
    const m = this.m, n = this.size(), c = W / 2;
    // breiter als das Notch-Fenster geht nicht: dort waere die Rundung abgeschnitten
    const w = Math.min(W, 2 * Math.round(m.w.x / 2)), h = m.h.x, top = m.t.x, r = Math.max(0, m.r.x), k = Math.max(0, m.k.x);
    const put = (e: HTMLElement, l: number, t: number, w: number, h: number, r: string) => {
      e.style.cssText = `left:${l}px;top:${t}px;width:${Math.max(0, w)}px;height:${Math.max(0, h)}px;border-radius:${r}`;
    };
    put(this.blob, c - w / 2, top, w, h, `${r}px`);
    put(this.goo[0], c - n.w / 2, -20, n.w, n.h + 20, "0 0 22px 22px");
    put(this.goo[1], c - w / 2, top, w, h, `${r}px`);
    put(this.goo[2], c - k / 2, n.h - 10, k, Math.max(0, top - n.h + 20), "0");
  }
}
