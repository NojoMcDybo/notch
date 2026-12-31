/**
 * Controller-Karte: verbindet sich ein Controller, tropft sie aus der Notch wie die AirPods-Karte (gleiche Ebenen und
 * Zeiten, airpods.css). Darin steht er als 3D-Modell (pad3d.js), das jede echte Eingabe mitmacht.
 * Daten kommen aus padcard.rs. PlayStation- und Switch-Controller liest unter Windows die Gamepad-Schnittstelle der
 * WebView aus (slot null), abgefragt nur, solange die Karte offen ist.
 */
import { invoke } from "@tauri-apps/api/core";
import { Card3D } from "./card3d";
import type { Origin } from "./origin";
import { kind, type PadKind } from "./pad3d.js";
import type { PadAction, PadButton } from "./settings-model";

export type PadInfo = {
  /** zaehlt jedes neue Verbinden: nur dann erscheint die Karte (wieder); 0: war schon da */
  seq: number;
  on: boolean;
  slot: number | null;
  kind: PadKind;
  name: string;
  /** 0 (leer) bis 3 (voll) */
  battery: number | null;
  can_buzz: boolean;
  can_off: boolean;
  nexus: boolean;
};
export type PadLive = { ax: number[]; b: number[] };

/** so lange hat der Controller nach „Ausschalten“ Zeit zu verschwinden */
const OFF_MS = 4000;
/** darunter bleibt der Stick im Bild stehen (Rauschen); ab DRIFT gilt die Ruhelage als verstellt */
const DEAD = 0.06;
const DRIFT = 0.08;

/** Reihenfolge der Standardbelegung */
const ORDER: PadButton[] = ["a", "b", "x", "y", "lb", "rb", "lt", "rt", "back", "start", "l3", "r3", "dpad-up", "dpad-down", "dpad-left", "dpad-right"];
const COMBOS: [PadAction, string][] = [["compact", "Klein heraus"], ["expanded", "Groß heraus"], ["voice", "Assistent, 1,5 s halten"]];
const ICON = {
  buzz: '<rect x="8" y="4" width="8" height="16" rx="2.5"/><path d="M4.5 9v6M1.5 10.5v3M19.5 9v6M22.5 10.5v3"/>',
  combo: '<rect x="3" y="8" width="8" height="8" rx="2.5"/><rect x="13" y="8" width="8" height="8" rx="2.5"/><path d="M7 11v2M16 12h2"/>',
  nexus: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
  off: '<path d="M12 3v8M7 6.5a7.5 7.5 0 1 0 10 0"/>',
};
const LABEL = { buzz: "Vibration", combo: "Kürzel", nexus: "Nexus", off: "Ausschalten" };
type Act = keyof typeof ICON;

const IDLE: PadLive = { ax: [0, 0, 0, 0], b: Array(17).fill(0) };

export class PadCard extends Card3D {
  private info: PadInfo | null = null;
  private live = IDLE;
  private seen = -1;
  /** Maus war auf der Karte: dann halten auch Eingaben am Controller sie offen (sonst bliebe sie beim Spielen stehen) */
  private touched = false;
  private combo = -1;
  private drift = "";
  private still: number[][] = [];
  private offTimer = 0;

  constructor(
    notch: HTMLElement,
    private io: {
      /** neu zeichnen (Fangbereich, Lage) */
      changed: () => void;
      /** im Vollbild kommt keine Karte */
      allowed: () => boolean;
      combos: () => Record<PadAction, PadButton[]>;
    },
  ) {
    super(notch, "Controller", "<i></i><i></i><i></i>", io.changed);
    this.q(".pc-acts").innerHTML = (Object.keys(ICON) as Act[])
      .map((a) => `<button data-a="${a}"><svg viewBox="0 0 24 24" aria-hidden="true">${ICON[a]}</svg>${LABEL[a]}</button>`).join("");
    this.card.addEventListener("pointermove", () => { this.touched = true; });
    this.q(".pc-acts").addEventListener("click", (e) => {
      const a = (e.target as Element).closest<HTMLElement>("button")?.dataset.a;
      if (a) void this.act(a as Act);
    });
  }

  protected model() { return this.info!.kind; }
  protected watch(on: boolean) { void invoke("pad_watch", { on }); }

  update(d: PadInfo) {
    const was = this.info?.on;
    this.info = d;
    if (d.on && d.seq > 0 && d.seq !== this.seen) {
      this.seen = d.seq;
      if (this.io.allowed()) this.show();
    } else if (!d.on && was) this.hide();
    this.paint();
    this.io.changed();
  }

  input(l: PadLive) {
    this.live = l;
    if (this.touched && this.visible) this.arm();
  }

  /** aus dem Kreis geoeffnet, auch ausgeschaltet (dann mit dem letzten Stand) */
  openFrom(origin: Origin, d: PadInfo) {
    this.info = d;
    this.show(origin);
    this.paint();
    this.io.changed();
  }

  private show(origin?: Origin) {
    clearTimeout(this.offTimer);
    this.touched = false;
    this.live = IDLE;
    this.combo = -1;
    this.drift = "";
    this.still = [];
    this.open(origin);
  }

  protected hide() {
    clearTimeout(this.offTimer);
    super.hide();
  }

  /** PlayStation- oder Switch-Controller; die WebView zeigt ihn erst nach dem ersten Tastendruck */
  private web() {
    return navigator.getGamepads().find((g) => g && kind(g.id) === this.info?.kind) ?? null;
  }

  private async act(a: Act) {
    const d = this.info!;
    if (a !== "combo") this.combo = -1;
    if (a === "buzz") {
      this.view?.buzz(500);
      if (d.slot != null) void invoke("pad_buzz", { slot: d.slot });
      else this.web()?.vibrationActuator?.playEffect("dual-rumble", { duration: 500, strongMagnitude: 0.8, weakMagnitude: 0.6 }).catch(() => {});
      this.say("Vibriert");
    } else if (a === "combo") {
      this.combo = this.combo + 1 < COMBOS.length ? this.combo + 1 : -1;
      this.say(COMBOS[this.combo]?.[1] ?? "", 0);
    } else if (a === "nexus") {
      invoke("pad_nexus").then(() => this.say("Öffnet GameSir Nexus"), () => this.say("Nexus lässt sich nicht öffnen"));
    } else {
      const no = () => this.say("Geht nur am Controller selbst", 4000);
      this.say("Schaltet den Controller aus", 0);
      // geht er aus, meldet padcard.rs ihn ab und die Karte schliesst
      invoke("pad_off", { slot: d.slot }).then(() => { this.offTimer = window.setTimeout(no, OFF_MS); }, no);
    }
  }

  protected feed() {
    if (this.info?.slot == null) {
      const g = this.web();
      if (g) this.input({ ax: [...g.axes].slice(0, 4), b: Array.from({ length: 17 }, (_, i) => g.buttons[i]?.value ?? 0) });
    }
    const { ax } = this.live;
    let { b } = this.live;
    this.rest(ax, b);
    if (this.combo >= 0 && !b.some((v) => v > 0.5)) {
      const held = this.io.combos()[COMBOS[this.combo][0]];
      b = ORDER.map((n) => (held.includes(n) ? 1 : 0));
    }
    this.view?.input(ax.map((v) => (Math.abs(v) < DEAD ? 0 : v)), b);
  }

  /** Ruhelage der Sticks: Mittel aus 60 Bildern, in denen niemand etwas drueckt */
  private rest(ax: number[], b: number[]) {
    if (this.live === IDLE) return;
    const off = [Math.hypot(ax[0], ax[1]), Math.hypot(ax[2], ax[3])];
    if (Math.max(...off) > 0.2 || b.some(Boolean)) { this.still = []; return; }
    this.still.push(off);
    if (this.still.length < 60) return;
    const mean = [0, 1].map((i) => this.still.reduce((s, r) => s + r[i], 0) / this.still.length);
    this.still = [];
    const w = mean[0] >= mean[1] ? 0 : 1;
    const text = mean[w] >= DRIFT ? `${w ? "Rechter" : "Linker"} Stick driftet ${Math.round(mean[w] * 100)} %` : "Sticks stehen genau";
    if (text !== this.drift) { this.drift = text; this.paint(); }
  }

  protected paint() {
    const d = this.info;
    if (!d) return;
    this.q(".pc-title").textContent = d.name;
    this.q(".pc-status").textContent = this.msg || (d.on ? this.drift || "Drück etwas zum Testen" : "Nicht verbunden");
    const bat = this.q(".pc-bat"), low = d.battery != null && d.battery <= 1;
    bat.hidden = d.battery == null;
    bat.setAttribute("aria-label", low ? "Akku niedrig" : d.battery === 2 ? "Akku mittel" : "Akku voll");
    bat.classList.toggle("low", low);
    // leer zeigt trotzdem ein rotes Feld
    bat.querySelectorAll("i").forEach((e, i) => e.classList.toggle("f", i < Math.max(1, d.battery ?? 0)));
    this.view?.low(low);
    // die Kuerzel gehen nur mit Controllern, die Notch selbst ausliest
    const can: Record<Act, boolean> = { buzz: d.can_buzz, combo: d.slot != null, nexus: d.nexus, off: d.can_off };
    for (const a of Object.keys(can) as Act[]) {
      const b = this.q<HTMLButtonElement>(`[data-a="${a}"]`);
      b.hidden = !can[a];
      b.disabled = !d.on && a !== "nexus";
    }
    this.q('[data-a="combo"]').classList.toggle("on", this.combo >= 0);
  }
}
