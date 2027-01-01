/**
 * Karte fuers gekoppelte iPhone (iphone.rs): entsteht aus seinem Kreis (devices.ts), gleich gross wie die von Maus und
 * Headset. Statt eines 3D-Modells steht das gezeichnete iPhone in der Kachel.
 */
import { invoke } from "@tauri-apps/api/core";
import { Card3D } from "./card3d";
import type { Origin } from "./origin";
import type { Model } from "./pad3d.js";

export type PhoneInfo = { name: string; on: boolean; battery: number | null };

/** iPhone von vorn, 62 x 124 in der Mitte der Kachel (288 x 152) */
export const PHONE_ART = '<svg viewBox="0 0 288 152" aria-hidden="true"><defs><linearGradient id="ph-bg" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#4f6d96"/><stop offset="1" stop-color="#a5788c"/></linearGradient></defs>'
  + '<rect x="113" y="14" width="62" height="124" rx="15" fill="#55565c"/><rect x="116" y="17" width="56" height="118" rx="12" fill="url(#ph-bg)"/><rect x="135" y="21" width="18" height="6" rx="3" fill="#000"/></svg>';

const ICON = {
  clip: '<rect x="5" y="5" width="14" height="16" rx="3"/><path d="M9 5V3.5h6V5M9 11h6M9 15h4"/>',
  files: '<path d="M13 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9zM13 3v6h6"/>',
};

export class PhoneCard extends Card3D {
  protected view = null;
  private info: PhoneInfo | null = null;

  /** `files`: Dateien aus der Ablage */
  constructor(notch: HTMLElement, private io: { changed: () => void; files: () => string[] }) {
    super(notch, "iPhone", "<i></i>", io.changed);
    this.card.classList.add("dv-card");
    this.q(".pc-tile").innerHTML = PHONE_ART;
  }

  openFrom(origin: Origin, d: PhoneInfo) {
    this.info = d;
    this.open(origin);
    this.paint();
    this.io.changed();
  }

  update(d: PhoneInfo | null) {
    if (!this.on) return;
    if (!d) { this.close(); return; }
    this.info = d;
    this.paint();
  }

  protected model(): Model { throw new Error("iPhone hat kein Modell"); }
  protected watch() { /* der Stand kommt mit share-state */ }
  protected feed() { /* bewegt sich nicht */ }

  protected paint() {
    const d = this.info;
    if (!d) return;
    const pct = d.battery, low = pct != null && pct <= 15;
    this.q(".pc-title").textContent = d.name;
    this.q(".pc-status").textContent = this.msg || [d.on ? "Im WLAN" : "Nicht verbunden", pct != null && `${pct} %`].filter(Boolean).join(" · ");
    const bat = this.q(".pc-bat");
    bat.hidden = pct == null;
    bat.classList.toggle("low", low);
    bat.setAttribute("aria-label", `Akku ${pct} Prozent`);
    this.q(".pc-bat i").className = "f";
    this.q(".pc-bat i").style.setProperty("--p", `${(18 * (pct ?? 0)) / 100}px`);
    const acts = this.q(".pc-acts");
    if (acts.childElementCount) return;
    for (const [icon, label, run] of [["clip", "Zwischenablage", () => this.clip()], ["files", "Dateien", () => void this.files()]] as const) {
      const b = document.createElement("button");
      b.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${ICON[icon]}</svg>`;
      b.append(label);
      b.addEventListener("click", run);
      acts.append(b);
    }
  }

  private clip() {
    this.say("Liegt gleich auf dem iPhone bereit");
    invoke("activity_action", { id: "notch:iphone", action: "clip" }).catch((e) => this.say(String(e), 4000));
  }

  private async files() {
    const paths = this.io.files();
    if (!paths.length) { this.say("Erst Dateien in die Ablage ziehen", 3500); return; }
    try {
      await invoke("iphone_offer", { paths });
      this.say(paths.length === 1 ? "1 Datei aus der Ablage liegt bereit" : `${paths.length} Dateien aus der Ablage liegen bereit`, 3500);
    } catch (e) { this.say(String(e), 4000); }
  }
}
