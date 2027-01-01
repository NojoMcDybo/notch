/**
 * AirPods-Karte: geht das Case in der Naehe auf, tropft sie aus der Notch (wie die Karte am iPhone, nur von oben).
 * Daten kommen aus airpods.rs. Klick auf „Verbinden“ holt die AirPods an den PC, ohne neu zu koppeln.
 *
 * Hinter der Notch waechst eine schwarze Flaeche hervor, darueber blendet die Karte mit dem Inhalt ein. Die Form der
 * Notch bleibt dabei, wie sie ist.
 */
import "./airpods.css";
import { BACK_FROM_MS, layCard, type Box, type Origin } from "./origin";

export type AirPods = {
  /** zaehlt jedes neue Oeffnen des Case: nur dann erscheint die Karte (wieder) */
  seq: number;
  /** Case ist offen und in der Naehe */
  open: boolean;
  name: string;
  connected: boolean;
  left: number | null;
  right: number | null;
  case: number | null;
};

type Phase = "ready" | "busy" | "done" | "failed";

export const CARD = { w: 320, h: 200 };
/** so lange bleibt die Karte, wenn man sie nicht anfasst */
const STAY_MS = 15_000;
/** so lange steht „Verbunden“, bevor sie zurueckfliesst */
const DONE_MS = 1400;
/** Zurueckfliessen, danach werden die Ebenen ausgeblendet */
const BACK_MS = 600;

const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Druck spueren: kurz zusammen, ueber das Ziel hinaus, zurueck. Ueber `scale`, damit `transform` frei bleibt. */
export function punch(el: Element, depth: number) {
  if (calm()) return;
  el.animate(
    [{ scale: "1" }, { scale: String(1 - depth), offset: 0.28 }, { scale: String(1 + depth * 0.45), offset: 0.66 }, { scale: "1" }],
    { duration: 380, easing: "ease-out" },
  );
}

/** Welle vom Klickpunkt aus (liegt im Knopf, der schneidet sie ab) */
function ripple(button: HTMLElement, e: PointerEvent) {
  if (calm()) return;
  const r = button.getBoundingClientRect();
  const d = 2 * Math.max(r.width, r.height);
  const wave = document.createElement("i");
  wave.className = "ap-wave";
  wave.style.cssText = `width:${d}px;height:${d}px;left:${e.clientX - r.left - d / 2}px;top:${e.clientY - r.top - d / 2}px`;
  button.append(wave);
  wave.animate([{ transform: "scale(0)", opacity: 0.45 }, { transform: "scale(1)", opacity: 0 }], { duration: 520, easing: "ease-out" })
    .onfinish = () => wave.remove();
}

/** eigene, vereinfachte Zeichnung: Case geht auf, Stoepsel kommen heraus */
export function art() {
  const bud = (x: number, flip: number) => `<g transform="translate(${x} 22) scale(${flip} 1)">
    <rect x="-7" y="22" width="13" height="50" rx="6.5" fill="url(#ap-white)"/>
    <rect x="-5" y="62" width="9" height="7" rx="3" fill="#8e8e96"/>
    <ellipse cx="4" cy="18" rx="19" ry="17" fill="url(#ap-white)"/>
    <ellipse cx="21" cy="22" rx="8" ry="11" fill="#d7d7dd" transform="rotate(18 21 22)"/>
    <ellipse cx="-3" cy="14" rx="4" ry="9" fill="#2a2a2e" transform="rotate(25 -3 14)"/></g>`;
  return `<svg viewBox="40 11 170 170" aria-hidden="true">
    <defs><linearGradient id="ap-white" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#c4c4cc"/></linearGradient></defs>
    <ellipse cx="125" cy="170" rx="70" ry="6" fill="#000" opacity=".5"/>
    <g class="ap-float">
      <g class="ap-lid"><rect x="66" y="50" width="118" height="46" rx="21" fill="url(#ap-white)"/><rect class="ap-inner" x="75" y="57" width="100" height="36" rx="16" fill="#a9a9b3"/></g>
      <g class="ap-buds">${bud(94, 1)}${bud(156, -1)}</g>
      <rect x="64" y="90" width="122" height="72" rx="28" fill="url(#ap-white)"/>
      <rect x="74" y="90" width="102" height="4" rx="2" fill="#9a9aa2"/>
      <circle class="ap-led" cx="125" cy="118" r="3"/>
    </g></svg>`;
}

export class AirPodsCard {
  private goo: HTMLElement;
  private card: HTMLElement;
  private drop: HTMLElement;
  private act: HTMLButtonElement;
  private data: AirPods | null = null;
  private seen = -1;
  private on = false;
  /** aus einem Kreis entstanden (devices.ts): dorthin geht sie auch zurueck */
  private origin: Origin | null = null;
  private at = { x: 0, y: 0 };
  private phase: Phase = "ready";
  private error = "";
  /** laufender oder letzter Klick war „Trennen“ (nicht aus `connected` ableiten: das aendert sich mittendrin) */
  private releasing = false;
  /** letzte Mausbewegung ueber der Karte */
  private touched = 0;
  private stayTimer = 0;
  private hideTimer = 0;
  private doneTimer = 0;

  constructor(
    notch: HTMLElement,
    private io: {
      connect: () => Promise<void>;
      disconnect: () => Promise<void>;
      /** neu zeichnen (Fangbereich, Lage) */
      changed: () => void;
      /** Karte ist zurueckgeflossen, nachdem verbunden wurde: kurze Bestaetigung in der Notch */
      connected: (d: AirPods) => void;
    },
  ) {
    this.goo = document.createElement("div");
    this.goo.className = "ap-goo";
    this.goo.setAttribute("aria-hidden", "true");
    this.goo.innerHTML = '<i class="ap-drop"></i>';
    this.drop = this.goo.querySelector<HTMLElement>(".ap-drop")!;

    this.card = document.createElement("section");
    this.card.className = "ap-card";
    this.card.setAttribute("aria-label", "AirPods");
    this.card.innerHTML =
      `<div class="ap-tile">${art()}</div>` +
      '<b class="ap-title"></b><span class="ap-status" role="status"></span>' +
      '<span class="ap-row ap-r1"><i></i><span class="ap-pct"></span><span class="ap-dim">AirPods</span></span>' +
      '<span class="ap-row ap-r2"><i></i><span class="ap-pct"></span><span class="ap-dim">Case</span></span>' +
      '<button class="ap-x" aria-label="Schließen">×</button>' +
      '<button class="ap-act"><span class="ap-label"></span></button>';
    this.act = this.card.querySelector<HTMLButtonElement>(".ap-act")!;
    // Ebene vor der Notch im DOM = dahinter gemalt; Karte danach = davor
    notch.before(this.goo);
    notch.after(this.card);

    this.card.addEventListener("pointerdown", (e) => {
      const b = (e.target as Element).closest("button");
      if (!b || e.button !== 0) return;
      punch(b, b === this.act ? 0.07 : 0.18);
      if (b === this.act && this.phase !== "busy") {
        ripple(b, e);
        punch(this.card, 0.03);
        punch(this.drop, 0.03);
      }
    });
    // kein „Maus ist drauf“ merken: das Fenster wird durchklickbar, `pointerleave` kommt dann nicht immer an
    this.card.addEventListener("pointermove", () => { this.touched = Date.now(); this.arm(); });
    this.card.querySelector(".ap-x")!.addEventListener("click", () => this.close());
    this.act.addEventListener("click", () => void this.press());
  }

  update(d: AirPods) {
    this.data = d;
    if (d.open && d.seq !== this.seen) {
      this.seen = d.seq;
      if (this.phase !== "busy") {
        clearTimeout(this.doneTimer);
        this.phase = "ready";
      }
      this.show();
    } else if (!d.open && !this.origin && this.phase === "ready" && Date.now() - this.touched > 2000) this.hide();
    this.paint();
    this.io.changed();
  }

  /**
   * Lage setzen. `notch`: Form der Notch im Fenster, `allowed`: false im Vollbild.
   * Gibt die Flaeche der Karte zurueck (Mausfangbereich), solange sie sichtbar ist.
   */
  place(notch: Box, dock: string, allowed: boolean): Box | null {
    if (!this.on) return null;
    this.at = layCard(this.goo, this.card, notch, dock, CARD, this.origin, allowed);
    return allowed ? { ...this.at, ...CARD } : null;
  }

  /** aus dem Kreis geoeffnet: geht auch, wenn die AirPods gerade nicht in der Naehe sind */
  openFrom(origin: Origin, d: AirPods) {
    this.data = d;
    if (this.phase !== "busy") this.phase = "ready";
    this.show(origin);
    this.paint();
    this.io.changed();
  }

  private show(origin: Origin | null = null) {
    clearTimeout(this.hideTimer);
    const fresh = !this.on;
    if (fresh) this.origin = origin;
    this.on = true;
    this.error = "";
    if (fresh) {
      this.io.changed(); // erst an die Ausgangslage setzen ...
      this.goo.classList.add("live");
      this.card.classList.add("live");
      void this.card.offsetWidth; // ... dann von dort aus animieren
    }
    this.goo.classList.add("out");
    this.card.classList.add("out");
    if (fresh) this.origin?.go(this.at);
    this.arm();
  }

  /** nach einer Weile ohne Anfassen zurueck */
  private arm() {
    clearTimeout(this.stayTimer);
    if (this.on && this.phase !== "busy") this.stayTimer = window.setTimeout(() => this.close(), STAY_MS);
  }

  /** offen (nicht mehr, sobald sie zurueckfliesst) */
  get out() { return this.on && this.card.classList.contains("out"); }

  close() {
    this.hide();
    this.io.changed();
  }

  /** daneben geklickt: zu, ausser sie verbindet gerade (das Ergebnis soll man sehen) */
  dismiss() { if (this.phase !== "busy") this.close(); }

  private hide() {
    if (!this.on || !this.card.classList.contains("out")) return;
    this.origin?.leave(this.at);
    clearTimeout(this.stayTimer);
    this.goo.classList.remove("out");
    this.card.classList.remove("out");
    clearTimeout(this.hideTimer);
    this.hideTimer = window.setTimeout(() => {
      this.on = false;
      this.goo.classList.remove("live");
      this.card.classList.remove("live");
      this.origin?.back();
      this.origin = null;
      this.io.changed();
    }, this.origin ? BACK_FROM_MS : BACK_MS);
  }

  private async press() {
    if (this.phase === "busy" || !this.data) return;
    const release = (this.releasing = this.data.connected);
    this.phase = "busy";
    this.error = "";
    clearTimeout(this.stayTimer);
    this.paint();
    try {
      await (release ? this.io.disconnect() : this.io.connect());
      this.data.connected = !release;
      this.phase = "done";
      punch(this.card, 0.05);
      punch(this.card.querySelector(".ap-tile")!, 0.09);
      this.doneTimer = window.setTimeout(() => {
        const d = this.data!;
        this.phase = "ready";
        this.close();
        if (!release) this.io.connected(d);
      }, DONE_MS);
    } catch (e) {
      this.phase = "failed";
      this.error = String(e);
      if (!calm()) {
        this.card.animate(
          [{ translate: "0" }, { translate: "-9px" }, { translate: "8px" }, { translate: "-5px" }, { translate: "3px" }, { translate: "0" }],
          { duration: 420, easing: "ease-out" },
        );
      }
      this.arm();
    }
    this.paint();
    this.io.changed();
  }

  private paint() {
    const d = this.data;
    if (!d) return;
    const q = (s: string) => this.card.querySelector<HTMLElement>(s)!;
    q(".ap-title").textContent = d.name;
    q(".ap-status").textContent = this.phase === "failed" ? this.error : d.connected ? "Mit diesem PC verbunden" : d.open ? "In deiner Nähe" : "Nicht verbunden";
    // schwaecherer Stoepsel zaehlt
    const buds = [d.left, d.right].filter((n): n is number => n != null);
    for (const [row, pct] of [[".ap-r1", buds.length ? Math.min(...buds) : null], [".ap-r2", d.case]] as const) {
      const r = q(row);
      r.style.visibility = pct == null ? "hidden" : "";
      r.style.setProperty("--p", `${(pct ?? 0) * 0.18}px`);
      r.classList.toggle("low", (pct ?? 100) <= 20);
      r.querySelector(".ap-pct")!.textContent = `${pct ?? 0} %`;
    }
    const label = this.phase === "busy" ? "" : this.phase === "done" ? (this.releasing ? "✓ Getrennt" : "✓ Verbunden")
      : this.phase === "failed" ? "Nochmal versuchen" : d.connected ? "Trennen" : "Verbinden";
    const key = `${this.phase}:${label}`;
    if (this.act.dataset.k !== key) {
      this.act.dataset.k = key;
      this.act.dataset.s = this.phase === "ready" && d.connected ? "release" : this.phase;
      this.act.setAttribute("aria-busy", String(this.phase === "busy"));
      // nur die Beschriftung tauschen: die Welle vom Klick laeuft im Knopf weiter
      const text = this.act.querySelector(".ap-label")!;
      if (this.phase === "busy") {
        const spin = document.createElement("span");
        spin.className = "ap-spin";
        text.replaceChildren(spin, document.createTextNode(this.releasing ? "Trenne …" : "Verbinde …"));
      } else text.textContent = label;
    }
  }
}
