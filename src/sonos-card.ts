/**
 * Sonos-Karte: eigene Karte unter der Notch, wie die AirPods-Karte (airpods.ts) mit demselben Tropfen aus der Notch.
 * Auf geht sie ueber das Symbol am Sonos-Knopf der Audio-Zeile (audio-row.ts); die Notch darf dabei wieder zuklappen.
 *
 * Wann sie zugeht (soll nie stoeren): Symbol nochmal, ×, Klick neben die Karte, 8 s ohne Mausbewegung auf der Karte.
 * Sie bleibt, solange die Maus darauf ist oder ein Regler gezogen wird.
 * Oben wechselt man zwischen Bluetooth (nur die Box am PC) und WLAN (alle Boxen spielen in einer Gruppe, sonos.rs).
 */
import { invoke } from "@tauri-apps/api/core";
import { iconNode } from "./nojo/nojo-icons";
import { punch } from "./airpods";
import "./sonos-card.css";

type Room = { room: string; volume: number; muted: boolean; member: boolean };
type Sonos = { rooms: Room[]; bluetooth: string; wifi: boolean };
type Box = { x: number; y: number; w: number; h: number };

const W = 320;
/** Hoehe: Kopf + Buehne bis 164, dann je Regler-Zeile 24 + 6 Abstand, 16 Rand unten */
const rowsH = (n: number) => 164 + n * 30 - 6 + 16;
const NONE_H = 120;
/** gemerkte Auswahl: welche Boxen im WLAN mitspielen (sonst alle) */
const KEY = "sonos-members";
const GAP = 16;
const IDLE_MS = 8000;
const POLL_MS = 5000;
const BACK_MS = 600;

/**
 * Sonos Era 100 von vorn als Vektor-Render: gewoelbter Korpus mit Licht von oben links, Randlicht, gelochtes Gitter,
 * das zu den Raendern hin dunkel ausblendet, matte Oberkante mit Beruehrungsstreifen. Eigene Zeichnung, keine Marken-Logos.
 * Ids tragen die laufende Nummer, damit mehrere Boxen sich nicht ins Gehege kommen.
 */
const era = (n: number) => `<svg viewBox="0 0 80 100" aria-hidden="true"><defs>
<linearGradient id="eb${n}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#4a4a50"/><stop offset=".25" stop-color="#2b2b30"/><stop offset="1" stop-color="#121214"/></linearGradient>
<linearGradient id="er${n}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".6"/><stop offset=".45" stop-color="#fff" stop-opacity=".08"/><stop offset="1" stop-color="#fff" stop-opacity=".22"/></linearGradient>
<radialGradient id="ev${n}" cx=".42" cy=".4" r=".75"><stop offset=".45" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity=".85"/></radialGradient>
<linearGradient id="eh${n}" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#fff" stop-opacity=".14"/><stop offset=".35" stop-color="#fff" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity=".35"/></linearGradient>
<pattern id="ep${n}" width="3.2" height="3.2" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><circle cx="1.6" cy="1.6" r=".75" fill="#8d8d96"/></pattern>
</defs>
<ellipse cx="40" cy="96" rx="27" ry="3" fill="#fff" opacity=".07"/>
<rect x="7" y="3" width="66" height="90" rx="27" fill="url(#eb${n})"/>
<rect x="7" y="3" width="66" height="90" rx="27" fill="url(#eh${n})"/>
<rect x="7.5" y="3.5" width="65" height="89" rx="26.5" fill="none" stroke="url(#er${n})" stroke-width="1"/>
<path d="M27 10.5h26" stroke="#fff" stroke-opacity=".28" stroke-width="2.2" stroke-linecap="round"/>
<rect x="13" y="17" width="54" height="70" rx="21" fill="#08080a"/>
<rect x="13" y="17" width="54" height="70" rx="21" fill="url(#ep${n})" opacity=".85"/>
<rect x="13" y="17" width="54" height="70" rx="21" fill="url(#ev${n})"/>
<rect x="13.5" y="17.5" width="53" height="69" rx="20.5" fill="none" stroke="#000" stroke-opacity=".7"/>
<ellipse cx="30" cy="32" rx="12" ry="20" fill="#fff" opacity=".05" transform="rotate(-20 30 32)"/>
</svg>`;
const WIFI_SVG = `<svg class="sn-wifi" viewBox="0 0 48 36" aria-hidden="true"><path class="w3" d="M6 14a26 26 0 0 1 36 0"/><path class="w2" d="M12 21a17 17 0 0 1 24 0"/><path class="w1" d="M18 28a8 8 0 0 1 12 0"/><circle class="w0" cx="24" cy="33" r="2"/></svg>`;
const BT_SVG = `<svg class="sn-bt" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10-5 5V2l5 5L7 17"/></svg>`;

export class SonosCard {
  private goo: HTMLElement;
  private card: HTMLElement;
  private on = false;
  private sn: Sonos = { rooms: [], bluetooth: "", wifi: false };
  private mode: "bt" | "wifi" = "bt";
  /** Boxen, die im WLAN-Modus mitspielen sollen (ausser der Bluetooth-Box) */
  private chosen: string[] | null = (() => { try { const v = JSON.parse(localStorage.getItem(KEY) ?? "null"); return Array.isArray(v) ? v : null; } catch { return null; } })();
  private busy = false;
  private stayTimer = 0;
  private hideTimer = 0;
  private pollTimer = 0;

  constructor(notch: HTMLElement, private io: { changed: () => void }) {
    this.goo = document.createElement("div");
    this.goo.className = "sn-goo";
    this.goo.setAttribute("aria-hidden", "true");
    this.goo.innerHTML = '<i class="sn-drop"></i>';
    this.card = document.createElement("section");
    this.card.className = "sn-card";
    this.card.setAttribute("aria-label", "Sonos");
    notch.before(this.goo);
    notch.after(this.card);
    this.card.addEventListener("pointermove", () => this.arm());
    this.card.addEventListener("pointerdown", (e) => {
      const b = (e.target as Element).closest("button");
      if (b && e.button === 0) punch(b, 0.12);
    });
  }

  get open() { return this.on; }
  /** offen (nicht mehr, sobald sie zurueckfliesst) */
  get out() { return this.on && this.card.classList.contains("out"); }

  toggle() { this.on ? this.close() : void this.show(); }

  /** Lage setzen; gibt die Flaeche der Karte zurueck (Mausfangbereich), solange sie sichtbar ist */
  place(notch: Box, dock: string, allowed: boolean): Box | null {
    if (!this.on) return null;
    const h = this.height();
    const x = dock === "top" ? (innerWidth - W) / 2 : dock === "left" ? notch.x + notch.w + GAP : notch.x - GAP - W;
    const y = dock === "top" ? notch.y + notch.h + GAP : (innerHeight - h) / 2;
    const home = dock === "top" ? { x: innerWidth / 2, y: notch.h - 12 }
      : { x: dock === "left" ? notch.x + notch.w - 12 : notch.x + 12, y: innerHeight / 2 };
    const set = (el: HTMLElement, v: Record<string, number>) => Object.entries(v).forEach(([k, n]) => el.style.setProperty(k, `${Math.round(n)}px`));
    for (const el of [this.goo, this.card]) set(el, { "--x": x, "--y": y, "--h": h });
    set(this.goo, { "--hx": home.x, "--hy": home.y, "--hw": dock === "top" ? 90 : 22, "--hh": dock === "top" ? 22 : 90 });
    this.goo.classList.toggle("hidden", !allowed);
    this.card.classList.toggle("hidden", !allowed);
    return allowed ? { x, y, w: W, h } : null;
  }

  private height() {
    return !this.sn.rooms.length ? NONE_H : rowsH(this.rows().length);
  }

  private main(): Room | undefined {
    return this.sn.rooms.find((r) => r.room.toLowerCase() === this.sn.bluetooth.toLowerCase()) ?? this.sn.rooms[0];
  }
  private others() { return this.sn.rooms.filter((r) => r !== this.main()); }
  /** Boxen mit Regler: im Bluetooth-Modus nur die Bluetooth-Box, im WLAN-Modus sie und alle, die mitspielen */
  private rows() {
    const m = this.main();
    return !m ? [] : this.mode === "wifi" ? [m, ...this.others().filter((r) => r.member)] : [m];
  }
  /** Auswahl fuer WLAN: gemerkt, sonst alle */
  private want() {
    const all = this.others().map((r) => r.room);
    return this.chosen ? all.filter((r) => this.chosen!.includes(r)) : all;
  }

  private async show() {
    clearTimeout(this.hideTimer);
    await this.load();
    this.mode = this.sn.wifi ? "wifi" : "bt";
    this.build();
    const fresh = !this.on;
    this.on = true;
    if (fresh) {
      this.goo.classList.add("live");
      this.card.classList.add("live");
      this.io.changed(); // erst an die Ausgangslage setzen ...
      void this.card.offsetWidth; // ... dann von dort aus animieren
    }
    this.goo.classList.add("out");
    this.card.classList.add("out");
    this.arm();
    clearInterval(this.pollTimer);
    this.pollTimer = window.setInterval(() => void this.refresh(), POLL_MS);
    this.io.changed();
  }

  close() {
    if (!this.on) return;
    clearTimeout(this.stayTimer);
    clearInterval(this.pollTimer);
    this.goo.classList.remove("out");
    this.card.classList.remove("out");
    clearTimeout(this.hideTimer);
    this.hideTimer = window.setTimeout(() => {
      this.on = false;
      this.goo.classList.remove("live");
      this.card.classList.remove("live");
      this.io.changed();
    }, BACK_MS);
    this.io.changed();
  }

  private arm() {
    clearTimeout(this.stayTimer);
    if (!this.on) return;
    this.stayTimer = window.setTimeout(() => {
      if (this.card.matches(":hover") || this.card.querySelector(":active") || this.busy) this.arm();
      else this.close();
    }, IDLE_MS);
  }

  private async load() {
    try { this.sn = await invoke<Sonos>("sonos_rooms"); } catch { this.sn = { rooms: [], bluetooth: "", wifi: false }; }
  }

  private async refresh() {
    if (this.busy || this.card.querySelector(":active")) return;
    const before = this.sn.rooms.map((r) => r.room).join("|");
    await this.load();
    if (this.sn.rooms.map((r) => r.room).join("|") !== before) this.build();
    this.paint();
  }

  /** Gruppe setzen und das Ergebnis der Boxen uebernehmen; die Anzeige bleibt dabei beim Wunsch des Nutzers */
  private async apply(members: string[], el: HTMLElement | null) {
    this.busy = true;
    this.paint();
    this.arm();
    const spin = window.setTimeout(() => el?.classList.add("loading"), 300);
    try {
      this.sn = await invoke<Sonos>("sonos_group", { members });
      this.card.classList.remove("failed");
    } catch (e) {
      this.card.classList.add("failed");
      this.card.title = String(e);
      await this.load(); // Anzeige zeigt dann den echten Stand
    }
    clearTimeout(spin);
    el?.classList.remove("loading");
    this.busy = false;
    this.paint();
  }

  private setMode(m: "bt" | "wifi", el: HTMLElement) {
    this.mode = m;
    const w = m === "wifi" ? this.want() : [];
    for (const r of this.others()) r.member = w.includes(r.room); // sofort sichtbar, die Boxen ziehen nach
    this.paint();
    void this.apply(m === "wifi" ? this.want() : [], el);
  }

  /** WLAN-Box an- oder abwaehlen */
  private toggleMember(room: string, el: HTMLElement) {
    const now = this.others().filter((r) => r.member).map((r) => r.room);
    const next = now.includes(room) ? now.filter((r) => r !== room) : [...now, room];
    this.chosen = next;
    localStorage.setItem(KEY, JSON.stringify(next));
    // sofort sichtbar machen
    for (const r of this.sn.rooms) if (r.room === room) r.member = !now.includes(room);
    this.paint();
    void this.apply(next, el);
  }

  private paint() {
    this.card.dataset.mode = this.mode;
    this.card.querySelectorAll<HTMLElement>(".sn-seg button").forEach((b) => b.classList.toggle("on", b.dataset.m === this.mode));
    this.card.querySelectorAll<HTMLElement>(".sn-sp").forEach((f) => {
      const r = this.sn.rooms.find((x) => x.room === f.dataset.room);
      f.classList.toggle("member", !!r?.member);
      f.setAttribute("aria-pressed", String(!!r?.member));
    });
    this.card.querySelectorAll<HTMLElement>(".sn-row").forEach((row) => {
      const r = this.sn.rooms.find((x) => x.room === row.dataset.room);
      row.classList.toggle("off", !this.rows().includes(r!));
    });
    const n = this.others().length;
    this.card.style.setProperty("--gap", n <= 1 ? "88px" : n === 2 ? "36px" : "16px");
    for (const r of this.sn.rooms) {
      const row = this.card.querySelector<HTMLElement>(`.sn-row[data-room="${CSS.escape(r.room)}"]`);
      if (!row || row.querySelector(":active")) continue;
      const range = row.querySelector<HTMLInputElement>("input")!;
      range.value = String(Math.round(r.volume * 100));
      row.querySelector(".sn-rp")!.textContent = range.value;
      row.querySelector(".sn-mute")!.classList.toggle("on", r.muted);
    }
    this.io.changed(); // Hoehe haengt vom Modus ab
  }

  private build() {
    const rooms = this.sn.rooms;
    const x = document.createElement("button");
    x.className = "sn-x"; x.setAttribute("aria-label", "Schließen"); x.textContent = "×";
    x.addEventListener("click", () => this.close());
    if (!rooms.length) {
      this.card.replaceChildren(Object.assign(document.createElement("p"), { className: "sn-none", textContent: "Keine Sonos-Box im WLAN gefunden" }), x);
      return;
    }
    // Die Box am PC (Bluetooth) steht allein, die uebrigen kommen im WLAN-Modus dazu und lassen sich an- und abwaehlen
    const main = this.main()!;
    const others = this.others();
    const seg = document.createElement("div");
    seg.className = "sn-seg";
    for (const [m, t] of [["bt", "Bluetooth"], ["wifi", "WLAN"]] as const) {
      const b = document.createElement("button");
      b.dataset.m = m; b.textContent = t;
      if (m === "wifi" && !others.length) b.disabled = true;
      b.addEventListener("click", () => { if (this.mode !== m) this.setMode(m, b); });
      seg.append(b);
    }
    const stage = document.createElement("div");
    stage.className = "sn-stage";
    stage.innerHTML = WIFI_SVG + BT_SVG;
    [main, ...others].forEach((r, i) => {
      const f = document.createElement(i ? "button" : "div");
      f.className = "sn-sp " + (i ? "b" : "a");
      f.dataset.room = r.room;
      f.innerHTML = era(i);
      f.append(Object.assign(document.createElement("span"), { textContent: r.room }));
      if (i) {
        f.title = "Mitspielen im WLAN";
        f.setAttribute("aria-label", `${r.room} spielt im WLAN mit`);
        f.addEventListener("click", () => this.toggleMember(r.room, f));
      }
      stage.append(f);
    });
    const rows = document.createElement("div");
    rows.className = "sn-rows";
    [main, ...others].forEach((r, i) => rows.append(this.row(r, i > 0)));
    this.card.replaceChildren(seg, x, stage, rows);
    this.paint();
  }

  private row(r: Room, second: boolean) {
    const row = document.createElement("div");
    row.className = "sn-row" + (second ? " second" : "");
    row.dataset.room = r.room;
    const range = document.createElement("input");
    range.type = "range"; range.min = "0"; range.max = "100"; range.step = "1";
    range.value = String(Math.round(r.volume * 100));
    range.setAttribute("aria-label", `Lautstärke ${r.room}`);
    const pct = Object.assign(document.createElement("span"), { className: "sn-rp", textContent: range.value });
    let t = 0;
    range.addEventListener("input", () => {
      pct.textContent = range.value;
      clearTimeout(t);
      t = window.setTimeout(() => invoke("sonos_set", { room: r.room, volume: Number(range.value) / 100 }).catch(() => {}), 60);
      this.arm();
    });
    const mute = document.createElement("span");
    mute.className = "sn-mute" + (r.muted ? " on" : "");
    mute.setAttribute("role", "button"); mute.tabIndex = 0; mute.title = "Stumm";
    mute.append(iconNode("volume"));
    mute.addEventListener("click", () => {
      const m = !mute.classList.contains("on");
      mute.classList.toggle("on", m);
      invoke("sonos_set", { room: r.room, muted: m }).catch(() => {});
      this.arm();
    });
    row.append(Object.assign(document.createElement("span"), { className: "sn-rn", textContent: r.room }), range, pct, mute);
    return row;
  }
}
