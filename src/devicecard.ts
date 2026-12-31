/**
 * Karte fuer Maus und Headset (Daten: src-tauri/src/geraete.rs): erscheint beim Einschalten, beim Anstecken zum Laden
 * und wenn der Akku zur Neige geht. Knoepfe schalten zum naechsten Wert; was das Geraet nur ablesen laesst, steht still.
 */
import { invoke } from "@tauri-apps/api/core";
import { Card3D } from "./card3d";
import type { Origin } from "./origin";
import type { CompactSettings } from "./settings-model";

export type DeviceInfo = {
  seq: number; on: boolean; kind: "mouse" | "headset"; name: string; battery: number; charging: boolean; spare: number | null;
  dpi: number | null; dpis: number[]; hz: number | null; hzs: number[]; anc: number | null; auto_off: number | null;
};
/** Knopf: Wert, Beschriftung und was als Naechstes kommt (ohne: nur Anzeige) */
type Act = { label: string; value: string; next?: { what: string; value: number; text: string } | (() => void); /** alle Stufen: ein Punkt je Stufe, die aktive hell */ steps?: number[] };

const OFF = ["Nie", "1 min", "5 min", "10 min", "15 min", "30 min", "60 min"];
/** davon bietet der Knopf an */
const OFF_STEPS = [0, 3, 5, 6];
const TONE = ["Aus", "Leise", "Mittel", "Laut"];
const ANC = ["Aus", "Transparenz", "ANC an"];
/** Entprellen: waehlbare Dauer in ms */
const MS = { min: 10, max: 100, step: 5 };
type Debounce = CompactSettings["mouse"];
/** Maustasten am Modell: links, rechts, Rad, Daumentasten (Belegung wie pad3d.js) */
const KEYS: Record<number, number> = { 0: 0, 2: 1, 1: 2, 3: 9, 4: 8 };

const after = <T>(list: T[], v: T) => list[(list.indexOf(v) + 1) % list.length];

export class DeviceCard extends Card3D {
  private info: DeviceInfo | null = null;
  /** je Geraet der zuletzt gesehene Anlass */
  private seen: Record<string, number> = {};
  private keys = Array<number>(17).fill(0);
  private wheel = 0;
  /** statt der Knoepfe: Regler fuers Entprellen */
  private tune = false;
  /** seit dem Oeffnen verschluckte Doppelklicks */
  private caught = 0;
  /** Knopfdruecke gehen der Reihe nach zum Geraet: beim schnellen Durchklicken gewinnt der letzte */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(notch: HTMLElement, private io: {
    changed: () => void; allowed: () => boolean;
    /** Doppelklick-Schutz (prellen.rs) lesen und aendern */
    debounce: () => Debounce; setDebounce: (d: Debounce) => void;
  }) {
    super(notch, "Gerät", "<i></i>", io.changed);
    this.card.classList.add("dv-card");
    const mouse = () => this.info?.kind === "mouse";
    this.card.addEventListener("mousedown", (e) => { if (mouse() && KEYS[e.button] != null) this.keys[KEYS[e.button]] = 1; });
    window.addEventListener("mouseup", (e) => { if (KEYS[e.button] != null) this.keys[KEYS[e.button]] = 0; });
    this.card.addEventListener("wheel", () => {
      if (!mouse()) return;
      this.keys[2] = 1;
      clearTimeout(this.wheel);
      this.wheel = window.setTimeout(() => { this.keys[2] = 0; }, 160);
    }, { passive: true });
  }

  update(d: DeviceInfo) {
    const news = d.on && d.seq > (this.seen[d.kind] ?? 0);
    this.seen[d.kind] = d.seq;
    const same = this.info?.kind === d.kind, was = same && this.info!.on;
    // die offene Karte des anderen Geraets nicht umwidmen: sie gehoert zu ihrem Kreis
    if (news && this.io.allowed() && (same || !this.origin)) {
      this.info = d;
      if (!same || !this.on) this.reset();
      this.open();
    } else if (same) {
      this.info = d;
      if (!d.on && was) this.hide();
    } else return;
    this.paint();
    this.io.changed();
  }

  /** aus dem Kreis geoeffnet, auch ausgeschaltet (dann mit dem letzten Stand) */
  openFrom(origin: Origin, d: DeviceInfo) {
    this.info = d;
    this.reset();
    this.open(origin);
    this.paint();
    this.io.changed();
  }

  /** prellen.rs hat einen zweiten Klick verschluckt, der `ms` nach dem Loslassen kam */
  bounced(ms: number) {
    this.caught++;
    if (this.on && this.tune) this.say(`Abgefangen: zweiter Klick nach ${ms} ms`, 4000);
  }

  private reset() {
    this.tune = false;
    this.caught = 0;
  }

  protected model() { return this.info!.kind; }
  protected watch(on: boolean) { void invoke("device_watch", { on }); }
  protected feed() { this.view?.input([0, 0, 0, 0], this.keys); }

  private acts(d: DeviceInfo): Act[] {
    if (d.kind === "mouse") {
      const dpi = d.dpis.length > 1 && d.dpi ? after(d.dpis, d.dpi) : 0, hz = d.hzs.length > 1 && d.hz ? after(d.hzs, d.hz) : 0;
      return [
        ...(d.dpi ? [{ label: "DPI", value: String(d.dpi), next: dpi ? { what: "dpi", value: dpi, text: `Stufe ${d.dpis.indexOf(dpi) + 1} von ${d.dpis.length}` } : undefined, steps: d.dpis }] : []),
        ...(d.hz ? [{ label: "Abtastrate", value: `${d.hz} Hz`, next: hz ? { what: "hz", value: hz, text: `${hz} Hz` } : undefined }] : []),
        { label: "Entprellen", value: this.io.debounce().on ? `${this.io.debounce().ms} ms` : "Aus", next: () => { this.tune = true; this.paint(); } },
      ];
    }
    // das Headset verraet nicht, wie laut es mithoeren laesst: gemerkt wird, was zuletzt hier gewaehlt wurde
    const tone = this.tone(), t = ((tone ?? -1) + 1) % TONE.length, off = OFF_STEPS.find((s) => s > (d.auto_off ?? 0)) ?? 0;
    return [
      { label: "Mithören", value: tone == null ? "Wählen" : TONE[tone], next: { what: "sidetone", value: t, text: `Mithören: ${TONE[t]}` } },
      { label: "Schaltet ab", value: OFF[d.auto_off ?? 0], next: { what: "auto_off", value: off, text: off ? `Schaltet nach ${OFF[off]} ab` : "Schaltet nie ab" } },
      { label: "Geräusche", value: ANC[d.anc ?? 0] },
    ];
  }

  private tone(set?: number) {
    try {
      if (set != null) localStorage.setItem("headset-tone", String(set));
      const v = localStorage.getItem("headset-tone");
      return v == null ? null : Number(v) || 0;
    } catch { return set ?? null; }
  }

  private async press(n: Exclude<Act["next"], undefined | (() => void)>) {
    const d = this.info!, before = this.tone();
    // sofort zeigen, sonst schaltet ein schneller zweiter Klick auf denselben Wert; die naechste Abfrage bestaetigt ihn
    if (n.what === "sidetone") this.tone(n.value);
    else this.info = { ...d, [n.what]: n.value };
    this.say(n.text);
    const sent = this.queue.then(() => invoke("device_set", { kind: d.kind, what: n.what, value: n.value }));
    this.queue = sent.catch(() => {});
    try { await sent; } catch {
      if (n.what === "sidetone") { if (before != null) this.tone(before); } else if (this.info?.kind === d.kind) this.info = { ...this.info, [n.what]: d[n.what as "dpi"] };
      this.say(d.kind === "mouse" ? "Die Maus nimmt das nicht an" : "Das Headset nimmt das nicht an");
    }
  }

  protected paint() {
    const d = this.info;
    if (!d) return;
    const low = d.battery <= 15 && !d.charging;
    const state = !d.on ? `Aus, zuletzt ${d.battery} %` : d.charging ? `Lädt, ${d.battery} %`
      : d.spare != null ? `${d.battery} %, ${d.spare >= 95 ? "Ersatzakku ist voll" : `Ersatzakku ${d.spare} %`}`
        : low ? `${d.battery} %, bald laden` : `${d.battery} %`;
    this.q(".pc-title").textContent = d.name;
    this.q(".pc-status").textContent = this.msg || (this.tune ? this.hint() : state);
    const bat = this.q(".pc-bat");
    bat.classList.toggle("low", low);
    bat.setAttribute("aria-label", `Akku ${d.battery} Prozent`);
    this.q(".pc-bat i").className = "f";
    this.q(".pc-bat i").style.setProperty("--p", `${(18 * d.battery) / 100}px`);
    this.view?.low(low);
    if (this.tune) { this.tuner(); return; }
    this.q(".pc-acts").classList.remove("tune");
    this.q(".pc-acts").replaceChildren(...this.acts(d).map((a) => {
      const b = document.createElement("button"), v = document.createElement("b");
      v.textContent = a.value;
      b.append(v, a.label);
      if (a.steps && a.steps.length > 1) {
        const at = a.steps.indexOf(Number(a.value)), dots = document.createElement("span");
        dots.className = "dv-steps";
        dots.append(...a.steps.map((_, i) => { const p = document.createElement("i"); p.classList.toggle("on", i === at); return p; }));
        b.append(dots);
        b.setAttribute("aria-label", `${a.label} ${a.value}${at < 0 ? "" : `, Stufe ${at + 1} von ${a.steps.length}`}`);
      }
      const n = a.next;
      // ausgeschaltet laesst sich am Geraet nichts stellen; das Entprellen macht der PC
      b.disabled = !n || (!d.on && typeof n !== "function");
      if (n) b.addEventListener("click", () => { if (typeof n === "function") n(); else void this.press(n); });
      return b;
    }));
  }

  private hint() {
    const { on, ms } = this.io.debounce();
    if (!on) return "Verhindert ungewollte Doppelklicks";
    return this.caught ? `${this.caught} ${this.caught === 1 ? "Doppelklick" : "Doppelklicks"} abgefangen` : `Klicks unter ${ms} ms zählen nicht`;
  }

  /** Schalter, Regler und Fertig; bleibt beim Neuzeichnen stehen, sonst risse das Ziehen am Regler ab */
  private tuner() {
    const acts = this.q(".pc-acts");
    if (!acts.classList.contains("tune")) {
      acts.classList.add("tune");
      acts.innerHTML = '<button class="dv-sw" role="switch" aria-label="Entprellen"><i></i></button>'
        + `<input type="range" aria-label="Dauer in Millisekunden" min="${MS.min}" max="${MS.max}" step="${MS.step}"><b class="dv-ms"></b>`
        + '<button class="dv-ok" aria-label="Fertig"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></button>';
      const range = acts.querySelector("input")!;
      acts.querySelector(".dv-sw")!.addEventListener("click", () => { const d = this.io.debounce(); this.io.setDebounce({ ...d, on: !d.on }); this.paint(); });
      acts.querySelector(".dv-ok")!.addEventListener("click", () => { this.tune = false; this.paint(); });
      // beim Ziehen nur zeigen, gespeichert wird beim Loslassen
      range.addEventListener("input", () => { this.arm(); this.showMs(Number(range.value)); });
      range.addEventListener("change", () => { this.caught = 0; this.io.setDebounce({ on: true, ms: Number(range.value) }); this.paint(); });
      range.value = String(this.io.debounce().ms);
    }
    const { on } = this.io.debounce(), sw = acts.querySelector(".dv-sw")!;
    sw.classList.toggle("on", on);
    sw.setAttribute("aria-checked", String(on));
    acts.classList.toggle("idle", !on);
    this.showMs(Number(acts.querySelector("input")!.value));
  }

  private showMs(ms: number) {
    this.q(".dv-ms").textContent = `${ms} ms`;
    this.q(".pc-acts input").style.setProperty("--f", `${((ms - MS.min) / (MS.max - MS.min)) * 100}%`);
  }
}
