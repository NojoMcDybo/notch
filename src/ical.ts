/**
 * Termine lesen und schreiben (ICS). Rechnet Zeitzonen und Serien mit ical.js aus und aendert nur, was noetig ist:
 * Erinnerungen, Notizen und alles Unbekannte bleiben in der Datei stehen. Kein DOM, kein Tauri.
 */
import ICAL from "ical.js";

export type Cal = { href: string; name: string; color: string; writable: boolean };
export type Raw = { cal: string; href: string; etag: string; ics: string };
export type Ev = {
  raw: Raw; cal: Cal; title: string; place: string;
  /** `end` ist der erste Moment danach; bei ganztaegigen beides Mitternacht */
  start: Date; end: Date; allDay: boolean;
  /** Serientermin: urspruenglicher Beginn dieses einen Termins */
  rid: InstanceType<typeof ICAL.Time> | null;
  /** nur ansehen: fremder Kalender oder Termin mit Gaesten (die bekaemen sonst Mails) */
  locked: "" | "calendar" | "guests";
};
export type Patch = { title: string; start: Date; end: Date; allDay: boolean };
type Comp = InstanceType<typeof ICAL.Component>;
type Time = InstanceType<typeof ICAL.Time>;

/** soviele Wiederholungen werden hoechstens durchgezaehlt (taeglich seit 50 Jahren) */
const MAX_STEPS = 20_000;

const parse = (ics: string) => {
  const c = new ICAL.Component(ICAL.parse(ics) as never);
  if (c.name !== "vcalendar") throw new Error("kein Kalender");
  return c;
};
const parts = (vcal: Comp) => {
  const all = vcal.getAllSubcomponents("vevent");
  return { master: all.find((e) => !e.hasProperty("recurrence-id")), exc: all.filter((e) => e.hasProperty("recurrence-id")) };
};
const ridOf = (e: Comp) => (e.getFirstPropertyValue("recurrence-id") as unknown as Time).toUnixTime();
/** Zeit ohne Zone gilt hier; ganztaegig: Mitternacht hier */
const js = (t: Time) => (t.isDate ? new Date(t.year, t.month - 1, t.day) : t.toJSDate());

/** Alle Termine einer Datei im Zeitraum, Serien aufgeloest */
export function expand(raw: Raw, cal: Cal, from: Date, to: Date): Ev[] {
  const { master, exc } = parts(parse(raw.ics));
  const out: Ev[] = [];
  const push = (c: Comp, s: Time, e: Time, rid: Time | null) => {
    if (c.getFirstPropertyValue("status") === "CANCELLED") return;
    const start = js(s), end = js(e);
    if (!(start < to && (end > from || +start === +end && start >= from))) return;
    const guests = c.hasProperty("attendee");
    out.push({
      raw, cal, start, end, rid, allDay: s.isDate,
      title: String(c.getFirstPropertyValue("summary") ?? "") || "Ohne Titel",
      place: String(c.getFirstPropertyValue("location") ?? "").split("\n")[0],
      locked: !cal.writable ? "calendar" : guests ? "guests" : "",
    });
  };
  for (const c of exc) {
    const e = new ICAL.Event(c);
    push(c, e.startDate, e.endDate, c.getFirstPropertyValue("recurrence-id") as unknown as Time);
  }
  if (!master) return out;
  const ev = new ICAL.Event(master, { strictExceptions: true, exceptions: [] });
  if (!ev.isRecurring()) {
    push(master, ev.startDate, ev.endDate, null);
    return out;
  }
  const own = new Set(exc.map(ridOf)), it = ev.iterator();
  for (let i = 0, t = it.next(); t && i < MAX_STEPS && js(t) < to; i++, t = it.next()) {
    if (own.has(t.toUnixTime())) continue;
    const d = ev.getOccurrenceDetails(t);
    push(master, d.startDate, d.endDate, t);
  }
  return out;
}

const stamp = () => ICAL.Time.fromJSDate(new Date(), true);
const day = (d: Date) => new ICAL.Time({ year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), isDate: true }, ICAL.Timezone.localTimezone);

/** Zeit in derselben Schreibweise wie `like` (Zone, ohne Zone, UTC) */
function timeLike(d: Date, allDay: boolean, like: Time) {
  if (allDay) return day(d);
  if (like.isDate) return ICAL.Time.fromJSDate(d, true);
  if (like.zone === ICAL.Timezone.localTimezone) return ICAL.Time.fromJSDate(d, false);
  return ICAL.Time.fromJSDate(d, true).convertToZone(like.zone!);
}
function setProp(c: Comp, name: string, t: Time, like: Comp, add = false) {
  const p = new ICAL.Property(name);
  if (t.isDate) p.resetType("date");
  const tz = like.getFirstProperty("dtstart")?.getParameter("tzid");
  if (tz && !t.isDate && t.zone !== ICAL.Timezone.utcTimezone) p.setParameter("tzid", tz);
  p.setValue(t);
  if (!add) c.removeAllProperties(name);
  c.addProperty(p);
}
function touch(c: Comp) {
  c.updatePropertyWithValue("dtstamp", stamp());
  c.updatePropertyWithValue("last-modified", stamp());
  c.updatePropertyWithValue("sequence", (Number(c.getFirstPropertyValue("sequence")) || 0) + 1);
}
function apply(c: Comp, p: Patch, like: Comp) {
  const old = c.getFirstPropertyValue("dtstart") as unknown as Time;
  if (p.title !== (String(c.getFirstPropertyValue("summary") ?? "") || "Ohne Titel")) c.updatePropertyWithValue("summary", p.title);
  c.removeAllProperties("duration");
  const s = timeLike(p.start, p.allDay, old), e = timeLike(p.end, p.allDay, old);
  setProp(c, "dtstart", s, like);
  setProp(c, "dtend", e, like);
  touch(c);
}
/** Serie als eigener Teil fuer genau einen Termin */
function single(vcal: Comp, ev: Ev): Comp {
  const { master, exc } = parts(vcal);
  const have = exc.find((e) => ridOf(e) === ev.rid!.toUnixTime());
  if (have) return have;
  const c = new ICAL.Component(JSON.parse(JSON.stringify(master!.toJSON())));
  for (const n of ["rrule", "rdate", "exdate", "exrule"]) c.removeAllProperties(n);
  vcal.addSubcomponent(c);
  setProp(c, "recurrence-id", ev.rid!, master!);
  return c;
}

/** Tag gewechselt? Das geht bei „alle“ nicht: die Regel („jeden Montag“) passte dann nicht mehr */
export const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();

/** Geaenderte Datei. `all`: ganze Serie (Titel, Uhrzeit, Dauer) */
export function edit(ev: Ev, p: Patch, all: boolean): string {
  const vcal = parse(ev.raw.ics), { master, exc } = parts(vcal);
  if (!ev.rid) apply(master!, p, master!);
  else if (!all) { const c = single(vcal, ev); apply(c, p, master ?? c); }
  else {
    if (!sameDay(ev.start, p.start) || p.allDay !== ev.allDay) throw new Error("Alle Termine lassen sich nur in der Uhrzeit verschieben");
    const m = Math.round((+p.start - +ev.start) / 60_000), len = Math.round((+p.end - +p.start) / 60_000);
    const old = String(master!.getFirstPropertyValue("summary") ?? "");
    const shift = (t: Time) => { const n = t.clone(); if (!n.isDate) n.adjust(0, 0, m, 0); return n; };
    if (m || +p.end - +p.start !== +ev.end - +ev.start) {
      const s = shift(master!.getFirstPropertyValue("dtstart") as unknown as Time), e = s.clone();
      if (e.isDate) e.adjust(Math.round(len / 1440), 0, 0, 0); else e.adjust(0, 0, len, 0);
      master!.removeAllProperties("duration");
      setProp(master!, "dtstart", s, master!);
      setProp(master!, "dtend", e, master!);
      // was einzelne Termine benennt, wandert mit: sonst tauchen geloeschte wieder auf
      if (m) {
        for (const n of ["exdate", "rdate"]) for (const x of master!.getAllProperties(n)) x.setValues(x.getValues().map((v) => shift(v as unknown as Time)) as never);
        const rule = master!.getFirstProperty("rrule"), r = rule?.getFirstValue() as unknown as { until?: Time | null } | null;
        if (r?.until && !r.until.isDate) { r.until = shift(r.until); rule!.setValue(r as never); }
        for (const x of exc) x.getFirstProperty("recurrence-id")!.setValue(shift(x.getFirstPropertyValue("recurrence-id") as unknown as Time));
      }
    }
    if (p.title !== ev.title) for (const c of [master!, ...exc]) if (String(c.getFirstPropertyValue("summary") ?? "") === old) c.updatePropertyWithValue("summary", p.title);
    touch(master!);
  }
  return vcal.toString();
}

/** Nur diesen Termin einer Serie streichen */
export function skip(ev: Ev): string {
  const vcal = parse(ev.raw.ics), { master, exc } = parts(vcal);
  for (const e of exc) if (ridOf(e) === ev.rid!.toUnixTime()) vcal.removeSubcomponent(e);
  setProp(master!, "exdate", ev.rid!, master!, true);
  touch(master!);
  return vcal.toString();
}

export function create(p: Patch, uid: string): string {
  const vcal = new ICAL.Component(["vcalendar", [], []] as never), c = new ICAL.Component("vevent");
  vcal.updatePropertyWithValue("prodid", "-//Notch//DE");
  vcal.updatePropertyWithValue("version", "2.0");
  c.updatePropertyWithValue("uid", uid);
  c.updatePropertyWithValue("dtstamp", stamp());
  c.updatePropertyWithValue("summary", p.title);
  const t = (d: Date) => (p.allDay ? day(d) : ICAL.Time.fromJSDate(d, true));
  setProp(c, "dtstart", t(p.start), c);
  setProp(c, "dtend", t(p.end), c);
  vcal.addSubcomponent(c);
  return vcal.toString();
}

/** „Lernen morgen 15-16:30 Uhr“ -> Titel, Tag, Beginn und Ende in Minuten */
export function readPhrase(s: string, today: Date): { title: string; day: Date | null; from: number | null; to: number | null } {
  let d: Date | null = null, a: number | null = null, b: number | null = null, t = s;
  const plus = (n: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + n);
  const w = /(?<![\p{L}\d])(heute|übermorgen|morgen)(?![\p{L}\d])/iu.exec(t);
  if (w) { d = plus({ heute: 0, morgen: 1, "übermorgen": 2 }[w[1].toLowerCase()]!); t = t.replace(w[0], ""); }
  else {
    const dm = /(?:\bam\s+)?(?<!\d)(\d{1,2})\.\s?(\d{1,2})\.(\d{4})?/i.exec(t);
    if (dm) {
      const y = dm[3] ? +dm[3] : today.getFullYear(), x = new Date(y, +dm[2] - 1, +dm[1]);
      if (x.getMonth() === +dm[2] - 1 && x.getDate() === +dm[1]) {
        // ohne Jahr ist der naechste gemeint
        d = !dm[3] && x < today ? new Date(y + 1, +dm[2] - 1, +dm[1]) : x;
        t = t.replace(dm[0], "");
      }
    }
  }
  const z = /(?:\b(?:um|von)\s+)?(?<![\d.])(\d{1,2})(?::([0-5]\d))?\s*(?:(?:-|–|bis)\s*(\d{1,2})(?::([0-5]\d))?\s*(?:uhr\b)?|uhr\b)/i.exec(t) || /(?:\b(?:um|von)\s+)?(?<![\d.])(\d{1,2}):([0-5]\d)(?!\d)/i.exec(t);
  if (z && +z[1] < 24) {
    a = +z[1] * 60 + +(z[2] || 0);
    b = z[3] != null && +z[3] <= 24 ? +z[3] * 60 + +(z[4] || 0) : a + 60;
    if (b <= a) b = a + 60;
    b = Math.min(1440, b);
    t = t.replace(z[0], "");
  }
  return { title: t.replace(/\s+/g, " ").trim(), day: d, from: a, to: b };
}
