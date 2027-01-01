/**
 * Einstellungsfenster der Notch (eigenes Fenster, nicht in der Notch): schwarz, Leiste oben, Kacheln im Raster.
 * Jeder Bereich ist eine Funktion, die ihre Kacheln frisch baut; draw() gleicht sie mit dem Bestehenden ab
 * (morph.ts), Schalter und Regler laufen dabei weiter. Erklaerungen stehen nicht in den Kacheln, sondern beim
 * Zeigen oben in der Leiste (`hint`). Das Abloesen aus der Notch zeichnet die Notch selbst (detach.ts).
 */

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getVersion } from "@tauri-apps/api/app";
import { build, bpmOf, CLOCK_ID, needed, plan, planKey, PulseGate, sourceOf, TIMER_ID, type CAct, type Plan } from "./compact";
import { icon, iconNode, iconUrl, type IconName } from "./nojo/nojo-ui";
import { morph } from "./morph";
import { clone, DEFAULTS, LAYERS, normalize, PAD_ACTIONS, SOURCES, type CompactSettings, type PadAction, type PadButton, type Layer, type SourceId, type SportExpand } from "./settings-model";

const MAC = navigator.userAgent.includes("Mac");
const q = <T extends Element = HTMLElement>(s: string, root: ParentNode = document) => root.querySelector(s) as T;
const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const css = (v: string) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
/** Befehl ohne Ergebnis; Fehler unten zeigen */
const run = (cmd: string, args?: Record<string, unknown>) => { invoke(cmd, args).catch((e) => say(String(e), true)); };

// ---------- Bausteine ----------

type Kid = Node | string | null | false | undefined;
type Opt = { cls?: string; hint?: string; key?: string; click?: (e: MouseEvent) => void; on?: boolean; pressed?: boolean; label?: string; off?: boolean; tag?: "div" | "button" };

/** Element; Text wird immer als Text eingesetzt, nie als HTML (Geraete- und Songnamen kommen von aussen) */
function el(tag: string, cls = "", ...kids: Kid[]) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  e.append(...kids.filter((k): k is Node | string => !!k));
  return e;
}
const ico = (name: IconName, color?: string) => {
  const i = iconNode(name);
  if (color) i.setAttribute("style", `color:${color}`);
  return i;
};
const sw = () => el("i", "sw");

function set(e: HTMLElement, o: Opt) {
  if (o.hint) e.dataset.i = o.hint;
  if (o.key) e.dataset.key = o.key;
  if (o.label) e.setAttribute("aria-label", o.label);
  if (o.click) e.onclick = o.click;
  if (o.on != null) { e.setAttribute("role", "switch"); e.setAttribute("aria-checked", String(o.on)); }
  if (o.pressed != null) e.setAttribute("aria-pressed", String(o.pressed));
  if (o.off) (e as HTMLButtonElement).disabled = true;
  if (e.tagName === "BUTTON") e.setAttribute("type", "button");
  return e;
}
/** Kachel: w x h Felder */
function T(w: number, h: number, kids: Kid[], o: Opt = {}) {
  const e = set(el(o.tag ?? (o.click ? "button" : "div"), `t ${o.cls ?? ""}`.trim(), ...kids), o);
  e.setAttribute("style", `--w:${w};--h:${h}`);
  return e;
}
/** Gruppe von Kacheln mit eigenem Raster */
function G(w: number, h: number, kids: Kid[]) {
  const e = el("div", "g", ...kids);
  e.setAttribute("style", `grid-column:span ${w};grid-row:span ${h};--n:${w}`);
  return e;
}
const btn = (cls: string, kids: Kid[], click: (e: MouseEvent) => void, o: Opt = {}) => set(el("button", cls, ...kids), { ...o, click });
/** runder Symbolknopf in einer Kachel */
const mini = (name: IconName, label: string, click: () => void, hint = label) =>
  btn("mb", [ico(name)], (e) => { e.stopPropagation(); click(); }, { label, hint, key: label });

/** Schalter-Kachel: zwei Felder hoch mit Symbol, eins hoch nur Name und Schalter */
function TG(w: number, label: string, name: IconName, on: boolean, change: (on: boolean) => void, o: Opt & { h?: 1 | 2; small?: string } = {}) {
  const click = () => change(!on);
  if (o.h === 1) return T(w, 1, [el("b", "tx", label), sw()], { ...o, key: label, on, click });
  return T(w, 2, [el("span", "line", ico(name), sw()), el("span", "tx", el("b", "", label), !!o.small && el("small", "", o.small))], { ...o, cls: "col tg", key: label, on, click });
}
function seg<V extends string | number>(items: readonly (readonly [V, string])[], on: (v: V) => boolean, pick: (v: V) => void, label: string) {
  const s = el("div", "seg", ...items.map(([v, t]) => btn("", [t], () => pick(v), { pressed: on(v), key: String(v) })));
  s.setAttribute("role", "group");
  s.setAttribute("aria-label", label);
  return s;
}
const optT = (label: string, on: boolean, change: (v: boolean) => void, hint = "") =>
  btn("opt", [el("span", "tx", label), sw()], () => { change(!on); commit(); }, { on, hint, key: label });
function optR(label: string, [min, max, step]: [number, number, number], v: number, fmt: (v: number) => string, change: (v: number) => void, hint = "", dim = false) {
  const i = el("input") as HTMLInputElement;
  i.type = "range";
  i.min = String(min); i.max = String(max); i.step = String(step);
  i.setAttribute("value", String(v));
  i.setAttribute("aria-label", label);
  i.oninput = () => { change(Number(i.value)); commit(false); };
  return set(el("label", `opt${dim ? " dim" : ""}`, el("span", "", label), i, el("output", "", fmt(v))), { hint, key: label });
}
/** Eingabefeld: Enter oder Verlassen uebernimmt */
function field(key: string, place: string, o: { value?: string; type?: string; enter?: (v: string) => void; leave?: (v: string) => void; hint?: string } = {}) {
  const i = el("input", "in") as HTMLInputElement;
  i.type = o.type ?? "text";
  i.autocomplete = "off";
  i.spellcheck = false;
  i.placeholder = place;
  i.setAttribute("aria-label", place);
  if (o.value) i.value = o.value;
  i.dataset.key = `in:${key}`;
  if (o.hint) i.dataset.i = o.hint;
  i.onkeydown = (e) => {
    // currentTarget: der Handler wandert beim Abgleich auf das bestehende Feld
    if (e.key === "Enter") { const v = (e.currentTarget as HTMLInputElement).value.trim(); if (o.enter) o.enter(v); else (e.currentTarget as HTMLInputElement).blur(); }
  };
  if (o.leave) i.onchange = (e) => o.leave!((e.currentTarget as HTMLInputElement).value.trim());
  return i;
}
const valueOf = (key: string) => q<HTMLInputElement>(`[data-key="in:${key}"]`)?.value.trim() ?? "";
const focusField = (key: string) => queueMicrotask(() => q<HTMLInputElement>(`[data-key="in:${key}"]`)?.focus());

let toastTimer = 0;
/** kurze Meldung unten im Fenster (Fehler, Aufforderungen) */
function say(text: string, error = false, ms = 7000) {
  const t = q(".toast");
  clearTimeout(toastTimer);
  t.hidden = !text;
  t.textContent = text;
  t.classList.toggle("err", error);
  if (text && ms) toastTimer = window.setTimeout(() => { t.hidden = true; }, ms);
}

// ---------- Zustand ----------

let s: CompactSettings = normalize(DEFAULTS);
type Sec = "display" | "dock" | "iphone" | "apps" | "voice" | "system";
let sec: Sec = "display";
let version = "";
let saveTimer = 0;
function commit(now = true) {
  clearTimeout(saveTimer);
  const go = () => invoke("settings_set", { settings: s }).catch(() => {});
  if (now) void go(); else saveTimer = window.setTimeout(go, 150);
  draw();
}

// ---------- Ordnen durch Ziehen (Rangliste, Audio) ----------

let dragKey = "";
let dragged = false;
/** Die gezogene Kachel folgt der Maus, die anderen machen sofort Platz. `ids`: Reihenfolge, `put`: neue Reihenfolge merken */
function sortable(e: PointerEvent, group: string, key: string, ids: () => string[], put: (ids: string[]) => void, row = false) {
  if (e.button !== 0) return;
  dragged = false;
  const all = () => [...document.querySelectorAll<HTMLElement>(`[data-sort="${group}"]`)];
  const me = () => all().find((x) => x.dataset.key === key)!;
  const n0 = me(), x0 = e.clientX, y0 = e.clientY, l0 = n0.offsetLeft, t0 = n0.offsetTop;
  let dx = 0, dy = 0;
  const place = () => { const n = me(); n.style.transform = `translate(${l0 + dx - n.offsetLeft}px, ${t0 + dy - n.offsetTop}px)`; };
  const move = (ev: PointerEvent) => {
    dx = row ? 0 : ev.clientX - x0;
    dy = ev.clientY - y0;
    if (!dragKey && Math.hypot(ev.clientX - x0, dy) < 5) return;
    if (!dragKey) { dragKey = key; dragged = true; draw(); }
    const n = me(), cx = l0 + dx + n.offsetWidth / 2, cy = t0 + dy + n.offsetHeight / 2;
    const over = all().find((o) => o !== n && cx > o.offsetLeft && cx < o.offsetLeft + o.offsetWidth && cy > o.offsetTop && cy < o.offsetTop + o.offsetHeight);
    if (over) {
      const list = ids(), to = list.indexOf(over.dataset.key!);
      shift(group, () => { list.splice(to, 0, list.splice(list.indexOf(key), 1)[0]); put(list); draw(); }, key);
    }
    place();
  };
  const end = () => {
    removeEventListener("pointermove", move);
    removeEventListener("pointerup", end);
    removeEventListener("pointercancel", end);
    if (!dragKey) return;
    dragKey = "";
    const n = me(), from = n.style.transform;
    n.style.transform = "";
    commit();
    if (!calm()) n.animate([{ transform: from }, { transform: "none" }], { duration: 220, easing: css("--settle") });
    // der Klick nach dem Loslassen gehoert zum Ziehen
    setTimeout(() => { dragged = false; }, 0);
  };
  addEventListener("pointermove", move);
  addEventListener("pointerup", end);
  addEventListener("pointercancel", end);
}
/** Umordnen mit Gleiten: jede Kachel wandert von ihrem alten an den neuen Platz */
function shift(group: string, change: () => void, except = "") {
  const at = new Map([...document.querySelectorAll<HTMLElement>(`[data-sort="${group}"]`)].map((x) => [x.dataset.key, [x.offsetLeft, x.offsetTop]]));
  change();
  if (calm()) return;
  for (const x of document.querySelectorAll<HTMLElement>(`[data-sort="${group}"]`)) {
    const o = at.get(x.dataset.key);
    if (!o || x.dataset.key === except || (o[0] === x.offsetLeft && o[1] === x.offsetTop)) continue;
    x.animate([{ transform: `translate(${o[0] - x.offsetLeft}px, ${o[1] - x.offsetTop}px)` }, { transform: "none" }], { duration: 320, easing: css("--settle") });
  }
}
/** Pfeiltasten verschieben dieselben Kacheln */
function sortKeys(e: KeyboardEvent, group: string, key: string, ids: () => string[], put: (ids: string[]) => void) {
  const by = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 }[e.key];
  if (!by || e.target !== e.currentTarget) return;
  e.preventDefault();
  const list = ids(), from = list.indexOf(key), to = from + by;
  if (to < 0 || to >= list.length) return;
  shift(group, () => { list.splice(to, 0, list.splice(from, 1)[0]); put(list); commit(); });
  document.querySelectorAll<HTMLElement>(`[data-sort="${group}"]`).forEach((x) => { if (x.dataset.key === key) x.focus(); });
}

// ---------- Anzeige ----------

/** Symbol je Quelle — dieselben wie ueberall im Oekosystem (Herz = Puls, Tropfen = Blutzucker …) */
const GLYPH: Record<SourceId, IconName> = { glucose: "drop", music: "music", timer: "timer-fill", clock: "ball", pulse: "heart", folio: "document", other: "apps" };
const LAYER_NAME: Record<Layer, string> = { spikes: "Zacken", wave: "Welle", pulse: "Puls" };
const secs = (v: number) => (v === 0 ? "sofort" : `${String(v).replace(".", ",")} s`);
let sel: SourceId = "music";

type Media = { title: string; artist: string; playing: boolean } | null;
let liveActs: CAct[] = [];
let liveMedia: Media = null;
let liveCover: string | null = null;
let pausedAt = 0;
const gate = new PulseGate(), demoGate = new PulseGate();

const dataUrl = (svgText: string) => `data:image/svg+xml;utf8,${encodeURIComponent(svgText)}`;
const DEMO_COVER = dataUrl('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 60 60"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ff6b6b"/><stop offset="0.55" stop-color="#845ef7"/><stop offset="1" stop-color="#22223b"/></linearGradient></defs><rect width="60" height="60" fill="url(#g)"/><circle cx="40" cy="22" r="9" fill="#ffd166" opacity="0.9"/></svg>');
/** wie in der Notch: roter, atmender Punkt vor der laufenden Spielzeit */
const LIVE_DOT = dataUrl('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="5" fill="#ff453a"><animate attributeName="opacity" values="1;.35;1" dur="1.6s" repeatCount="indefinite"/></circle></svg>');

function clockActs(): CAct[] {
  if (!s.sport.on || !s.sport.center || !sportLive) return [];
  const live = sportLive.matches.filter((m) => m.state === "in"), m = live.find((x) => x.fav) ?? live[0];
  return m ? [{ id: CLOCK_ID, app: "Live-Sport", title: `${m.home.name} – ${m.away.name}`, value: m.clock, color: "#ffffff", icon: LIVE_DOT, priority: 0, updated: 0 }] : [];
}
/** Beispielwerte fuer die Vorschau, wenn gerade nichts laeuft */
function sample(): CAct[] {
  const now = Date.now(), a = (id: string, app: string, value: string, src: SourceId, color: string, more: Partial<CAct> = {}): CAct =>
    ({ id, app, title: app, value, color, icon: iconUrl(GLYPH[src], color), priority: 0, updated: now, ...more });
  return [
    a(TIMER_ID, "Timer", "4:32", "timer", "#ffb340"),
    a("demo:bg", "Haze", "112", "glucose", "#ff7971", { unit: "mg/dL", trend: "flat", delta: 2, chart: { low: 70, high: 180, points: [[now - 300_000, 110], [now - 1000, 112]] } }),
    a(CLOCK_ID, "Live-Sport", "68'", "clock", "#ffffff", { icon: LIVE_DOT }),
    a("demo:puls", "Helio", "96", "pulse", "#ff5a6e", { unit: "bpm", pulse: 96 }),
    a("demo:folio", "Folio", "12", "folio", "#f5f5f7", { unit: "/ 240" }),
    a("demo:export", "Export", "64", "other", "#64d2ff", { unit: "%" }),
  ];
}
const liveMusic = () => !!liveMedia && (liveMedia.playing || Date.now() - pausedAt < s.music.lingerSec * 1000);

const pvn = el("div", "pvn compact", el("div", "c-lead"), el("div", "c-trail"));
let pvKey = "", pvSig = "", pvDemo = false;
function pvIcon(a: CAct) {
  const box = el("div", "icon"), i = a.icon ?? "";
  if (i.startsWith("data:") || i.startsWith("http")) {
    if (!i.startsWith("data:image/svg")) box.classList.add("pic");
    const img = new Image();
    img.src = i;
    box.append(img);
  } else box.textContent = i || (a.app || a.title).slice(0, 1).toUpperCase();
  return box;
}
function preview() {
  const slot = q(".pv");
  if (!slot) return;
  if (pvn.parentElement !== slot) { slot.replaceChildren(pvn); pvSig = ""; }
  let music = liveMusic();
  let p: Plan = plan({ acts: [...liveActs, ...clockActs()], music, s, gate });
  pvDemo = !p.slots.length && !p.timer;
  if (pvDemo) { music = true; p = plan({ acts: sample(), music, s, gate: demoGate }); }
  const cover = pvDemo ? DEMO_COVER : liveCover, playing = pvDemo || !!liveMedia?.playing;
  slot.dataset.i = pvDemo ? "Beispielwerte, gerade läuft nichts" : "So sieht die kleine Notch gerade aus";
  const key = planKey(p), sig = JSON.stringify([key, p.slots.map((x) => [x.act?.value, x.act?.unit]), p.timer?.value, playing, cover?.length, s.glucose.delta, s.music.eqBesideCover]);
  if (sig === pvSig) return;
  pvSig = sig;
  const [lead, trail] = [q(".c-lead", pvn), q(".c-trail", pvn)];
  const eq = (on: boolean) => el("div", `eq${on ? "" : " paused"}`, ...[1, 2, 3, 4].map(() => el("i")));
  build(lead, trail, p, s, { coverSrc: cover, musicPlaying: playing, iconEl: pvIcon, eq }, pvKey !== "" && key !== pvKey);
  pvKey = key;
  const fit = () => pvn.style.setProperty("--w0", `${needed(lead, trail, false, 190)}px`);
  fit();
  for (const img of pvn.querySelectorAll("img")) if (!img.complete) img.addEventListener("load", fit, { once: true });
}

/** aktueller Wert rechts in der Zeile */
function nowOf(id: SourceId): string {
  if (id === "music") return liveMedia ? (liveMedia.playing ? "läuft" : "Pause") : "";
  const list = [...liveActs, ...clockActs()].filter((x) => sourceOf(x) === id), a = list[0];
  if (!a) return "";
  return id === "other" ? String(list.length) : id === "pulse" ? String(bpmOf(a)) : a.value ?? "";
}

function details(id: SourceId): Kid[] {
  const m = s.music, p = s.pulse, f = s.folio, g = s.glucose;
  switch (id) {
    case "glucose": return [
      optT("Außerhalb in den Vordergrund", g.outOfRangeTop, (v) => { g.outOfRangeTop = v; }, "Zu hoch oder zu tief: steht ganz oben"),
      optT("Änderung zeigen", g.delta, (v) => { g.delta = v; }),
    ];
    case "music": return [
      optT("Pegel neben dem Cover", m.eqBesideCover, (v) => { m.eqBesideCover = v; }, "Aus: Der Pegel weicht, wenn der Platz fehlt"),
      optR("Standardpegel", [50, 200, 10], Math.round(m.strength * 100), (v) => `${v} %`, (v) => { m.strength = v / 100; }, "Wie stark die Animation ausschlägt", m.react === "off"),
      set(el("div", "opt", "Animation", seg([["off", "Aus"], ["auto", "Auto"], ["manual", "Eigene"]] as const, (v) => m.react === v, (v) => { m.react = v; commit(); }, "Animation")), { hint: "Die Kante der Notch bewegt sich zur Musik" }),
      m.react === "manual" && set(el("div", "opt", seg(LAYERS.map((l) => [l, LAYER_NAME[l]] as const), (l) => m.layers[l], (l) => {
        const next = { ...m.layers, [l]: !m.layers[l] };
        if (LAYERS.some((x) => next[x])) { m.layers = next; commit(); }
      }, "Stile")), { hint: "Mehrere zugleich möglich, eine bleibt an", key: "stile" }),
      optR("Ausblenden nach", [0, 120, 5], m.lingerSec, secs, (v) => { m.lingerSec = v; }, "So lange bleibt pausierte Musik stehen"),
    ];
    case "timer": return [optT("Verbreitert die Notch", s.timer.expand, (v) => { s.timer.expand = v; }, "Der Timer nimmt dann niemandem den Platz weg")];
    case "clock": return [btn("opt go", [ico("arena"), el("span", "tx", "Teams und Ligen"), ico("next")], () => {
      app = "arena"; pick = "";
      go("apps");
      document.querySelectorAll(".hl").forEach((x) => x.classList.add("flash"));
    }, { hint: "Springt zu Apps › Arena" })];
    case "pulse": return [
      optT("Bei hohem Puls in den Vordergrund", p.boost, (v) => { p.boost = v; }),
      optR("Ab", [90, 200, 5], p.threshold, (v) => `${v} bpm`, (v) => { p.threshold = v; }, "", !p.boost),
    ];
    case "folio": return [
      optT("Seitenzahl beim Blättern", f.flash, (v) => { f.flash = v; }),
      optR("Sichtbar für", [1, 5, 0.5], f.flashSec, secs, (v) => { f.flashSec = v; }, "So lange steht die Seitenzahl nach dem Blättern", !f.flash),
    ];
    case "other": return [];
  }
}

function display(): Kid[] {
  const order = () => [...s.order] as string[], put = (l: string[]) => { s.order = l as SourceId[]; };
  const rows = s.order.map((id) => {
    const off = s.hidden.includes(id), name = SOURCES[id].name, color = id === "clock" ? "#fff" : SOURCES[id].color;
    const row = T(6, 1, [
      el("span", "grip", ico("grip")), ico(GLYPH[id], color), el("b", "", name), el("small", "r", nowOf(id)),
      btn("swb", [sw()], (e) => { e.stopPropagation(); s.hidden = off ? s.hidden.filter((x) => x !== id) : [...s.hidden, id]; commit(); }, { on: !off, label: `${name} zeigen`, hint: "In der kleinen Notch zeigen" }),
    ], { cls: `rank${sel === id ? " sel" : ""}${off ? " off" : ""}${dragKey === id ? " drag" : ""}`, key: id, tag: "div", click: () => { if (!dragged) { sel = id; draw(); } } });
    row.dataset.sort = "rank";
    row.tabIndex = 0;
    row.onpointerdown = (e) => { if (!(e.target as Element).closest(".swb")) sortable(e, "rank", id, order, put, true); };
    row.onkeydown = (e) => { if (e.key === "Enter" && e.target === e.currentTarget) { sel = id; draw(); } else sortKeys(e, "rank", id, order, put); };
    return row;
  });
  const extra = details(sel), pv = T(6, 2, [], { cls: "pv", key: "pv" });
  pv.dataset.keep = "";
  return [
    G(6, 8, [...rows, T(6, 1, [seg([[1, "1 gleichzeitig"], [2, "2 gleichzeitig"]] as const, (v) => s.slots === v, (v) => { s.slots = v; commit(); }, "Gleichzeitig zeigen")], { cls: "none" })]),
    G(6, 8, [pv, T(6, 6, [
      el("span", "opt", ico(GLYPH[sel], sel === "clock" ? "#fff" : SOURCES[sel].color), el("b", "", SOURCES[sel].name)),
      ...extra, !extra.length && el("small", "", "Alles, was Apps sonst melden"),
    ], { cls: "opts", key: `opts:${sel}` })]),
  ];
}

// ---------- Verhalten: Kante, Vollbild, Tasten (shortcuts.rs, gamepad.rs) ----------

let dock = "top";
const FS = [["hide", "Weg", "", "Vollbild: ganz weg"], ["peek", "Am Rand", "peek", "Vollbild: Maus an die Kante holt sie kurz heraus"], ["show", "Immer", "", "Vollbild: bleibt sichtbar, Klicks gehen ans Programm"]] as const;

const PAD: Record<PadButton, [string, string]> = {
  "dpad-up": ["▲", "Steuerkreuz oben"], "dpad-down": ["▼", "Steuerkreuz unten"], "dpad-left": ["◀", "Steuerkreuz links"], "dpad-right": ["▶", "Steuerkreuz rechts"],
  a: ["A", "A (Kreuz)"], b: ["B", "B (Kreis)"], x: ["X", "X (Quadrat)"], y: ["Y", "Y (Dreieck)"], lb: ["LB", "LB (L1)"], rb: ["RB", "RB (R1)"], lt: ["LT", "LT (L2)"], rt: ["RT", "RT (R2)"],
  l3: ["L3", "linker Stick gedrückt"], r3: ["R3", "rechter Stick gedrückt"], back: ["View", "View (Select)"], start: ["Menü", "Menü (Start)"],
};
const PAD_NAME: Record<PadAction, string> = { voice: "Assistent", compact: "Klein heraus", expanded: "Groß heraus" };
const comboSig = (l: PadButton[]) => [...l].sort().join("+");

let voiceLabel = "";
/** gerade aufgenommen wird: Tastatur oder eine Controller-Aktion */
let capture: { kind: "key" } | { kind: "pad"; action: PadAction; seen: PadButton[]; timer: number } | null = null;

function stopCapture() {
  if (capture?.kind === "pad") { clearTimeout(capture.timer); invoke("pad_capture", { on: false }).catch(() => {}); }
  if (capture?.kind === "key") invoke("shortcut_pause", { pause: false }).catch(() => {});
  capture = null;
  window.removeEventListener("keydown", onCaptureKey, true);
}
async function setKey(key: string) {
  try {
    voiceLabel = await invoke<string>("shortcut_set", { key });
    s.shortcuts.voiceKey = key;
    say("");
    commit();
  } catch (e) {
    invoke("shortcut_pause", { pause: false }).catch(() => {});
    say(String(e), true);
    draw();
  }
}
function onCaptureKey(e: KeyboardEvent) {
  if (capture?.kind !== "key") return;
  e.preventDefault();
  e.stopImmediatePropagation();
  if (e.key === "Escape" && !e.ctrlKey && !e.altKey && !e.metaKey) { stopCapture(); say(""); draw(); return; }
  if (["Control", "Alt", "Shift", "Meta", "AltGraph"].includes(e.key)) return;
  window.removeEventListener("keydown", onCaptureKey, true);
  capture = null;
  // Format des Global-Shortcut-Plugins: "ctrl+alt+KeyN"
  void setKey([e.ctrlKey && "ctrl", e.altKey && "alt", e.shiftKey && "shift", e.metaKey && "super", e.code].filter(Boolean).join("+"));
}
async function captureKey() {
  const again = capture?.kind === "key";
  stopCapture();
  if (again) { say(""); draw(); return; }
  await invoke("shortcut_pause", { pause: true }).catch(() => {});
  capture = { kind: "key" };
  window.addEventListener("keydown", onCaptureKey, true);
  say(`Neue Tasten drücken, mit Strg, Alt oder ${MAC ? "Cmd" : "Win"} (F13 bis F24 gehen allein). Esc bricht ab.`, false, 0);
  draw();
}
async function capturePad(action: PadAction) {
  const again = capture?.kind === "pad" && capture.action === action;
  stopCapture();
  if (again) { say(""); draw(); return; }
  await invoke("pad_capture", { on: true }).catch(() => {});
  // ohne Eingabe nach 12 s aufgeben
  const timer = window.setTimeout(() => { stopCapture(); say("Keine Taste erkannt. Ist der Controller verbunden?", true); draw(); }, 12_000);
  capture = { kind: "pad", action, seen: [], timer };
  say("Zwei bis vier Tasten am Controller gleichzeitig halten, dann loslassen.", false, 0);
  draw();
}
/** alle Tasten, die gleichzeitig gehalten wurden; beim Loslassen aller Tasten fertig */
function onPadButtons(list: PadButton[]) {
  if (capture?.kind !== "pad") return;
  const c = capture;
  if (list.length > c.seen.length) c.seen = list.slice(0, 4);
  draw();
  if (list.length || !c.seen.length) return;
  stopCapture();
  const other = PAD_ACTIONS.find((a) => a !== c.action && comboSig(s.shortcuts.pad[a]) === comboSig(c.seen));
  if (c.seen.length < 2) say("Bitte mindestens zwei Tasten halten, eine allein löst im Spiel zu leicht aus.", true);
  else if (other) say(`Diese Kombination nutzt schon „${PAD_NAME[other]}“.`, true);
  else { s.shortcuts.pad[c.action] = [...c.seen]; say(""); commit(); return; }
  draw();
}
const kbds = (list: string[]) => el("span", "keys", ...list.map((k) => el("kbd", "", k)));
function padRow(a: PadAction) {
  const c = capture?.kind === "pad" && capture.action === a ? capture : null, def = DEFAULTS.shortcuts.pad[a], own = s.shortcuts.pad[a];
  return T(6, 1, [
    el("b", "tx", PAD_NAME[a]),
    comboSig(own) !== comboSig(def) && !c && mini("restart", `${PAD_NAME[a]}: Standard`, () => {
      const clash = PAD_ACTIONS.find((b) => b !== a && comboSig(s.shortcuts.pad[b]) === comboSig(def));
      if (clash) s.shortcuts.pad[clash] = [...DEFAULTS.shortcuts.pad[clash]];
      s.shortcuts.pad[a] = [...def];
      commit();
    }, "Zurück auf Standard"),
    el("small", "", "Controller"), c && !c.seen.length ? el("small", "", "halten …") : kbds((c?.seen ?? own).map((b) => PAD[b][0])),
  ], { tag: "div", cls: `tap${c ? " rec" : ""}`, key: `pad:${a}`, click: () => void capturePad(a), hint: own.map((b) => PAD[b][1]).join(" + ") });
}
/** Kachel, die man anklickt und die selbst Knoepfe enthaelt: per Tastatur ebenfalls bedienbar */
function tappable(e: HTMLElement) {
  e.tabIndex = 0;
  e.setAttribute("role", "button");
  e.style.cursor = "pointer";
  e.onkeydown = (k) => { if ((k.key === "Enter" || k.key === " ") && k.target === k.currentTarget) { k.preventDefault(); (k.currentTarget as HTMLElement).click(); } };
  return e;
}
const keyTile = (w: number, h: number) => {
  const rec = capture?.kind === "key", chips = rec ? el("small", "", "drücken …") : voiceLabel ? kbds(voiceLabel.split("+")) : el("small", "", "keine");
  const auto = !!s.shortcuts.voiceKey && !rec && mini("restart", "Automatisch", () => void setKey(""), "Wieder das erste freie Kürzel nehmen");
  const o: Opt = { tag: "div", cls: `${h === 2 ? "col" : ""}${rec ? " rec" : ""}`, key: `key:${h}`, click: () => void captureKey(), hint: "Anklicken und neue Tasten drücken" };
  return tappable(h === 2 ? T(w, h, [el("span", "line", chips, auto && el("span", "r", auto)), el("b", "", "Taste")], o)
    : T(w, h, [el("b", "tx", "Assistent"), auto, voiceLabel.split("+").length < 4 && el("small", "", "Tastatur"), chips], o));
};

function behave(): Kid[] {
  const edge = (d: string, label: string) => btn(`edge ${d}`, [], () => { dock = d; run("dock_set", { dock: d }); draw(); }, { pressed: dock === d, label, hint: label });
  const tg: Kid[] = [
    !MAC && TG(3, "Tab in League", "fullscreen", s.fullscreen.tab, (v) => { s.fullscreen.tab = v; commit(); }, { hint: "Tab halten holt die Notch im Spiel heraus" }),
    !MAC && TG(3, "Aufräumen", "trash", s.cleanup.auto, (v) => { s.cleanup.auto = v; commit(); }, { hint: "Beendet deine Programme beim Start von League" }),
    TG(MAC ? 12 : 3, "Tore im Vollbild", "ball", s.sport.fullscreen, (v) => { s.sport.fullscreen = v; commit(); }, { hint: "Zeigt bei einem Tor kurz den Stand" }),
    !MAC && TG(3, "AirPods-Karte", "volume", s.airpods.card, (v) => { s.airpods.card = v; commit(); }, { hint: "Zeigt den Akku beim Öffnen des Case" }),
  ];
  return [
    T(6, 4, [edge("top", "Oben andocken"), edge("left", "Links andocken"), edge("right", "Rechts andocken")], { cls: "mon", hint: "Kante anklicken, an der die Notch sitzt" }),
    ...FS.map(([m, name, cls, hint]) => T(2, 4, [el("span", "ms", m !== "hide" && el("i")), el("b", "", name)], { cls: `fs ${cls}`, pressed: s.fullscreen.mode === m, hint, key: m, click: () => { s.fullscreen.mode = m; commit(); } })),
    ...tg, keyTile(6, 1), ...PAD_ACTIONS.map((a) => tappable(padRow(a))),
  ];
}

// ---------- iPhone (share.rs, iphone.rs, ancs.rs, cam.rs) ----------

type SharePhone = {
  name: string; present: boolean; battery: number | null; seen: string | null; ntfy: string | null; sendto: boolean;
  phones?: { name: string; dock: boolean; where: string; present: boolean; battery: number | null }[];
  cable?: number;
  screen?: { tool: string | null; open: boolean };
};
type ShareState = {
  on: boolean; running: boolean; error: string; ip: string; port: number; alias: string; folder: string;
  devices: { fp: string; alias: string; model: string; kind: string; recent: boolean }[]; phone: SharePhone | null;
  ancs?: { on: boolean; state: string; device: string; supported: boolean };
  cam?: { supported: boolean; on?: boolean; installed?: boolean; running?: boolean; url?: string; streaming?: boolean; fps?: number; error?: string };
};
type Code = { url: string; svg: string; minutes?: number };
let share: ShareState | null = null;
/** Code zum Koppeln (immer da), Code fuer Gaeste (erst auf Klick, laeuft ab), Code der Kameraseite */
let pairCode: Code | null = null, guest: (Code & { until: number }) | null = null, camCode: Code | null = null;
let camShown = false, pairFor = "";
/** welches Feld gerade bearbeitet wird; Liste der Geraete, die ohne Nachfrage senden duerfen */
let edit: "" | "name" | "folder" | "pmd3" = "", trust = false;

function loadPair() {
  const want = s.share.on && share?.running && share.ip ? `${share.ip}:${share.port}:${share.phone ? 1 : 0}` : "";
  if (want === pairFor) return;
  pairFor = want;
  pairCode = null;
  if (want) invoke<Code>("iphone_setup").then((r) => { if (pairFor === want) { pairCode = r; draw(); } }).catch(() => {});
}
function qr(c: Code, name: IconName, color: string, alt: string) {
  const img = new Image(), em = el("em", "", ico(name));
  img.src = dataUrl(c.svg);
  img.alt = alt;
  em.setAttribute("style", `background:${color}`);
  const e = el("div", "qr", img, em);
  e.dataset.key = c.url;
  return e;
}
function editable(w: number, id: "name" | "folder" | "pmd3", shown: Kid[], value: string, place: string, save: (v: string) => void, hint: string) {
  if (edit !== id) return T(w, 1, shown, { key: `show:${id}`, hint, click: () => { edit = id; draw(); focusField(id); } });
  const done = (v: string) => { edit = ""; save(v); commit(); };
  const i = field(id, place, { value, enter: done });
  i.onblur = (e) => { if (edit === id) done((e.currentTarget as HTMLInputElement).value.trim()); };
  return T(w, 1, [i], { key: `edit:${id}`, hint });
}

function iphone(): Kid[] {
  loadPair();
  const on = s.share.on, ph = share?.phone, d = on ? "" : "dim";
  const phones = ph ? (ph.phones?.length ? ph.phones : [{ name: ph.name, dock: false, where: ph.present ? "im WLAN" : `zuletzt ${ph.seen ?? "unbekannt"}`, present: ph.present, battery: ph.battery }]) : [];
  const err = on && share?.error && !share.running ? share.error : on && share?.running && !share.ip ? "Kein WLAN gefunden" : "";
  const state = !on ? "Austausch ist aus" : err || (!share?.running ? "startet …" : phones.length ? phones.map((p) => [p.where, p.battery != null && `${p.battery} %`].filter(Boolean).join(" · ")).join(", ") : "noch nicht gekoppelt");
  const near = (share?.devices ?? []).filter((x) => x.recent);
  const head = T(12, 1, [
    el("i", `dot${err ? " err" : on && phones.some((p) => p.present) ? "" : " off"}`), ico("phone"), el("b", "", phones.map((p) => p.name).join(", ") || "iPhone"), el("small", "", state), el("span", "r"),
    on && ph && armed("pill", "Entkoppeln", "Wirklich?", () => run("iphone_unpair"), "Der Kurzbefehl und die App müssen danach neu gekoppelt werden"),
    btn("swb", [sw()], () => { s.share.on = !on; guest = null; camShown = false; commit(); }, { on, label: "iPhone-Austausch", hint: "Fotos, Dateien und Zwischenablage über dein WLAN" }),
  ]);
  if (trust) return [head,
    T(10, 1, [el("small", "", "Senden ohne Nachfrage, Klick entfernt"), el("b", "r", String(s.share.trusted.length))]), fin(() => { trust = false; draw(); }),
    ...s.share.trusted.map((t) => T(4, 1, [el("b", "tx", t.alias), ico("close")], { key: t.fp, click: () => { s.share.trusted = s.share.trusted.filter((x) => x.fp !== t.fp); commit(); } })),
  ];
  if (guest && Date.now() > guest.until) guest = null;
  const cam = share?.cam, an = share?.ancs, camOn = !!(cam?.supported && cam.on && cam.url);
  if (!camOn) camShown = false;
  const box = (text: string) => el("div", "lock blue", text);
  const left = camShown && camCode
    ? T(5, 4, [qr(camCode, "phone", "#5e5ce6", "QR-Code für die Kameraseite"), el("span", "tx", el("b", "", "Webcam"), el("small", "", "„Nicht privat“ › Details › Trotzdem besuchen"))], { cls: "code", key: "pair", hint: "Öffnet die Kameraseite in Safari, dann „Kamera starten“" })
    : T(5, 4, [pairCode ? qr(pairCode, "phone", "#0a84ff", "QR-Code zum Koppeln") : box(on ? "…" : "aus"), el("span", "tx", el("b", "", "Koppeln"), el("small", "", "mein iPhone, dauerhaft"))], { cls: `code ${d}`, key: "pair", hint: "Die Notch-App findet den PC von selbst. Der Code hilft in Netzen, die das nicht zulassen, und beim Kurzbefehl" });
  const middle = camOn ? T(2, 4, [ico(camShown ? "phone" : "qr"), el("small", "", camShown ? "Koppeln" : "Webcam")], { cls: "fs", key: "camcode", hint: camShown ? "Zurück zum Koppeln" : "Code für die Kameraseite", click: async () => {
    if (!camShown) try { camCode = await invoke<Code>("cam_setup"); } catch (e) { say(String(e), true); return; }
    camShown = !camShown;
    draw();
  } }) : T(2, 4, [], { cls: "none", key: "luft" });
  const right = T(5, 4, [el("span", "tx", el("b", "", "Gast"), el("small", "", guest ? `noch ${Math.max(1, Math.ceil((guest.until - Date.now()) / 60_000))} Min` : "nur Dateien, 30 Min")),
    guest ? qr(guest, "folder", "#30a14e", "QR-Code für Gäste") : btn("lock", ["Code", el("br"), "zeigen"], () => {
      invoke<Code>("share_qr").then((r) => { guest = { ...r, until: Date.now() + (r.minutes ?? 30) * 60_000 }; draw(); }).catch((e) => say(String(e), true));
    })], { cls: `code rev ${d}`, key: "gast", hint: near.length ? `Für fremde Handys. LocalSend in der Nähe: ${near.map((x) => x.alias).join(", ")}` : "Für fremde Handys: Dateien senden und laden, sonst nichts" });

  const need = ph ? "" : "Erst ein iPhone koppeln", screen = ph?.screen;
  const camLine = !cam?.on ? "" : cam.error || (cam.streaming ? `sendet${cam.fps ? `, ${cam.fps} Bilder/s` : ""}` : cam.running ? "bereit" : "startet …");
  const tiles = [
    (w: number) => TG(w, "Mitteilungen", "share", !!ph?.ntfy, (v) => run("iphone_push", { on: v }), { off: !ph, small: ph?.ntfy ?? "", hint: need || (ph?.ntfy ? "Dieses Thema in der ntfy-App abonnieren" : "Meldet auf dem iPhone, wenn am PC etwas bereitliegt") }),
    an?.supported && ((w: number) => TG(w, "Anrufe, Texte", "phone", an.on, (v) => run("ancs_set", { on: v }), { small: !an.on ? "" : an.state === "verbunden" ? an.device : an.state === "suche" ? "sucht das iPhone …" : "", hint: "Einmal in Windows per Bluetooth koppeln, am iPhone Benachrichtigungen erlauben" })),
    cam?.supported && ((w: number) => TG(w, "Webcam", "fullscreen", !!cam.on, (v) => run("cam_set", { on: v }), { small: camLine, hint: cam.on ? "In Teams oder Zoom die Kamera „Notch iPhone“ wählen" : "iPhone als Kamera. Windows fragt einmal nach Adminrechten" })),
    (w: number) => tappable(T(w, 2, [el("span", "line", ico("max"), el("span", "r", mini("settings", "Pfad zu pymobiledevice3", () => { edit = "pmd3"; draw(); focusField("pmd3"); }))), el("b", "", "Bildschirm am PC")],
      { cls: `col${ph ? "" : " dim"}`, tag: "div", key: "screen", hint: need || (ph?.cable ? "Mit der Maus bedienen, iOS 27, Entwicklermodus" : "Dafür das iPhone per Kabel anschließen"), click: () => {
        if (!screen?.tool && !s.share.pmd3) { edit = "pmd3"; draw(); focusField("pmd3"); say("Dafür braucht es das Programm pymobiledevice3. Pfad zur pymobiledevice3.exe eintragen."); return; }
        if (!ph?.cable) { say("Kein iPhone am Kabel.", true); return; }
        run("iphone_screen_open");
      } })),
  ].filter((x) => !!x);
  const last = MAC
    ? [T(3, 1, [el("b", "tx", "Finder")], { hint: "Rechtsklick › Dienste › Fürs iPhone bereitlegen" })]
    : [TG(3, "Senden an", "share", !!ph?.sendto, (v) => run("iphone_sendto", { on: v }), { h: 1, off: !ph, hint: need || "Rechtsklick auf eine Datei › Senden an › iPhone" })];
  // „Vertraut“ nur, wenn es jemanden gibt; dann ruecken Name und Ordner zusammen
  const slim = s.share.trusted.length ? 2 : 3;
  const folder = s.share.folder || share?.folder || "Downloads\\Notch";
  const row = edit === "pmd3"
    ? [editable(12, "pmd3", [], s.share.pmd3, screen?.tool ?? "Pfad zu pymobiledevice3.exe, leer = selbst suchen", (v) => { s.share.pmd3 = v; }, "Programm für den iPhone-Bildschirm am PC")]
    : edit === "folder"
      ? [editable(12, "folder", [], s.share.folder, "Ordner, leer = Downloads\\Notch", (v) => { s.share.folder = v; }, "Hier landet, was vom iPhone kommt")]
      : [
        editable(slim, "name", [el("b", "tx", s.share.name || share?.alias || "Notch")], s.share.name, "Notch · PC-Name", (v) => { s.share.name = v; }, "Name, unter dem Handys den PC sehen"),
        tappable(T(slim, 1, [mini("folder", "Ordner öffnen", () => run("open", { target: folder })), el("b", "tx", folder.split(/[\\/]/).slice(-2).join("\\"))], { tag: "div", key: "folder", hint: "Ordner für Empfangenes", click: () => { edit = "folder"; draw(); focusField("folder"); } })),
        TG(3, "Sichtbar", "phone", s.share.visible, (v) => { s.share.visible = v; commit(); }, { h: 1, off: !on, hint: "Die Notch-App auf dem iPhone findet diesen PC im WLAN. Auch andere im selben Netz sehen dann seinen Namen." }),
        !!s.share.trusted.length && T(2, 1, [el("b", "tx", "Vertraut"), el("small", "r", String(s.share.trusted.length))], { hint: "Geräte, die ohne Nachfrage senden dürfen", click: () => { trust = true; draw(); } }),
        ...last,
      ];
  return [head, left, middle, right, ...tiles.map((t) => t(12 / tiles.length)), ...row];
}

const armedKeys = new Map<string, number>();
/** Knopf, der erst beim zweiten Klick innerhalb von 4 s handelt */
function armed(cls: string, text: string, sure: string, act: () => void, hint: string, key = text) {
  const hot = armedKeys.has(key);
  return btn(cls, [hot ? sure : text], (e) => {
    e.stopPropagation();
    clearTimeout(armedKeys.get(key));
    if (armedKeys.delete(key)) { act(); draw(); return; }
    armedKeys.set(key, window.setTimeout(() => { armedKeys.delete(key); draw(); }, 4000));
    draw();
  }, { hint, key });
}
const fin = (click: () => void) => T(2, 1, [ico("check"), el("b", "", "Fertig")], { cls: "fin", key: "fin", click });

// ---------- Apps: was sich an die Notch haengt ----------

type AppId = "haze" | "helio" | "folio" | "kursbuch" | "arena" | "vantage" | "cal" | "spotify";
/** Name, Repo mit den Downloads (leer = noch nicht oeffentlich), was die App in die Notch bringt */
const APPS: Record<AppId, [string, string, string[]]> = {
  haze: ["Haze", "Haze", ["Blutzucker", "24-h-Verlauf", "Puls über Garmin"]],
  helio: ["Helio", "helio", ["Live-Puls", "Health-Fragen"]],
  folio: ["Folio", "folio", ["Offene PDFs", "Seitenzahl", "Suche im Dokument"]],
  kursbuch: ["Kursbuch", "kursbuch", ["Pomodoro", "Kurse und Fristen"]],
  arena: ["Arena", "arena", ["Spielstand", "Tore", "Spielfeld"]],
  vantage: ["Vantage", "", ["Eigenes LoL-Spiel", "Profispiele"]],
  cal: ["Kalender", "-", []],
  spotify: ["Spotify", "-", []],
};
let app: AppId = "arena";
/** installierte Apps: id -> Programmdatei (apps.rs) */
let installed: Partial<Record<AppId, string>> = {};
let calUser: string | null = null, calMsg = "", calBusy = false, calOther = false;
type SpStatus = { verbunden: boolean; nutzer: string; client_id: string };
let sp: SpStatus = { verbunden: false, nutzer: "", client_id: "" }, spMsg = "", spBusy = false;

const CAL_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><rect x="4" y="5" width="16" height="15" rx="3.5"/><path d="M4 9.5h16M8.5 3v3.5M15.5 3v3.5"/></svg>';
function appIcon(id: AppId, cls = "ai") {
  if (id === "cal" || id === "spotify") {
    const e = el("span", cls);
    e.innerHTML = id === "cal" ? CAL_ICON : icon("music");
    e.setAttribute("style", `background:${id === "cal" ? "#ff453a" : "#1db954"}`);
    return e;
  }
  const i = new Image();
  i.src = `/apps/${id}.png`;
  i.alt = "";
  i.className = cls;
  return i;
}
const linked = (id: AppId) => (id === "cal" ? !!calUser : id === "spotify" ? sp.verbunden : !!installed[id]);
function appState(id: AppId) {
  if (id === "cal" || id === "spotify") return linked(id) ? "verbunden" : "verbinden";
  return installed[id] ? "installiert" : APPS[id][1] ? "laden" : "bald";
}
function appButton(id: AppId) {
  const [name, repo] = APPS[id];
  if (installed[id]) return btn("pill", ["Öffnen"], (e) => { e.stopPropagation(); run("open", { target: installed[id] }); }, { label: `${name} öffnen` });
  if (!repo) return el("span", "ch", "noch nicht öffentlich");
  return btn("pill w", ["Laden"], (e) => { e.stopPropagation(); run("open", { target: `https://github.com/NojoMcDybo/${repo}/releases/latest` }); }, { label: `${name} laden`, hint: "Öffnet den Download auf GitHub im Browser" });
}

async function calConnect() {
  const user = valueOf("cal-user"), password = valueOf("cal-pass");
  if (!user || !password) { focusField(user ? "cal-pass" : "cal-user"); return; }
  calBusy = true; calMsg = ""; draw();
  try {
    await invoke("cal_connect", { server: valueOf("cal-server"), user, password });
    calUser = await invoke<string | null>("cal_status");
  } catch (e) { calMsg = String(e); }
  calBusy = false; draw();
}
async function spConnect() {
  spBusy = true; spMsg = "Anmeldung im Browser …"; draw();
  try { sp = await invoke<SpStatus>("spotify_connect", { clientId: valueOf("sp-client") }); spMsg = ""; } catch (e) { spMsg = String(e); }
  spBusy = false; draw();
}
function appDetail(id: AppId): Kid[] {
  const head = (...b: Kid[]) => el("div", "big", el("div", "", appIcon(id), el("b", "", APPS[id][0])), ...b);
  if (id === "cal") return calUser
    ? [head(armed("pill", "Trennen", "Wirklich?", () => { invoke("cal_disconnect").then(() => { calUser = null; draw(); }).catch((e) => say(String(e), true)); }, "Die Termine selbst bleiben, wo sie sind")),
      el("div", "form", el("b", "", calUser), el("p", "", "Die Termine stehen in der Notch unter dem Kalender-Symbol. Änderungen landen auch auf dem iPhone."))]
    : [head(btn("pill w", [calBusy ? "Prüft …" : "Verbinden"], () => void calConnect(), { off: calBusy })),
      el("div", "form", field("cal-user", "Apple-ID, z. B. name@icloud.com", { type: "email", enter: () => void calConnect() }),
        field("cal-pass", "App-Passwort xxxx-xxxx-xxxx-xxxx", { type: "password", enter: () => void calConnect(), hint: "Nicht dein Apple-Passwort, sondern ein eigenes nur für die Notch" }),
        calOther && field("cal-server", "Server-Adresse, leer = iCloud", { enter: () => void calConnect() }),
        calMsg ? el("p", "err", calMsg) : el("div", "chips",
          btn("ch", ["App-Passwort anlegen"], () => run("open", { target: "https://account.apple.com/account/manage" }), { hint: "Apple-Seite › Anmeldung und Sicherheit › App-spezifische Passwörter" }),
          !calOther && btn("ch", ["Anderer Server"], () => { calOther = true; draw(); focusField("cal-server"); }, { hint: "Nextcloud und andere mit CalDAV" })))];
  if (id === "spotify") return [
    head(sp.verbunden ? btn("pill", ["Trennen"], () => { invoke<SpStatus>("spotify_disconnect").then((r) => { sp = r; draw(); }).catch((e) => say(String(e), true)); })
      : btn("pill w", [spBusy ? "Wartet …" : "Verbinden"], () => void spConnect(), { off: spBusy })),
    sp.verbunden ? el("div", "form", el("b", "", sp.nutzer), el("p", "", "Der Assistent spielt Playlists und Lieblingssongs direkt, auch ohne geöffnete App."))
      : el("div", "form", field("sp-client", "Client-ID deiner Spotify-App", { value: sp.client_id, enter: () => void spConnect() }),
        spMsg ? el("p", spBusy ? "" : "err", spMsg) : el("p", "", "Geht auch ohne: Dann bedient der Assistent die Spotify-App. Mit Client-ID und Premium geht es schneller."),
        el("div", "chips", btn("ch", ["Client-ID anlegen"], () => {
          run("open", { target: "https://developer.spotify.com/dashboard" });
          say("Create app, „Web API“ ankreuzen, Redirect URI: http://127.0.0.1:8738/callback. Danach die Client ID hier eintragen.", false, 60_000);
        }))),
  ];
  return [head(appButton(id)), el("div", "", el("div", "lab", "In der Notch"), el("div", "chips", ...APPS[id][2].map((c) => el("span", "ch", c))))];
}

function apps(): Kid[] {
  // Teams und Ligen brauchen Platz: solange man waehlt, weichen die App-Kacheln
  if (app === "arena" && pick) return arena();
  return [
    ...(Object.keys(APPS) as AppId[]).map((id) => T(3, 2, [appIcon(id), el("span", "tx", el("b", "", APPS[id][0]), el("small", "", appState(id))), linked(id) && el("i", "dot")],
      { cls: app === id ? "chosen" : "", key: id, pressed: app === id, click: () => { app = id; draw(); } })),
    ...(app === "arena" ? arena() : [T(12, 4, appDetail(app), { cls: "det", key: `det:${app}` })]),
  ];
}

// ---------- Arena: Live-Sport (sport.rs) ----------

type LeagueInfo = { id: string; name: string; group: string; auto?: boolean };
type TeamInfo = { key: string; name: string; logo: string };
type LiveTeam = { name: string; abbr?: string; logo?: string; color?: string; score: string };
type LiveMatch = { state: string; fav: boolean; league_name: string; home: LiveTeam; away: LiveTeam; clock: string };
type SportLive = { matches: LiveMatch[] };
let leagues: LeagueInfo[] = [];
let sportLive: SportLive | null = null;
let pick: "" | "team" | "liga" = "", grp = "", teamLeague = "", find = "";
const teamCache = new Map<string, TeamInfo[] | string>();
const EXPAND: [SportExpand, string][] = [["off", "Nie"], ["goals", "Tore"], ["important", "Wichtig"], ["all", "Alles"]];

function crest(t: { name: string; logo?: string; abbr?: string; color?: string }) {
  const c = el("span", "crest");
  c.dataset.key = `${t.name}|${t.logo ?? ""}`;
  const mono = () => {
    c.classList.add("mono");
    c.textContent = (t.abbr || t.name.replace(/^(1\.|FC|SV|VfB|VfL|TSG|SC|FSV|SpVgg)\s+/i, "")).slice(0, 3).toUpperCase();
    if (t.color) c.style.setProperty("--c", t.color);
  };
  if (!t.logo) { mono(); return c; }
  const i = new Image();
  i.decoding = "async";
  i.alt = "";
  i.src = t.logo;
  i.onerror = () => { i.remove(); mono(); };
  c.append(i);
  c.dataset.keep = "";
  return c;
}
function loadTeams(league: string) {
  if (teamCache.has(league)) return;
  teamCache.set(league, []);
  invoke<TeamInfo[]>("sport_teams", { league }).then((t) => teamCache.set(league, t.length ? t : "Keine Mannschaften"))
    .catch((e) => { teamCache.set(league, `Nicht erreichbar: ${e}`); setTimeout(() => teamCache.delete(league), 5000); }).finally(draw);
}

function arena(): Kid[] {
  const sport = s.sport, o = sport.on ? "" : "dim";
  const save = () => commit();
  const head = (w: number) => T(w, 1, [appIcon("arena", "ai mini"), el("b", "tx", "Arena"), appButton("arena"),
    btn("swb", [sw()], () => { sport.on = !sport.on; save(); }, { on: sport.on, label: "Live-Sport" })], { key: "ahead", hint: "Live-Sport in der Notch. Daten: ESPN und OpenLigaDB" });
  const done = fin(() => { pick = ""; draw(); });

  if (pick === "liga") {
    const groups = [...new Set(leagues.map((l) => l.group))];
    if (!groups.includes(grp)) grp = groups[0] ?? "";
    return [head(12), T(10, 1, [seg(groups.map((g) => [g, g] as const), (g) => g === grp, (g) => { grp = g; draw(); }, "Bereich")], { cls: "none", key: "ghead" }), done,
      ...leagues.filter((l) => l.group === grp).map((l) => {
        const on = sport.leagues.includes(l.id);
        return T(4, 1, [el("b", "", l.name)], { cls: on ? "pickd" : "", pressed: on, key: l.id, click: () => { sport.leagues = on ? sport.leagues.filter((x) => x !== l.id) : [...sport.leagues, l.id]; save(); } });
      })];
  }
  if (pick === "team") {
    if (!teamLeague) teamLeague = sport.leagues[0] ?? leagues[0]?.id ?? "bl1";
    loadTeams(teamLeague);
    const list = teamCache.get(teamLeague), sel = el("select", "in") as HTMLSelectElement;
    for (const l of leagues) {
      const op = el("option", "", l.name) as HTMLOptionElement;
      op.value = l.id;
      op.selected = l.id === teamLeague;
      sel.append(op);
    }
    sel.dataset.key = "tl";
    sel.setAttribute("aria-label", "Liga");
    sel.onchange = (e) => { teamLeague = (e.currentTarget as HTMLSelectElement).value; draw(); };
    const f = field("find", "Suchen", { value: find });
    f.oninput = (e) => { find = (e.currentTarget as HTMLInputElement).value; draw(); };
    // eigene Teams zuerst (auch aus anderen Ligen), dann der Rest der gewaehlten Liga
    const mine = sport.teams, rest = (Array.isArray(list) ? list : []).filter((t) => !mine.some((m) => m.key === t.key) && t.name.toLowerCase().includes(find.trim().toLowerCase()));
    const cell = (t: { key: string; name: string; logo?: string }, on: boolean) => T(1, 1, [crest(t)], { cls: "cre", pressed: on, label: t.name, hint: t.name, key: `t:${t.key}`, click: () => {
      sport.teams = on ? mine.filter((x) => x.key !== t.key) : [...mine, { key: t.key, name: t.name, ...(t.logo ? { logo: t.logo } : {}) }];
      save();
    } });
    return [head(12), T(10, 1, [sel, f, el("b", "r", `${mine.length} gewählt`)], { key: "thead" }), done, ...mine.map((t) => cell(t, true)), ...rest.map((t) => cell(t, false)),
      !rest.length && T(12, 1, [el("small", "", typeof list === "string" ? list : list?.length ? "Kein Treffer" : "Wird geladen …")], { cls: "none", key: "leer" })];
  }

  // laeuft gerade ein Spiel, zeigt das Bild dieses, sonst zwei eigene Teams oder ein Beispiel
  const m = sportLive?.matches.filter((x) => x.state === "in").sort((a, b) => Number(b.fav) - Number(a.fav))[0];
  const [a, b] = m ? [m.home, m.away] : [sport.teams[0] ?? { name: "MÜN", color: "#c8102e" }, sport.teams[1] ?? { name: "DOR", color: "#fde100" }];
  const names = sport.leagues.map((id) => leagues.find((l) => l.id === id)?.name).filter((x): x is string => !!x);
  const plus = (k: "team" | "liga", label: string) => btn("add", [ico("plus")], () => { pick = k; draw(); }, { label, hint: label });
  const half = (label: string, on: boolean, change: () => void, hint: string) => btn("", [el("b", "", label), sw()], () => { change(); save(); }, { on, key: label, hint });
  return [
    T(5, 4, [
      el("div", "scr", el("div", `sn${sport.pitch ? " auf" : ""}`, el("div", `snr${sport.center ? "" : " aus"}`, crest(a), el("b", "", m ? `${m.home.score || 0}:${m.away.score || 0}` : "2:1"), crest(b)), el("div", "pf", el("i")))),
      el("div", "pic", half("Spielstand", sport.center, () => { sport.center = !sport.center; }, "In der Mitte der kleinen Notch"), half("Spielfeld", sport.pitch, () => { sport.pitch = !sport.pitch; }, "Ballverlauf beim Aufklappen, 10–15 MB je Stunde")),
    ], { cls: `pict ${o}`, key: "bild", hint: m ? `${m.home.name} – ${m.away.name}, ${m.league_name}` : "So sieht ein Spiel in der Notch aus" }),
    G(7, 4, [
      head(7),
      T(7, 1, [...sport.teams.slice(0, 4).map(crest), sport.teams.length > 4 && el("small", "", `+${sport.teams.length - 4}`), plus("team", "Teams wählen"), el("b", "r", "Nur diese"),
        btn("swb", [sw()], () => { sport.scope = sport.scope === "fav" ? "all" : "fav"; save(); }, { on: sport.scope === "fav", label: "Nur meine Teams" })], { cls: `${o} hl`, key: "teams", hint: "An: nur Spiele deiner Teams" }),
      T(7, 1, [el("span", "one", ...names.slice(0, 2).map((n) => el("span", "ch", n))), names.length > 2 && el("small", "", `+${names.length - 2}`), plus("liga", "Ligen wählen")], { cls: `${o} hl`, key: "ligen", hint: "Aus diesen Ligen kommen die Spiele" }),
      T(7, 1, [el("small", "la", "Aufklappen"), seg(EXPAND, (v) => sport.expand === v, (v) => { sport.expand = v; save(); }, "Aufklappen bei")], { cls: o, key: "auf", hint: { off: "Nur der Spielstand in der Mitte", goals: "Tore und Rote Karten", important: "Dazu Anpfiff, Halbzeit, Abpfiff, Elfmeter, VAR", all: "Dazu Gelbe Karten, Wechsel, Pfosten" }[sport.expand] }),
    ]),
  ];
}

// ---------- Assistent ----------

type KeyStatus = { source: "env" | "app" | "none"; hint: string | null };
type KeyId = "voice_key" | "claude_key";
const KEYS: Record<KeyId, [string, string]> = { voice_key: ["OpenAI", "sk-…"], claude_key: ["Claude", "sk-ant-…"] };
const keyState: Partial<Record<KeyId, KeyStatus>> = {};
let keyEdit: KeyId | "" = "", keyBusy = false;
type LayaStatus = { want: boolean; state: string; done: number; total: number; message: string };
let laya: LayaStatus | null = null;

/** Schluessel werden nur hingeschickt (Rust prueft und verschluesselt), nie zurueckgelesen */
async function saveKey(id: KeyId) {
  const key = valueOf(id);
  if (!key) { focusField(id); return; }
  keyBusy = true; draw();
  try { keyState[id] = await invoke<KeyStatus>(`${id}_save`, { key }); keyEdit = ""; } catch (e) { say(String(e), true); }
  keyBusy = false; draw();
}
function keyBox(id: KeyId) {
  const [who, place] = KEYS[id], st = keyState[id], has = !!st && st.source !== "none";
  const idle = id === "claude_key" && s.voice.engine !== "claude";
  const text = st?.source === "env" ? `${st.hint} aus der Umgebung` : has ? st!.hint ?? "gespeichert" : idle ? "nicht nötig" : "fehlt";
  return T(6, 2, [
    el("span", "line", el("i", `dot${has ? "" : " off"}`), el("b", "tx", `${who}-Schlüssel`), st?.source === "app" && keyEdit !== id && armed("pill", "Löschen", "Wirklich?", () => { invoke<KeyStatus>(`${id}_remove`).then((r) => { keyState[id] = r; draw(); }).catch((e) => say(String(e), true)); }, "Schlüssel von diesem PC löschen", id)),
    keyEdit === id
      ? el("span", "line", field(id, place, { type: "password", enter: () => void saveKey(id) }), btn("pill w", [keyBusy ? "Prüft …" : "Sichern"], () => void saveKey(id), { off: keyBusy }))
      : el("span", "line", el("small", "tx", text), st?.source !== "env" && btn(`pill${has || idle ? "" : " w"}`, [has ? "Ersetzen" : "Eintragen"], () => { keyEdit = id; draw(); focusField(id); })),
  ], { cls: "col", key: id, hint: `Wird bei ${who === "Claude" ? "Anthropic" : who} geprüft und verschlüsselt, nur auf diesem PC` });
}
function assistant(): Kid[] {
  const v = s.voice, gpt = v.engine !== "claude", l = laya;
  const early = !l ? "" : l.state === "downloading" ? `lädt ${Math.round((100 * l.done) / Math.max(1, l.total))} %` : l.state === "error" ? l.message : l.want && l.state === "missing" ? "wartet auf den Download" : "";
  return [
    T(6, 2, [el("b", "", "OpenAI"), seg([["mini", "mini"], ["full", "2.1"]] as const, (m) => gpt && v.openaiModel === m, (m) => { v.engine = "openai"; v.openaiModel = m; commit(); }, "OpenAI-Modell")], { cls: `col${gpt ? " chosen" : ""}`, hint: "Schnell und günstig, spricht direkt" }),
    T(6, 2, [el("b", "", "Claude"), seg([["haiku", "Haiku"], ["sonnet", "Sonnet"], ["opus", "Opus"]] as const, (m) => !gpt && v.claudeModel === m, (m) => { v.engine = "claude"; v.claudeModel = m; commit(); }, "Claude-Modell")], { cls: `col${gpt ? "" : " chosen"}`, hint: "Denkt besser mit, antwortet 1–2 s später" }),
    TG(4, "Hey Jarvis", "mic", v.wake, (on) => { v.wake = on; commit(); }, { hint: "Hört nur hier auf dem PC auf das Wort" }),
    TG(4, "Sofort handeln", "play", !!l?.want, (on) => { invoke<LayaStatus>(on ? "laya_install" : "laya_uninstall").then((r) => { laya = r; draw(); }).catch((e) => say(String(e), true)); },
      { small: early, hint: l?.want ? "Öffnet Programme schon beim Sprechen, 1,7 Cent je Minute" : `Öffnet Programme schon beim Sprechen, lädt ${l ? Math.round(l.total / 1e6) : "…"} MB` }),
    keyTile(4, 2), keyBox("voice_key"), keyBox("claude_key"),
  ];
}

// ---------- System: Update, Start, Ton ----------

const UPDATE = "notch:update";
type FullAct = CAct & { subtitle?: string | null; progress?: number | null; actions?: { id: string; label: string }[] };
let searching = false, autostart = false;
type AudioInfo = { id: string; name: string; label: string };
let sonar: { available: boolean; outputs: AudioInfo[]; mics: AudioInfo[] } | null = null;
let rename = "";

/** Dieselbe Meldung wie in der Notch (update.rs), hier mit denselben Knoepfen */
function updateTile() {
  const a = liveActs.find((x) => x.id === UPDATE) as FullAct | undefined, busy = a?.progress != null;
  return T(12, 2, [
    el("span", "ic", ico("download")),
    el("span", "tx", el("b", "", a?.title ?? (searching ? "Sucht …" : `Notch ${version}`)), el("small", "", a?.subtitle ?? (a ? "" : "Sucht von selbst nach neuen Fassungen"))),
    ...(a?.actions ?? []).map((x, i) => btn(`pill${i ? "" : " w"}`, [x.label], () => run("activity_action", { id: UPDATE, action: x.id }), { key: x.id })),
    !a?.actions?.length && !busy && btn("pill", ["Suchen"], () => { searching = true; draw(); invoke("check_updates").finally(() => { searching = false; draw(); }); }, { off: searching, key: "suchen" }),
    busy && el("div", "bar", el("i")),
  ], { cls: "act", key: "update" });
}
async function loadAudio() {
  if (MAC) return;
  sonar = await invoke<typeof sonar>("sonar_state").catch(() => null);
  if (!sonar?.available) { draw(); return; }
  let changed = false;
  for (const [infos, out] of [[sonar.outputs, true], [sonar.mics, false]] as const) for (const d of infos) {
    const known = s.audio.devices.find((x) => x.id === d.id && x.out === out);
    if (!known) { s.audio.devices.push({ id: d.id, name: d.name, label: "", out, hidden: false }); changed = true; }
    else if (known.name !== d.name) { known.name = d.name; changed = true; }
  }
  if (changed) commit(); else draw();
}
function audioChips(out: boolean) {
  const list = s.audio.devices.filter((d) => d.out === out), group = out ? "aus" : "ein";
  const ids = () => list.map((d) => d.id);
  const put = (order: string[]) => { s.audio.devices = [...s.audio.devices.filter((d) => d.out !== out), ...order.map((id) => list.find((d) => d.id === id)!)]; };
  return el("div", "", el("div", "lab", out ? "Ausgabe" : "Eingabe"), el("div", "chips", ...list.map((d) => {
    const info = (out ? sonar?.outputs : sonar?.mics)?.find((x) => x.id === d.id), name = d.label || info?.label || d.name, k = `${out}:${d.id}`;
    if (rename === k) {
      const i = field("label", info?.label ?? d.name, { value: d.label });
      i.maxLength = 24;
      i.onblur = (e) => { if (rename !== k) return; rename = ""; d.label = (e.currentTarget as HTMLInputElement).value.trim(); commit(); };
      i.setAttribute("style", "flex:none;width:150px;height:26px");
      return i;
    }
    const c = btn(`ch sort${info ? "" : " away"}${dragKey === d.id ? " drag" : ""}`, [name], (e) => {
      if (dragged) return;
      if (e.detail === 2) { d.hidden = !d.hidden; rename = k; commit(); focusField("label"); return; }
      d.hidden = !d.hidden;
      commit();
    }, { pressed: !d.hidden, key: d.id, hint: `${d.name}${info ? "" : " (nicht verbunden)"}. Ziehen ordnet, Doppelklick benennt` });
    c.dataset.sort = group;
    c.onpointerdown = (e) => sortable(e, group, d.id, ids, put);
    c.onkeydown = (e) => { if (e.key === "F2") { rename = k; draw(); focusField("label"); } else sortKeys(e, group, d.id, ids, put); };
    return c;
  })));
}
function system(): Kid[] {
  const audio = !MAC && s.audio.devices.length > 0, w = audio ? 4 : 6;
  return [
    updateTile(),
    audio && T(8, 4, [audioChips(true), audioChips(false)], { cls: "col audio", key: "audio", hint: sonar?.available ? "Hell = steht in der Notch" : "Sonar läuft gerade nicht" }),
    TG(w, MAC ? "Mit dem Mac starten" : "Mit Windows starten", "play", autostart, (on) => { invoke("autostart_set", { on }).then(() => { autostart = on; draw(); }).catch((e) => say(String(e), true)); }, { hint: "Notch startet nach dem Anmelden" }),
    T(w, 2, [el("span", "line", ico("refresh")), el("span", "line", el("b", "tx", "Zurücksetzen"), armed("pill", "Alles", "Wirklich?", () => {
      s = clone(normalize(DEFAULTS));
      q(".page").replaceChildren();
      commit();
    }, "Alle Einstellungen auf Anfang, Schlüssel und Kopplung bleiben"))], { cls: "col", key: "reset" }),
  ];
}

// ---------- Fenster ----------

const S: Record<Sec, [string, IconName, string, () => Kid[]]> = {
  display: ["Anzeige", "widget", "Ziehen: oben hat Vorrang", display],
  dock: ["Verhalten", "move", "Kante, Vollbild und Tasten", behave],
  iphone: ["iPhone", "phone", "Koppeln und Austausch im WLAN", iphone],
  apps: ["Apps", "apps", "Was sich an die Notch hängt", apps],
  voice: ["Assistent", "mic", "Sprechen statt klicken", assistant],
  system: ["System", "settings", "Version, Start und Ton", system],
};
const ORDER = Object.keys(S) as Sec[];
const page = q(".page"), win = q("#win");
let hinted: HTMLElement | null = null;
/** Abstand oben und Luft unten, wie lib.rs das Fenster setzt */
const maxH = () => screen.availHeight - 66 - 16;
let height = 0;

function draw() {
  morph(page, S[sec][3]().filter((k): k is Node => k instanceof Node));
  if (sec === "display") preview();
  showHint();
  fit();
}
/** Fenster so hoch wie sein Inhalt: wachsen sofort (die Form gleitet hinein), schrumpfen erst nach dem Gleiten */
let fitTimer = 0;
function fit() {
  const rows = getComputedStyle(page).gridTemplateRows.split(" ").filter((x) => parseFloat(x)).length;
  const h = Math.min(maxH(), 24 + 52 + rows * 52 - 8);
  if (h === height || !rows) return;
  const was = height;
  height = h;
  win.style.height = `${h}px`;
  clearTimeout(fitTimer);
  if (!was) return;
  if (h > was) run("settings_size", { h }); else fitTimer = window.setTimeout(() => run("settings_size", { h }), 480);
}
function showHint() {
  if (hinted && !hinted.isConnected) hinted = null;
  const t = hinted?.dataset.i || S[sec][2], h = q(".hint");
  if (h.textContent !== t) h.textContent = t;
}
const indX = (k: Sec) => ORDER.indexOf(k) * 52;
function head() {
  document.querySelectorAll<HTMLElement>("[data-s]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.s === sec)));
  q(".head h1").textContent = S[sec][0];
  q(".ind").style.left = `${indX(sec)}px`;
}

/** Bereich wechseln: die Markierung fliesst wie ein Tropfen hinueber, der Inhalt kommt aus derselben Richtung */
function go(k: Sec) {
  const from = indX(sec), to = indX(k), d = Math.sign(to - from);
  if (capture) { stopCapture(); say(""); }
  edit = ""; keyEdit = ""; rename = ""; trust = false; hinted = null;
  if (k !== "apps") pick = "";
  const ghost = d && !calm() && page.childElementCount ? (page.cloneNode(true) as HTMLElement) : null, top = page.offsetTop, h = page.offsetHeight;
  sec = k;
  try { localStorage.setItem("settings-tab", k); } catch { /* egal */ }
  page.replaceChildren();
  page.scrollTop = 0;
  head();
  draw();
  if (k === "system") void loadAudio();
  if (!ghost) return;
  const m = Number(css("--m")), spring = css("--spring");
  q(".ind").animate([
    { left: `${from}px`, width: "44px", height: "44px", top: "0px", easing: "cubic-bezier(.4,0,.6,1)" },
    { left: `${Math.min(from, to) + (d > 0 ? 14 : 0)}px`, width: `${Math.abs(to - from) + 30}px`, height: "36px", top: "4px", offset: 0.36, easing: "cubic-bezier(.2,.9,.3,1.15)" },
    { left: `${to}px`, width: "44px", height: "44px", top: "0px" },
  ], { duration: 460 * m });
  for (const e of [q(".head h1"), q(".hint")]) e.animate([{ opacity: 0, transform: `translateX(${d * 14}px)` }, { opacity: 1, transform: "none" }], { duration: 300 * m, easing: "ease-out" });
  ghost.classList.add("gone");
  ghost.inert = true;
  ghost.setAttribute("aria-hidden", "true");
  ghost.setAttribute("style", `left:12px;top:${top}px;width:616px;height:${h}px;max-height:none`);
  q("#in").append(ghost);
  ghost.animate([{ opacity: 1, transform: "none" }, { opacity: 0, transform: `translateX(${-d * 44}px)` }], { duration: 150 * m, easing: "ease-in", fill: "forwards" }).onfinish = () => ghost.remove();
  for (const e of page.children as unknown as HTMLElement[]) {
    const x = (e.offsetLeft - page.offsetLeft) / 616;
    e.animate([{ opacity: 0, transform: `translateX(${d * 56}px) scale(.96)` }, { opacity: 1, offset: 0.45 }, { opacity: 1, transform: "none" }], { duration: 480 * m, delay: (70 + (d > 0 ? x : 1 - x) * 90) * m, easing: spring, fill: "backwards" });
  }
}

/** Ziele von aussen (Notch, Tray, Kalender): Bereich und gleich die passende Stelle */
function jump(t: string) {
  if (t === "cal") app = "cal";
  if (t === "sport") app = "arena";
  const k: Sec = t === "cal" || t === "sport" ? "apps" : t === "share" ? "iphone" : t === "key" ? "voice" : ORDER.includes(t as Sec) ? (t as Sec) : sec;
  if (k !== sec) go(k); else draw();
  if (t === "key") { keyEdit = keyState.voice_key?.source === "none" || !keyState.voice_key ? "voice_key" : "claude_key"; draw(); focusField(keyEdit); }
}

let closing = false;
/** Steht das Fenster noch an seinem Platz, zieht die Notch es zu sich zurueck; sonst blendet es aus */
async function close() {
  if (closing) return;
  closing = true;
  stopCapture();
  if (await invoke<boolean>("settings_close").catch(() => false)) return;
  win.classList.add("bye");
  setTimeout(() => invoke("settings_drop").catch(() => {}), 150);
}

async function main() {
  s = normalize(await invoke<unknown>("settings_get").catch(() => null));
  try { const t = localStorage.getItem("settings-tab") as Sec; if (ORDER.includes(t)) sec = t; } catch { /* egal */ }

  q(".tabs").append(...ORDER.map((k) => {
    const b = btn("tab", [ico(S[k][1])], () => { if (k !== sec) go(k); }, { label: S[k][0] });
    b.dataset.s = k;
    b.setAttribute("role", "tab");
    return b;
  }));
  q(".close").append(ico("close"));
  q(".close").onclick = () => void close();
  q(".toast").onclick = () => say("");
  const hint = (e: Event) => { hinted = (e.target as Element).closest?.<HTMLElement>("[data-i]") ?? null; showHint(); };
  page.addEventListener("mouseover", hint);
  page.addEventListener("focusin", hint);
  page.addEventListener("mouseleave", () => { hinted = null; showHint(); });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    // erst das Feld oder die Auswahl verlassen, dann das Fenster
    if (edit || keyEdit || rename || pick || trust) { edit = ""; keyEdit = ""; rename = ""; pick = ""; trust = false; draw(); } else void close();
  });

  // Erst zuhoeren, dann den Stand holen
  await listen<unknown>("settings", (e) => {
    const n = normalize(e.payload);
    if (dragKey || JSON.stringify(n) === JSON.stringify(s)) return;
    s = n;
    draw();
  });
  await listen<Media>("media", (e) => { if (liveMedia?.playing && e.payload && !e.payload.playing) pausedAt = Date.now(); liveMedia = e.payload; draw(); });
  await listen<{ src: string }>("media-cover", (e) => { liveCover = e.payload.src; preview(); });
  await listen<CAct[]>("activities", (e) => { liveActs = e.payload; draw(); });
  await listen<SportLive>("sport", (e) => { sportLive = e.payload; draw(); });
  await listen<ShareState>("share-state", (e) => { share = e.payload; if (sec === "iphone") draw(); });
  await listen<string>("dock", (e) => { dock = e.payload; draw(); });
  await listen<string>("voice-key", (e) => { voiceLabel = e.payload; draw(); });
  await listen<PadButton[]>("pad-buttons", (e) => onPadButtons(e.payload));
  await listen<LayaStatus>("laya", (e) => { laya = e.payload; draw(); });
  await listen("settings-in", () => win.classList.add("ready"));
  await listen("settings-close", () => void close());
  window.addEventListener("beforeunload", () => stopCapture());

  const snap = await invoke<{ media: Media; cover: string | null; activities: CAct[]; dock: string; voice_key: string; sport?: SportLive } | null>("snapshot").catch(() => null);
  if (snap) { liveMedia = snap.media; liveCover = snap.cover; liveActs = snap.activities; dock = snap.dock ?? "top"; voiceLabel = snap.voice_key ?? ""; sportLive = snap.sport ?? null; }
  const get = <V>(cmd: string, f: (v: V) => void) => invoke<V | null>(cmd).then((v) => { if (v != null) { f(v); draw(); } }).catch(() => {});
  void getVersion().then((v) => { version = v; draw(); }).catch(() => {});
  void get<ShareState>("share_status", (v) => { share = v; });
  void get<LeagueInfo[]>("sport_leagues", (v) => { leagues = v.filter((x) => !x.auto); });
  void get<Partial<Record<AppId, string>>>("apps_installed", (v) => { installed = v; });
  void get<boolean>("autostart_get", (v) => { autostart = v; });
  void get<LayaStatus>("laya_status", (v) => { laya = v; });
  void get<SpStatus>("spotify_status", (v) => { sp = v; });
  void get<string>("cal_status", (v) => { calUser = v; });
  // beide Schluessel, bevor „Schluessel eintragen“ entscheidet, welcher fehlt
  await Promise.all((Object.keys(KEYS) as KeyId[]).map((k) => get<KeyStatus>(`${k}_status`, (v) => { keyState[k] = v; })));

  head();
  draw();
  if (location.hash.length > 1) jump(location.hash.slice(1));
  if (sec === "system") void loadAudio();
  (window as unknown as { notchTab: (t: string) => void }).notchTab = jump;
  // Musik-Nachlauf, Ablauf des Gaestecodes
  setInterval(() => { if (!dragKey && (sec === "display" || sec === "iphone")) draw(); }, 1000);
  await invoke("settings_ready", { h: height }).catch(() => {});
}

void main();
