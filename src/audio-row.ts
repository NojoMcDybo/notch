/**
 * Audio-Zeile im aufgeklappten Zustand (sonar.rs): alle verbundenen Ausgaenge und Eingaenge als kleine, leise Knoepfe.
 * Mit SteelSeries Sonar werden die Kanaele umgelegt (Spiel, Medien, Aux, Chat), sonst das Windows-Standardgeraet.
 * Das Zahnrad rechts gilt fuer beide Zeilen: Welle ueber alle Knoepfe, dann X zum Ausblenden und eine Plus-Karte,
 * die ausgeblendete Geraete wieder bringt. Sonos-Knoepfe tragen ein Symbol, das die Sonos-Karte oeffnet (sonos-card.ts).
 *
 * Rueckmeldung: der Knopf schaltet sofort (vor der Antwort von Sonar/Windows); dauert es laenger als 350 ms,
 * dreht sich ein Ladezeichen im Knopf. Schlaegt es fehl, springt er zurueck und wackelt.
 */
import { invoke } from "@tauri-apps/api/core";
import { iconNode } from "./nojo/nojo-icons";
import type { AudioDev } from "./settings-model";

type Dev = { id: string; name: string; label: string; kind: string; headphones: boolean };
type SonarState = { available: boolean; error?: string | null; outputs: Dev[]; mics: Dev[]; mic?: string | null; active?: string | null };
type Shown = Dev & { hidden: boolean };

const EVERY = 5000;
/** erst danach zeigt der Knopf ein Ladezeichen */
const LOADING_AFTER = 350;
/** Bearbeiten beendet sich von selbst, wenn so lange nichts passiert (ms) */
const EDIT_IDLE = 12000;

export class AudioRow {
  private st: SonarState | null = null;
  /** zaehlt Klicks: nur die Antwort des letzten Klicks zaehlt */
  private token = 0;
  private last = 0;
  private wasOpen = false;
  private edit = false;
  private more = false;
  private editTimer = 0;
  private outs: HTMLElement;
  private ins: HTMLElement;
  private gear: HTMLElement;

  constructor(
    private root: HTMLElement,
    private prefs: () => AudioDev[],
    private save: (devs: AudioDev[]) => void,
    private resize: () => void,
    private sonos: (open?: boolean) => void,
    private after: () => void = () => {},
  ) {
    this.outs = root.querySelector(".au-out .au-chips")!;
    this.ins = root.querySelector(".au-in .au-chips")!;
    this.gear = root.querySelector(".au-gear")!;
    this.gear.addEventListener("click", () => (this.edit ? this.endEdit() : this.startEdit()));
    root.addEventListener("pointermove", () => { if (this.edit) this.armEdit(); });
  }

  /** aus dem 500-ms-Takt der Notch: lesen, sobald sie aufgeht, danach alle 5 s; beim Zuklappen Bearbeiten beenden */
  tick(open: boolean) {
    if (!open && this.wasOpen) { this.edit = false; this.more = false; }
    if (open && (!this.wasOpen || Date.now() - this.last > EVERY)) void this.refresh();
    this.wasOpen = open;
  }

  /** Einstellungen haben sich geaendert: neu zeichnen */
  repaint() { this.paint(); }
  dismiss() { this.endEdit(); }

  async refresh() {
    this.last = Date.now();
    const t = this.token;
    let s: SonarState | null = null;
    try { s = await invoke<SonarState>("sonar_state"); } catch { /* bleibt null */ }
    if (t !== this.token) return; // zwischendurch geklickt: die Antwort waere veraltet
    this.st = s;
    this.paint();
  }

  // ---- Schalten ----
  private async run(cmd: string, args: { id: string }, el: HTMLElement, group: HTMLElement, kind = "") {
    const t = ++this.token;
    // sofort: dieser Knopf an, die anderen der Gruppe aus
    group.querySelectorAll(".au-chip").forEach((c) => { c.classList.remove("on"); c.setAttribute("aria-pressed", "false"); });
    el.classList.add("on"); el.setAttribute("aria-pressed", "true");
    const spin = window.setTimeout(() => el.classList.add("loading"), LOADING_AFTER);
    let next: SonarState | null = null;
    let failed = "";
    try { next = await invoke<SonarState>(cmd, args); } catch (e) { failed = String(e); }
    clearTimeout(spin);
    el.classList.remove("loading");
    if (t !== this.token) return; // ein neuerer Klick hat uebernommen
    if (next) this.st = next;
    this.last = Date.now();
    this.paint();
    if (failed) {
      // paint() hat den Knopf ersetzt: den neuen Knopf mit gleicher Kennung wackeln lassen
      const again = [...group.querySelectorAll<HTMLElement>(".au-chip")].find((c) => c.dataset.id === args.id);
      if (again) { again.title = failed; again.classList.add("nope"); }
    }
    this.after(); // die Lautstaerke gehoert jetzt zum neuen Geraet
    // Sonos gewaehlt: die Karte geht von selbst auf (Bluetooth/WLAN, Lautstaerke je Box)
    if (!failed && cmd === "sonar_output" && kind === "sonos") this.sonos(true);
  }

  // ---- Bearbeiten ----
  private startEdit() {
    this.edit = true; this.more = false;
    this.paint();
    this.wave();
    this.armEdit();
  }
  private endEdit() {
    clearTimeout(this.editTimer);
    if (!this.edit) return;
    this.edit = false; this.more = false;
    this.paint();
  }
  private armEdit() { clearTimeout(this.editTimer); this.editTimer = window.setTimeout(() => this.endEdit(), EDIT_IDLE); }

  /** alle Knoepfe von links nach rechts anheben und fallen lassen (langsam, mit Nachfedern) */
  private wave() {
    const chips = [...this.root.querySelectorAll<HTMLElement>(".au-chip")];
    if (!chips.length) return;
    const x0 = Math.min(...chips.map((c) => c.getBoundingClientRect().left));
    chips.forEach((c) => {
      c.style.setProperty("--d", `${Math.round((c.getBoundingClientRect().left - x0) * 1.6)}ms`);
      c.classList.remove("hop"); void c.offsetWidth; c.classList.add("hop");
    });
    this.gear.classList.remove("spin"); void this.gear.offsetWidth; this.gear.classList.add("spin");
  }

  private setHidden(d: Dev, out: boolean, hidden: boolean) {
    const p = this.prefs().map((x) => ({ ...x }));
    const i = p.findIndex((x) => x.id === d.id);
    if (i < 0) p.push({ id: d.id, name: d.name, label: "", out, hidden });
    else p[i].hidden = hidden;
    this.save(p);
    this.paint();
  }

  /** Geraete in der Reihenfolge der Einstellungen; neue (noch nicht in den Einstellungen) hinten */
  private ordered(devs: Dev[], out: boolean): Shown[] {
    const p = this.prefs().filter((d) => d.out === out);
    const rank = (d: Dev) => { const i = p.findIndex((x) => x.id === d.id); return i < 0 ? p.length : i; };
    return devs
      .map((d, i) => ({ d, i }))
      .sort((a, b) => rank(a.d) - rank(b.d) || a.i - b.i)
      .map(({ d }) => ({ ...d, label: p.find((x) => x.id === d.id)?.label || d.label, hidden: !!p.find((x) => x.id === d.id)?.hidden }));
  }

  // ---- Zeichnen ----
  private paint() {
    const s = this.st;
    const outAll = s?.available ? this.ordered(s.outputs, true) : [];
    const inAll = s?.available ? this.ordered(s.mics, false) : [];
    const outs = outAll.filter((d) => !d.hidden), ins = inAll.filter((d) => !d.hidden);
    const hiddenN = outAll.length - outs.length + inAll.length - ins.length;
    // Sind alle ausgeblendet, bleibt die Zeile im Bearbeiten sichtbar, damit man etwas zurueckholen kann
    const show = outs.length + ins.length > 0 || (this.edit && hiddenN > 0);
    const wasHidden = this.root.hidden;
    this.root.hidden = !show;
    if (!show || !s) { if (!wasHidden) this.resize(); return; }

    this.root.classList.toggle("editing", this.edit);
    this.gear.classList.toggle("on", this.edit);
    this.fill(this.outs, outs, outAll.filter((d) => d.hidden), true, (d) => s.active === d.id, "sonar_output");
    this.fill(this.ins, ins, inAll.filter((d) => d.hidden), false, (d) => s.mic === d.id, "sonar_mic");
    this.root.querySelector<HTMLElement>(".au-out")!.hidden = !outAll.length || (!outs.length && !this.edit);
    this.root.querySelector<HTMLElement>(".au-in")!.hidden = !inAll.length || (!ins.length && !this.edit);
    const sig = `${outs.length}|${ins.length}|${this.edit}|${this.more}|${outs.map((d) => d.label).join()}`;
    if (wasHidden || this.root.dataset.sig !== sig) { this.root.dataset.sig = sig; this.resize(); }
  }

  private fill(box: HTMLElement, devs: Shown[], gone: Shown[], out: boolean, isOn: (d: Dev) => boolean, cmd: string) {
    const nodes: HTMLElement[] = devs.map((d) => {
      const b = document.createElement("div");
      const on = isOn(d);
      b.className = "au-chip" + (on ? " on" : "");
      b.dataset.id = d.id;
      b.setAttribute("role", "button");
      b.tabIndex = 0;
      b.title = d.name;
      b.setAttribute("aria-pressed", String(on));
      b.append(Object.assign(document.createElement("span"), { className: "au-t", textContent: d.label }));
      if (this.edit) {
        const x = document.createElement("span");
        x.className = "au-x"; x.title = "Ausblenden"; x.append(iconNode("close"));
        x.addEventListener("click", (e) => { e.stopPropagation(); this.setHidden(d, out, true); });
        b.append(x);
      } else {
        if (out && d.kind === "sonos") {
          const c = document.createElement("span");
          c.className = "au-cfg"; c.title = "Sonos-Karte"; c.append(iconNode("sliders"));
          c.addEventListener("click", (e) => { e.stopPropagation(); this.sonos(); });
          b.append(c);
        }
        const go = () => { if (!b.classList.contains("on")) void this.run(cmd, { id: d.id }, b, box, d.kind); };
        b.addEventListener("click", go);
        b.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); go(); } });
      }
      return b;
    });
    if (this.edit && gone.length) {
      const plus = document.createElement("div");
      plus.className = "au-chip au-plus";
      plus.setAttribute("role", "button");
      plus.tabIndex = 0;
      plus.title = "Ausgeblendete Geräte wieder anzeigen";
      plus.append(iconNode("plus"));
      plus.addEventListener("click", () => {
        // genau eines: gleich zurueckholen, sonst Liste der ausgeblendeten aufklappen
        if (gone.length === 1) this.setHidden(gone[0], out, false);
        else { this.more = !this.more; this.paint(); }
      });
      nodes.push(plus);
      if (this.more && gone.length > 1) {
        for (const d of gone) {
          const r = document.createElement("div");
          r.className = "au-chip au-back"; r.setAttribute("role", "button"); r.tabIndex = 0; r.title = d.name;
          r.append(iconNode("plus"), Object.assign(document.createElement("span"), { className: "au-t", textContent: d.label }));
          r.addEventListener("click", () => this.setHidden(d, out, false));
          nodes.push(r);
        }
      }
    }
    box.replaceChildren(...nodes);
  }
}
