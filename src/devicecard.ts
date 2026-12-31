/**
 * Karte fuer Maus und Headset (Daten: src-tauri/src/geraete.rs): erscheint beim Einschalten, beim Anstecken zum Laden
 * und wenn der Akku zur Neige geht. Knoepfe schalten zum naechsten Wert; was das Geraet nur ablesen laesst, steht still.
 */
import { invoke } from "@tauri-apps/api/core";
import { Card3D } from "./card3d";

export type DeviceInfo = {
  seq: number; on: boolean; kind: "mouse" | "headset"; name: string; battery: number; charging: boolean; spare: number | null;
  dpi: number | null; dpis: number[]; hz: number | null; hzs: number[]; anc: number | null; auto_off: number | null;
};
/** Knopf: Wert, Beschriftung und was als Naechstes kommt (ohne: nur Anzeige) */
type Act = { label: string; value: string; next?: { what: string; value: number; text: string } };

const OFF = ["Nie", "1 min", "5 min", "10 min", "15 min", "30 min", "60 min"];
/** davon bietet der Knopf an */
const OFF_STEPS = [0, 3, 5, 6];
const TONE = ["Aus", "Leise", "Mittel", "Laut"];
const ANC = ["Aus", "Transparenz", "ANC an"];
/** Maustasten am Modell: links, rechts, Rad, Daumentasten (Belegung wie pad3d.js) */
const KEYS: Record<number, number> = { 0: 0, 2: 1, 1: 2, 3: 9, 4: 8 };

const after = <T>(list: T[], v: T) => list[(list.indexOf(v) + 1) % list.length];

export class DeviceCard extends Card3D {
  private info: DeviceInfo | null = null;
  /** je Geraet der zuletzt gesehene Anlass */
  private seen: Record<string, number> = {};
  private keys = Array<number>(17).fill(0);
  private wheel = 0;

  constructor(notch: HTMLElement, private io: { changed: () => void; allowed: () => boolean }) {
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
    if (news && this.io.allowed()) {
      this.info = d;
      this.open();
    } else if (this.info?.kind === d.kind) {
      this.info = d;
      if (!d.on) this.hide();
    } else return;
    this.paint();
    this.io.changed();
  }

  protected model() { return this.info!.kind; }
  protected watch(on: boolean) { void invoke("device_watch", { on }); }
  protected feed() { this.view?.input([0, 0, 0, 0], this.keys); }

  private acts(d: DeviceInfo): Act[] {
    if (d.kind === "mouse") {
      const dpi = d.dpis.length > 1 && d.dpi ? after(d.dpis, d.dpi) : 0, hz = d.hzs.length > 1 && d.hz ? after(d.hzs, d.hz) : 0;
      return [
        ...(d.dpi ? [{ label: "DPI", value: String(d.dpi), next: dpi ? { what: "dpi", value: dpi, text: `${dpi} DPI` } : undefined }] : []),
        ...(d.hz ? [{ label: "Abtastrate", value: `${d.hz} Hz`, next: hz ? { what: "hz", value: hz, text: `${hz} Hz` } : undefined }] : []),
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

  private async press(n: NonNullable<Act["next"]>) {
    const d = this.info!;
    try {
      await invoke("device_set", { kind: d.kind, what: n.what, value: n.value });
      if (n.what === "sidetone") this.tone(n.value);
      // die naechste Abfrage bestaetigt den Wert; bis dahin schon zeigen
      else this.info = { ...d, [n.what]: n.value };
      this.say(n.text);
    } catch { this.say(d.kind === "mouse" ? "Die Maus nimmt das nicht an" : "Das Headset nimmt das nicht an"); }
  }

  protected paint() {
    const d = this.info;
    if (!d) return;
    const low = d.battery <= 15 && !d.charging;
    const state = d.charging ? `Lädt, ${d.battery} %`
      : d.spare != null ? `${d.battery} %, ${d.spare >= 95 ? "Ersatzakku ist voll" : `Ersatzakku ${d.spare} %`}`
        : low ? `${d.battery} %, bald laden` : `${d.battery} %`;
    this.q(".pc-title").textContent = d.name;
    this.q(".pc-status").textContent = this.msg || state;
    const bat = this.q(".pc-bat");
    bat.classList.toggle("low", low);
    bat.setAttribute("aria-label", `Akku ${d.battery} Prozent`);
    this.q(".pc-bat i").className = "f";
    this.q(".pc-bat i").style.setProperty("--p", `${(18 * d.battery) / 100}px`);
    this.view?.low(low);
    this.q(".pc-acts").replaceChildren(...this.acts(d).map((a) => {
      const b = document.createElement("button"), v = document.createElement("b");
      v.textContent = a.value;
      b.append(v, a.label);
      b.disabled = !a.next;
      if (a.next) b.addEventListener("click", () => void this.press(a.next!));
      return b;
    }));
  }
}
