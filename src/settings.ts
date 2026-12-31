/**
 * Einstellungsfenster der Notch (eigenes Fenster, nicht in der Notch).
 * Rangliste der kleinen Notch: ziehen am Griff oder Griff + Pfeiltasten, Schalter = ausblenden,
 * Pfeil = Extras der Quelle. Oben eine Vorschau, die dieselbe Logik benutzt wie die Notch
 * (compact.ts) — live mit echten Daten oder zum Ausprobieren mit Beispielwerten.
 */

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getVersion } from "@tauri-apps/api/app";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { build, bpmOf, CLOCK_ID, needed, plan, planKey, PulseGate, sourceOf, TIMER_ID, type CAct, type Plan } from "./compact";
import { glassLight, icon, iconNode, iconUrl, lightScroller, liquid, segments, windowControls, type IconName } from "./nojo/nojo-ui";
import { clone, DEFAULTS, FULLSCREEN_MODES, LAYERS, MUSIC_REACT, normalize, PAD_ACTIONS, SOURCES, SPORT_EXPAND, type CompactSettings, type PadAction, type PadButton, type FullscreenMode, type Layer, type MusicReact, type SourceId, type SportExpand } from "./settings-model";

const q = <T extends Element = HTMLElement>(s: string, root: ParentNode = document) => root.querySelector(s) as T;
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
/** Symbol aus der Bibliothek als Element */
const svg = (name: IconName) => iconNode(name);

/** Symbol je Quelle — dieselben wie ueberall im Oekosystem (Herz = Puls, Tropfen = Blutzucker …) */
const GLYPH: Record<SourceId, IconName> = { glucose: "drop", music: "music", timer: "timer-fill", clock: "ball", pulse: "heart", folio: "document", other: "apps" };
const GRIP: IconName = "grip";

// ---------- Zustand ----------

let s: CompactSettings = normalize(DEFAULTS);
let mode: "live" | "demo" = "live";
const open = new Set<SourceId>();

type Media = { title: string; artist: string; playing: boolean } | null;
let liveActs: CAct[] = [];
let liveMedia: Media = null;
let liveCover: string | null = null;
let pausedAt = 0;
const liveGate = new PulseGate();

// Beispielwerte zum Ausprobieren
const demoOn = new Set<SourceId>(["glucose", "music", "timer", "clock", "pulse", "folio"]);
let demoBpm = 96;
let demoBg = 112;
let demoPage = 12;
let demoTimerLeft = 272;
let demoFlashUntil = 0;
const demoGate = new PulseGate();

const dataUrl = (svgText: string) => `data:image/svg+xml;utf8,${encodeURIComponent(svgText)}`;
const DEMO_COVER = dataUrl(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 60 60"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ff6b6b"/><stop offset="0.55" stop-color="#845ef7"/><stop offset="1" stop-color="#22223b"/></linearGradient></defs><rect width="60" height="60" fill="url(#g)"/><circle cx="40" cy="22" r="9" fill="#ffd166" opacity="0.9"/></svg>`);
const ico = (name: IconName, c: string) => iconUrl(name, c);
/** wie in der Notch: roter, atmender Punkt vor der laufenden Spielzeit */
const LIVE_DOT = dataUrl('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="5" fill="#ff453a"><animate attributeName="opacity" values="1;.35;1" dur="1.6s" repeatCount="indefinite"/></circle></svg>');

/** Live: Spielzeit des Spiels, das die Notch in der Mitte zeigt (Lieblingsteam live vor anderen) — fuer Vorschau und Status */
function liveClockActs(): CAct[] {
  if (!s.sport.on || !s.sport.center || !sportLive) return [];
  const live = sportLive.matches.filter((m) => m.state === "in");
  const m = live.find((x) => x.fav) ?? live[0];
  if (!m) return [];
  return [{ id: CLOCK_ID, app: "Live-Sport", title: `${m.home.name} – ${m.away.name}`, value: clockOf(m), color: "#ffffff", icon: LIVE_DOT, priority: 0, updated: 0 }];
}

function demoActs(): CAct[] {
  const now = Date.now();
  const list: CAct[] = [];
  if (demoOn.has("timer")) {
    const m = Math.floor(demoTimerLeft / 60), sec = String(demoTimerLeft % 60).padStart(2, "0");
    list.push({ id: TIMER_ID, app: "Timer", title: "Timer", value: `${m}:${sec}`, color: "#ffb340", icon: ico(GLYPH.timer, "#ffb340"), priority: 5, updated: now });
  }
  if (demoOn.has("glucose")) {
    list.push({
      id: "demo:bg", app: "Haze", title: "Blutzucker", value: String(demoBg), unit: "mg/dL", trend: demoBg > 180 ? "up45" : demoBg < 70 ? "down45" : "flat", delta: 2,
      icon: ico(GLYPH.glucose, "#ff7971"), priority: 1, updated: now, chart: { low: 70, high: 180, points: [[now - 300_000, demoBg - 2], [now - 1000, demoBg]] },
    });
  }
  if (demoOn.has("clock")) list.push({ id: CLOCK_ID, app: "Live-Sport", title: "Spielzeit", value: "68'", color: "#ffffff", icon: LIVE_DOT, priority: 0, updated: now });
  if (demoOn.has("pulse")) list.push({ id: "demo:puls", app: "Helio", title: "Puls", value: String(demoBpm), unit: "bpm", pulse: demoBpm, color: "#ff5a6e", icon: ico(GLYPH.pulse, "#ff5a6e"), priority: 0, updated: now });
  if (demoOn.has("folio")) list.push({ id: "demo:folio", app: "Folio", title: "Skript.pdf", value: String(demoPage), unit: "/ 240", color: "#ffffff", icon: ico(GLYPH.folio, "#f5f5f7"), priority: 0, updated: now });
  if (demoOn.has("other")) list.push({ id: "demo:export", app: "Export", title: "Video umwandeln", value: "64", unit: "%", color: "#64d2ff", icon: ico(GLYPH.other, "#64d2ff"), priority: 0, updated: now });
  return list.sort((a, b) => b.priority - a.priority);
}

const liveMusic = () => !!liveMedia && (liveMedia.playing || Date.now() - pausedAt < s.music.lingerSec * 1000);

/** Was die Vorschau (und die Markierungen "in der Notch") gerade zeigen */
function current(): { acts: CAct[]; music: boolean; cover: string | null; playing: boolean; plan: Plan } {
  if (mode === "demo") {
    const acts = demoActs();
    const music = demoOn.has("music");
    return { acts, music, cover: DEMO_COVER, playing: true, plan: plan({ acts, music, s, gate: demoGate, folioFlash: Date.now() < demoFlashUntil ? "demo:folio" : null }) };
  }
  const music = liveMusic();
  const acts = [...liveActs, ...liveClockActs()];
  return { acts, music, cover: liveCover, playing: !!liveMedia?.playing, plan: plan({ acts, music, s, gate: liveGate }) };
}

// ---------- Speichern ----------

let saveTimer = 0;
function commit(now = true) {
  clearTimeout(saveTimer);
  const go = () => invoke("settings_set", { settings: s }).catch(() => {});
  if (now) go(); else saveTimer = window.setTimeout(go, 150);
  refresh();
}

const announce = (t: string) => { q(".sr").textContent = t; };

// ---------- Vorschau ----------

const stage = q(".stage");
const pvNotch = q(".pv-notch");
const pvLead = q(".c-lead", pvNotch);
const pvTrail = q(".c-trail", pvNotch);
let pvSig = "";
let pvKey = "";

function pvIcon(a: CAct) {
  const box = el("div", "icon");
  const i = a.icon ?? "";
  if (i.startsWith("data:") || i.startsWith("http")) {
    if (!i.startsWith("data:image/svg")) box.classList.add("pic");
    const img = new Image();
    img.src = i;
    box.append(img);
  } else box.textContent = i || (a.app || a.title).slice(0, 1).toUpperCase();
  return box;
}
function pvEq(playing: boolean) {
  const e = el("div", "eq" + (playing ? "" : " paused"));
  for (let i = 0; i < 4; i++) e.append(el("i"));
  return e;
}

function renderPreview(c: ReturnType<typeof current>) {
  const p = c.plan;
  stage.classList.toggle("empty", !p.slots.length && !p.timer);
  const sig = JSON.stringify([planKey(p), p.slots.map((x) => [x.flash, x.act?.value, x.act?.unit]), p.timer?.value, c.playing, c.cover?.length, s.glucose.delta, s.music.eqBesideCover]);
  if (sig === pvSig) return;
  pvSig = sig;
  const key = planKey(p);
  build(pvLead, pvTrail, p, s, { coverSrc: c.cover, musicPlaying: c.playing, iconEl: pvIcon, eq: pvEq }, pvKey !== "" && key !== pvKey);
  pvKey = key;
  const fit = () => pvNotch.style.setProperty("--w", `${needed(pvLead, pvTrail, false, 320)}px`);
  fit();
  for (const img of pvNotch.querySelectorAll("img")) if (!img.complete) img.addEventListener("load", fit, { once: true });
}


// ---------- Zeilen: Status und Markierungen ----------

function statusText(id: SourceId, c: ReturnType<typeof current>): string {
  const a = c.acts.find((x) => sourceOf(x) === id);
  switch (id) {
    case "glucose": return a ? `${a.value ?? "–"} ${a.unit ?? ""} · ${a.app}`.replace(/\s+·/, " ·") : "Haze schickt gerade nichts";
    case "music":
      if (mode === "demo") return c.music ? "Spielt · Beispiel-Song" : "Gerade keine Musik";
      if (!liveMedia) return "Gerade keine Musik";
      return `${liveMedia.playing ? "Spielt" : "Pausiert"} · ${liveMedia.title || "unbekannter Titel"}`;
    case "timer": return a ? `${a.title.includes("abgelaufen") ? "Abgelaufen" : "Läuft"} · ${a.value ?? ""}` : "Kein Timer";
    case "clock": return a ? `${a.value} · ${mode === "demo" ? "Beispielspiel" : a.title}` : s.sport.on && s.sport.center ? "Gerade kein Spiel in der Mitte" : "Spielstand in der Mitte ist aus (Reiter Sport)";
    case "pulse": return a ? `${bpmOf(a)} bpm · ${a.app === "Haze" ? "Garmin über Haze" : a.app}` : "Kein Pulsmesser verbunden";
    case "folio": return a ? `${a.title} · Seite ${a.value ?? "?"} ${a.unit ?? ""}`.trim() : "Kein Dokument offen";
    case "other": {
      const o = c.acts.filter((x) => sourceOf(x) === "other");
      return o.length ? o.map((x) => x.title).join(", ") : "Gerade nichts";
    }
  }
}

/** Markierungen als Status-Pillen wie in Haze; "up" in der Warnfarbe */
function tag(cls: string, text: string, title = "") {
  const t = el("span", `status-pill ${cls === "up" ? "up" : ""}`, text);
  if (title) t.title = title;
  return t;
}

function updateRows(c: ReturnType<typeof current>) {
  const p = c.plan;
  for (const row of list.querySelectorAll<HTMLElement>(".row")) {
    const id = row.dataset.id as SourceId;
    q(".st", row).textContent = statusText(id, c);
    const tags = q(".tags", row);
    const parts: HTMLElement[] = [];
    const slot = p.slots.find((x) => x.src === id);
    if (id === "pulse" && p.boosted.pulse) parts.push(tag("up", "↑ hoher Puls", "Rückt wegen hoher Herzfrequenz nach oben"));
    if (id === "glucose" && p.boosted.glucose) parts.push(tag("up", "↑ außerhalb", "Außerhalb des Zielbereichs: steht ganz oben"));
    if (id === "timer" && p.timer) parts.push(tag("ext", "verbreitert", "Der Timer hängt sich an und verdrängt nichts"));
    if (slot || (id === "timer" && p.timer)) parts.push(tag("now", slot?.flash ? "kurz drin" : "in der Notch"));
    const sig = parts.map((t) => t.textContent).join("|");
    if (tags.dataset.sig !== sig) { tags.dataset.sig = sig; tags.replaceChildren(...parts); }
  }
}

function refresh() {
  const c = current();
  renderPreview(c);
  updateRows(c);
}

// ---------- Bausteine fuer die Extras ----------

/** Abhaengige Optionen (z. B. Schwelle nur, wenn der Schalter an ist) und Texte, die mitlaufen */
let deps: (() => void)[] = [];
const syncDeps = () => deps.forEach((f) => f());

/** Schalter wie in Haze (Pille, an = hell mit dunklem Knopf) — ohne Zeile, z. B. in der Ranglisten-Zeile */
function switchEl(checked: boolean, label: string, onChange: (on: boolean) => void) {
  const l = el("label", "vis");
  const inp = el("input");
  inp.type = "checkbox";
  inp.checked = checked;
  inp.setAttribute("role", "switch");
  inp.setAttribute("aria-label", label);
  l.append(inp, el("span", "toggle"));
  inp.addEventListener("change", () => onChange(inp.checked));
  return l;
}

/** Haze-Toggle-Zeile: Text links, Schalter rechts */
function optToggle(label: string, get: () => boolean, set: (v: boolean) => void) {
  const row = el("label", "toggle-row");
  const text = el("span", "", label);
  const inp = el("input");
  inp.type = "checkbox";
  inp.checked = get();
  inp.setAttribute("role", "switch");
  inp.addEventListener("change", () => { set(inp.checked); syncDeps(); commit(); });
  row.append(text, inp, el("span", "toggle"));
  return row;
}

/** Haze-Feld mit Regler: „Name · Wert“, daneben „Standard“ */
function optRange(
  label: string, min: number, max: number, step: number, def: number, fmt: (v: number) => string,
  get: () => number, set: (v: number) => void, enabled?: () => boolean, sub?: () => string,
) {
  const o = el("div", "field");
  const head = el("span", "", `${label} · ${fmt(get())}`);
  const rr = el("div", "range-row");
  const r = el("input");
  r.type = "range";
  r.min = String(min); r.max = String(max); r.step = String(step); r.value = String(get());
  r.setAttribute("aria-label", label);
  const std = el("button", "link-button", "Standard");
  std.disabled = get() === def;
  rr.append(r, std);
  o.append(head, rr);
  let small: HTMLElement | null = null;
  if (sub) { small = el("small", "", sub()); o.append(small); }
  const apply = (v: number, now: boolean) => {
    set(v);
    head.textContent = `${label} · ${fmt(v)}`;
    std.disabled = v === def;
    syncDeps();
    commit(now);
  };
  r.addEventListener("input", () => apply(Number(r.value), false));
  r.addEventListener("change", () => commit());
  std.addEventListener("click", () => { r.value = String(def); apply(def, true); });
  deps.push(() => {
    if (enabled) o.classList.toggle("dim", !enabled());
    if (small && sub) small.textContent = sub();
  });
  return o;
}

const secs = (v: number) => (v === 0 ? "sofort weg" : `${String(v).replace(".", ",")} s`);

const REACT_TEXT: Record<MusicReact, string> = { off: "Aus", auto: "Auto", manual: "Eigene" };
const LAYER_NAME: Record<Layer, string> = { spikes: "Zacken", wave: "Welle", pulse: "Puls" };

/** Musik-Reaktion: Aus / Auto / Eigene, bei Eigene die Stile frei kombinierbar; darunter live, was erkannt wird */
function reactField() {
  const field = el("div", "field");
  field.setAttribute("role", "group");
  field.setAttribute("aria-label", "Notch reagiert auf Musik");
  field.append("Notch reagiert auf Musik");
  const seg = el("div", "segmented compact");
  for (const m of MUSIC_REACT) {
    const b = el("button", "", REACT_TEXT[m]);
    b.dataset.react = m;
    b.addEventListener("click", () => { s.music.react = m; syncDeps(); commit(); syncReact(); });
    seg.append(b);
  }
  // Eigene: mehrere gleichzeitig (sie ueberlagern sich), mindestens einer bleibt an
  const mix = el("div", "segmented compact react-layers");
  for (const l of LAYERS) {
    const b = el("button", "", LAYER_NAME[l]);
    b.dataset.layer = l;
    b.addEventListener("click", () => {
      const next = { ...s.music.layers, [l]: !s.music.layers[l] };
      if (!next.spikes && !next.wave && !next.pulse) return;
      s.music.layers = next;
      commit();
      syncReact();
    });
    mix.append(b);
  }
  const live = el("small", "react-live", reactHint());
  live.setAttribute("aria-live", "polite");
  field.append(seg, mix, live);
  queueMicrotask(syncReact);
  return field;
}

function syncReact() {
  setSeg("button[data-react]", (b) => b.dataset.react === s.music.react);
  setSeg("button[data-layer]", (b) => s.music.layers[b.dataset.layer as Layer]);
  document.querySelectorAll<HTMLElement>(".react-layers").forEach((e) => { e.hidden = s.music.react !== "manual"; });
  showReactHint();
}

let reactLast: { s: string; bpm: number; beat: number; w?: number[]; at: number } | null = null;
const showReactHint = () => document.querySelectorAll(".react-live").forEach((e) => { e.textContent = reactHint(); });
function reactHint() {
  if (s.music.react === "off") return "Die schwarze Notch bewegt sich an allen drei Seiten zur Musik: Zacken für harte, schnelle Musik, Welle für ruhige, Puls für alles dazwischen. „Auto“ mischt die drei selbst, bei „Eigene“ wählst du sie.";
  if (!reactLast || Date.now() - reactLast.at > 1500) return "Wartet auf Musik …";
  const tempo = reactLast.bpm ? ` · ${reactLast.bpm} BPM · Takt ${reactLast.beat} %` : " · Tempo wird ermittelt …";
  const w = reactLast.w ?? [0, 0, 100];
  const mix = LAYERS.map((l, i) => `${LAYER_NAME[l]} ${w[i]} %`).join(" · ");
  return s.music.react === "auto" ? `Erkannt: ${mix}${tempo}` : `Musik: ${LAYER_NAME[reactLast.s as Layer] ?? reactLast.s}-artig${tempo}`;
}

function extras(id: SourceId): HTMLElement[] {
  switch (id) {
    case "glucose": return [
      optToggle("Außerhalb des Zielbereichs ganz nach oben", () => s.glucose.outOfRangeTop, (v) => { s.glucose.outOfRangeTop = v; }),
      optToggle("Änderung anzeigen", () => s.glucose.delta, (v) => { s.glucose.delta = v; }),
    ];
    case "music": return [
      optToggle("Pegel neben das Cover statt ausblenden", () => s.music.eqBesideCover, (v) => { s.music.eqBesideCover = v; }),
      optRange("Nach Pause noch zeigen", 0, 120, 5, DEFAULTS.music.lingerSec, secs, () => s.music.lingerSec, (v) => { s.music.lingerSec = v; }),
      reactField(),
      optRange("Stärke", 0.5, 2, 0.1, DEFAULTS.music.strength, (v) => `${Math.round(v * 100)} %`, () => s.music.strength, (v) => { s.music.strength = v; }, () => s.music.react !== "off"),
    ];
    case "timer": return [
      optToggle("Notch verbreitern statt Platz nehmen", () => s.timer.expand, (v) => { s.timer.expand = v; }),
    ];
    case "clock": {
      const hint = el("p", "s-hint", "Minute bzw. Viertel des Spiels in der Mitte als eigenes Element am Rand – die Mitte zeigt dann nur Wappen und Stand. Bekommt sie keinen Platz (oder ist sie ausgeblendet), steht sie wie bisher klein in der Mitte.");
      return [hint];
    }
    case "pulse": return [
      optToggle("Bei hohem Puls nach oben", () => s.pulse.boost, (v) => { s.pulse.boost = v; }),
      optRange("Ab", 90, 200, 5, DEFAULTS.pulse.threshold, (v) => `${v} bpm`, () => s.pulse.threshold, (v) => { s.pulse.threshold = v; }, () => s.pulse.boost),
    ];
    case "folio": return [
      optToggle("Seitenzahl beim Blättern einblenden", () => s.folio.flash, (v) => { s.folio.flash = v; }),
      optRange("Wie lange", 1, 5, 0.5, DEFAULTS.folio.flashSec, secs, () => s.folio.flashSec, (v) => { s.folio.flashSec = v; }, () => s.folio.flash),
    ];
    case "other": return [];
  }
}

// ---------- Rangliste ----------

const list = q<HTMLOListElement>(".rank");
const nameOf = (id: SourceId) => SOURCES[id].name;

function rowEl(id: SourceId, i: number) {
  const n = s.order.length;
  // jede Quelle ist eine aufklappbare Gruppe wie in den Haze-Einstellungen
  const row = el("li", "row settings-group");
  row.dataset.id = id;
  row.classList.toggle("open", open.has(id));
  row.classList.toggle("off", s.hidden.includes(id));

  const main = el("div", "row-main");
  const grip = el("button", "grip");
  grip.append(svg(GRIP));
  grip.title = "Ziehen oder anklicken und ↑ ↓ drücken";
  grip.setAttribute("aria-label", `${nameOf(id)} verschieben, Platz ${i + 1} von ${n}`);
  const icoBox = el("span", "ico");
  icoBox.append(svg(GLYPH[id]), el("span", "num", String(i + 1)));
  // farbiges Quadrat wie in den Apple-Einstellungen (Folio ist weiss -> eigenes Lila)
  icoBox.style.background = id === "folio" ? "#5e5ce6" : SOURCES[id].color;
  const txt = el("div", "txt");
  txt.append(el("b", "", nameOf(id)), el("small", "st", ""));
  const tags = el("div", "tags");
  const vis = switchEl(!s.hidden.includes(id), `${nameOf(id)} in der kleinen Notch zeigen`, (on) => {
    s.hidden = on ? s.hidden.filter((x) => x !== id) : [...s.hidden, id];
    row.classList.toggle("off", !on);
    announce(on ? `${nameOf(id)} wird wieder gezeigt` : `${nameOf(id)} ist ausgeblendet`);
    commit();
  });
  vis.title = "In der kleinen Notch zeigen";
  const more = el("button", "more");
  more.append(el("span", "chev"));
  more.setAttribute("aria-label", `Einstellungen für ${nameOf(id)}`);
  more.setAttribute("aria-expanded", String(open.has(id)));
  main.append(grip, icoBox, txt, tags, vis, more);

  const ex = el("div", "extras");
  const exIn = el("div", "extras-in");
  const pad = el("div", "extras-pad");
  const items = extras(id);
  pad.append(...items);
  // ohne Extras (Andere Apps) gibt es nichts aufzuklappen
  more.style.visibility = items.length ? "" : "hidden";
  exIn.append(pad);
  ex.append(exIn);
  // eingeklappt nicht per Tab erreichbar
  exIn.inert = !open.has(id);
  row.append(main, ex);

  const toggle = () => {
    if (!items.length) return;
    const on = !open.has(id);
    if (on) open.add(id); else open.delete(id);
    row.classList.toggle("open", on);
    more.setAttribute("aria-expanded", String(on));
    exIn.inert = !on;
  };
  more.addEventListener("click", toggle);
  // grosse Klickflaeche: Symbol und Text klappen ebenfalls auf
  main.addEventListener("click", (e) => {
    if ((e.target as Element).closest(".grip, .vis, .more")) return;
    toggle();
  });

  grip.addEventListener("pointerdown", (e) => startDrag(row, grip, e));
  grip.addEventListener("keydown", (e) => {
    const from = s.order.indexOf(id);
    const to = { ArrowUp: from - 1, ArrowDown: from + 1, Home: 0, End: n - 1 }[e.key];
    if (to == null) return;
    e.preventDefault();
    if (to < 0 || to >= n || to === from) return;
    moveItem(from, to, true);
  });
  return row;
}

function renderList(focusId?: SourceId, flip = false) {
  const before = new Map<string, number>();
  if (flip) for (const r of list.querySelectorAll<HTMLElement>(".row")) before.set(r.dataset.id!, r.getBoundingClientRect().top);
  deps = [];
  list.replaceChildren(...s.order.map((id, i) => rowEl(id, i)));
  syncDeps();
  if (focusId) q<HTMLButtonElement>(`.row[data-id="${focusId}"] .grip`, list)?.focus();
  if (flip) {
    // FLIP: Zeilen gleiten an ihren neuen Platz statt zu springen
    const rows = [...list.querySelectorAll<HTMLElement>(".row")];
    for (const r of rows) {
      const b = before.get(r.dataset.id!);
      const d = b == null ? 0 : b - r.getBoundingClientRect().top;
      if (d) { r.style.transition = "none"; r.style.transform = `translateY(${d}px)`; }
    }
    void list.offsetWidth;
    for (const r of rows) { r.style.transition = ""; r.style.transform = ""; }
  }
  refresh();
}

function moveItem(from: number, to: number, flip = false) {
  const [id] = s.order.splice(from, 1);
  s.order.splice(to, 0, id);
  commit();
  renderList(id, flip);
  announce(`${nameOf(id)} jetzt auf Platz ${to + 1}`);
}

/** Ziehen am Griff: Zeile folgt der Maus, die anderen machen Platz; Loslassen setzt sie dort ab. */
function startDrag(row: HTMLElement, grip: HTMLElement, e: PointerEvent) {
  if (e.button !== 0) return;
  e.preventDefault();
  const rows = [...list.querySelectorAll<HTMLElement>(".row")];
  const i0 = rows.indexOf(row);
  const rects = rows.map((r) => r.getBoundingClientRect());
  const gap = parseFloat(getComputedStyle(list).rowGap) || 6;
  const h = rects[i0].height + gap;
  const minDy = rects[0].top - rects[i0].top;
  const maxDy = rects[rects.length - 1].bottom - rects[i0].bottom;
  const y0 = e.clientY;
  let target = i0;
  let moved = false;
  grip.setPointerCapture(e.pointerId);

  const move = (ev: PointerEvent) => {
    const dy = Math.max(minDy, Math.min(maxDy, ev.clientY - y0));
    if (!moved && Math.abs(ev.clientY - y0) < 4) return;
    if (!moved) { moved = true; list.classList.add("sorting"); row.classList.add("dragging"); }
    row.style.transform = `translateY(${dy}px)`;
    const center = rects[i0].top + rects[i0].height / 2 + dy;
    target = rects.filter((r, j) => j !== i0 && r.top + r.height / 2 < center).length;
    rows.forEach((r, j) => {
      if (j === i0) return;
      const sh = j > i0 && j <= target ? -h : j < i0 && j >= target ? h : 0;
      r.style.transform = sh ? `translateY(${sh}px)` : "";
    });
  };
  const end = () => {
    grip.removeEventListener("pointermove", move);
    grip.removeEventListener("pointerup", end);
    grip.removeEventListener("pointercancel", end);
    if (!moved) { grip.focus(); return; } // nur angeklickt: jetzt geht es mit ↑ ↓ weiter
    const dy = target > i0 ? rects[target].bottom - rects[i0].bottom : target < i0 ? rects[target].top - rects[i0].top : 0;
    row.style.transition = "transform 0.18s var(--settle)";
    row.style.transform = `translateY(${dy}px)`;
    window.setTimeout(() => {
      list.classList.remove("sorting");
      if (target !== i0) moveItem(i0, target);
      else { row.classList.remove("dragging"); row.style.transition = ""; row.style.transform = ""; }
    }, 180);
  };
  grip.addEventListener("pointermove", move);
  grip.addEventListener("pointerup", end);
  grip.addEventListener("pointercancel", end);
}

// ---------- Segment-Schalter, Ausprobieren ----------

/** Segmente wie in Haze: aktiver Knopf hell (Klasse active + aria-pressed) */
function setSeg(sel: string, on: (b: HTMLButtonElement) => boolean) {
  document.querySelectorAll<HTMLButtonElement>(sel).forEach((b) => {
    const a = on(b);
    b.classList.toggle("active", a);
    b.setAttribute("aria-pressed", String(a));
  });
}

let dock = "top";

function syncSegs() {
  setSeg("[data-engine]", (b) => b.dataset.engine === s.voice.engine);
  setSeg("[data-omodel]", (b) => b.dataset.omodel === s.voice.openaiModel);
  setSeg("[data-cmodel]", (b) => b.dataset.cmodel === s.voice.claudeModel);
  setSeg("[data-wake]", (b) => (b.dataset.wake === "on") === s.voice.wake);
  q(".claude-only").hidden = s.voice.engine !== "claude";
  q(".openai-model").hidden = s.voice.engine === "claude";
  setSeg("[data-slots]", (b) => Number(b.dataset.slots) === s.slots);
  setSeg("[data-mode]", (b) => b.dataset.mode === mode);
  setSeg("button[data-dock]", (b) => b.dataset.dock === dock);
  q(".demo").hidden = mode !== "demo";
}

// ---------- Seitenleiste wie in den iPad-Einstellungen ----------

const ICON_CAL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><rect x="4" y="5" width="16" height="15" rx="3.5"/><path d="M4 9.5h16M8.5 3v3.5M15.5 3v3.5"/></svg>';

/** Bereiche: Symbol im farbigen Quadrat, Kopfkarte rechts, Suchwoerter fuer das Suchfeld. Leere Zeile = neue Gruppe. */
const SECTIONS: { tab: string; label: string; icon: IconName; svg?: string; color: string; desc: string; words: string; group: number }[] = [
  { tab: "display", label: "Anzeige", icon: "widget", color: "#5e5ce6", group: 0,
    desc: "Was die kleine Notch zeigt: Rangliste der Quellen, wie viele gleichzeitig, Vorschau zum Ausprobieren.",
    words: "kleine notch rangliste quellen musik puls blutzucker timer folio spielzeit vorschau reagiert" },
  { tab: "dock", label: "Andocken", icon: "move", color: "#ff9f0a", group: 0,
    desc: "An welcher Bildschirmkante die Notch sitzt und wie sie sich bei Vollbild-Programmen verhält.",
    words: "kante oben links rechts vollbild ausblenden am rand nur anzeigen" },
  { tab: "sport", label: "Sport", icon: "ball", color: "#30d158", group: 1,
    desc: "Live-Spielstände in der Notch: Wettbewerbe, Lieblingsteams und wann eine Kapsel unter der Notch erscheint.",
    words: "fussball fußball live spielstand teams wappen liga bundesliga tor meldungen arena nba nfl" },
  { tab: "share", label: "iPhone", icon: "phone", color: "#0a84ff", group: 1,
    desc: "NotchDrop: Fotos, Dateien und Zwischenablage zwischen iPhone und PC austauschen, über dein WLAN.",
    words: "iphone notchdrop kurzbefehl localsend qr airdrop teilen ntfy mitteilung explorer senden an empfangen ordner zwischenablage" },
  { tab: "cal", label: "Kalender", icon: "widget", svg: ICON_CAL, color: "#ff453a", group: 1,
    desc: "Termine aus deinem Apple-Kalender in der Notch: ansehen, anlegen, verschieben. Änderungen landen auch auf dem iPhone.",
    words: "kalender termine icloud apple caldav nextcloud abgleich synchronisieren verbinden passwort" },
  { tab: "app", label: "App", icon: "settings", color: "#ff375f", group: 2,
    desc: "Version, Tastenkürzel, Controller, Sprachassistent und verbundene Dienste.",
    words: "version update tastenkürzel tastatur controller sprachassistent jarvis openai claude schlüssel spotify mikrofon" },
];

/** farbiges Quadrat mit weissem Symbol (wie die Einstellungen-App) */
function tile(color: string, svgHtml: string, cls = "tile") {
  const t = el("span", cls);
  t.style.background = color;
  t.innerHTML = svgHtml;
  return t;
}

/** Bildschirm (Desktop-PC): Symbol des Kurzbefehls, wie auf dem iPhone (Glyphe "pc" auf Grau) */
const ICON_PC = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="12.5" rx="2"/><path d="M9 20.5h6M12 16.5v4"/></svg>';

function buildSide() {
  const nav = q(".side-nav");
  let group = -1;
  let box: HTMLElement | null = null;
  for (const sec of SECTIONS) {
    if (sec.group !== group) {
      group = sec.group;
      box = el("div", "side-group");
      nav.append(box);
    }
    const b = el("button", "side-row");
    b.type = "button";
    b.setAttribute("role", "tab");
    b.dataset.tab = sec.tab;
    b.append(tile(sec.color, sec.svg ?? icon(sec.icon)), el("span", "", sec.label));
    box!.append(b);
  }
  q(".side-search-ico").innerHTML = icon("search");
  // Suche: Bereiche nach Namen und Stichwoertern filtern, Enter oeffnet den ersten Treffer
  const input = q<HTMLInputElement>(".side-q");
  const filter = () => {
    const words = input.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    let shown = 0;
    nav.querySelectorAll<HTMLElement>(".side-row").forEach((r) => {
      const sec = SECTIONS.find((x) => x.tab === r.dataset.tab)!;
      const hay = `${sec.label} ${sec.words}`.toLowerCase();
      r.hidden = !words.every((w) => hay.includes(w));
      if (!r.hidden) shown++;
    });
    nav.querySelectorAll<HTMLElement>(".side-group").forEach((g) => { g.hidden = !g.querySelector(".side-row:not([hidden])"); });
    q(".side-none").hidden = shown > 0;
  };
  input.addEventListener("input", filter);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") nav.querySelector<HTMLButtonElement>(".side-row:not([hidden])")?.click();
    if (e.key === "Escape" && input.value) { e.stopPropagation(); input.value = ""; filter(); }
  });
}

function setTab(t: string) {
  document.querySelectorAll<HTMLButtonElement>("[data-tab]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === t)));
  document.querySelectorAll<HTMLElement>("[data-pane]").forEach((p) => { p.hidden = p.dataset.pane !== t; });
  const sec = SECTIONS.find((x) => x.tab === t);
  if (sec) {
    q(".hero-ico").replaceChildren(tile(sec.color, sec.svg ?? icon(sec.icon), "tile big"));
    q(".hero-title").textContent = sec.label;
    q(".hero-desc").textContent = sec.desc;
  }
  q(".panel-body").scrollTop = 0;
  try { localStorage.setItem("settings-tab", t); } catch { /* egal */ }
}

function demoChips() {
  const box = q(".demo-chips");
  box.replaceChildren(...(Object.keys(SOURCES) as SourceId[]).map((id) => {
    const b = el("button");
    b.append(svg(GLYPH[id]), document.createTextNode(SOURCES[id].name));
    b.setAttribute("aria-pressed", String(demoOn.has(id)));
    b.addEventListener("click", () => {
      if (demoOn.has(id)) demoOn.delete(id); else demoOn.add(id);
      b.setAttribute("aria-pressed", String(demoOn.has(id)));
      refresh();
    });
    return b;
  }));
}

const FULLSCREEN_TEXT: Record<FullscreenMode, [string, string]> = {
  hide: ["Ausblenden", "Läuft ein Programm im Vollbild, fährt die Notch weg."],
  peek: ["Am Rand", "Die Notch fährt weg. Fährst du mit der Maus an die Bildschirmkante, wo sie sonst sitzt, kommt sie heraus – und verschwindet wieder, sobald die Maus weggeht. Mit Xbox-Controller: Steuerkreuz links + RB holt sie klein heraus, Steuerkreuz links + RT aufgeklappt; nochmal drücken oder nach 10 s wieder weg."],
  show: ["Nur anzeigen", "Die Notch bleibt klein sichtbar (z. B. Blutzucker beim Spielen), ist aber nicht anklickbar: Klicks gehen durch sie hindurch ans Programm, und sie klappt nicht auf."],
};

function renderDock() {
  const field = el("div", "field");
  field.setAttribute("role", "group");
  field.setAttribute("aria-label", "Im Vollbild");
  field.append("Im Vollbild");
  const seg = el("div", "segmented compact");
  for (const m of FULLSCREEN_MODES) {
    const b = el("button", "", FULLSCREEN_TEXT[m][0]);
    b.dataset.fsmode = m;
    b.addEventListener("click", () => { s.fullscreen.mode = m; commit(); renderDock(); });
    seg.append(b);
  }
  field.append(seg, el("small", "", FULLSCREEN_TEXT[s.fullscreen.mode][1]));
  const tab = optToggle("In League: Tab halten holt die Notch am Rand heraus (Scoreboard bleibt frei)", () => s.fullscreen.tab, (v) => { s.fullscreen.tab = v; });
  const auto = optToggle("Beim Start von League automatisch aufräumen (Programme aus dem Reiter Spiel); danach Wiederstart anbieten", () => s.cleanup.auto, (v) => { s.cleanup.auto = v; });
  q(".dock-options").replaceChildren(field, tab, auto);
  setSeg("button[data-fsmode]", (b) => b.dataset.fsmode === s.fullscreen.mode);
}

// ---------- Live-Sport ----------

type LeagueInfo = { id: string; name: string; group: string; sport: string; source: string; auto?: boolean };
type TeamInfo = { key: string; name: string; logo: string };
type LiveTeam = { name: string; abbr?: string; logo?: string; color?: string; score: string };
type LiveMatch = { key?: string; state: string; fav: boolean; league_name: string; home: LiveTeam; away: LiveTeam; clock: string; start?: number };
type SportLive = { matches: LiveMatch[]; error?: string; updated?: number; off?: boolean };
let leagues: LeagueInfo[] = [];
let sportLive: SportLive | null = null;
/** Teamsuche: Wettbewerb, aus dem die Liste kommt, und geladene Mannschaften */
let teamLeague = "";
let teamPicking = false;
/** Arena (eigene Sport-App) installiert? */
let arenaThere = false;
const teamCache = new Map<string, TeamInfo[]>();

/** kurze Erklaerung nur zur gewaehlten Stufe */
const EXPAND_TEXT: Record<SportExpand, [string, string]> = {
  goals: ["Toren", "Tore und Rote Karten"],
  important: ["Wichtigem", "dazu Anpfiff, Halbzeit, Abpfiff, Elfmeter, Videobeweis"],
  all: ["Allem", "dazu Gelbe Karten, Wechsel, Pfosten"],
  off: ["Nie", "nur der Spielstand in der Mitte"],
};

/** Wappen statt Vereinsname; der Name steht im Tooltip (und fuer Screenreader) */
function crest(t: { name: string; logo?: string; abbr?: string; color?: string }, cls = "crest") {
  const c = el("span", cls);
  c.title = t.name;
  c.setAttribute("role", "img");
  c.setAttribute("aria-label", t.name);
  const mono = () => {
    c.classList.add("mono");
    c.textContent = (t.abbr || t.name.replace(/^(1\.|FC|SV|VfB|VfL|TSG|SC|FSV|SpVgg)\s+/i, "")).slice(0, 3).toUpperCase();
    if (t.color) c.style.setProperty("--c", t.color);
  };
  if (t.logo) {
    const i = new Image();
    i.decoding = "async";
    i.alt = "";
    i.src = t.logo;
    i.onerror = () => { i.remove(); mono(); };
    c.append(i);
  } else mono();
  return c;
}

const clockOf = (m: LiveMatch) => {
  if (m.state === "pre" && m.start) {
    const d = new Date(m.start);
    const t = d.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
    return new Date().toDateString() === d.toDateString() ? t : `${d.toLocaleDateString("de-DE", { weekday: "short" }).replace(".", "")} ${t}`;
  }
  return m.clock || (m.state === "post" ? "Ende" : "");
};

/** Spielstand-Kaertchen: Wappen  2:1  Wappen  67' */
function scoreBug(m: LiveMatch) {
  const b = el("span", `bug ${m.state}`);
  b.title = `${m.home.name} – ${m.away.name} · ${m.league_name}`;
  b.append(crest(m.home), el("b", "", m.state === "pre" ? "–" : `${m.home.score || 0}:${m.away.score || 0}`), crest(m.away), el("small", "", clockOf(m)));
  return b;
}

/** Leiste oben: was gerade live laeuft (oder wann das naechste Spiel ist) */
function renderSportLive() {
  const box = q(".sport-live");
  if (!box) return;
  box.hidden = !s.sport.on;
  if (!s.sport.on) return;
  const parts: HTMLElement[] = [];
  if (!sportLive) parts.push(el("span", "faint", "Wird geladen …"));
  else if (sportLive.error) parts.push(el("span", "faint", sportLive.error));
  else {
    const live = sportLive.matches.filter((m) => m.state === "in");
    const next = sportLive.matches.filter((m) => m.state === "pre").sort((x, y) => (x.start ?? 0) - (y.start ?? 0));
    if (live.length) {
      parts.push(el("span", "live-dot", "Live"));
      for (const m of [...live].sort((x, y) => Number(y.fav) - Number(x.fav)).slice(0, 3)) parts.push(scoreBug(m));
      if (live.length > 3) parts.push(el("span", "faint", `+${live.length - 3}`));
    } else if (next.length) {
      parts.push(el("span", "faint", "Als Nächstes"), scoreBug(next[0]));
    } else parts.push(el("span", "faint", "Gerade kein Spiel"));
  }
  box.replaceChildren(...parts);
}

function card(title: string) {
  const c = el("section", "s-card");
  const h = el("div", "s-head");
  h.append(el("span", "eyebrow", title));
  c.append(h);
  return c;
}

function renderSport() {
  const box = q(".sport-options");
  if (!box) return;
  const parts: HTMLElement[] = [];
  const on = optToggle("Live-Sport", () => s.sport.on, (v) => { s.sport.on = v; queueMicrotask(renderSport); });
  on.querySelector("span")!.append(el("small", "", "Spielstand, Tore und Spielfeld in der Notch"));
  parts.push(on);
  const live = el("div", "sport-live n-glass n-liquid");
  live.setAttribute("aria-live", "polite");
  parts.push(live);
  if (arenaThere) {
    const a = el("button", "arena-link n-card");
    a.append(el("b", "", "Arena öffnen"), el("span", "", "Spielplan, Tabellen, Spielfeld groß – gleiche Teams und Wettbewerbe"));
    a.addEventListener("click", () => invoke("open", { target: "arena://start" }).catch(() => {}));
    parts.push(a);
  }

  const rest = el("div", "sport-rest");
  rest.classList.toggle("dim", !s.sport.on);
  rest.inert = !s.sport.on;

  // Deine Teams: nur Wappen; „Hinzufügen“ oeffnet die Auswahl
  const teams = card("Deine Teams");
  const picking = teamPicking || !s.sport.teams.length;
  const add = el("button", "s-act", picking ? "Fertig" : "Hinzufügen");
  add.hidden = !s.sport.teams.length;
  add.addEventListener("click", () => { teamPicking = !teamPicking; renderSport(); });
  teams.querySelector(".s-head")!.append(add);
  if (s.sport.teams.length) {
    const mine = el("div", "crest-row");
    for (const t of s.sport.teams) {
      const b = el("button", "crest-tile n-liquid");
      b.title = `${t.name} – entfernen`;
      b.setAttribute("aria-label", `${t.name} entfernen`);
      b.append(crest(t), el("i", "x", "×"));
      b.addEventListener("click", () => { s.sport.teams = s.sport.teams.filter((x) => x.key !== t.key); commit(); announce(`${t.name} entfernt`); renderSport(); });
      mine.append(b);
    }
    teams.append(mine);
  }

  if (picking) {
    if (!s.sport.teams.length) teams.append(el("p", "s-hint", "Wappen antippen – Spiele deiner Teams stehen dann vorn und in der Mitte."));
    const pick = el("div", "team-pick");
    const sel = el("select", "text-input team-league") as HTMLSelectElement;
    for (const l of leagues) {
      const o = el("option", "", l.name) as HTMLOptionElement;
      o.value = l.id;
      sel.append(o);
    }
    if (!teamLeague) teamLeague = s.sport.leagues[0] ?? leagues[0]?.id ?? "bl1";
    sel.value = teamLeague;
    const find = el("input", "text-input team-find") as HTMLInputElement;
    find.type = "search";
    find.placeholder = "Suchen";
    find.spellcheck = false;
    const results = el("div", "crest-grid team-results");
    const showTeams = () => {
      const list = teamCache.get(teamLeague);
      results.replaceChildren();
      if (!list) { results.append(el("small", "faint", "Wird geladen …")); return; }
      const qx = find.value.trim().toLowerCase();
      const hits = list.filter((t) => !s.sport.teams.some((x) => x.key === t.key) && (!qx || t.name.toLowerCase().includes(qx)));
      if (!hits.length) results.append(el("small", "faint", list.length ? "Kein Treffer" : "Keine Mannschaften"));
      for (const t of hits) {
        const b = el("button", "crest-pick");
        b.title = t.name;
        b.setAttribute("aria-label", `${t.name} hinzufügen`);
        b.append(crest(t));
        b.addEventListener("click", () => {
          s.sport.teams = [...s.sport.teams, { key: t.key, name: t.name, ...(t.logo ? { logo: t.logo } : {}) }];
          teamPicking = true;
          commit();
          announce(`${t.name} hinzugefügt`);
          renderSport();
          q<HTMLInputElement>(".team-find")?.focus();
        });
        results.append(b);
      }
    };
    const load = () => {
      showTeams();
      if (teamCache.has(teamLeague)) return;
      const want = teamLeague;
      invoke<TeamInfo[]>("sport_teams", { league: want })
        .then((t) => { teamCache.set(want, t); if (teamLeague === want) showTeams(); })
        .catch((e) => { if (teamLeague === want) results.replaceChildren(el("small", "faint", `Nicht erreichbar: ${e}`)); });
    };
    sel.addEventListener("change", () => { teamLeague = sel.value; load(); });
    find.addEventListener("input", showTeams);
    pick.append(sel, find);
    teams.append(pick, results);
    if (leagues.length) queueMicrotask(load);
  }
  rest.append(teams);

  // Wettbewerbe
  const comp = card("Wettbewerbe");
  for (const g of [...new Set(leagues.map((l) => l.group))]) {
    const chips = el("div", "chips");
    for (const l of leagues.filter((x) => x.group === g)) {
      const b = el("button", "", l.name);
      b.setAttribute("aria-pressed", String(s.sport.leagues.includes(l.id)));
      b.addEventListener("click", () => {
        s.sport.leagues = s.sport.leagues.includes(l.id) ? s.sport.leagues.filter((x) => x !== l.id) : [...s.sport.leagues, l.id];
        b.setAttribute("aria-pressed", String(s.sport.leagues.includes(l.id)));
        commit();
      });
      chips.append(b);
    }
    comp.append(el("small", "chip-group", g), chips);
  }
  if (!leagues.length) comp.append(el("small", "faint", "Wird geladen …"));
  rest.append(comp);

  // In der Notch
  const notch = card("In der Notch");
  const seg = el("div", "segmented compact");
  for (const [v, label] of [["all", "Alle Spiele"], ["fav", "Nur meine Teams"]] as const) {
    const b = el("button", "", label);
    b.dataset.scope = v;
    b.addEventListener("click", () => { s.sport.scope = v; commit(); setSeg("button[data-scope]", (x) => x.dataset.scope === s.sport.scope); });
    seg.append(b);
  }
  const ex = el("div", "field");
  const exHead = el("span", "", "Aufklappen bei");
  const exHint = el("small", "", EXPAND_TEXT[s.sport.expand][1]);
  const exSeg = el("div", "segmented compact");
  for (const v of SPORT_EXPAND) {
    const b = el("button", "", EXPAND_TEXT[v][0]);
    b.dataset.expand = v;
    b.addEventListener("click", () => {
      s.sport.expand = v;
      exHint.textContent = EXPAND_TEXT[v][1];
      commit();
      setSeg("button[data-expand]", (x) => x.dataset.expand === s.sport.expand);
    });
    exSeg.append(b);
  }
  ex.append(exHead, exSeg, exHint);
  const center = optToggle("Spielstand in der Mitte", () => s.sport.center, (v) => { s.sport.center = v; });
  const pitch = optToggle("Spielfeld: Ballverlauf, Wurfbild", () => s.sport.pitch, (v) => { s.sport.pitch = v; });
  pitch.title = "Lädt nur, solange das Spielfeld zu sehen ist (etwa 10–15 MB pro Stunde).";
  const full = optToggle("Tore auch im Vollbild", () => s.sport.fullscreen, (v) => { s.sport.fullscreen = v; });
  full.title = "Nur wenn die Notch im Vollbild am Rand bleibt (Reiter Andocken).";
  notch.append(seg, ex, center, pitch, full);
  rest.append(notch);

  const src = el("details", "fine-more");
  src.append(el("summary", "", "Daten: ESPN · OpenLigaDB"),
    el("p", "", "Beide frei abrufbar, ohne Konto. ESPN ist inoffiziell und kann sich ändern; OpenLigaDB wird von der Community gepflegt (3. Liga, Frauen-Bundesliga, Ersatz für Bundesliga und Pokal). Echte Positionen aller Spieler gibt es live nirgends frei – das Spielfeld zeigt den Ballverlauf mit Rückennummern."));
  rest.append(src);

  parts.push(rest);
  box.replaceChildren(...parts);
  renderSportLive();
  setSeg("button[data-scope]", (x) => x.dataset.scope === s.sport.scope);
  setSeg("button[data-expand]", (x) => x.dataset.expand === s.sport.expand);
}

// ---------- iPhone (share.rs) ----------

type ShareDev = { fp: string; alias: string; model: string; kind: string; recent: boolean };
type SharePhone = {
  name: string; present: boolean; battery: number | null; seen: string | null; ntfy: string | null; sendto: boolean;
  /** alle gekoppelten iPhones (iphone.rs), Haupt-iPhone und Dock */
  phones?: { name: string; dock: boolean; where: string; present: boolean; battery: number | null }[];
  /** iPhones am Kabel (usb.rs) */
  cable?: number;
  screen?: { tool: string | null; open: boolean };
};
type ShareState = { on: boolean; running: boolean; error: string; ip: string; port: number; alias: string; folder: string; devices: ShareDev[]; phone: SharePhone | null; ancs?: { on: boolean; state: string; device: string; supported: boolean }; cam?: { supported: boolean; on?: boolean; installed?: boolean; running?: boolean; url?: string; streaming?: boolean; fps?: number; error?: string } };
let share: ShareState | null = null;

const ICON_PHONE = icon("phone");
const ICON_QR = icon("qr");
const ICON_FOLDER = icon("folder");

/** Zustand in wenigen Worten; leuchtet, wenn bereit */
function shareStatus(): [string, string] {
  if (!s.share.on) return ["off", "Aus"];
  if (!share) return ["wait", "Startet …"];
  if (share.error && !share.running) return ["err", share.error];
  if (!share.running) return ["wait", "Startet …"];
  if (!share.ip) return ["err", "Kein WLAN gefunden"];
  return ["ok", `Bereit als „${share.alias}“`];
}

function renderShareStatus() {
  const st = q(".share-status");
  if (!st) return;
  const [k, t] = shareStatus();
  st.className = `share-status n-glass n-liquid ${k}`;
  st.replaceChildren(el("i", "dot"), t);
  st.title = share?.ip ? `${share.ip}:${share.port}${share.error ? ` · ${share.error}` : ""}` : "";
}

function renderShare() {
  const box = q(".share-options");
  if (!box) return;
  const parts: HTMLElement[] = [];
  const on = optToggle("iPhone-Austausch", () => s.share.on, (v) => { s.share.on = v; queueMicrotask(renderShare); });
  on.querySelector("span")!.append(el("small", "", "Wie AirDrop – über dein WLAN, ohne Cloud"));
  parts.push(on);
  const st = el("div", "share-status");
  st.setAttribute("aria-live", "polite");
  parts.push(st);

  const rest = el("div", "sport-rest");
  rest.classList.toggle("dim", !s.share.on);
  rest.inert = !s.share.on;

  // Verbinden: zwei Wege nebeneinander
  const ways = el("div", "ways");
  const ls = el("section", "s-card way");
  const lsHead = el("div", "way-head");
  lsHead.append(tile("#30d158", ICON_PHONE));
  lsHead.append(el("b", "", "LocalSend"));
  const devs = el("div", "devs");
  const near = (share?.devices ?? []).filter((d) => d.recent);
  if (!near.length) devs.append(el("small", "faint", "Kein Gerät in der Nähe"));
  for (const d of near) {
    const p = el("span", "dev", d.alias);
    p.title = d.model || d.alias;
    devs.append(p);
  }
  ls.append(lsHead, devs);

  const qr = el("section", "s-card way");
  const qrHead = el("div", "way-head");
  qrHead.append(tile("#0a84ff", ICON_QR));
  qrHead.append(el("b", "", "Ohne App"));
  const qrBox = el("div", "qr-box");
  const qrBtn = el("button", "button secondary", "QR-Code zeigen");
  qrBtn.addEventListener("click", async () => {
    try {
      const r = await invoke<{ url: string; svg: string; minutes: number }>("share_qr");
      const img = new Image();
      img.src = `data:image/svg+xml;utf8,${encodeURIComponent(r.svg)}`;
      img.alt = "QR-Code für die iPhone-Kamera";
      img.className = "qr";
      img.title = r.url;
      qrBox.replaceChildren(img, el("small", "faint", `Mit der Kamera scannen · ${r.minutes} Min gültig`));
      qrBtn.hidden = true;
    } catch (e) {
      qrBox.replaceChildren(el("small", "error", String(e)));
    }
  });
  qr.append(qrHead, qrBtn, qrBox);

  // Kurzbefehl (iphone.rs): Teilen-Menue und Zwischenablage ohne App, die Notch zeigt das iPhone als Karte
  const ks = el("section", "s-card way wide");
  const ksHead = el("div", "way-head");
  ksHead.append(tile("#8e8e93", ICON_PC));
  ksHead.append(el("b", "", "Kurzbefehl"), el("small", "faint", "Teilen-Menü, Zwischenablage, Verbindungsanzeige"));
  const ph = share?.phone;
  const phLine = el("div", "devs");
  if (!ph) phLine.append(el("small", "faint", "Noch kein iPhone gekoppelt"));
  else {
    // je iPhone eine Zeile; die Rolle (Haupt-iPhone/Dock) stellt man in der App ein
    const list = ph.phones?.length ? ph.phones : [{ name: ph.name, dock: false, where: ph.present ? "im WLAN" : `nicht verbunden${ph.seen ? ` · zuletzt ${ph.seen}` : ""}`, present: ph.present, battery: ph.battery }];
    for (const d of list) {
      const p = el("span", "dev", [d.name, d.dock ? "Dock" : "", d.where, d.battery != null ? `${d.battery} %` : ""].filter(Boolean).join(" · "));
      p.classList.toggle("on", d.present);
      phLine.append(p);
    }
  }
  const ksBox = el("div", "qr-box");
  const ksRow = el("div", "input-row");
  const ksBtn = el("button", "button secondary", ph ? "Anleitung zeigen (QR-Code)" : "Einrichten (QR-Code)");
  ksBtn.addEventListener("click", async () => {
    try {
      const r = await invoke<{ url: string; svg: string }>("iphone_setup");
      const img = new Image();
      img.src = `data:image/svg+xml;utf8,${encodeURIComponent(r.svg)}`;
      img.alt = "QR-Code für die iPhone-Kamera";
      img.className = "qr";
      img.title = r.url;
      ksBox.replaceChildren(img, el("small", "faint", "Mit der iPhone-Kamera scannen: koppelt und zeigt die Anleitung"));
      ksBtn.hidden = true;
    } catch (e) {
      ksBox.replaceChildren(el("small", "error", String(e)));
    }
  });
  ksRow.append(ksBtn);
  if (ph) {
    const un = el("button", "button secondary", "Entkoppeln");
    un.title = "Der Kurzbefehl auf dem iPhone geht danach nicht mehr (neu einrichten nötig)";
    // zweiter Klick bestaetigt (kein Browser-Dialog im Einstellungsfenster)
    un.addEventListener("click", () => {
      if (un.dataset.sure) { invoke("iphone_unpair").catch(() => {}); return; }
      un.dataset.sure = "1";
      un.textContent = "Wirklich entkoppeln?";
      setTimeout(() => { delete un.dataset.sure; un.textContent = "Entkoppeln"; }, 4000);
    });
    ksRow.append(un);
  }
  // PC -> iPhone: Mitteilung (ntfy) und Explorer-Eintrag, Zustand kommt aus iphone.rs
  const ksOpts: HTMLElement[] = [];
  if (ph) {
    const push = optToggle("Mitteilung aufs iPhone (ntfy)", () => !!ph.ntfy, (v) => { invoke("iphone_push", { on: v }).catch(() => {}); });
    push.querySelector("span")!.append(el("small", "", ph.ntfy
      ? `Thema ${ph.ntfy} · in der ntfy-App abonnieren (steht auch auf der Einrichtungsseite)`
      : "Meldet sich auf dem iPhone, wenn am PC etwas bereitliegt"));
    const sendto = optToggle("Explorer: Senden an › iPhone", () => ph.sendto, (v) => {
      invoke("iphone_sendto", { on: v }).catch((e) => ksBox.replaceChildren(el("small", "error", String(e))));
    });
    sendto.querySelector("span")!.append(el("small", "", "Rechtsklick auf eine Datei › Senden an › iPhone (Notch)"));
    // Mac: kein Schalter — der Finder-Dienst steht in der App selbst (Info.plist), nur ein Hinweis
    const finder = el("div", "toggle-row");
    finder.append(el("span", "", "Finder: Fürs iPhone bereitlegen"));
    finder.querySelector("span")!.append(el("small", "", "Rechtsklick auf eine Datei › Dienste › Fürs iPhone bereitlegen (Notch)"));
    ksOpts.push(...(navigator.userAgent.includes("Mac") ? [push, finder] : [push, sendto]));
  }
  // iPhone-Bildschirm am PC (iphone_screen.rs): Bild und Maus per Kabel, braucht pymobiledevice3 (selbst installiert)
  if (ph) {
    const scr = el("div", "field");
    scr.append("iPhone-Bildschirm am PC");
    const scrRow = el("div", "input-row");
    const tool = el("input", "text-input") as HTMLInputElement;
    tool.type = "text";
    tool.value = s.share.pmd3;
    tool.placeholder = ph.screen?.tool ?? "Pfad zu pymobiledevice3.exe";
    tool.title = "pymobiledevice3 (GPL-3.0, separat installieren, z. B. in eine venv). Leer = im PATH suchen.";
    tool.addEventListener("change", () => { s.share.pmd3 = tool.value.trim(); commit(); });
    const open = el("button", "button secondary", ph.screen?.open ? "Fenster zeigen" : "Bildschirm öffnen");
    open.disabled = !ph.cable;
    open.title = ph.cable ? "" : "Kein iPhone am Kabel";
    open.addEventListener("click", () => invoke("iphone_screen_open").catch((e) => ksBox.replaceChildren(el("small", "error", String(e)))));
    scrRow.append(tool, open);
    scr.append(scrRow, el("small", "faint", "Per Kabel, iOS 27 oder neuer, Entwicklermodus am iPhone. Beim Start bindet es Apples Entwickler-Abbild ein (Gerätekennungen gehen dafür an Apple). Mit der Maus tippen und wischen."));
    ksOpts.push(scr);
  }
  // Anrufe und Nachrichten per Bluetooth (ancs.rs): PC wie eine Uhr am iPhone koppeln, nur Windows
  if (share?.ancs?.supported) {
    const an = share.ancs;
    const calls = optToggle("Anrufe und Nachrichten vom iPhone", () => an.on, (v) => { invoke("ancs_set", { on: v }).catch(() => {}); });
    const state = an.state === "verbunden" ? `Verbunden mit ${an.device}` : an.state === "suche" ? "Sucht das iPhone …" : "";
    calls.querySelector("span")!.append(el("small", "", [state, "Einmalig: Windows › Bluetooth › Gerät hinzufügen › iPhone koppeln, am iPhone Bluetooth › (i) › „Benachrichtigungen anzeigen“ erlauben. Nachrichtentexte erscheinen dann in der Notch."].filter(Boolean).join(" · ")));
    ksOpts.push(calls);
  }
  // iPhone als Webcam (cam.rs, vcam.rs): virtuelle Kamera „Notch iPhone“, Safari am iPhone schickt die Bilder, nur Windows
  if (share?.cam?.supported) {
    const cm = share.cam;
    const cam = optToggle("iPhone als Webcam", () => !!cm.on, (v) => {
      // beim ersten Einschalten fragt Windows nach Administratorrechten (virtuelle Kamera einrichten)
      invoke("cam_set", { on: v }).catch((e) => ksBox.replaceChildren(el("small", "error", String(e))));
    });
    const line = cm.streaming ? `Sendet${cm.fps ? ` · ${cm.fps} Bilder/s` : ""}`
      : cm.error ? cm.error
      : cm.on && cm.running ? "Bereit: Kamera „Notch iPhone“ in Teams, Zoom & Co. wählen"
      : "Einmalig fragt Windows nach Administratorrechten (Kamera einrichten)";
    cam.querySelector("span")!.append(el("small", cm.error ? "error" : "", line));
    ksOpts.push(cam);
    if (cm.on && cm.url) {
      const camBtn = el("button", "button secondary", "QR-Code für die iPhone-Kamera");
      camBtn.addEventListener("click", async () => {
        try {
          const r = await invoke<{ url: string; svg: string }>("cam_setup");
          const img = new Image();
          img.src = `data:image/svg+xml;utf8,${encodeURIComponent(r.svg)}`;
          img.alt = "QR-Code für die Kameraseite";
          img.className = "qr";
          img.title = r.url;
          ksBox.replaceChildren(img, el("small", "faint", "Mit der iPhone-Kamera scannen › Öffnen › „Nicht privat“ › Details › Trotzdem besuchen › Kamera starten"));
        } catch (e) {
          ksBox.replaceChildren(el("small", "error", String(e)));
        }
      });
      ksRow.append(camBtn);
    }
  }
  ks.append(ksHead, phLine, ...ksOpts, ksRow, ksBox);
  ways.append(ks, ls, qr);
  rest.append(ways);

  // Empfangen
  const recv = card("Empfangen");
  const nameField = el("label", "field");
  nameField.append("Name");
  const name = el("input", "text-input") as HTMLInputElement;
  name.type = "text";
  name.maxLength = 40;
  name.value = s.share.name;
  name.placeholder = share?.alias && !s.share.name ? share.alias : "Notch · PC-Name";
  name.addEventListener("change", () => { s.share.name = name.value.trim(); commit(); });
  nameField.append(name);

  const folderField = el("div", "field");
  folderField.append("Ordner");
  const row = el("div", "input-row");
  const folder = el("input", "text-input") as HTMLInputElement;
  folder.type = "text";
  folder.value = s.share.folder;
  folder.placeholder = share?.folder ?? "Downloads\\Notch";
  folder.title = "Leer lassen für Downloads › Notch. Empfangenes liegt zusätzlich in der Ablage der Notch.";
  folder.addEventListener("change", () => { s.share.folder = folder.value.trim(); commit(); });
  const openF = el("button", "icon-btn n-glass n-liquid");
  openF.innerHTML = ICON_FOLDER;
  openF.title = "Ordner öffnen";
  openF.setAttribute("aria-label", "Ordner öffnen");
  openF.addEventListener("click", () => invoke("open", { target: s.share.folder || share?.folder || "" }).catch(() => {}));
  row.append(folder, openF);
  folderField.append(row);

  const trustField = el("div", "field");
  trustField.append("Ohne Nachfrage annehmen von");
  const tchips = el("div", "chips");
  if (!s.share.trusted.length) tchips.append(el("small", "faint", "Niemand – jede Sendung wird nachgefragt"));
  for (const t of s.share.trusted) {
    const b = el("button", "fav");
    b.setAttribute("aria-pressed", "true");
    b.title = `${t.alias} wieder nachfragen`;
    b.append(document.createTextNode(t.alias), el("span", "x", "×"));
    b.addEventListener("click", () => { s.share.trusted = s.share.trusted.filter((x) => x.fp !== t.fp); commit(); renderShare(); });
    tchips.append(b);
  }
  trustField.append(tchips);
  recv.append(nameField, folderField, trustField);
  rest.append(recv);

  // NotchDrop in Kurzform: je Schritt ein farbiges Symbol und eine Zeile (wie eine Liste in den Apple-Einstellungen)
  rest.append(el("h3", "drop-title", "NotchDrop"));
  const drop = el("div", "drop-list");
  const steps: [string, string, string, string][] = [
    ["#0a84ff", icon("qr"), "Einrichten", "QR-Code oben scannen › Kurzbefehl laden › Adresse einfügen"],
    ["#30d158", icon("share"), "iPhone → PC", "Teilen › Notch"],
    ["#ff9f0a", icon("phone"), "Zwischenablage & Abholen", "Hinten 2× aufs iPhone tippen"],
    ["#5e5ce6", icon("tray"), "PC → iPhone", "Ablage › Rechtsklick › An iPhone senden"],
    navigator.userAgent.includes("Mac")
      ? ["#ff375f", icon("folder"), "Aus dem Finder", "Rechtsklick › Dienste › Fürs iPhone bereitlegen (Notch)"]
      : ["#ff375f", icon("folder"), "Aus dem Explorer", "Rechtsklick › Senden an › iPhone (Notch)"],
  ];
  for (const [color, svgHtml, title, how] of steps) {
    const row = el("div", "drop-row");
    const t = el("span", "drop-txt");
    t.append(el("b", "", title), el("small", "", how));
    row.append(tile(color, svgHtml), t);
    drop.append(row);
  }
  rest.append(drop);

  parts.push(rest);
  box.replaceChildren(...parts);
  renderShareStatus();
}

// ---------- Tastenkuerzel (shortcuts.rs, gamepad.rs) ----------

const PAD_LABEL: Record<PadButton, string> = {
  "dpad-up": "▲", "dpad-down": "▼", "dpad-left": "◀", "dpad-right": "▶", a: "A", b: "B", x: "X", y: "Y",
  lb: "LB", rb: "RB", lt: "LT", rt: "RT", l3: "L3", r3: "R3", back: "View", start: "Menü",
};
const PAD_TITLE: Record<PadButton, string> = {
  "dpad-up": "Steuerkreuz oben", "dpad-down": "Steuerkreuz unten", "dpad-left": "Steuerkreuz links", "dpad-right": "Steuerkreuz rechts",
  a: "A (Kreuz)", b: "B (Kreis)", x: "X (Quadrat)", y: "Y (Dreieck)", lb: "LB (L1)", rb: "RB (R1)", lt: "LT (L2)", rt: "RT (R2)",
  l3: "linker Stick drücken (L3)", r3: "rechter Stick drücken (R3)", back: "View (Select)", start: "Menü (Start)",
};
const PAD_NAME: Record<PadAction, [string, string]> = {
  voice: ["Sprachassistent", "halten: nach 1,5 s hört er zu"],
  compact: ["Notch klein heraus", "im Vollbild mit „Am Rand“"],
  expanded: ["Notch aufgeklappt heraus", "im Vollbild mit „Am Rand“"],
};

let voiceLabel = "";
/** gerade aufgenommen wird: Tastatur oder eine Controller-Aktion */
let capture: { kind: "key" } | { kind: "pad"; action: PadAction; seen: PadButton[]; timer: number } | null = null;
let shortcutMsg: { text: string; error: boolean } | null = null;

function keyChips(label: string) {
  const box = el("span", "keys");
  if (!label) { box.append(el("span", "faint", "keins")); return box; }
  for (const k of label.split("+")) box.append(el("kbd", "", k));
  return box;
}

function padChips(list: PadButton[]) {
  const box = el("span", "keys");
  list.forEach((b, i) => {
    if (i) box.append(el("i", "plus", "+"));
    const k = el("kbd", "", PAD_LABEL[b]);
    k.title = PAD_TITLE[b];
    box.append(k);
  });
  return box;
}

/** Tastendruck -> Kuerzel im Format des Plugins ("ctrl+alt+KeyN"); null = nur Zusatztasten */
function accel(e: KeyboardEvent) {
  if (["Control", "Alt", "Shift", "Meta", "AltGraph"].includes(e.key)) return null;
  const mods = [e.ctrlKey && "ctrl", e.altKey && "alt", e.shiftKey && "shift", e.metaKey && "super"].filter(Boolean);
  return [...mods, e.code].join("+");
}

function stopCapture() {
  if (capture?.kind === "pad") { clearTimeout(capture.timer); invoke("pad_capture", { on: false }).catch(() => {}); }
  if (capture?.kind === "key") invoke("shortcut_pause", { pause: false }).catch(() => {});
  capture = null;
  window.removeEventListener("keydown", onCaptureKey, true);
}

async function onCaptureKey(e: KeyboardEvent) {
  if (capture?.kind !== "key") return;
  e.preventDefault();
  e.stopImmediatePropagation();
  if (e.key === "Escape" && !e.ctrlKey && !e.altKey && !e.metaKey) { stopCapture(); shortcutMsg = null; renderShortcuts(); return; }
  const acc = accel(e);
  if (!acc) return;
  window.removeEventListener("keydown", onCaptureKey, true);
  capture = null;
  try {
    voiceLabel = await invoke<string>("shortcut_set", { key: acc });
    s.shortcuts.voiceKey = acc;
    commit();
    shortcutMsg = { text: `Sprachassistent jetzt mit ${voiceLabel}.`, error: false };
    announce(shortcutMsg.text);
  } catch (err) {
    invoke("shortcut_pause", { pause: false }).catch(() => {});
    shortcutMsg = { text: String(err), error: true };
  }
  renderShortcuts();
}

/** Controller: alle Tasten, die gleichzeitig gehalten wurden; beim Loslassen aller Tasten fertig */
function onPadButtons(list: PadButton[]) {
  if (capture?.kind !== "pad") return;
  const c = capture;
  if (list.length > c.seen.length) c.seen = list.slice(0, 4);
  renderShortcuts();
  if (list.length || !c.seen.length) return;
  const action = c.action, combo = [...c.seen];
  stopCapture();
  const sig = (l: PadButton[]) => [...l].sort().join("+");
  const other = PAD_ACTIONS.find((a) => a !== action && sig(s.shortcuts.pad[a]) === sig(combo));
  if (combo.length < 2) {
    shortcutMsg = { text: "Bitte mindestens zwei Tasten gleichzeitig halten – eine allein löst im Spiel zu leicht aus.", error: true };
  } else if (other) {
    shortcutMsg = { text: `Diese Kombination nutzt schon „${PAD_NAME[other][0]}“.`, error: true };
  } else {
    s.shortcuts.pad[action] = combo;
    commit();
    shortcutMsg = { text: `${PAD_NAME[action][0]}: ${combo.map((b) => PAD_TITLE[b]).join(" + ")}.`, error: false };
    announce(shortcutMsg.text);
  }
  renderShortcuts();
}

function renderShortcuts() {
  const box = q(".shortcut-options");
  if (!box) return;
  const parts: HTMLElement[] = [];

  // Tastatur
  const kb = el("section", "s-card");
  const kh = el("div", "s-head");
  kh.append(el("span", "eyebrow", "Tastatur"));
  kb.append(kh);
  const row = el("div", "sc-row");
  const name = el("div", "sc-name");
  name.append(el("b", "", "Sprachassistent an/aus"), el("small", "", s.shortcuts.voiceKey ? "eigenes Kürzel" : "automatisch: erstes freies"));
  const keys = capture?.kind === "key" ? el("span", "keys rec", "Drücke die neue Kombination …") : keyChips(voiceLabel);
  const acts = el("div", "sc-acts");
  if (capture?.kind === "key") {
    const cancel = el("button", "button secondary", "Abbrechen");
    cancel.addEventListener("click", () => { stopCapture(); renderShortcuts(); });
    acts.append(cancel);
  } else {
    const change = el("button", "button secondary", "Ändern");
    change.disabled = !!capture;
    change.addEventListener("click", async () => {
      shortcutMsg = null;
      await invoke("shortcut_pause", { pause: true }).catch(() => {});
      capture = { kind: "key" };
      window.addEventListener("keydown", onCaptureKey, true);
      renderShortcuts();
    });
    acts.append(change);
    if (s.shortcuts.voiceKey) {
      const auto = el("button", "link-button", "Automatisch");
      auto.addEventListener("click", async () => {
        try {
          voiceLabel = await invoke<string>("shortcut_set", { key: "" });
          shortcutMsg = null;
        } catch (err) { shortcutMsg = { text: String(err), error: true }; }
        s.shortcuts.voiceKey = "";
        commit();
        renderShortcuts();
      });
      acts.append(auto);
    }
  }
  row.append(name, keys, acts);
  kb.append(row);
  parts.push(kb);

  // Controller
  const pad = el("section", "s-card");
  const ph = el("div", "s-head");
  ph.append(el("span", "eyebrow", "Controller"));
  pad.append(ph);
  for (const a of PAD_ACTIONS) {
    const r = el("div", "sc-row");
    const n = el("div", "sc-name");
    n.append(el("b", "", PAD_NAME[a][0]), el("small", "", PAD_NAME[a][1]));
    const rec = capture?.kind === "pad" && capture.action === a;
    const chips = rec
      ? (capture as { seen: PadButton[] }).seen.length ? padChips((capture as { seen: PadButton[] }).seen) : el("span", "keys rec", "Tasten am Controller halten …")
      : padChips(s.shortcuts.pad[a]);
    if (rec) chips.classList.add("rec");
    const acts2 = el("div", "sc-acts");
    if (rec) {
      const cancel = el("button", "button secondary", "Abbrechen");
      cancel.addEventListener("click", () => { stopCapture(); renderShortcuts(); });
      acts2.append(cancel);
    } else {
      const go = el("button", "button secondary", "Aufnehmen");
      go.disabled = !!capture;
      go.addEventListener("click", async () => {
        shortcutMsg = null;
        await invoke("pad_capture", { on: true }).catch(() => {});
        // ohne Eingabe nach 12 s aufgeben
        const timer = window.setTimeout(() => { stopCapture(); shortcutMsg = { text: "Keine Taste erkannt – ist der Controller verbunden?", error: true }; renderShortcuts(); }, 12_000);
        capture = { kind: "pad", action: a, seen: [], timer };
        renderShortcuts();
      });
      acts2.append(go);
      const def = DEFAULTS.shortcuts.pad[a];
      if (def.join("+") !== s.shortcuts.pad[a].join("+")) {
        const std = el("button", "link-button", "Standard");
        std.addEventListener("click", () => {
          const clash = PAD_ACTIONS.find((b) => b !== a && [...s.shortcuts.pad[b]].sort().join("+") === [...def].sort().join("+"));
          if (clash) s.shortcuts.pad[clash] = [...DEFAULTS.shortcuts.pad[clash]];
          s.shortcuts.pad[a] = [...def];
          commit();
          renderShortcuts();
        });
        acts2.append(std);
      }
    }
    r.append(n, chips, acts2);
    pad.append(r);
  }
  parts.push(pad);

  const msg = el("p", "fine tight sc-msg" + (shortcutMsg?.error ? " error" : ""), shortcutMsg?.text ?? "");
  msg.setAttribute("role", "status");
  parts.push(msg);
  parts.push(el("p", "fine", `Controller: mindestens zwei Tasten gleichzeitig (Xbox und alles, was sich als solcher meldet – GameSir, Steam Input). Das Spiel sieht dieselben Tasten; wer das nicht will, legt die Kombination z. B. in Steam Input auf Tasten, die das Spiel nicht nutzt. Tastatur: mit Strg, Alt oder ${navigator.userAgent.includes("Mac") ? "Cmd" : "Win"} – F13 bis F24 gehen auch allein.`));
  box.replaceChildren(...parts);
}

function renderAll() {
  syncSegs();
  renderList();
  renderDock();
  renderSport();
  renderShare();
  renderShortcuts();
  renderAirpods();
  void renderAudio();
}

/**
 * Audio-Zeile (sonar.rs): alle Geraete, die Sonar kennt, je mit Beschriftung, Ein/Aus und Reihenfolge.
 * Neue Geraete (z. B. AirPods, sobald verbunden) kommen hier am Ende dazu und sind zunaechst sichtbar.
 */
async function renderAudio() {
  if (navigator.userAgent.includes("Mac")) return;
  const box = q(".audio-options");
  let st: { available: boolean; outputs: AudioInfo[]; mics: AudioInfo[] } | null = null;
  try { st = await invoke("sonar_state"); } catch { /* ohne Sonar */ }
  const list = s.audio.devices;
  const now = new Map<string, AudioInfo>();
  let changed = false;
  if (st?.available) {
    for (const [infos, out] of [[st.outputs, true], [st.mics, false]] as const) {
      for (const d of infos) {
        now.set(d.id + out, d);
        const known = list.find((x) => x.id === d.id && x.out === out);
        if (!known) { list.push({ id: d.id, name: d.name, label: "", out, hidden: false }); changed = true; }
        else if (known.name !== d.name) { known.name = d.name; changed = true; }
      }
    }
  }
  if (changed) commit();
  box.replaceChildren();
  if (!st?.available && !list.length) return;
  const head = el("div", "field");
  head.append("Audio-Zeile");
  head.append(el("small", "faint", st?.available ? "Welche Aus- und Eingänge in der Notch stehen (über SteelSeries Sonar)" : "Sonar läuft gerade nicht – hier stehen die zuletzt gesehenen Geräte"));
  box.append(head);
  for (const out of [true, false]) {
    const group = list.filter((d) => d.out === out);
    if (!group.length) continue;
    const sec = el("div", "au-set");
    sec.append(el("div", "au-set-h", out ? "Ausgänge" : "Eingänge"));
    group.forEach((d, i) => {
      const info = now.get(d.id + out);
      const row = el("div", "au-set-row");
      row.classList.toggle("off", d.hidden);
      row.classList.toggle("gone", !info);
      const label = el("input", "text-input") as HTMLInputElement;
      label.type = "text";
      label.maxLength = 24;
      label.value = d.label;
      label.placeholder = info?.label ?? d.name;
      label.title = "Beschriftung in der Notch (leer = automatisch)";
      label.addEventListener("change", () => { d.label = label.value.trim(); commit(); });
      const name = el("small", "faint", info ? d.name : `${d.name} · nicht verbunden`);
      const show = el("input") as HTMLInputElement;
      show.type = "checkbox";
      show.checked = !d.hidden;
      show.setAttribute("role", "switch");
      show.title = d.hidden ? "In der Notch ausgeblendet" : "In der Notch sichtbar";
      show.addEventListener("change", () => { d.hidden = !show.checked; commit(); void renderAudio(); });
      const sw = el("label", "toggle-row mini");
      sw.append(show, el("span", "toggle"));
      const move = (by: number) => {
        // innerhalb der Gruppe verschieben, die Reihenfolge der Gesamtliste bleibt erhalten
        const j = group.indexOf(d) + by;
        if (j < 0 || j >= group.length) return;
        const a = list.indexOf(d), b = list.indexOf(group[j]);
        [list[a], list[b]] = [list[b], list[a]];
        commit();
        void renderAudio();
      };
      const up = el("button", "button secondary icon", "↑");
      up.disabled = i === 0;
      up.title = "Nach vorn";
      up.addEventListener("click", () => move(-1));
      const down = el("button", "button secondary icon", "↓");
      down.disabled = i === group.length - 1;
      down.title = "Nach hinten";
      down.addEventListener("click", () => move(1));
      const text = el("div", "au-set-t");
      text.append(label, name);
      row.append(text, sw, up, down);
      sec.append(row);
    });
    box.append(sec);
  }
}
type AudioInfo = { id: string; name: string; label: string };

/** AirPods-Karte (airpods.rs), nur Windows */
function renderAirpods() {
  if (navigator.userAgent.includes("Mac")) return;
  q(".airpods-option").replaceChildren(optToggle("AirPods-Karte, wenn das Case in der Nähe aufgeht", () => s.airpods.card, (v) => { s.airpods.card = v; }));
}

async function main() {
  s = normalize(await invoke<unknown>("settings_get").catch(() => null));

  // aendert jemand anderes (oder die Notch) die Einstellungen, hier uebernehmen
  await listen<unknown>("settings", (e) => {
    const n = normalize(e.payload);
    if (JSON.stringify(n) === JSON.stringify(s)) return;
    s = n;
    renderAll();
  });

  // Live-Daten wie in der Notch
  // Musik-Reaktion: was gerade erkannt wird (hoechstens 4x pro Sekunde auffrischen)
  let reactShown = 0;
  await listen<{ s: string; bpm: number; beat: number; w?: number[] }>("spectrum", (e) => {
    reactLast = { ...e.payload, at: Date.now() };
    if (Date.now() - reactShown > 250) { reactShown = Date.now(); showReactHint(); }
  });
  setInterval(showReactHint, 2000);

  await listen<Media>("media", (e) => {
    if (liveMedia?.playing && e.payload && !e.payload.playing) pausedAt = Date.now();
    liveMedia = e.payload;
    refresh();
  });
  await listen<{ src: string }>("media-cover", (e) => { liveCover = e.payload.src; refresh(); });
  await listen<CAct[]>("activities", (e) => { liveActs = e.payload; refresh(); });
  const snap = await invoke<{ media: Media; cover: string | null; activities: CAct[]; dock: string; voice_key: string }>("snapshot").catch(() => null);
  if (snap) { liveMedia = snap.media; liveCover = snap.cover; liveActs = snap.activities; }

  // ohne laufende Quellen gleich zum Ausprobieren
  const c0 = current();
  if (!c0.plan.slots.length && !c0.plan.timer) mode = "demo";

  document.querySelectorAll<HTMLButtonElement>("[data-slots]").forEach((b) =>
    b.addEventListener("click", () => { s.slots = Number(b.dataset.slots) === 1 ? 1 : 2; syncSegs(); commit(); }));
  document.querySelectorAll<HTMLButtonElement>("[data-mode]").forEach((b) =>
    b.addEventListener("click", () => { mode = b.dataset.mode === "demo" ? "demo" : "live"; pvSig = ""; syncSegs(); refresh(); }));

  const bpm = q<HTMLInputElement>(".d-bpm"), bpmOut = q(".d-bpm-label");
  const bg = q<HTMLInputElement>(".d-bg"), bgOut = q(".d-bg-label");
  const syncDemo = () => {
    demoBpm = Number(bpm.value); demoBg = Number(bg.value);
    bpmOut.textContent = `Puls · ${demoBpm} bpm`;
    bgOut.textContent = `Blutzucker · ${demoBg} mg/dL`;
  };
  bpm.addEventListener("input", () => { syncDemo(); refresh(); });
  bg.addEventListener("input", () => { syncDemo(); refresh(); });
  syncDemo();
  q(".d-flip").addEventListener("click", () => {
    demoOn.add("folio");
    demoChips();
    demoPage++;
    const ms = s.folio.flash ? s.folio.flashSec * 1000 : 0;
    demoFlashUntil = Date.now() + ms;
    refresh();
    if (ms) window.setTimeout(refresh, ms + 30);
  });
  q(".reset").addEventListener("click", () => {
    s = clone(normalize(DEFAULTS));
    open.clear();
    commit();
    renderAll();
    announce("Auf Standard zurückgesetzt");
  });

  // Seitenleiste
  buildSide();
  document.querySelectorAll<HTMLButtonElement>("[data-tab]").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab!)));
  let startTab = "display";
  try { startTab = localStorage.getItem("settings-tab") || "display"; } catch { /* egal */ }
  // settings.html#app: aus der Notch geoeffnet, um den OpenAI-Schluessel einzutragen
  if (location.hash.length > 1) startTab = location.hash.slice(1);
  setTab(q(`[data-pane="${startTab}"]`) ? startTab : "display");
  (window as any).notchTab = (t: string) => { if (q(`[data-pane="${t}"]`)) setTab(t); if (t === "app") q<HTMLInputElement>(".key-input").focus(); };
  if (startTab === "app") q<HTMLInputElement>(".key-input").focus();

  // Live-Sport: Wettbewerbe aus sport.rs, Stand live mitlesen
  invoke<LeagueInfo[]>("sport_leagues").then((l) => { leagues = l.filter((x) => !x.auto); renderSport(); }).catch(() => {});
  invoke<boolean>("arena_installed").then((v) => { arenaThere = v; if (v) renderSport(); }).catch(() => {});
  sportLive = (snap as { sport?: SportLive } | null)?.sport ?? null;
  await listen<SportLive>("sport", (e) => { sportLive = e.payload; renderSportLive(); refresh(); });

  // iPhone-Austausch: Zustand aus share.rs (laeuft, Adresse, Geraete in der Naehe)
  invoke<ShareState>("share_status").then((x) => { share = x; renderShare(); }).catch(() => {});
  // Webcam und Anrufe gehoeren dazu (Schalter, QR-Knopf, Zustandszeile); fps nicht, das kaeme mehrmals pro Sekunde
  const shareKey = (x: ShareState | null) => JSON.stringify([x?.devices, x?.phone, x?.running, x?.alias, x?.folder,
    x?.ancs && [x.ancs.on, x.ancs.state, x.ancs.device], x?.cam && [x.cam.on, x.cam.running, !!x.cam.url, x.cam.streaming, x.cam.error]]);
  await listen<ShareState>("share-state", (e) => {
    const was = shareKey(share);
    share = e.payload;
    renderShareStatus();
    // Liste der Geraete neu, aber nicht beim Tippen in ein Feld
    if (shareKey(share) !== was && !(document.activeElement as HTMLElement | null)?.closest?.(".share-options input:not([type=checkbox])")) renderShare();
  });

  // Andocken: gleiche Befehle wie Tray und Ziehen
  dock = snap?.dock ?? "top";
  await listen<string>("dock", (e) => { dock = e.payload; syncSegs(); });
  document.querySelectorAll<HTMLButtonElement>("button[data-dock]").forEach((b) =>
    b.addEventListener("click", () => { dock = b.dataset.dock!; syncSegs(); invoke("dock_set", { dock }).catch(() => {}); }));

  // App
  renderAirpods();
  void renderAudio();
  // Autostart (autostart.rs, Windows-Startliste) und Updates (update.rs, Ergebnis zeigt die Notch)
  const auto = q<HTMLInputElement>(".autostart");
  invoke<boolean>("autostart_get").then((v) => { auto.checked = v; }).catch(() => {});
  auto.addEventListener("change", () => {
    invoke("autostart_set", { on: auto.checked }).catch((e) => { auto.checked = !auto.checked; announce(String(e)); });
  });
  const upd = q<HTMLButtonElement>(".check-updates");
  upd.addEventListener("click", () => {
    upd.disabled = true;
    upd.textContent = "Suche …";
    invoke("check_updates").finally(() => { upd.disabled = false; upd.textContent = "Nach Updates suchen"; });
  });
  getVersion().then((v) => {
    q(".app-version").textContent = `Version ${v}`;
    q(".side-version").textContent = `Version ${v} · Updates und mehr`;
  }).catch(() => {});
  voiceLabel = snap?.voice_key ?? "";
  await listen<string>("voice-key", (e) => { voiceLabel = e.payload; if (!capture) renderShortcuts(); });
  await listen<PadButton[]>("pad-buttons", (e) => onPadButtons(e.payload));
  // Fenster zu oder versteckt: Aufnehmen beenden (sonst bliebe das Kuerzel abgemeldet)
  window.addEventListener("beforeunload", () => stopCapture());
  // Sprachassistent: Weg und Modell
  document.querySelectorAll<HTMLButtonElement>("[data-engine]").forEach((b) => b.addEventListener("click", () => { s.voice.engine = b.dataset.engine === "claude" ? "claude" : "openai"; syncSegs(); commit(); }));
  document.querySelectorAll<HTMLButtonElement>("[data-wake]").forEach((b) => b.addEventListener("click", () => { s.voice.wake = b.dataset.wake === "on"; syncSegs(); commit(); }));
  document.querySelectorAll<HTMLButtonElement>("[data-omodel]").forEach((b) => b.addEventListener("click", () => { s.voice.openaiModel = b.dataset.omodel === "full" ? "full" : "mini"; syncSegs(); commit(); }));
  document.querySelectorAll<HTMLButtonElement>("[data-cmodel]").forEach((b) => b.addEventListener("click", () => {
    const m = b.dataset.cmodel;
    s.voice.claudeModel = m === "sonnet" || m === "opus" ? m : "haiku";
    syncSegs();
    commit();
  }));
  // Jarvis: Programme schon beim Sprechen starten — An laedt das Laya-Modell (laya.rs), Aus loescht es wieder
  type LayaStatus = { want: boolean; state: string; done: number; total: number; message: string };
  const early = (st: LayaStatus) => {
    setSeg("[data-early]", (b) => (b.dataset.early === "on") === st.want);
    const mb = (n: number) => `${Math.round(n / 1e6)} MB`;
    q(".early-status").textContent =
      st.state === "ready" ? "Bereit: Sagst du „Öffne Chrome …“, startet Chrome, noch während du sprichst. Kostet zusätzlich eine OpenAI-Mitschrift (etwa 1,7 Cent pro Minute Sprechzeit)."
      : st.state === "downloading" ? `Lädt das Modell … ${Math.round((100 * st.done) / Math.max(1, st.total))} % von ${mb(st.total)}`
      : st.state === "error" ? `Fehler: ${st.message}`
      : st.state === "missing" ? "Wartet auf den Download …"
      : `Aus. An lädt ein kleines Sprachmodell (${mb(st.total)}), das erkennt, ob du gerade ein Programm öffnen willst. Es läuft auf deiner Grafikkarte.`;
  };
  invoke<LayaStatus>("laya_status").then(early, () => {});
  await listen<LayaStatus>("laya", (e) => early(e.payload));
  document.querySelectorAll<HTMLButtonElement>("[data-early]").forEach((b) => b.addEventListener("click", () => {
    invoke<LayaStatus>(b.dataset.early === "on" ? "laya_install" : "laya_uninstall").then(early, () => {});
  }));
  // Spotify: Client-ID der eigenen Spotify-App, Anmeldung im Browser (spotify.rs)
  type SpStatus = { verbunden: boolean; nutzer: string; client_id: string };
  const spInput = q<HTMLInputElement>(".sp-client"), spStatus = q(".sp-status");
  const spConnect = q<HTMLButtonElement>(".sp-connect"), spDisconnect = q<HTMLButtonElement>(".sp-disconnect");
  const spShow = (st: SpStatus, msg?: string, error = false) => {
    if (st.client_id && !spInput.value) spInput.value = st.client_id;
    spStatus.textContent = msg ?? (st.verbunden ? `Verbunden als ${st.nutzer}.` : "Nicht verbunden.");
    spStatus.classList.toggle("error", error);
    spDisconnect.hidden = !st.verbunden;
  };
  invoke<SpStatus>("spotify_status").then((st) => spShow(st), () => {});
  spConnect.addEventListener("click", async () => {
    spConnect.disabled = true;
    spStatus.textContent = "Anmeldung im Browser …";
    try {
      spShow(await invoke<SpStatus>("spotify_connect", { clientId: spInput.value }));
    } catch (e) {
      spShow({ verbunden: false, nutzer: "", client_id: "" }, String(e), true);
    } finally {
      spConnect.disabled = false;
    }
  });
  spDisconnect.addEventListener("click", async () => spShow(await invoke<SpStatus>("spotify_disconnect")));
  // API-Schluessel (OpenAI, Claude): werden nur hingeschickt (Rust prueft und verschluesselt), nie zurueckgelesen
  type KeyStatus = { source: "env" | "app" | "none"; hint: string | null };
  const keyBox = (pre: string, cmd: string, who: string, envName: string) => {
    const input = q<HTMLInputElement>(`.${pre}-input`), status = q(`.${pre}-status`);
    const save = q<HTMLButtonElement>(`.${pre}-save`), remove = q<HTMLButtonElement>(`.${pre}-remove`);
    const show = (st: KeyStatus, msg?: string, error = false) => {
      status.textContent = msg ?? (st.source === "env" ? `Aus der Umgebungsvariable ${envName} (${st.hint}) – hat Vorrang.`
        : st.source === "app" ? `Gespeichert: ${st.hint}` : "Noch kein Schlüssel hinterlegt.");
      status.classList.toggle("error", error);
      remove.hidden = st.source !== "app";
    };
    let state: KeyStatus = { source: "none", hint: null };
    invoke<KeyStatus>(`${cmd}_status`).then((st) => { state = st; show(st); }).catch(() => {});
    const store = async () => {
      if (!input.value.trim()) { input.focus(); return; }
      save.disabled = true;
      show(state, `Wird bei ${who} geprüft …`);
      try {
        state = await invoke<KeyStatus>(`${cmd}_save`, { key: input.value });
        input.value = "";
        show(state, `Gespeichert: ${state.hint} – der Sprachassistent ist bereit.`);
        announce(`${who}-Schlüssel gespeichert`);
      } catch (e) {
        show(state, String(e), true);
      } finally {
        save.disabled = false;
      }
    };
    save.addEventListener("click", () => void store());
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") void store(); });
    remove.addEventListener("click", async () => {
      state = await invoke<KeyStatus>(`${cmd}_remove`);
      show(state, state.source === "env" ? undefined : "Schlüssel entfernt.");
      announce(`${who}-Schlüssel entfernt`);
    });
  };
  // Kalender: Zugang geht nur an Rust (kalender.rs prueft ihn beim Server und verschluesselt ihn), nie zurueck
  const calUser = q<HTMLInputElement>(".cal-user"), calPass = q<HTMLInputElement>(".cal-pass"), calServer = q<HTMLInputElement>(".cal-server");
  const calSave = q<HTMLButtonElement>(".cal-save"), calRemove = q<HTMLButtonElement>(".cal-remove"), calStatus = q(".cal-status");
  const calShow = async (msg?: string, error = false) => {
    const user = await invoke<string | null>("cal_status").catch(() => null);
    q(".cal-form").hidden = !!user;
    calRemove.hidden = !user;
    calSave.hidden = !!user;
    calStatus.textContent = msg ?? (user ? `Verbunden als ${user}. Die Termine stehen in der Notch unter dem Kalender-Symbol.` : "Noch nicht verbunden.");
    calStatus.classList.toggle("error", error);
  };
  void calShow();
  const calGo = async () => {
    const miss = !calUser.value.trim() ? calUser : !calPass.value.trim() ? calPass : null;
    if (miss) { miss.focus(); return; }
    calSave.disabled = true;
    calStatus.textContent = "Wird geprüft …";
    try {
      await invoke("cal_connect", { server: calServer.value, user: calUser.value, password: calPass.value });
      calPass.value = "";
      await calShow();
      announce("Kalender verbunden");
    } catch (e) {
      await calShow(String(e), true);
    } finally {
      calSave.disabled = false;
    }
  };
  calSave.addEventListener("click", () => void calGo());
  for (const i of [calUser, calPass, calServer]) i.addEventListener("keydown", (e) => { if (e.key === "Enter") void calGo(); });
  calRemove.addEventListener("click", async () => { await invoke("cal_disconnect"); await calShow("Getrennt. Die Termine selbst bleiben, wo sie sind."); });
  q(".cal-apple").addEventListener("click", () => invoke("open", { target: "https://account.apple.com/account/manage" }).catch(() => {}));
  keyBox("key", "voice_key", "OpenAI", "OPENAI_API_KEY");
  keyBox("ckey", "claude_key", "Anthropic", "ANTHROPIC_API_KEY");

  // Fensterknoepfe als Glaspille (gemeinsame Designsprache), Esc schliesst
  const close = () => { getCurrentWindow().close().catch(() => {}); };
  windowControls({ minimize: () => void getCurrentWindow().minimize().catch(() => {}), close, closeTitle: "Schließen (Esc)" });
  glassLight();
  liquid();
  segments(document, ".n-seg, .segmented");
  // Lichtleiste statt Bildlaufleiste
  lightScroller(q(".panel-body"), { insetTop: 8 });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !(e.target as Element).closest?.("input[type=text]")) close(); });

  demoChips();
  renderAll();

  // Beispiel-Timer laeuft rueckwaerts; Musik-Nachlauf und veraltete Werte brauchen ab und zu einen Blick
  setInterval(() => {
    if (mode === "demo" && demoOn.has("timer")) demoTimerLeft = demoTimerLeft > 1 ? demoTimerLeft - 1 : 600;
    refresh();
  }, 1000);
}

main();
