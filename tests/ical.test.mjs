// node --test tests/ical.test.mjs   (Node liest die TypeScript-Datei direkt)
process.env.TZ = "Europe/Berlin";
import test from "node:test";
import assert from "node:assert/strict";
const { create, edit, expand, readPhrase, skip } = await import("../src/ical.ts");

const cal = { href: "https://x/c/", name: "Privat", color: "#ff9f0a", writable: true };
const raw = (ics) => ({ cal: cal.href, href: "https://x/c/1.ics", etag: "1", ics });
const D = (s) => new Date(s);
const list = (ics, a = "2027-01-01", b = "2027-12-31", c = cal) => expand(raw(ics), c, D(a + "T00:00"), D(b + "T00:00")).sort((x, y) => x.start - y.start);
const at = (e) => `${e.start.toLocaleString("sv")} ${Math.round((e.end - e.start) / 6e4)}`;
const move = (e, min, over = {}) => ({ title: e.title, start: new Date(+e.start + min * 6e4), end: new Date(+e.end + min * 6e4), allDay: e.allDay, ...over });

const ZONE = `BEGIN:VTIMEZONE
TZID:Europe/Berlin
BEGIN:DAYLIGHT
TZOFFSETFROM:+0100
TZOFFSETTO:+0200
TZNAME:MESZ
DTSTART:19810329T020000
RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU
END:DAYLIGHT
BEGIN:STANDARD
TZOFFSETFROM:+0200
TZOFFSETTO:+0100
TZNAME:MEZ
DTSTART:19961027T030000
RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU
END:STANDARD
END:VTIMEZONE`;
const file = (ev, extra = "") => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Apple Inc.//iCloud//DE", ZONE, "BEGIN:VEVENT", "UID:a", ev, "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT15M", "END:VALARM", "END:VEVENT", extra, "END:VCALENDAR"].filter(Boolean).join("\n").replace(/\n/g, "\r\n");
const WEEKLY = file(`SUMMARY:Seminar\nDTSTART;TZID=Europe/Berlin:20270315T101500\nDTEND;TZID=Europe/Berlin:20270315T114500\nRRULE:FREQ=WEEKLY;COUNT=5\nEXDATE;TZID=Europe/Berlin:20270322T101500\nX-EIGEN:bleibt`);

test("neuer Termin kommt so heraus, wie er hineinging", () => {
  for (let i = 0; i < 300; i++) {
    const start = new Date(2027, i % 12, 1 + (i * 7) % 28, (i * 5) % 23, (i * 15) % 60), end = new Date(+start + (15 + (i % 9) * 15) * 6e4);
    if (end.getFullYear() !== 2027) continue;
    const title = ["Lernen, mit Tom; Raum 1", "Zeile\\n", "Größe \"x\" 🎉", "a".repeat(200)][i % 4];
    const [e] = list(create({ title, start, end, allDay: false }, "u" + i));
    assert.deepEqual([e.title, +e.start, +e.end, e.allDay, e.rid], [title, +start, +end, false, null]);
  }
  const [g] = list(create({ title: "Abgabe", start: D("2027-03-28T00:00"), end: D("2027-03-29T00:00"), allDay: true }, "g"));
  assert.equal(at(g), "2027-03-28 00:00:00 1380", "ganzer Tag am Tag der Zeitumstellung");
  assert.ok(g.allDay);
});

test("Serie: Uhrzeit bleibt ueber die Zeitumstellung, Ausnahme fehlt", () => {
  assert.deepEqual(list(WEEKLY).map(at), ["2027-03-15 10:15:00 90", "2027-03-29 10:15:00 90", "2027-04-05 10:15:00 90", "2027-04-12 10:15:00 90"]);
});

test("nur dieser: ein Termin wandert, der Rest bleibt, Unbekanntes bleibt stehen", () => {
  const e = list(WEEKLY)[1];
  let ics = edit(e, move(e, 60, { title: "Seminar spät" }), false);
  assert.deepEqual(list(ics).map(at), ["2027-03-15 10:15:00 90", "2027-03-29 11:15:00 90", "2027-04-05 10:15:00 90", "2027-04-12 10:15:00 90"]);
  assert.equal(list(ics)[1].title, "Seminar spät");
  // noch einmal denselben, dann streichen
  const f = list(ics)[1];
  ics = edit(f, move(f, 24 * 60), false);
  assert.equal(at(list(ics)[1]), "2027-03-30 11:15:00 90");
  assert.equal(ics.match(/BEGIN:VEVENT/g).length, 2);
  assert.ok(ics.includes("X-EIGEN:bleibt") && ics.includes("TRIGGER:-PT15M") && ics.includes("BEGIN:VTIMEZONE"));
  assert.match(ics, /RECURRENCE-ID;TZID=Europe\/Berlin:20270329T101500/);
  assert.deepEqual(list(skip(list(ics)[1])).map((x) => x.start.getDate()), [15, 5, 12]);
});

test("alle: Uhrzeit und Titel der Serie, Geloeschtes bleibt geloescht", () => {
  const one = list(WEEKLY)[2], changed = edit(one, move(one, -30), false), e = list(changed)[0];
  const ics = edit(e, { ...move(e, 45, { title: "Kurs" }), end: new Date(+e.end + 60 * 6e4) }, true), l = list(ics);
  assert.deepEqual(l.map(at), ["2027-03-15 11:00:00 105", "2027-03-29 11:00:00 105", "2027-04-05 09:45:00 90", "2027-04-12 11:00:00 105"]);
  assert.ok(l.every((x) => x.title === "Kurs"));
  assert.throws(() => edit(e, move(e, 24 * 60), true));
});

test("Serie mit Enddatum verliert beim Verschieben keinen Termin", () => {
  const ics = file("SUMMARY:x\nDTSTART;TZID=Europe/Berlin:20270104T090000\nDTEND;TZID=Europe/Berlin:20270104T100000\nRRULE:FREQ=DAILY;UNTIL=20270107T080000Z");
  assert.equal(list(ics).length, 4);
  assert.equal(list(edit(list(ics)[0], move(list(ics)[0], 180), true)).length, 4);
});

test("ganztaegige Serie, Dauer statt Ende, abgesagt, fremde Zone, Gaeste, nur lesen", () => {
  const y = file("SUMMARY:Geburtstag\nDTSTART;VALUE=DATE:19990214\nDTEND;VALUE=DATE:19990215\nRRULE:FREQ=YEARLY");
  assert.equal(at(list(y)[0]), "2027-02-14 00:00:00 1440");
  assert.match(skip(list(y)[0]), /EXDATE;VALUE=DATE:20270214/);
  assert.equal(list(skip(list(y)[0])).length, 0);
  const dur = file("SUMMARY:x\nDTSTART:20270105T090000Z\nDURATION:PT45M");
  assert.equal(at(list(dur)[0]), "2027-01-05 10:00:00 45");
  assert.equal(at(list(edit(list(dur)[0], move(list(dur)[0], 15), false))[0]), "2027-01-05 10:15:00 45");
  assert.equal(list(file("SUMMARY:x\nSTATUS:CANCELLED\nDTSTART:20270105T090000Z\nDTEND:20270105T100000Z")).length, 0);
  const g = file("SUMMARY:x\nDTSTART:20270105T090000Z\nDTEND:20270105T100000Z\nATTENDEE:mailto:a@example.org");
  assert.equal(list(g)[0].locked, "guests");
  assert.equal(list(dur, undefined, undefined, { ...cal, writable: false })[0].locked, "calendar");
  assert.throws(() => list("Quatsch"));
});

test("Zeitraum: hineinragende Termine zaehlen, angrenzende nicht", () => {
  const ics = file("SUMMARY:x\nDTSTART:20270131T210000Z\nDTEND:20270201T010000Z");
  assert.equal(list(ics, "2027-02-01", "2027-02-02").length, 1);
  assert.equal(list(ics, "2027-02-02", "2027-02-03").length, 0);
});

test("Satz lesen", () => {
  const T = D("2026-12-31T00:00"), r = (s) => { const x = readPhrase(s, T); return [x.title, x.day && x.day.toLocaleDateString("sv"), x.from, x.to]; };
  assert.deepEqual(r("Lernen morgen 15-16:30 Uhr"), ["Lernen", "2027-01-01", 900, 990]);
  assert.deepEqual(r("Zahnarzt am 5.1. um 9:30"), ["Zahnarzt", "2027-01-05", 570, 630]);
  assert.deepEqual(r("Übermorgen Training 18 Uhr"), ["Training", "2027-01-02", 1080, 1140]);
  assert.deepEqual(r("Party von 22 bis 2 Uhr"), ["Party", null, 1320, 1380]);
  assert.deepEqual(r("Morgenrunde"), ["Morgenrunde", null, null, null]);
  assert.deepEqual(r("Aufgabe 12 abgeben"), ["Aufgabe 12 abgeben", null, null, null]);
  assert.deepEqual(r("Treffen 31.2. 10 Uhr").slice(1), [null, 600, 660]);
});
