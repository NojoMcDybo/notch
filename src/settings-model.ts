/**
 * Einstellungen der kompakten (zugeklappten) Notch: Rangliste + Extras pro Quelle.
 * Rust speichert das Objekt nur (config.json -> "compact") und verteilt Aenderungen per Event
 * "settings" an alle Fenster. Schema, Standardwerte und Pruefung leben hier.
 */

export type SourceId = "glucose" | "music" | "timer" | "clock" | "pulse" | "folio" | "other";

export const SOURCE_IDS: SourceId[] = ["glucose", "music", "timer", "clock", "pulse", "folio", "other"];

export const SOURCES: Record<SourceId, { name: string; from: string; color: string }> = {
  glucose: { name: "Blutzucker", from: "Haze", color: "#ff7971" },
  music: { name: "Musik", from: "Medien des Systems", color: "#30d158" },
  timer: { name: "Timer", from: "Notch", color: "#ffb340" },
  clock: { name: "Spielzeit", from: "Live-Sport (Spiel in der Mitte)", color: "#ff453a" },
  pulse: { name: "Puls", from: "Garmin über Haze, sonst Helio", color: "#ff5a6e" },
  folio: { name: "Folio", from: "Seitenzahl", color: "#f5f5f7" },
  other: { name: "Andere Apps", from: "Live Activities", color: "#64d2ff" },
};

export type CompactSettings = {
  v: 1;
  /** oben = gewinnt den Platz in der kleinen Notch */
  order: SourceId[];
  /** nie in der kleinen Notch (aufgeklappt weiterhin sichtbar) */
  hidden: SourceId[];
  /** wie viele Dinge die kleine Notch gleichzeitig zeigt */
  slots: 1 | 2;
  glucose: { delta: boolean; outOfRangeTop: boolean };
  /** react: Kante der Notch bewegt sich zur Musik — auto = Anteile aus der Musik, manual = layers;
   *  strength 0.5..2 */
  music: { eqBesideCover: boolean; lingerSec: number; react: MusicReact; layers: Layers; strength: number };
  timer: { expand: boolean };
  pulse: { boost: boolean; threshold: number };
  folio: { flash: boolean; flashSec: number };
  /** Vollbild-Programm vorn: hide = weg; peek = weg, Maus an die Kante holt sie kurz raus;
   *  show = bleibt sichtbar, aber durchklickbar (Klicks gehen ans Programm) */
  fullscreen: { mode: FullscreenMode; /** League: Tab halten holt die Notch am Rand heraus */ tab: boolean };
  /** Windows: Karte beim Oeffnen des AirPods-Case (airpods.rs) */
  airpods: { card: boolean };
  /** Windows: Doppelklick-Schutz (prellen.rs): ein zweiter Klick zaehlt erst `ms` nach dem Loslassen */
  mouse: { on: boolean; ms: number };
  /** Audio-Zeile (sonar.rs): Reihenfolge, Beschriftung und Sichtbarkeit der Aus- und Eingaenge; Reihenfolge = Listenreihenfolge */
  audio: { devices: AudioDev[] };
  /** Spiel-Reiter: Programme im Aufraeum-Bereich; auto = beim Start von League aufraeumen, danach Wiederstart anbieten */
  cleanup: CleanCfg;
  /** Live-Sport (sport.rs): Wettbewerbe, Lieblingsteams, wann die Notch aufklappt */
  sport: SportSettings;
  /** eigene Kuerzel (shortcuts.rs, gamepad.rs): Tastatur fuer den Sprachassistenten, Controller-Kombinationen */
  shortcuts: Shortcuts;
  /** iPhone-Austausch (share.rs): LocalSend + Browser-Seite im WLAN */
  share: ShareSettings;
  /** Sprachassistent: OpenAI Realtime (mini oder gross) oder Claude (Sprache rein/raus ueber OpenAI) */
  voice: VoiceSettings;
};

export type VoiceEngine = "openai" | "claude";
export type OpenAIModel = "mini" | "full";
export type ClaudeModel = "haiku" | "sonnet" | "opus";
export const CLAUDE_IDS: Record<ClaudeModel, string> = { haiku: "claude-haiku-5-5", sonnet: "claude-sonnet-5-5", opus: "claude-opus-5-5" };
export type VoiceSettings = {
  engine: VoiceEngine;
  openaiModel: OpenAIModel;
  claudeModel: ClaudeModel;
  /** „Hey Jarvis“: Mikrofon hoert lokal auf das Wort (src/wake/), startet dann den Assistenten */
  wake: boolean;
};

export type ShareSettings = {
  /** aus, bis man es einschaltet: dann lauscht die Notch im lokalen Netz (Port 53317) */
  on: boolean;
  /** die Notch-App auf dem iPhone findet den PC im WLAN von selbst (koppeln.rs) */
  visible: boolean;
  /** Name, unter dem die Notch in LocalSend erscheint (leer = „Notch · PC-Name“) */
  name: string;
  /** Zielordner (leer = Downloads\Notch) */
  folder: string;
  /** Geraete, deren Sendungen ohne Nachfrage angenommen werden */
  trusted: { fp: string; alias: string }[];
  /** pymobiledevice3.exe (oder ihr Ordner) fuer den iPhone-Bildschirm am PC; leer = im PATH suchen */
  pmd3: string;
};

export type SportExpand = "off" | "goals" | "important" | "all";
export const SPORT_EXPAND: SportExpand[] = ["off", "goals", "important", "all"];
export type SportTeam = { key: string; name: string; logo?: string };
export type SportSettings = {
  on: boolean;
  /** Wettbewerbe (ids aus sport.rs, z. B. "bl1", "dfbteam") */
  leagues: string[];
  teams: SportTeam[];
  /** all = alle Spiele der Wettbewerbe, fav = nur Spiele der Lieblingsteams */
  scope: "all" | "fav";
  /** bei welchen Meldungen die Notch kurz aufklappt (Tore / Wichtiges / alles / nie) */
  expand: SportExpand;
  /** Spielstand in der Mitte der kleinen Notch */
  center: boolean;
  /** Ballverlauf auf dem Spielfeld (laedt beim Ansehen jede Ballaktion nach) */
  pitch: boolean;
  /** im Vollbild bei einem Tor kurz den Spielstand zeigen (nicht bei „Ausblenden“) */
  fullscreen: boolean;
};

export type MusicReact = "off" | "auto" | "manual";
export const MUSIC_REACT: MusicReact[] = ["off", "auto", "manual"];
export type Layer = "spikes" | "wave" | "pulse";
export const LAYERS: Layer[] = ["spikes", "wave", "pulse"];
/** welche Stile bei „Eigene“ gleichzeitig laufen */
export type Layers = Record<Layer, boolean>;

/** Controller-Tasten (XInput-Namen, wie gamepad.rs sie kennt) */
export const PAD_BUTTONS = ["dpad-up", "dpad-down", "dpad-left", "dpad-right", "a", "b", "x", "y", "lb", "rb", "lt", "rt", "l3", "r3", "back", "start"] as const;
export type PadButton = (typeof PAD_BUTTONS)[number];
export type PadAction = "voice" | "compact" | "expanded";
export const PAD_ACTIONS: PadAction[] = ["voice", "compact", "expanded"];
export type Shortcuts = {
  /** Tastatur, Format des Global-Shortcut-Plugins ("ctrl+alt+Space"); leer = automatisch das erste freie */
  voiceKey: string;
  /** je Aktion alle Tasten, die gleichzeitig gehalten werden (2 bis 4) */
  pad: Record<PadAction, PadButton[]>;
};

export type FullscreenMode = "hide" | "peek" | "show";
export const FULLSCREEN_MODES: FullscreenMode[] = ["hide", "peek", "show"];

export const DEFAULTS: CompactSettings = {
  v: 1,
  order: ["glucose", "music", "timer", "clock", "pulse", "folio", "other"],
  hidden: [],
  slots: 2,
  glucose: { delta: true, outOfRangeTop: true },
  music: { eqBesideCover: true, lingerSec: 30, react: "off", layers: { spikes: true, wave: false, pulse: true }, strength: 1 },
  timer: { expand: true },
  pulse: { boost: true, threshold: 140 },
  folio: { flash: true, flashSec: 2 },
  fullscreen: { mode: "hide", tab: true },
  airpods: { card: true },
  mouse: { on: false, ms: 40 },
  audio: { devices: [] },
  cleanup: { items: [], auto: false, last: { at: 0, items: [] } },
  sport: { on: true, leagues: ["bl1", "dfbteam"], teams: [], scope: "all", expand: "goals", center: true, pitch: true, fullscreen: true },
  share: { on: false, visible: true, name: "", folder: "", trusted: [], pmd3: "" },
  voice: { engine: "openai", openaiModel: "mini", claudeModel: "haiku", wake: false },
  shortcuts: { voiceKey: "", pad: { voice: ["dpad-left", "r3"], compact: ["dpad-left", "rb"], expanded: ["dpad-left", "rt"] } },
};

/** Puls faellt erst so viele bpm unter der Schwelle wieder zurueck (kein Hin- und Herspringen) */
export const PULSE_HYST = 5;

const num = (v: unknown, lo: number, hi: number, d: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};
/** Programm im Aufraeum-Bereich (cleanup.ts) */
export type CleanCfg = { items: CleanItem[]; auto: boolean; last: CleanLast };
export type CleanItem = { exe: string; name: string };
/** zuletzt beendete Programme mit Zeitpunkt und Pfad zum Wiederstart (bleibt auch nach dem Wiederstart gemerkt) */
export type CleanLast = { at: number; items: (CleanItem & { path: string })[] };
export type AudioDev = { id: string; name: string; label: string; out: boolean; hidden: boolean };
function audioDevs(v: unknown): AudioDev[] {
  const seen = new Set<string>();
  const out: AudioDev[] = [];
  for (const x of Array.isArray(v) ? v : []) {
    const d = obj(x);
    if (typeof d.id !== "string" || !d.id || seen.has(d.id + d.out)) continue;
    seen.add(d.id + d.out);
    out.push({ id: d.id, name: String(d.name ?? "").slice(0, 80), label: String(d.label ?? "").slice(0, 24), out: d.out !== false, hidden: d.hidden === true });
  }
  return out.slice(0, 60);
}
function cleanLast(v: unknown): CleanLast {
  const o = obj(v);
  const items = cleanItems(o.items).map((i, n) => ({ ...i, path: String(obj((o.items as unknown[])[n]).path ?? "").slice(0, 400) }));
  return { at: typeof o.at === "number" && Number.isFinite(o.at) ? o.at : 0, items: items.filter((i) => i.path) };
}
function cleanItems(v: unknown): CleanItem[] {
  const seen = new Set<string>();
  const out: CleanItem[] = [];
  for (const x of Array.isArray(v) ? v : []) {
    const d = obj(x);
    const exe = typeof d.exe === "string" ? d.exe.toLowerCase().slice(0, 120) : "";
    if (!exe.endsWith(".exe") || seen.has(exe)) continue;
    seen.add(exe);
    out.push({ exe, name: String(d.name ?? exe).slice(0, 40) });
  }
  return out.slice(0, 40);
}
const bool = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});

/** Beliebiges (altes, kaputtes, leeres) Objekt -> vollstaendige, gueltige Einstellungen */
export function normalize(raw: unknown): CompactSettings {
  const r = obj(raw);
  const known = (x: unknown): x is SourceId => SOURCE_IDS.includes(x as SourceId);
  const order = (Array.isArray(r.order) ? r.order : []).filter(known);
  const uniq = [...new Set(order)];
  // neue Quellen (spaetere Versionen) an ihrer Standardstelle einfuegen
  for (const id of DEFAULTS.order) if (!uniq.includes(id)) uniq.splice(Math.min(DEFAULTS.order.indexOf(id), uniq.length), 0, id);
  const vo = obj(r.voice);
  const g = obj(r.glucose), m = obj(r.music), t = obj(r.timer), p = obj(r.pulse), f = obj(r.folio), fs = obj(r.fullscreen), sp = obj(r.sport), sh = obj(r.share);
  return {
    v: 1,
    order: uniq,
    hidden: [...new Set((Array.isArray(r.hidden) ? r.hidden : []).filter(known))],
    slots: r.slots === 1 ? 1 : 2,
    glucose: { delta: bool(g.delta, DEFAULTS.glucose.delta), outOfRangeTop: bool(g.outOfRangeTop, DEFAULTS.glucose.outOfRangeTop) },
    music: { eqBesideCover: bool(m.eqBesideCover, DEFAULTS.music.eqBesideCover), lingerSec: num(m.lingerSec, 0, 300, DEFAULTS.music.lingerSec),
      // 0.1.5 kannte nur einen Stil: "spikes" -> Eigene mit Zacken
      react: MUSIC_REACT.includes(m.react as MusicReact) ? (m.react as MusicReact) : LAYERS.includes(m.react as Layer) ? "manual" : DEFAULTS.music.react,
      layers: LAYERS.includes(m.react as Layer)
        ? { spikes: m.react === "spikes", wave: m.react === "wave", pulse: m.react === "pulse" }
        : layers(obj(m.layers)),
      strength: num(m.strength, 0.5, 2, DEFAULTS.music.strength) },
    timer: { expand: bool(t.expand, DEFAULTS.timer.expand) },
    pulse: { boost: bool(p.boost, DEFAULTS.pulse.boost), threshold: Math.round(num(p.threshold, 60, 220, DEFAULTS.pulse.threshold)) },
    folio: { flash: bool(f.flash, DEFAULTS.folio.flash), flashSec: num(f.flashSec, 0.5, 8, DEFAULTS.folio.flashSec) },
    fullscreen: { mode: FULLSCREEN_MODES.includes(fs.mode as FullscreenMode) ? (fs.mode as FullscreenMode) : DEFAULTS.fullscreen.mode, tab: bool(fs.tab, DEFAULTS.fullscreen.tab) },
    sport: sport(sp),
    airpods: { card: bool(obj(r.airpods).card, true) },
    mouse: { on: bool(obj(r.mouse).on, false), ms: num(obj(r.mouse).ms, 10, 100, 40) },
    audio: { devices: audioDevs(obj(r.audio).devices) },
    cleanup: { items: cleanItems(obj(r.cleanup).items), auto: bool(obj(r.cleanup).auto, false), last: cleanLast(obj(r.cleanup).last) },
    shortcuts: shortcuts(obj(r.shortcuts)),
    voice: {
      engine: vo.engine === "claude" ? "claude" : "openai",
      openaiModel: vo.openaiModel === "full" ? "full" : "mini",
      claudeModel: vo.claudeModel === "sonnet" || vo.claudeModel === "opus" ? vo.claudeModel : "haiku",
      wake: vo.wake === true,
    },
    share: {
      on: bool(sh.on, DEFAULTS.share.on),
      visible: bool(sh.visible, DEFAULTS.share.visible),
      name: typeof sh.name === "string" ? sh.name.slice(0, 40) : "",
      folder: typeof sh.folder === "string" ? sh.folder.slice(0, 260) : "",
      trusted: (Array.isArray(sh.trusted) ? sh.trusted : []).map(obj)
        .filter((t) => typeof t.fp === "string" && t.fp)
        .map((t) => ({ fp: String(t.fp).slice(0, 80), alias: typeof t.alias === "string" ? t.alias.slice(0, 40) : "Gerät" }))
        .slice(0, 20),
      pmd3: typeof sh.pmd3 === "string" ? sh.pmd3.slice(0, 400) : "",
    },
  };
}

/** Kuerzel: Tastatur als Text (kurz, nur erlaubte Zeichen); je Controller-Aktion 2 bis 4 bekannte Tasten,
 *  keine zwei Aktionen mit derselben Kombination (sonst Standard) */
function shortcuts(sc: Record<string, unknown>): Shortcuts {
  const key = typeof sc.voiceKey === "string" && /^[A-Za-z0-9+]{0,60}$/.test(sc.voiceKey) ? sc.voiceKey : "";
  const pad = obj(sc.pad);
  const out = {} as Record<PadAction, PadButton[]>;
  for (const a of PAD_ACTIONS) {
    const list = [...new Set((Array.isArray(pad[a]) ? pad[a] : []).filter((b): b is PadButton => PAD_BUTTONS.includes(b as PadButton)))];
    out[a] = list.length >= 2 && list.length <= 4 ? list : [...DEFAULTS.shortcuts.pad[a]];
  }
  const sig = (l: PadButton[]) => [...l].sort().join("+");
  for (const a of PAD_ACTIONS) {
    if (PAD_ACTIONS.some((b) => b !== a && sig(out[b]) === sig(out[a]))) out[a] = [...DEFAULTS.shortcuts.pad[a]];
  }
  return { voiceKey: key, pad: out };
}

function sport(sp: Record<string, unknown>): SportSettings {
  const d = DEFAULTS.sport;
  const id = (x: unknown) => typeof x === "string" && /^[a-z0-9]{2,12}$/.test(x);
  const teams = (Array.isArray(sp.teams) ? sp.teams : [])
    .map(obj)
    .filter((t) => typeof t.key === "string" && t.key && typeof t.name === "string")
    .map((t) => ({ key: String(t.key).slice(0, 40), name: String(t.name).slice(0, 60), ...(typeof t.logo === "string" ? { logo: t.logo.slice(0, 300) } : {}) }));
  return {
    on: bool(sp.on, d.on),
    leagues: Array.isArray(sp.leagues) ? [...new Set(sp.leagues.filter(id) as string[])] : [...d.leagues],
    teams: teams.filter((t, i) => teams.findIndex((x) => x.key === t.key) === i).slice(0, 20),
    scope: sp.scope === "fav" ? "fav" : "all",
    expand: SPORT_EXPAND.includes(sp.expand as SportExpand) ? (sp.expand as SportExpand) : d.expand,
    center: bool(sp.center, d.center),
    pitch: bool(sp.pitch, d.pitch),
    fullscreen: bool(sp.fullscreen, d.fullscreen),
  };
}

/** mindestens ein Stil bleibt an */
function layers(l: Record<string, unknown>): Layers {
  const out = { spikes: bool(l.spikes, DEFAULTS.music.layers.spikes), wave: bool(l.wave, DEFAULTS.music.layers.wave), pulse: bool(l.pulse, DEFAULTS.music.layers.pulse) };
  return out.spikes || out.wave || out.pulse ? out : { ...DEFAULTS.music.layers };
}

export const clone = (s: CompactSettings): CompactSettings => JSON.parse(JSON.stringify(s));
