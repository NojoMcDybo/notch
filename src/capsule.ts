/**
 * Mitteilungen in einem eigenen Feld unter der Notch: Nachrichten vom Handy, Sport, Meldungen anderer Apps.
 *
 * - Ein Koerper kommt hinter der Notch hervor und wird zur Kapsel; die Notch bleibt, wie sie ist.
 * - Maus auf dem Feld: nur das Feld waechst (ganzer Text, Torschuetzen, Knoepfe) und bleibt stehen.
 * - Klick oeffnet, worum es geht (Messenger, Spiel, App).
 * - Neue Meldungen warten, bis die vorige lange genug stand; im Vollbild und beim Spielen kommt keine.
 * - Tor: ein Ball faellt links unten aus der Notch, rollt nach rechts und zieht die Kapsel dabei auf (GOAL).
 */
import { calm, leave, slideIn } from "./glide";
import { icon } from "./nojo/nojo-ui";
import "./capsule.css";

export type NoteAct = {
  label: string; main?: boolean; color?: string; run: () => void;
  /** nach dem Klick zieht sich die Kapsel zu einem Kreis zusammen, den `into` dann uebernimmt; `false` = geht gerade nicht */
  into?: () => (() => void) | false;
};
export type Note = {
  id: string;
  color?: string;
  pic: Node;
  title: string;
  sub: string;
  /** rechts klein (App) oder gross (Spielstand) */
  right?: string;
  score?: boolean;
  /** Zeilen beim Zeigen, z. B. alle Tore: [Minute, Text] */
  lines?: [string, string][];
  acts?: NoteAct[];
  open?: () => void;
  hint?: string;
  /** steht mit Knoepfen da, bis sie erledigt ist (Anruf, Anfrage) */
  sticky?: boolean;
  /** Knoepfe rund in der Zeile statt darunter (Koppeln: Haken und Kreuz) */
  round?: boolean;
  goal?: boolean;
};
type Box = { x: number; y: number; w: number; h: number };

const W = 320, H = 56, GAP = 16;
/** Kreis eines Geraets (devices.ts) und wie lange die Kapsel braucht, um einer zu werden */
const DOT = 72, DOT_MS = 440;
const TICK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>', CROSS = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17"/></svg>';
/** so lange steht eine Meldung; kommt schon die naechste, reicht SHORT */
const STAY = 6000, SHORT = 2200, AFTER_HOVER = 2500;
/**
 * Tor, Beginn der Teile in ms: der Ball faellt heraus und rollt (0,75 s), „TOOOOR!“ liest man auf einen Blick,
 * Wappen und Verein brauchen etwas laenger, Schuetze und Stand bleiben am laengsten stehen.
 */
const GOAL = { roll: 240, rollFor: 520, team: 1500, who: 2600, stay: 4600 };

const mk = (cls: string, text?: string, tag = "div") => {
  const e = document.createElement(tag);
  e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

export class Capsule {
  private el = mk("feld", undefined, "section");
  private cur: Note | null = null;
  private queue: Note[] = [];
  private since = 0;
  private over = false;
  private grown = false;
  private playing = false;
  private allowed = true;
  private at: Box = { x: 0, y: 0, w: W, h: H };
  private startX = 0;
  private timers: number[] = [];
  private closeTimer = 0;
  private hoverTimer = 0;

  constructor(notch: HTMLElement, private changed: () => void) {
    this.el.setAttribute("role", "status");
    this.el.setAttribute("aria-label", "Mitteilung");
    notch.before(this.el);
    this.el.addEventListener("pointerenter", () => {
      if (!this.cur) return;
      this.over = true;
      clearTimeout(this.closeTimer);
      clearTimeout(this.hoverTimer);
      this.hoverTimer = window.setTimeout(() => { if (this.playing) this.settle(); this.grow(true); }, 90);
    });
    this.el.addEventListener("pointerleave", () => {
      this.over = false;
      clearTimeout(this.hoverTimer);
      this.hoverTimer = window.setTimeout(() => this.grow(!!this.cur?.sticky), 280);
      this.arm(AFTER_HOVER);
    });
    this.el.addEventListener("click", (e) => {
      const n = this.cur;
      if (!n?.open || (e.target as Element).closest("button")) return;
      n.open();
      this.done();
    });
  }

  get id() { return this.cur?.id ?? ""; }

  show(n: Note) {
    if (!this.allowed) return;
    if (this.cur?.id === n.id && !n.goal) { this.fill(n, false); this.arm(); return; }
    this.queue = this.queue.filter((q) => q.id !== n.id);
    if (!this.cur) { this.enter(n); return; }
    // ein Anruf wartet nicht, eine offene Anfrage geht nicht unter
    if (n.sticky) this.queue.unshift(n); else this.queue.push(n);
    if (n.sticky && !this.cur.sticky) this.done(); else this.arm();
  }

  /** Meldung zurueckziehen (Anruf beendet, Anfrage beantwortet) */
  drop(id: string) {
    this.queue = this.queue.filter((q) => q.id !== id);
    if (this.cur?.id === id) this.done();
  }

  /** Lage unter der Notch bzw. unter der Karte `below`; liefert die Flaeche, die Klicks faengt */
  place(notch: Box, dock: string, allowed: boolean, below: Box | null): Box | null {
    this.allowed = allowed;
    if (!allowed && this.cur) { this.queue = []; this.close(); }
    const top = dock === "top", under = below && top ? below : notch;
    const x = top ? (innerWidth - W) / 2 : dock === "left" ? notch.x + notch.w + GAP : notch.x - GAP - W;
    const y = top ? under.y + under.h + GAP : below ? below.y + below.h + GAP : (innerHeight - H) / 2;
    this.startX = top ? Math.max(x, notch.x + 6) : x;
    const home = top ? { x: innerWidth / 2 - 45, y: notch.y + notch.h - 28, w: 90, h: 22 }
      : { x: dock === "left" ? notch.x + notch.w - 28 : notch.x + 6, y: innerHeight / 2 - 45, w: 22, h: 90 };
    this.at = { x, y, w: W, h: this.at.h };
    const s = this.el.style;
    for (const [k, v] of Object.entries({ x, y, kx: top ? x + (W - DOT) / 2 : dock === "left" ? x : x + W - DOT, ky: top ? y : (innerHeight - DOT) / 2, sx: this.startX, hx: home.x, hy: home.y, hw: home.w, hh: home.h, nh: notch.y + notch.h })) s.setProperty(`--${k}`, `${Math.round(v)}px`);
    return this.cur ? { ...this.at } : null;
  }

  // ---------- Ablauf ----------

  private later(f: () => void, ms: number) { this.timers.push(window.setTimeout(f, ms)); }
  private stop() { this.timers.forEach(clearTimeout); this.timers = []; }

  private arm(ms = STAY) {
    clearTimeout(this.closeTimer);
    if (!this.cur || this.over || this.cur.sticky || this.playing) return;
    const wait = this.queue.length ? Math.max(0, SHORT - (performance.now() - this.since)) : ms;
    this.closeTimer = window.setTimeout(() => this.done(), wait);
  }

  /** naechste Meldung im selben Feld oder zurueck hinter die Notch */
  private done() {
    this.stop();
    clearTimeout(this.closeTimer);
    this.playing = false;
    const n = this.queue.shift();
    if (n) this.next(n); else this.close();
  }

  private enter(n: Note) {
    this.stop();
    const c = this.el.classList;
    const goal = !!n.goal && !still();
    c.remove("da", "auf");
    c.toggle("ball", goal);
    this.fill(n, true);
    void this.el.offsetWidth; // erst die Ausgangslage, dann von dort aus los
    c.add("out");
    if (goal) this.play(true);
    else { this.later(() => c.add("da"), 720); this.arm(); }
    this.changed();
  }

  private next(n: Note) {
    this.el.classList.add("out", "da");
    this.el.classList.remove("auf", "ball");
    const old = this.el.firstElementChild as HTMLElement | null;
    if (old) leave(old, this.el, 0, -20, 160);
    this.fill(n, true);
    if (n.goal && !still()) this.play(false);
    else { slideIn(this.el.firstElementChild!, 0, 28, 80, 480); this.arm(); }
    this.changed();
  }

  private close() {
    this.stop();
    clearTimeout(this.closeTimer);
    clearTimeout(this.hoverTimer);
    this.cur = null;
    this.over = this.grown = this.playing = false;
    this.el.classList.remove("da", "auf", "ball", "goal", "team", "kreis");
    void this.el.offsetWidth;
    this.el.classList.remove("out");
    this.changed();
  }

  // ---------- Inhalt ----------

  private fill(n: Note, fresh: boolean) {
    this.cur = n;
    if (fresh) this.since = performance.now();
    this.el.style.setProperty("--c", n.color ?? "#8e8e93");
    this.el.classList.toggle("link", !!n.open);
    this.el.classList.remove("goal", "team");
    this.el.title = n.open ? n.hint ?? "Öffnen" : "";
    const box = mk("fe-in"), head = mk("fe-kopf"), txt = mk("fe-txt"), pic = mk("fe-bild");
    pic.append(n.pic);
    const sub = mk("", n.sub, "span");
    txt.append(mk("", n.title, "b"), sub);
    head.append(pic, txt);
    if (n.round) for (const a of [...n.acts ?? []].sort((x, y) => Number(!!x.main) - Number(!!y.main))) {
      const b = this.button(n, a, `fe-rund${a.main ? " ja" : ""}`);
      b.innerHTML = a.main ? TICK : CROSS;
      b.setAttribute("aria-label", a.label);
      b.title = a.label;
      head.append(b);
    }
    if (n.right) head.append(mk(n.score ? "fe-stand" : "fe-app", n.right));
    const more = mk("fe-voll");
    if (n.lines?.length) {
      const l = mk("fe-lauf", undefined, "ul");
      for (const [a, b] of n.lines) { const li = mk("", undefined, "li"); li.append(mk("", a, "i"), mk("", b, "span")); l.append(li); }
      more.append(l);
    } else if (n.sub) more.append(mk("", n.sub, "p"));
    if (n.acts?.length && !n.round) {
      const row = mk("fe-akt");
      for (const a of n.acts) {
        const b = this.button(n, a, a.main ? "main" : "");
        b.textContent = a.label;
        if (a.color) b.style.background = a.color;
        row.append(b);
      }
      more.append(row);
    }
    box.append(head, more);
    const old = this.el.querySelector(":scope > .fe-in:not([aria-hidden])");
    if (old) old.replaceWith(box); else this.el.prepend(box);
    // passt der Text schon in die Zeile, gibt es beim Zeigen nichts Neues
    this.el.classList.toggle("rund", !!n.round);
    const cut = !n.round && sub.scrollWidth > sub.clientWidth + 1;
    if (n.round || (!n.lines?.length && !cut)) more.querySelector("p")?.remove();
    this.el.classList.toggle("text", !n.lines?.length && cut);
    this.grow(!!n.sticky || (this.over && !fresh), true);
  }

  private button(n: Note, a: NoteAct, cls: string) {
    const b = mk(cls, undefined, "button");
    b.addEventListener("click", () => {
      const into = a.into?.();
      a.run();
      if (into && this.cur?.id === n.id) this.shrink(into); else this.drop(n.id);
    });
    return b;
  }

  /** zum Kreis zusammenziehen; steht er, uebernimmt ihn das Geraet an derselben Stelle */
  private shrink(into: () => void) {
    this.stop();
    clearTimeout(this.closeTimer);
    clearTimeout(this.hoverTimer);
    const c = this.el.classList, id = this.cur!.id;
    // solange noch „belegt“: eine neue Meldung wartet, bis der Kreis haengt
    this.cur = { ...this.cur!, id: `${id}:kreis`, sticky: true };
    c.add("kreis");
    this.later(() => {
      into();
      c.add("weg");
      c.remove("kreis", "rund");
      this.done();
      void this.el.offsetWidth;
      c.remove("weg");
    }, still() ? 0 : DOT_MS);
  }

  private grow(on: boolean, quiet = false) {
    const more = this.el.querySelector<HTMLElement>(":scope > .fe-in:not([aria-hidden]) > .fe-voll");
    this.grown = on && !!more?.childElementCount && !this.playing;
    this.el.classList.toggle("auf", this.grown);
    if (this.grown && !quiet) this.el.classList.add("da");
    this.at.h = this.grown ? H + more!.offsetHeight + 16 : H;
    this.el.style.setProperty("--fh", `${this.at.h}px`);
    if (!quiet) this.changed();
  }

  // ---------- Tor ----------

  private play(fresh: boolean) {
    this.playing = true;
    const c = this.el.classList;
    c.add("goal");
    const word = mk("fe-tor");
    [..."TOOOOR!"].forEach((l) => word.append(mk("", l, "span")));
    const ball = mk("fe-ball");
    ball.innerHTML = icon("ball");
    this.el.append(word, ball);
    const roll = () => {
      c.add("roll", "da");
      c.remove("ball");
      const way = W - H, o = { duration: GOAL.rollFor, easing: calm(), fill: "backwards" as const };
      // er rollt wirklich ab (und eine Runde extra); steht die Kapsel schon, kommt er von links herein
      ball.animate([{ rotate: "0deg" }, { rotate: "1080deg" }], o);
      if (!fresh) {
        ball.animate([{ translate: `${-way - H}px 0` }, { translate: "0 0" }], o);
        word.animate([{ clipPath: "inset(0 100% 0 0)" }, { clipPath: "inset(0 0 0 0)" }], o);
      }
      [...word.children].forEach((l, i) => l.animate([{ transform: "translateY(16px) scale(0.7)" }, { transform: "none" }], { duration: 420, delay: 60 + i * 34, easing: getComputedStyle(document.documentElement).getPropertyValue("--spring"), fill: "backwards" }));
    };
    const t0 = fresh ? 0 : -GOAL.roll;
    if (fresh) this.later(roll, GOAL.roll); else roll();
    this.later(() => {
      c.add("team");
      leave(word, this.el, 0, -22, 150);
      word.remove();
    }, GOAL.team + t0);
    this.later(() => this.settle(), GOAL.who + t0);
  }

  /** Endlage: Wappen, Verein, Schuetze, Stand */
  private settle() {
    this.stop();
    this.playing = false;
    const ball = this.el.querySelector<HTMLElement>(".fe-ball");
    if (ball) {
      ball.animate([{ transform: "none" }, { transform: "translateX(64px) rotate(300deg)" }], { duration: 260, easing: "ease-in", fill: "forwards" });
      setTimeout(() => ball.remove(), 270);
    }
    this.el.querySelector(".fe-tor")?.remove();
    this.el.classList.add("da");
    this.el.classList.remove("goal", "team", "ball", "roll");
    const score = this.el.querySelector(".fe-stand");
    if (score) slideIn(score, 0, 22, 180, 420);
    this.arm(GOAL.stay);
  }
}
