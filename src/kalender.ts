/**
 * Kalender in der Notch, aufgebaut wie bei Apple: links der Monat, rechts der Tag mit Uhrzeiten. Termine lassen sich
 * verschieben, verlaengern, anlegen und loeschen; jede Aenderung geht sofort zum Server (kalender.rs), von dort aufs
 * iPhone. Termine liest und schreibt ical.ts. Verbunden wird im Einstellungsfenster.
 */
import { invoke } from "@tauri-apps/api/core";
import { leave, slideIn } from "./glide";
import { create, edit, expand, readPhrase, sameDay, skip, type Cal, type Ev, type Patch, type Raw } from "./ical";
import { iconNode } from "./nojo/nojo-icons";
import "./kalender.css";

const MONTHS = ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"];
const DAYS = ["Sonntag", "Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag"];
/** Hoehe einer Stunde */
const HOUR = 44;
/** Hoehe des Monatsblatts (6 Wochen) */
const SHEET = 186;
const POLL_MS = 5 * 60_000;
const UNDO_MS = 6000;
/** so frueh steht der naechste Termin in der kleinen Notch */
const SOON_MS = 30 * 60_000;

const mk = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
const plus = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const midnight = (d = new Date()) => plus(d, 0);
const at = (d: Date, min: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, min);
const monday = (d: Date) => plus(d, -((d.getDay() + 6) % 7));
const month = (d: Date, n = 0) => new Date(d.getFullYear(), d.getMonth() + n, 1);
const clock = (m: number) => `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}`;
/** Minuten seit Mitternacht von `day`, auf den Tag begrenzt */
const minute = (t: Date, day: Date) => (t <= day ? 0 : t >= plus(day, 1) ? 1440 : t.getHours() * 60 + t.getMinutes());
const nowMin = () => { const d = new Date(); return d.getHours() * 60 + d.getMinutes(); };
const utc = (d: Date) => d.toISOString().replace(/[-:]|\.\d+/g, "");
const dayName = (d: Date) => {
  const n = Math.round((+d - +midnight()) / 864e5);
  return { "-1": "Gestern", 0: "Heute", 1: "Morgen" }[n] ?? `${DAYS[d.getDay()]}, ${d.getDate()}. ${MONTHS[d.getMonth()].slice(0, 3)}`;
};
const readClock = (s: string) => {
  const m = /^\s*(\d{1,2})(?:[:.]?([0-5]\d))?\s*$/.exec(s);
  const v = m ? +m[1] * 60 + +(m[2] ?? 0) : -1;
  return v >= 0 && v <= 1440 ? v : null;
};

/** offenes Feld: Termin ansehen, aendern oder anlegen */
type Draft = { ev: Ev | null; day: Date; from: number; to: number; days: number; allDay: boolean; cal: string; all: boolean; title: string };

export class CalendarView {
  private user: string | null = null;
  private cals: Cal[] = [];
  private raws: Raw[] = [];
  private sig = "";
  private evs: Ev[] = [];
  private range = { from: month(new Date(), -2), to: month(new Date(), 11) };
  private day = midnight();
  /** gezeigter Monat */
  private sheet = midnight();
  private today = midnight();
  private draft: Draft | null = null;
  private msg = "";
  private msgTimer = 0;
  private loaded = 0;
  private loading: Promise<void> | null = null;
  private saving = false;
  /** Geloeschtes wartet, bis „Rueckgaengig“ abgelaufen ist */
  private gone: { ev: Ev; all: boolean; timer: number } | null = null;
  private scroll: number | null = null;

  constructor(private root: HTMLElement, private icon: HTMLElement, private io: { changed: () => void; typing: (on: boolean) => void }) {
    this.icon.textContent = String(this.today.getDate());
    void this.start();
    setInterval(() => void this.sync(), POLL_MS);
    setInterval(() => this.tick(), 20_000);
  }

  get connected() { return !!this.user; }

  /** nach dem Start und wenn sich in den Einstellungen das Konto aendert */
  async start() {
    this.user = await invoke<string | null>("cal_status").catch(() => null);
    this.cals = []; this.raws = []; this.evs = []; this.sig = ""; this.draft = null; this.msg = ""; this.loaded = 0;
    this.paint();
    if (this.user) await this.sync(true);
  }

  /** Ansicht geoeffnet: Stand auffrischen, wenn er aelter als 20 s ist */
  opened() { if (this.user && Date.now() - this.loaded > 20_000) void this.sync(); }

  /** naechster Termin, der gleich beginnt */
  soon(): Ev | null {
    const now = Date.now();
    return this.evs.filter((e) => !e.allDay && +e.start > now - 60_000 && +e.start - now <= SOON_MS && !this.isGone(e)).sort((a, b) => +a.start - +b.start)[0] ?? null;
  }

  // ---------- Abgleich ----------

  private sync(force = false): Promise<void> {
    if (!this.user || (this.saving && !force)) return Promise.resolve();
    return (this.loading ??= this.load().finally(() => { this.loading = null; }));
  }

  private async load() {
    const { from, to } = this.range;
    try {
      const d = await invoke<{ cals: Cal[]; items: Raw[] }>("cal_load", { from: utc(from), to: utc(to) });
      this.loaded = Date.now();
      const sig = JSON.stringify([d.cals, d.items.map((i) => [i.href, i.etag, i.ics.length]), +from]);
      const hadError = this.msg.startsWith("Kein Abgleich");
      if (hadError) this.msg = "";
      if (sig === this.sig && !hadError) return;
      this.sig = sig;
      this.cals = d.cals;
      this.raws = d.items;
      this.compute();
    } catch (e) {
      this.msg = `Kein Abgleich: ${e}`;
    }
    // ein offenes Feld nicht unter den Fingern neu bauen
    if (!this.draft) this.paint();
    this.io.changed();
  }

  private compute() {
    const by = new Map(this.cals.map((c) => [c.href, c]));
    this.evs = this.raws.flatMap((r) => {
      const c = by.get(r.cal);
      // eine kaputte Datei darf nicht den ganzen Kalender leeren
      try { return c ? expand(r, c, this.range.from, this.range.to) : []; } catch (e) { console.warn("[kalender]", r.href, e); return []; }
    });
  }

  private isGone(e: Ev) {
    const g = this.gone;
    return !!g && e.raw.href === g.ev.raw.href && (g.all || !g.ev.rid || e.rid?.toUnixTime() === g.ev.rid.toUnixTime());
  }

  private on(d: Date) {
    const end = plus(d, 1);
    return this.evs.filter((e) => e.start < end && (e.end > d || +e.start >= +d) && !this.isGone(e)).sort((a, b) => +b.allDay - +a.allDay || +a.start - +b.start || +b.end - +a.end);
  }

  /** Aenderung zeigen, hinschicken, danach den echten Stand holen */
  private async write(show: () => void, send: () => Promise<unknown>) {
    if (this.saving) { this.say("Moment, der letzte Termin wird noch gespeichert"); return; }
    this.saving = true;
    await this.loading;
    show();
    this.compute();
    this.paint();
    try { await send(); } catch (e) { this.say(`Nicht gespeichert: ${e}`); }
    this.sig = "";
    await this.sync(true);
    this.saving = false;
  }

  private change(ev: Ev, p: Patch, all: boolean) {
    let ics: string;
    try { ics = edit(ev, p, all); } catch (e) { this.say((e as Error).message); return; }
    void this.write(
      () => { this.raws = this.raws.map((r) => (r.href === ev.raw.href ? { ...r, ics } : r)); },
      () => invoke("cal_put", { href: ev.raw.href, etag: ev.raw.etag, ics }),
    );
  }

  private add(p: Patch, cal: string) {
    const uid = crypto.randomUUID().toUpperCase(), ics = create(p, uid), href = `${cal}${uid}.ics`;
    try { localStorage.setItem("cal-new", cal); } catch { /* nur eine Vorliebe */ }
    void this.write(() => { this.raws = [...this.raws, { cal, href, etag: "", ics }]; }, () => invoke("cal_put", { href, etag: null, ics }));
  }

  private remove(ev: Ev, all: boolean) {
    this.flush();
    this.gone = { ev, all, timer: window.setTimeout(() => this.flush(), UNDO_MS) };
    this.paint();
  }

  private flush() {
    const g = this.gone;
    if (!g) return;
    clearTimeout(g.timer);
    const { ev } = g, one = !!ev.rid && !g.all;
    const ics = one ? skip(ev) : "";
    void this.write(
      () => { this.gone = null; this.raws = one ? this.raws.map((r) => (r.href === ev.raw.href ? { ...r, ics } : r)) : this.raws.filter((r) => r.href !== ev.raw.href); },
      () => (one ? invoke("cal_put", { href: ev.raw.href, etag: ev.raw.etag, ics }) : invoke("cal_delete", { href: ev.raw.href, etag: ev.raw.etag })),
    );
  }

  private say(text: string) {
    this.msg = text;
    clearTimeout(this.msgTimer);
    this.msgTimer = window.setTimeout(() => { this.msg = ""; if (!this.draft) this.paint(); }, 5000);
    this.paint();
  }

  // ---------- Bewegen ----------

  private tick() {
    const t = midnight();
    if (+t !== +this.today) {
      const was = +this.day === +this.today;
      this.today = t;
      this.icon.textContent = String(t.getDate());
      if (was && !this.draft) this.day = this.sheet = t;
      if (!this.draft) this.paint();
    }
    const n = this.root.querySelector<HTMLElement>(".cal-now");
    if (n) { n.style.top = `${(nowMin() * HOUR) / 60}px`; n.dataset.t = clock(nowMin()); }
  }

  private cover(d: Date) {
    if (d >= month(this.range.from, 1) && d < month(this.range.to, -1)) return;
    this.range = { from: month(d, -6), to: month(d, 8) };
    void (this.loading ?? Promise.resolve()).then(() => this.sync());
  }

  private pick(d: Date) {
    if (this.draft) { this.draft.day = d; this.day = d; this.turn(d); this.fillDraft(); return; }
    const dir = Math.sign(+d - +this.day);
    this.day = d;
    this.scroll = null;
    this.turn(d);
    this.root.querySelector(".cal-day")?.replaceWith(this.dayEl());
    this.aim();
    const body = this.root.querySelector(".cal-run");
    if (dir && body) slideIn(body, dir * 24, 0, 0, 380);
    this.io.changed();
  }

  /** Monat zeigen: das alte Blatt schiebt senkrecht hinaus, das neue herein (wie bei Apple) */
  private turn(d: Date) {
    const dir = Math.sign(+month(d) - +month(this.sheet)), old = this.root.querySelector<HTMLElement>(".cal-sheet");
    this.sheet = d;
    this.cover(d);
    const side = this.monthEl();
    const box = side.querySelector<HTMLElement>(".cal-win")!;
    const ghost = dir && old ? old : null;
    if (ghost) {
      const keep = this.root.querySelector<HTMLElement>(".cal-win")!;
      const next = box.querySelector<HTMLElement>(".cal-sheet")!;
      this.root.querySelector(".cal-head")!.replaceWith(side.querySelector(".cal-head")!);
      leave(ghost, keep, 0, -dir * SHEET, 480, true);
      ghost.replaceWith(next);
      slideIn(next, 0, dir * SHEET, 0, 480, true);
    } else this.root.querySelector(".cal-month")?.replaceWith(side);
  }

  // ---------- Zeichnen ----------

  private paint() {
    const run = this.root.querySelector(".cal-run");
    if (run) this.scroll = run.scrollTop;
    if (!this.user) {
      const box = mk("div", "cal-off"), b = mk("button", "cal-main", "Kalender verbinden");
      b.addEventListener("click", () => { invoke("open_settings", { tab: "cal" }).catch(() => {}); });
      box.append(mk("b", "", "Dein Apple-Kalender, hier in der Notch"), mk("span", "", "Einmal verbinden, danach gleicht er sich von selbst ab."), b);
      this.root.classList.add("off");
      this.root.replaceChildren(box);
    } else {
      this.root.classList.remove("off");
      this.root.replaceChildren(this.monthEl(), this.dayEl());
      this.aim();
    }
    this.io.changed();
  }

  private button(icon: Parameters<typeof iconNode>[0], label: string, run: () => void) {
    const b = mk("button", "cal-ib");
    b.append(iconNode(icon));
    b.title = b.ariaLabel = label;
    b.addEventListener("click", run);
    return b;
  }

  private monthEl() {
    const box = mk("div", "cal-month"), head = mk("div", "cal-head"), title = mk("b", "", MONTHS[this.sheet.getMonth()] + " ");
    title.append(mk("i", "", String(this.sheet.getFullYear())));
    const now = mk("button", "cal-today", "Heute");
    now.addEventListener("click", () => this.pick(this.today));
    now.hidden = +this.day === +this.today && +month(this.sheet) === +month(this.today);
    head.append(title, now, this.button("back", "Voriger Monat", () => this.turn(month(this.sheet, -1))), this.button("next", "Nächster Monat", () => this.turn(month(this.sheet, 1))));
    head.querySelectorAll(".cal-ib")[1].classList.add("fwd");
    const names = mk("div", "cal-names");
    for (const n of [1, 2, 3, 4, 5, 6, 0]) names.append(mk("span", "", DAYS[n][0]));
    const win = mk("div", "cal-win"), sheet = mk("div", "cal-sheet"), first = monday(month(this.sheet));
    for (let i = 0; i < 42; i++) sheet.append(this.cell(plus(first, i)));
    win.append(sheet);
    let last = 0;
    win.addEventListener("wheel", (e) => {
      e.preventDefault();
      if (Math.abs(e.deltaY) < 8 || performance.now() - last < 350) return;
      last = performance.now();
      this.turn(month(this.sheet, Math.sign(e.deltaY)));
    });
    box.append(head, names, win);
    return box;
  }

  private cell(d: Date) {
    const list = this.on(d), c = mk("button", "cal-cell"), dots = mk("em");
    c.classList.toggle("we", d.getDay() % 6 === 0);
    c.classList.toggle("off", d.getMonth() !== this.sheet.getMonth());
    c.classList.toggle("now", +d === +this.today);
    c.classList.toggle("sel", +d === +this.day);
    for (const color of [...new Set(list.map((e) => e.cal.color))].slice(0, 3)) {
      const i = mk("i");
      i.style.setProperty("--c", color);
      dots.append(i);
    }
    c.append(mk("span", "", String(d.getDate())), dots);
    c.ariaLabel = `${d.getDate()}. ${MONTHS[d.getMonth()]}, ${list.length === 1 ? "1 Termin" : `${list.length} Termine`}`;
    c.addEventListener("click", () => this.pick(d));
    return c;
  }

  private dayEl() {
    const box = mk("div", "cal-day"), head = mk("div", "cal-head"), list = this.on(this.day);
    head.append(mk("b", "", dayName(this.day)));
    if (this.cals.some((c) => c.writable)) head.append(this.button("plus", "Neuer Termin", () => this.fresh()));
    box.append(head);
    const whole = list.filter((e) => e.allDay || (e.start <= this.day && e.end >= plus(this.day, 1)));
    if (whole.length) {
      const row = mk("div", "cal-whole");
      for (const e of whole) {
        const b = mk("button", "", e.title);
        b.style.setProperty("--c", e.cal.color);
        b.addEventListener("click", () => this.open(e));
        row.append(b);
      }
      box.append(row);
    }
    box.append(this.runEl(list.filter((e) => !whole.includes(e))));
    const note = this.gone ? `„${this.gone.ev.title}“ gelöscht` : this.msg;
    if (note) {
      const bar = mk("div", "cal-note");
      bar.setAttribute("role", "status");
      bar.append(mk("span", "", note));
      if (this.gone) {
        const undo = mk("button", "", "Rückgängig");
        undo.addEventListener("click", () => { clearTimeout(this.gone?.timer); this.gone = null; this.paint(); });
        bar.append(undo);
      }
      box.append(bar);
    }
    if (this.draft) box.append(this.draftEl());
    return box;
  }

  private runEl(list: Ev[]) {
    const run = mk("div", "cal-run"), sheet = mk("div", "cal-hours"), day = this.day;
    for (let h = 0; h <= 24; h++) {
      const u = mk("u");
      u.style.top = `${h * HOUR}px`;
      u.dataset.t = `${h}:00`;
      sheet.append(u);
    }
    // gleichzeitige Termine teilen sich die Breite
    const slots = list.map((e) => ({ e, a: minute(e.start, day), b: Math.max(minute(e.end, day), minute(e.start, day) + 15), lane: 0 })), lanes: number[] = [];
    for (const s of slots) {
      const i = lanes.findIndex((end) => end <= s.a);
      s.lane = i < 0 ? lanes.length : i;
      lanes[s.lane] = s.b;
    }
    for (const s of slots) {
      const n = Math.max(...slots.filter((x) => x.a < s.b && x.b > s.a).map((x) => x.lane)) + 1;
      sheet.append(this.block(s.e, s.a, s.b, s.lane / n, n, run));
    }
    if (+day === +this.today) {
      const n = mk("div", "cal-now");
      n.style.top = `${(nowMin() * HOUR) / 60}px`;
      n.dataset.t = clock(nowMin());
      sheet.append(n);
    }
    sheet.addEventListener("click", (p) => {
      if ((p.target as Element).closest(".cal-ev") || !this.cals.some((c) => c.writable)) return;
      this.fresh(Math.max(0, Math.min(1380, Math.floor(((p.clientY - sheet.getBoundingClientRect().top) * 60) / HOUR / 30) * 30)));
    });
    run.append(sheet);
    return run;
  }

  private block(e: Ev, a: number, b: number, left: number, n: number, run: HTMLElement) {
    const box = mk("div", "cal-ev"), time = mk("span");
    box.tabIndex = 0;
    box.setAttribute("role", "button");
    box.style.cssText = `left:calc(46px + (100% - 46px)*${left});width:calc((100% - 46px)/${n} - 2px)`;
    box.style.setProperty("--c", e.cal.color);
    box.append(mk("b", "", e.title), time);
    // ueber Mitternacht oder nur zum Ansehen: nicht ziehen
    const fixed = !!e.locked || !sameDay(e.start, this.day) || +e.end > +plus(this.day, 1);
    box.classList.toggle("fixed", fixed);
    const place = () => {
      box.style.top = `${(a * HOUR) / 60 + 1}px`;
      box.style.height = `${((b - a) * HOUR) / 60 - 2}px`;
      time.textContent = b - a >= 45 ? `${clock(a)} bis ${clock(b)}${e.place ? `, ${e.place}` : ""}` : "";
      box.ariaLabel = `${e.title}, ${clock(a)} bis ${clock(b)}`;
    };
    place();
    box.addEventListener("keydown", (k) => { if (k.key === "Enter") this.open(e); });
    box.addEventListener("pointerdown", (p) => {
      if (p.button) return;
      p.stopPropagation();
      if (fixed) return;
      box.setPointerCapture(p.pointerId);
      const y0 = p.clientY, s0 = run.scrollTop, a0 = a, b0 = b, sizing = p.offsetY > box.offsetHeight - 8;
      let moved = false;
      const drag = (m: PointerEvent) => {
        const d = Math.round((((m.clientY - y0 + run.scrollTop - s0) * 60) / HOUR) / 15) * 15;
        moved ||= d !== 0;
        if (!moved) return;
        box.classList.add("drag");
        if (sizing) b = Math.max(a + 15, Math.min(1440, b0 + d));
        else { const k = Math.max(-a0, Math.min(1440 - b0, d)); a = a0 + k; b = b0 + k; }
        place();
      };
      const end = (ok: boolean) => {
        box.removeEventListener("pointermove", drag);
        box.removeEventListener("pointerup", up);
        box.removeEventListener("pointercancel", cancel);
        box.classList.remove("drag");
        if (!moved) return;
        // der Klick danach soll das Feld nicht oeffnen
        box.addEventListener("click", (c) => c.stopImmediatePropagation(), { capture: true, once: true });
        if (ok && (a !== a0 || b !== b0)) this.change(e, { title: e.title, start: at(this.day, a), end: at(this.day, b), allDay: false }, false);
        else { a = a0; b = b0; place(); }
      };
      const up = () => end(true), cancel = () => end(false);
      box.addEventListener("pointermove", drag);
      box.addEventListener("pointerup", up);
      box.addEventListener("pointercancel", cancel);
    });
    box.addEventListener("click", () => this.open(e));
    return box;
  }

  /** beim ersten Zeigen eines Tages dorthin, wo etwas ist; sonst stehen bleiben */
  private aim() {
    const run = this.root.querySelector(".cal-run");
    if (!run) return;
    const first = this.on(this.day).find((e) => !e.allDay && e.start >= this.day);
    const goal = +this.day === +this.today && nowMin() >= 420 ? nowMin() : first ? minute(first.start, this.day) : 540;
    // unsichtbar laesst sich nicht rollen: dann beim Oeffnen (shown)
    run.scrollTop = this.scroll ?? Math.max(0, (goal * HOUR) / 60 - 60);
  }
  /** Ansicht ist gerade sichtbar geworden */
  shown() { this.scroll = null; this.aim(); this.opened(); }

  // ---------- Ansehen, aendern, anlegen ----------

  private open(e: Ev) {
    const day = midnight(e.start), days = Math.max(1, Math.round((+midnight(e.end) - +day) / 864e5));
    this.draft = { ev: e, day, from: minute(e.start, day), to: e.end >= plus(day, 1) ? 1440 : minute(e.end, day), days, allDay: e.allDay, cal: e.cal.href, all: false, title: e.title };
    this.showDraft();
  }

  private fresh(from = Math.min(1380, +this.day === +this.today ? Math.ceil(nowMin() / 30) * 30 : 540)) {
    const ok = this.cals.filter((c) => c.writable);
    let last: string | null = null;
    try { last = localStorage.getItem("cal-new"); } catch { /* egal */ }
    this.draft = { ev: null, day: this.day, from, to: from + 60, days: 1, allDay: false, cal: (ok.find((c) => c.href === last) ?? ok[0]).href, all: false, title: "" };
    this.showDraft();
    this.io.typing(true);
    this.root.querySelector<HTMLInputElement>(".cal-title")?.focus({ preventScroll: true });
  }

  private showDraft() {
    this.root.querySelector(".cal-edit")?.remove();
    const d = this.draftEl();
    this.root.querySelector(".cal-day")?.append(d);
    slideIn(d, 0, 14, 0, 380);
    this.io.changed();
  }

  private closeDraft() {
    this.draft = null;
    this.io.typing(false);
    this.paint();
  }

  private save() {
    const f = this.draft!, e = f.ev;
    // laeuft noch etwas, bleibt das Feld offen, damit nichts Getipptes verloren geht
    if (this.saving) { this.root.querySelector(".cal-why")!.textContent = "Der letzte Termin wird noch gespeichert, gleich noch einmal"; return; }
    const long = !!e && !e.allDay && f.from === minute(e.start, midnight(e.start)) && f.to === (e.end >= plus(midnight(e.start), 1) ? 1440 : minute(e.end, midnight(e.start)));
    const p: Patch = {
      title: f.title.trim() || (e?.title ?? "Neuer Termin"), allDay: f.allDay,
      start: f.allDay ? f.day : at(f.day, f.from),
      // unveraenderte Uhrzeit: die echte Dauer behalten (auch ueber Mitternacht)
      end: f.allDay ? plus(f.day, f.days) : long ? new Date(+at(f.day, f.from) + (+e!.end - +e!.start)) : at(f.day, f.to),
    };
    if (e?.rid && f.all && (!sameDay(e.start, p.start) || p.allDay !== e.allDay)) {
      this.root.querySelector(".cal-why")!.textContent = "Alle Termine lassen sich nur in der Uhrzeit verschieben";
      return;
    }
    this.day = f.day;
    this.sheet = f.day;
    this.closeDraft();
    this.cover(p.start);
    if (!e) this.add(p, f.cal);
    else if (p.title !== e.title || +p.start !== +e.start || +p.end !== +e.end || p.allDay !== e.allDay) this.change(e, p, f.all);
  }

  /** Zeitangaben im offenen Feld nachziehen (Satz getippt, Tag im Monat angeklickt) */
  private fillDraft() {
    const f = this.draft, box = this.root.querySelector(".cal-edit");
    if (!f || !box) return;
    box.querySelector(".cal-date")!.textContent = dayName(f.day);
    const [a, b] = box.querySelectorAll<HTMLInputElement>(".cal-t");
    a.value = clock(f.from);
    b.value = clock(f.to);
    a.closest<HTMLElement>(".cal-row")!.hidden = f.allDay;
    box.querySelector(".cal-all")!.setAttribute("aria-pressed", String(f.allDay));
  }

  private draftEl() {
    const f = this.draft!, e = f.ev, locked = e?.locked ?? "";
    const box = mk("div", "cal-edit"), title = mk("input", "cal-title");
    title.value = f.title;
    title.placeholder = "Lernen morgen 15 bis 16 Uhr";
    title.ariaLabel = "Titel und Zeit";
    title.spellcheck = false;
    title.maxLength = 300;
    title.disabled = !!locked;
    const base = { ...f };
    title.addEventListener("input", () => {
      const r = readPhrase(title.value, this.today);
      f.title = r.title;
      f.day = r.day ?? base.day;
      f.from = r.from ?? base.from;
      f.to = r.to ?? base.to;
      f.allDay = r.from != null ? false : base.allDay;
      this.fillDraft();
    });
    const typing = (i: HTMLInputElement) => {
      i.addEventListener("pointerdown", () => this.io.typing(true));
      i.addEventListener("focus", () => this.io.typing(true));
      i.addEventListener("blur", () => this.io.typing(false));
      i.addEventListener("keydown", (k) => {
        if (k.key === "Enter") { i.blur(); this.save(); }
        if (k.key === "Escape") { k.stopPropagation(); this.closeDraft(); }
      });
    };
    typing(title);

    const when = mk("div", "cal-row"), times = mk("span", "cal-times");
    const whole = mk("button", "cal-all", "Ganztägig");
    whole.disabled = !!locked;
    whole.addEventListener("click", () => { f.allDay = base.allDay = !f.allDay; if (!f.allDay) f.days = 1; this.fillDraft(); });
    const t = (key: "from" | "to", label: string) => {
      const i = mk("input", "cal-t");
      i.ariaLabel = label;
      i.disabled = !!locked;
      i.maxLength = 5;
      i.addEventListener("change", () => {
        const v = readClock(i.value);
        if (v != null && key === "from" && v < 1440) { const len = f.to - f.from; f.from = v; f.to = Math.min(1440, v + Math.max(15, len)); }
        if (v != null && key === "to" && v > f.from) f.to = v;
        Object.assign(base, { from: f.from, to: f.to });
        this.fillDraft();
      });
      typing(i);
      return i;
    };
    times.append(t("from", "Beginn"), mk("i", "cal-to", "bis"), t("to", "Ende"));
    when.append(mk("span", "", "Zeit"), times);
    const date = mk("div", "cal-row");
    date.append(mk("span", "cal-date"), whole);
    box.append(title, date, when);

    if (e?.rid && !locked) {
      const row = mk("div", "cal-row"), seg = mk("div", "cal-seg");
      for (const [all, label] of [[false, "Nur dieser"], [true, "Alle"]] as const) {
        const b = mk("button", "", label);
        b.setAttribute("aria-pressed", String(f.all === all));
        b.addEventListener("click", () => { f.all = all; seg.querySelectorAll("button").forEach((x) => x.setAttribute("aria-pressed", String(x === b))); });
        seg.append(b);
      }
      row.append(mk("span", "", "Serie"), seg);
      box.append(row);
    } else {
      const row = mk("div", "cal-row"), name = mk("span", "cal-calname"), dots = mk("div", "cal-dots");
      const cals = e ? [e.cal] : this.cals.filter((c) => c.writable).slice(0, 8);
      const label = () => { name.textContent = (cals.find((c) => c.href === f.cal) ?? cals[0])?.name ?? ""; };
      label();
      for (const c of cals) {
        const b = mk(e ? "i" : "button", "cal-dot");
        b.style.setProperty("--c", c.color);
        if (!e) {
          b.title = b.ariaLabel = c.name;
          b.setAttribute("aria-pressed", String(c.href === f.cal));
          b.addEventListener("click", () => { f.cal = c.href; label(); dots.querySelectorAll("button").forEach((x) => x.setAttribute("aria-pressed", String(x === b))); });
        }
        dots.append(b);
      }
      row.append(name, dots);
      box.append(row);
    }
    const why = mk("small", "cal-why", locked === "guests" ? "Mit Gästen: nur im Kalender änderbar" : locked ? "Dieser Kalender lässt sich nur ansehen" : e?.place ?? "");
    why.setAttribute("role", "status");
    const foot = mk("div", "cal-foot"), ok = mk("button", "cal-main", e ? "Fertig" : "Hinzufügen"), no = mk("button", e ? "cal-del" : "", e ? "Löschen" : "Abbrechen");
    ok.addEventListener("click", () => (locked ? this.closeDraft() : this.save()));
    no.addEventListener("click", () => { const all = f.all; this.closeDraft(); if (e) this.remove(e, all); });
    foot.append(...(locked ? [ok] : [no, ok]));
    box.append(why, foot);
    queueMicrotask(() => this.fillDraft());
    return box;
  }
}
