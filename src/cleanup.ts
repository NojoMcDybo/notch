/**
 * Reiter „Spiel“: Programme aus dem Hintergrund beenden (cleanup.rs) und danach wieder starten.
 * Jedes laufende Programm ist eine Kachel; angetippte Kacheln (weiss, mit Haken) werden beendet. Die Auswahl und das
 * zuletzt Beendete (mit Uhrzeit und Pfad) liegen in den Einstellungen und ueberleben Neustarts; „Wieder starten“
 * loescht das Gemerkte nicht. Geschuetzte Programme (Windows, Riot/Anti-Cheat, Sonar, die Notch, diese Arbeitsumgebung)
 * liefert cleanup.rs gar nicht erst.
 */
import { invoke } from "@tauri-apps/api/core";
import { iconNode } from "./nojo/nojo-icons";
import type { CleanCfg, CleanItem } from "./settings-model";

type Prog = { exe: string; name: string; path: string; mem_mb: number; window: boolean };
type Closed = { exe: string; name: string; path: string; ok: boolean };
type Cfg = CleanCfg;

const EVERY = 5000;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const mb = (n: number) => (n >= 1024 ? `${(n / 1024).toFixed(1).replace(".", ",")} GB` : `${n} MB`);
const nice = (name: string) => name.replace(/[._-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = "") => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
};
function when(at: number) {
  const d = new Date(at);
  const t = d.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
  return d.toDateString() === new Date().toDateString() ? t : `${d.toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit" })}, ${t}`;
}

export class Cleanup {
  private progs: Prog[] = [];
  private last = 0;
  private wasOpen = false;
  private busy = false;
  private pills = new Map<string, HTMLElement>();
  private seen = new Set<string>();
  private count: HTMLElement;
  private list: HTMLElement;
  private go: HTMLButtonElement;
  private goIco: HTMLElement;
  private goText: HTMLElement;
  private fill: HTMLElement;
  private lastRow: HTMLElement;
  private lastText: HTMLElement;
  private back: HTMLButtonElement;
  private backIco: HTMLElement;
  private backText: HTMLElement;

  constructor(
    root: HTMLElement,
    private badge: HTMLElement,
    private cfg: () => Cfg,
    private save: (c: Cfg) => void,
    private flash: (text: string) => void,
  ) {
    const q = <T extends HTMLElement>(s: string) => root.querySelector<T>(s)!;
    this.count = q(".cl-count");
    this.list = q(".cl-pills");
    this.go = q<HTMLButtonElement>(".cl-go");
    this.goIco = q(".cl-go .cl-ico");
    this.goText = q(".cl-go-t");
    this.fill = q(".cl-fill");
    this.lastRow = q(".cl-last");
    this.lastText = q(".cl-last-t");
    this.back = q<HTMLButtonElement>(".cl-back");
    this.backIco = q(".cl-back .cl-ico");
    this.backText = q(".cl-back span:last-child");
    this.go.addEventListener("click", () => {
      if (!this.running().length) { this.go.classList.remove("shake"); void this.go.offsetWidth; this.go.classList.add("shake"); return; }
      void this.clean();
    });
    this.back.addEventListener("click", () => void this.restart());
    this.paint();
    void this.refresh();
  }

  /** aus dem 500-ms-Takt der Notch (nur wenn der Reiter offen ist) */
  tick(open: boolean) {
    if (open && !this.busy && (!this.wasOpen || Date.now() - this.last > EVERY)) void this.refresh();
    this.wasOpen = open;
  }

  async refresh() {
    this.last = Date.now();
    try { this.progs = await invoke<Prog[]>("cleanup_running"); } catch { this.progs = []; }
    this.paint();
  }

  // ---- Auswahl ----
  private selected = () => new Set(this.cfg().items.map((i) => i.exe));
  private toggle(p: { exe: string; name: string }) {
    const c = this.cfg();
    const items: CleanItem[] = c.items.some((i) => i.exe === p.exe) ? c.items.filter((i) => i.exe !== p.exe) : [...c.items, { exe: p.exe, name: nice(p.name) }];
    this.save({ ...c, items });
    this.paint();
  }
  /** ausgewaehlt und gerade offen */
  private running() {
    const sel = this.selected();
    return this.progs.filter((p) => sel.has(p.exe));
  }

  // ---- Beenden ----
  async clean(auto = false): Promise<number> {
    const todo = this.running();
    if (this.busy || !todo.length) return 0;
    this.busy = true;
    this.go.classList.add("busy");
    this.go.classList.remove("done", "empty");
    this.goIco.replaceChildren();
    const ok: Closed[] = [];
    for (let i = 0; i < todo.length; i++) {
      const p = todo[i];
      this.goText.textContent = `${nice(p.name)} …`;
      this.fill.style.width = `${(i / todo.length) * 100}%`;
      const r = await invoke<Closed[]>("cleanup_close", { exes: [p.exe] }).catch(() => []);
      const done = r.find((c) => c.ok);
      if (done) {
        ok.push({ ...done, path: done.path || p.path, name: nice(p.name) });
        this.pills.get(p.exe)?.classList.add("leaving");
      }
      this.fill.style.width = `${((i + 1) / todo.length) * 100}%`;
      await wait(220);
    }
    if (ok.length) {
      const c = this.cfg();
      this.save({ ...c, last: { at: Date.now(), items: ok.map((o) => ({ exe: o.exe, name: o.name, path: o.path })) } });
    }
    const bad = todo.length - ok.length;
    this.goIco.replaceChildren(iconNode(ok.length ? "check" : "close"));
    this.goIco.classList.add("pop");
    this.goText.textContent = ok.length ? `${ok.length} beendet${bad ? ` · ${bad} nicht` : ""}` : "Nichts beendet";
    this.go.classList.toggle("done", ok.length > 0);
    if (auto && ok.length) this.flash(`${ok.length} Programme beendet`);
    await wait(1700);
    this.goIco.classList.remove("pop");
    this.fill.style.transition = "none";
    this.fill.style.width = "0";
    void this.fill.offsetWidth;
    this.fill.style.transition = "";
    this.go.classList.remove("busy", "done");
    this.busy = false;
    await this.refresh();
    return ok.length;
  }

  /** zuletzt beendete Programme wieder starten; das Gemerkte bleibt stehen */
  async restart(): Promise<number> {
    const items = this.cfg().last.items;
    if (this.busy || !items.length) return 0;
    this.busy = true;
    this.back.classList.add("busy");
    this.backIco.replaceChildren(iconNode("refresh"));
    this.backText.textContent = "Starte …";
    const n = await invoke<number>("cleanup_start", { paths: items.map((i) => i.path) }).catch(() => 0);
    await wait(500);
    this.back.classList.remove("busy");
    this.back.classList.add("done");
    this.backIco.replaceChildren(iconNode("check"));
    this.backIco.classList.add("pop");
    this.backText.textContent = n === items.length ? `${n} gestartet` : `${n} von ${items.length} gestartet`;
    // die Programme brauchen einen Moment, bis sie auftauchen; die Kacheln poppen dann von selbst herein
    setTimeout(() => void this.refresh(), 2500);
    setTimeout(() => void this.refresh(), 6000);
    await wait(1700);
    this.back.classList.remove("done");
    this.backIco.classList.remove("pop");
    this.busy = false;
    this.paint();
    return n;
  }

  /** League startet (cleanup.rs): aufraeumen und kurz melden */
  async gameStart() {
    await this.refresh();
    await this.clean(true);
  }
  /** League beendet: Wiederstart anbieten (nicht von selbst starten) */
  gameEnd() {
    const n = this.cfg().last.items.length;
    if (n) this.flash(`Spiel zu Ende · ${n} Programme wieder starten? (Reiter Spiel)`);
  }

  // ---- Zeichnen ----
  private pill(exe: string) {
    let e = this.pills.get(exe);
    if (e) return e;
    e = el("button", "cl-pill");
    const ic = el("i");
    ic.append(iconNode("check"));
    e.append(ic, el("span", "cl-pn"), el("small"));
    this.pills.set(exe, e);
    return e;
  }

  private paint() {
    const sel = this.selected();
    const open = new Set(this.progs.map((p) => p.exe));
    // offene Programme, dann gemerkte, die gerade nicht laufen (gedimmt, bleiben ausgewaehlt)
    const rows = [
      ...this.progs.map((p) => ({ exe: p.exe, name: nice(p.name), mem: p.mem_mb, idle: false })),
      ...this.cfg().items.filter((i) => !open.has(i.exe)).map((i) => ({ exe: i.exe, name: i.name, mem: 0, idle: true })),
    ];
    const want = new Set(rows.map((r) => r.exe));
    for (const [exe, e] of this.pills) {
      if (!want.has(exe) && !e.classList.contains("leaving")) { this.pills.delete(exe); e.remove(); }
      else if (!want.has(exe)) setTimeout(() => { e.remove(); }, 400), this.pills.delete(exe);
    }
    let delay = 0;
    const nodes: HTMLElement[] = [];
    for (const r of rows) {
      const e = this.pill(r.exe);
      e.classList.remove("leaving");
      e.classList.toggle("on", sel.has(r.exe));
      e.classList.toggle("idle", r.idle);
      e.title = r.idle ? "Läuft gerade nicht" : sel.has(r.exe) ? "Wird beendet" : "Antippen zum Auswählen";
      e.setAttribute("aria-pressed", String(sel.has(r.exe)));
      e.querySelector(".cl-pn")!.textContent = r.name;
      e.querySelector("small")!.textContent = r.mem ? mb(r.mem) : "";
      e.onclick = () => this.toggle({ exe: r.exe, name: r.name });
      if (!this.seen.has(r.exe)) {
        this.seen.add(r.exe);
        if (this.wasShown) { e.classList.add("enter"); e.style.animationDelay = `${delay}ms`; delay += 60; e.addEventListener("animationend", () => { e.classList.remove("enter"); e.style.animationDelay = ""; }, { once: true }); }
      }
      nodes.push(e);
    }
    const leaving = [...this.list.querySelectorAll<HTMLElement>(".cl-pill.leaving")].filter((e) => !nodes.includes(e));
    this.list.replaceChildren(...(nodes.length || leaving.length ? [...nodes, ...leaving] : [el("p", "cl-none", this.last ? "Keine Programme gefunden" : "Lade …")]));
    if (this.progs.length || this.last) this.wasShown = true;

    const run = this.running();
    this.count.textContent = rows.length ? `${run.length} von ${this.progs.length}` : "";
    if (!this.busy) {
      const free = run.reduce((s, p) => s + p.mem_mb, 0);
      this.go.classList.toggle("empty", !run.length);
      this.goIco.replaceChildren();
      this.goText.textContent = run.length ? `${run.length} beenden${free >= 50 ? ` · gibt ${mb(free)} frei` : ""}` : "Programme antippen";
    }
    const last = this.cfg().last;
    this.lastRow.hidden = !last.items.length;
    if (last.items.length) {
      const names = last.items.slice(0, 3).map((i) => i.name).join(", ");
      this.lastText.textContent = `Zuletzt beendet, ${when(last.at)}: ${names}${last.items.length > 3 ? ` +${last.items.length - 3}` : ""}`;
      this.lastText.title = last.items.map((i) => i.name).join(", ");
      if (!this.back.classList.contains("busy") && !this.back.classList.contains("done")) {
        this.backIco.replaceChildren(iconNode("refresh"));
        this.backText.textContent = "Wieder starten";
      }
    }
    this.badge.hidden = !last.items.length || this.progs.some((p) => last.items.some((i) => i.exe === p.exe));
    this.badge.textContent = "↺";
  }
  /** erst nach der ersten Liste poppen neue Kacheln herein (nicht alle beim Start) */
  private wasShown = false;
}
