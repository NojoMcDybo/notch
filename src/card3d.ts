/**
 * Karte mit 3D-Modell, die wie die AirPods-Karte aus der Notch tropft (Ebenen und Zeiten: airpods.css).
 * Gemeinsam fuer Controller (padcard.ts) sowie Maus und Headset (devicecard.ts): Kopf 48, Bild 152, Knoepfe 52.
 */
import { punch } from "./airpods";
import { pad3d, type Model, type Pad3D } from "./pad3d.js";
import "./padcard.css";

type Box = { x: number; y: number; w: number; h: number };

const W = 320;
/** Kopf 48 + Bild 152 + Knoepfe 52, dazu 16 Rand und 12 / 12 / 8 dazwischen */
const H = 292;
const GAP = 16;
const STAY_MS = 15_000;
const BACK_MS = 600;

async function load(k: Model) {
  const get = async (f: string) => {
    const r = await fetch(`/controller/${k}.${f}`);
    if (!r.ok) throw new Error(`${r.status} ${r.url}`);
    return r;
  };
  const [head, bin] = await Promise.all([get("json"), get("bin")]);
  return { head: await head.json(), buf: await bin.arrayBuffer() };
}


export abstract class Card3D {
  protected goo = document.createElement("div");
  protected card = document.createElement("section");
  protected view: Pad3D | null | undefined;
  protected on = false;
  protected visible = false;
  protected msg = "";
  private stayTimer = 0;
  private hideTimer = 0;
  private msgTimer = 0;

  /** `changed`: neu zeichnen (Fangbereich, Lage) */
  constructor(notch: HTMLElement, label: string, bat: string, protected redraw: () => void) {
    this.goo.className = "ap-goo pc-goo";
    this.goo.setAttribute("aria-hidden", "true");
    this.goo.innerHTML = '<i class="ap-drop"></i>';
    this.card.className = "ap-card pc-card";
    this.card.setAttribute("aria-label", label);
    this.card.innerHTML =
      '<b class="pc-title"></b><span class="pc-status" role="status"></span>' +
      `<span class="pc-bat" role="img">${bat}</span>` +
      '<button class="ap-x" aria-label="Schließen">×</button>' +
      '<div class="pc-tile"><canvas aria-hidden="true"></canvas></div><div class="pc-acts"></div>';
    notch.before(this.goo);
    notch.after(this.card);
    this.card.addEventListener("pointerdown", (e) => {
      const b = (e.target as Element).closest("button");
      if (b && e.button === 0 && !b.disabled) punch(b, b.classList.contains("ap-x") ? 0.18 : 0.07);
    });
    this.card.addEventListener("pointermove", () => this.arm());
    this.q(".ap-x").addEventListener("click", () => this.close());
    const tile = this.q(".pc-tile");
    tile.addEventListener("pointermove", (e) => {
      const r = tile.getBoundingClientRect();
      this.view?.hover(((e.clientX - r.x) / r.width) * 2 - 1, ((e.clientY - r.y) / r.height) * 2 - 1);
    });
    tile.addEventListener("pointerleave", () => this.view?.hover(0, 0));
  }

  protected abstract model(): Model;
  protected abstract paint(): void;
  /** Eingaben fuer das Bild, einmal je Bild */
  protected abstract feed(): void;
  /** Rust soll haeufiger bzw. ueberhaupt Daten schicken */
  protected abstract watch(on: boolean): void;

  /** wie AirPodsCard.place */
  place(notch: Box, dock: string, allowed: boolean): Box | null {
    this.visible = this.on && allowed;
    if (!this.on) return null;
    const x = dock === "top" ? (innerWidth - W) / 2 : dock === "left" ? notch.x + notch.w + GAP : notch.x - GAP - W;
    const y = dock === "top" ? notch.y + notch.h + GAP : (innerHeight - H) / 2;
    const home = dock === "top" ? { x: innerWidth / 2, y: notch.h - 12 }
      : { x: dock === "left" ? notch.x + notch.w - 12 : notch.x + 12, y: innerHeight / 2 };
    const set = (el: HTMLElement, v: Record<string, number>) =>
      Object.entries(v).forEach(([k, n]) => el.style.setProperty(k, `${Math.round(n)}px`));
    for (const el of [this.goo, this.card]) set(el, { "--x": x, "--y": y });
    set(this.goo, { "--hx": home.x, "--hy": home.y, "--hw": dock === "top" ? 90 : 22, "--hh": dock === "top" ? 22 : 90 });
    this.goo.classList.toggle("hidden", !allowed);
    this.card.classList.toggle("hidden", !allowed);
    return allowed ? { x, y, w: W, h: H } : null;
  }

  close() {
    this.hide();
    this.redraw();
  }

  protected q<T extends HTMLElement>(s: string) { return this.card.querySelector<T>(s)!; }

  protected open() {
    clearTimeout(this.hideTimer);
    const fresh = !this.on;
    this.on = true;
    this.msg = "";
    this.watch(true);
    if (fresh) {
      this.goo.classList.add("live");
      this.card.classList.add("live");
      this.redraw(); // erst an die Ausgangslage setzen ...
      void this.card.offsetWidth; // ... dann von dort aus animieren
      requestAnimationFrame(this.tick);
    }
    this.goo.classList.add("out");
    this.card.classList.add("out");
    if (this.view === undefined) {
      try { this.view = pad3d(this.q<HTMLCanvasElement>("canvas"), load); } catch (e) { console.error("[karte]", e); this.view = null; }
      this.view?.big(true);
    }
    // erst wenn der Tropfen angekommen ist
    window.setTimeout(() => { if (this.on) this.view?.show(this.model()).catch((e) => console.error("[karte]", e)); }, 260);
    this.arm();
  }

  protected hide() {
    if (!this.on) return;
    clearTimeout(this.stayTimer);
    this.watch(false);
    this.goo.classList.remove("out");
    this.card.classList.remove("out");
    clearTimeout(this.hideTimer);
    this.hideTimer = window.setTimeout(() => {
      this.on = false;
      this.view?.hide();
      this.goo.classList.remove("live");
      this.card.classList.remove("live");
      this.redraw();
    }, BACK_MS);
  }

  protected arm() {
    clearTimeout(this.stayTimer);
    if (this.card.classList.contains("out")) this.stayTimer = window.setTimeout(() => this.close(), STAY_MS);
  }

  protected say(text: string, ms = 2200) {
    clearTimeout(this.msgTimer);
    this.msg = text;
    if (ms) this.msgTimer = window.setTimeout(() => { this.msg = ""; this.paint(); }, ms);
    this.paint();
  }

  private tick = () => {
    if (!this.on) return;
    requestAnimationFrame(this.tick);
    if (!this.visible) return;
    this.feed();
    this.view?.frame(performance.now());
  };
}
