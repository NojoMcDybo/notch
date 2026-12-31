//! Controller-Kuerzel (Windows: XInput, Mac: GameController — funktioniert auch, waehrend ein Spiel vorne ist;
//! Xbox-/PlayStation-Controller und alles, was sich als solcher meldet). RB = R1, RT = R2, rechter Stick = R3.
//!
//! Die Kombinationen sind einstellbar (Einstellungen › App › Controller, settings "/shortcuts/pad"); Standard:
//!   Steuerkreuz links + RB   Notch klein heraus   } nur im Vollbild mit "Im Vollbild: Am Rand";
//!   Steuerkreuz links + RT   Notch aufgeklappt    } nochmal = weg, sonst nach 10 s von selbst
//!   Steuerkreuz links + R3   Sprachassistent: nach 1,5 s Halten hoert er zu, solange gedrueckt (immer)
//! Druecken mehrere Kombinationen gleichzeitig, gewinnt die laengste (L+RB+R3 schlaegt L+RB).
//!
//! Schickt "pad" ("off" | "compact" | "expanded"), "voice-arm" (ms bis zum Zuhoeren, 0 = abgebrochen)
//! und "voice-ptt" (true/false) an die Notch. Beim Aufnehmen im Einstellungsfenster (pad_capture) loest
//! nichts aus; stattdessen geht "pad-buttons" (gedrueckte Tasten) ans Fenster.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter};
#[cfg(windows)]
use windows::Win32::UI::Input::XboxController::{XInputGetState, XINPUT_STATE};

const SHOW_FOR: Duration = Duration::from_secs(10);
/// ab hier zaehlt der Trigger als gedrueckt (0..255)
const TRIGGER: u8 = 100;
/// so lange muss Steuerkreuz links + R3 gehalten werden, bevor der Assistent zuhoert
/// (ein kurzer Druck im Spiel startet ihn nicht)
pub const TALK_AFTER: Duration = Duration::from_millis(1500);
/// ab hier zeigt die Notch den Ladering — ganz kurze Druecke bleiben unsichtbar
const ARM_AFTER: Duration = Duration::from_millis(250);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Off,
    Compact,
    Expanded,
}

impl Mode {
    fn name(self) -> &'static str {
        match self {
            Mode::Off => "off",
            Mode::Compact => "compact",
            Mode::Expanded => "expanded",
        }
    }
}

/// Tasten mit ihren XInput-Bits (Trigger LT/RT kommen getrennt als Wert 0..255)
pub const BUTTONS: [(&str, u16); 14] = [
    ("dpad-up", 0x0001), ("dpad-down", 0x0002), ("dpad-left", 0x0004), ("dpad-right", 0x0008),
    ("start", 0x0010), ("back", 0x0020), ("l3", 0x0040), ("r3", 0x0080),
    ("lb", 0x0100), ("rb", 0x0200), ("a", 0x1000), ("b", 0x2000), ("x", 0x4000), ("y", 0x8000),
];

/// Eine Kombination: alle Tasten gleichzeitig gehalten
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub struct Combo {
    mask: u16,
    lt: bool,
    rt: bool,
}

impl Combo {
    pub fn of(names: &[&str]) -> Self {
        let mut c = Combo::default();
        for n in names {
            match *n {
                "lt" => c.lt = true,
                "rt" => c.rt = true,
                _ => {
                    if let Some((_, b)) = BUTTONS.iter().find(|(k, _)| k == n) {
                        c.mask |= b;
                    }
                }
            }
        }
        c
    }
    fn len(&self) -> u32 {
        self.mask.count_ones() + self.lt as u32 + self.rt as u32
    }
    fn held(&self, buttons: u16, lt: u8, rt: u8) -> bool {
        self.len() >= 2 && buttons & self.mask == self.mask && (!self.lt || lt >= TRIGGER) && (!self.rt || rt >= TRIGGER)
    }
}

/// Die drei einstellbaren Kombinationen
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PadCfg {
    pub voice: Combo,
    pub compact: Combo,
    pub expanded: Combo,
}

impl Default for PadCfg {
    fn default() -> Self {
        PadCfg {
            voice: Combo::of(&["dpad-left", "r3"]),
            compact: Combo::of(&["dpad-left", "rb"]),
            expanded: Combo::of(&["dpad-left", "rt"]),
        }
    }
}

/// Aus den Einstellungen (ungueltige oder zu kurze Eintraege: Standard)
pub fn pad_cfg() -> PadCfg {
    let d = PadCfg::default();
    let v = crate::settings_value("/shortcuts/pad").unwrap_or(serde_json::Value::Null);
    let get = |k: &str, def: Combo| {
        let names: Vec<&str> = v[k].as_array().map(|a| a.iter().filter_map(|x| x.as_str()).collect()).unwrap_or_default();
        let c = Combo::of(&names);
        if (2..=4).contains(&c.len()) { c } else { def }
    };
    PadCfg { voice: get("voice", d.voice), compact: get("compact", d.compact), expanded: get("expanded", d.expanded) }
}

/// Namen der gedrueckten Tasten (fuer das Aufnehmen in den Einstellungen)
pub fn names(buttons: u16, lt: u8, rt: u8) -> Vec<&'static str> {
    let mut out: Vec<&'static str> = BUTTONS.iter().filter(|(_, b)| buttons & b != 0).map(|(n, _)| *n).collect();
    if lt >= TRIGGER {
        out.push("lt");
    }
    if rt >= TRIGGER {
        out.push("rt");
    }
    out
}

/// Was ist gerade gedrueckt? Halten mehrere Kombinationen, zaehlen nur die laengsten.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Pressed {
    pub peek: Mode,
    pub talk: bool,
}

pub fn read(buttons: u16, left_trigger: u8, right_trigger: u8, cfg: &PadCfg) -> Pressed {
    let held = |c: &Combo| c.held(buttons, left_trigger, right_trigger).then(|| c.len()).unwrap_or(0);
    let (v, c, e) = (held(&cfg.voice), held(&cfg.compact), held(&cfg.expanded));
    let top = v.max(c).max(e);
    let peek = if top > 0 && e == top {
        Mode::Expanded
    } else if top > 0 && c == top {
        Mode::Compact
    } else {
        Mode::Off
    };
    Pressed { peek, talk: top > 0 && v == top }
}

/// Einstellungsfenster nimmt gerade eine Kombination auf: nichts ausloesen, Tasten melden
pub static CAPTURE: AtomicBool = AtomicBool::new(false);

#[tauri::command]
pub fn pad_capture(on: bool) {
    CAPTURE.store(on, Ordering::Relaxed);
}

/// Umschalten bei jedem neuen Druck einer Kombination, Ablauf nach SHOW_FOR.
pub struct Toggle {
    mode: Mode,
    until: Option<Instant>,
    held: Mode,
}

impl Toggle {
    pub fn new() -> Self {
        Self { mode: Mode::Off, until: None, held: Mode::Off }
    }

    #[cfg(test)]
    pub fn mode(&self) -> Mode {
        self.mode
    }

    /// Aktuell gedrueckte Kombination; liefert den neuen Modus, falls er sich aendert.
    pub fn update(&mut self, pressed: Mode, now: Instant) -> Option<Mode> {
        let before = self.mode;
        // nur der Moment des Drueckens zaehlt (Festhalten schaltet nicht dauernd um);
        // RB -> RT nachdruecken wechselt von klein auf aufgeklappt
        if pressed != Mode::Off && pressed != self.held {
            self.mode = if self.mode == pressed { Mode::Off } else { pressed };
            self.until = (self.mode != Mode::Off).then(|| now + SHOW_FOR);
        }
        self.held = pressed;
        if self.until.is_some_and(|u| now >= u) {
            self.mode = Mode::Off;
            self.until = None;
        }
        (self.mode != before).then_some(self.mode)
    }

    pub fn reset(&mut self) -> Option<Mode> {
        let before = self.mode;
        *self = Self::new();
        (before != Mode::Off).then_some(Mode::Off)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Talk {
    /// Ladering zeigen: noch so viele ms bis zum Zuhoeren (0 = weg)
    Arm(u64),
    /// Zuhoeren an/aus
    Ptt(bool),
}

/// Halten zum Sprechen mit Vorlauf: erst nach TALK_AFTER geht es los, Loslassen davor bricht ab.
pub struct TalkGate {
    since: Option<Instant>,
    armed: bool,
    on: bool,
}

impl TalkGate {
    pub fn new() -> Self {
        Self { since: None, armed: false, on: false }
    }

    pub fn update(&mut self, held: bool, now: Instant) -> Vec<Talk> {
        let mut out = Vec::new();
        if !held {
            if self.armed {
                out.push(Talk::Arm(0));
            }
            if self.on {
                out.push(Talk::Ptt(false));
            }
            *self = Self::new();
            return out;
        }
        let t = now.saturating_duration_since(*self.since.get_or_insert(now));
        if self.on {
            return out;
        }
        if t >= TALK_AFTER {
            if self.armed {
                self.armed = false;
                out.push(Talk::Arm(0));
            }
            self.on = true;
            out.push(Talk::Ptt(true));
        } else if t >= ARM_AFTER && !self.armed {
            self.armed = true;
            out.push(Talk::Arm((TALK_AFTER - t).as_millis() as u64));
        }
        out
    }
}

/// Zustand eines verbundenen Controllers
pub struct PadState {
    /// Windows: XInput-Platz, Mac: Adresse des Controllers
    pub slot: usize,
    /// Tasten wie XInput-Bits
    pub buttons: u16,
    pub lt: u8,
    pub rt: u8,
    /// linker und rechter Stick, x nach rechts, y nach unten, -1..1
    pub ax: [f32; 4],
}

/// Alle verbundenen Controller
#[cfg(windows)]
struct Pads {
    connected: [bool; 4],
    last_scan: Option<Instant>,
}

#[cfg(windows)]
impl Pads {
    fn new() -> Self {
        Self { connected: [false; 4], last_scan: None }
    }
    fn poll(&mut self) -> Vec<PadState> {
        // nicht verbundene Plaetze nur alle 2 s abfragen (XInput ist dort langsam)
        let scan = self.last_scan.is_none_or(|t| t.elapsed() > Duration::from_secs(2));
        if scan {
            self.last_scan = Some(Instant::now());
        }
        let mut out = Vec::new();
        for (i, c) in self.connected.iter_mut().enumerate() {
            if !*c && !scan {
                continue;
            }
            let mut st = XINPUT_STATE::default();
            *c = unsafe { XInputGetState(i as u32, &mut st) } == 0;
            if *c {
                let g = st.Gamepad;
                let n = |v: i16| (v as f32 / 32767.0).max(-1.0);
                out.push(PadState {
                    slot: i,
                    buttons: g.wButtons.0,
                    lt: g.bLeftTrigger,
                    rt: g.bRightTrigger,
                    ax: [n(g.sThumbLX), -n(g.sThumbLY), n(g.sThumbRX), -n(g.sThumbRY)],
                });
            }
        }
        out
    }
}

#[cfg(target_os = "macos")]
struct Pads;

#[cfg(target_os = "macos")]
impl Pads {
    fn new() -> Self {
        Pads
    }
    /// Alle Controller mit Standard-Belegung, in XInput-Bits uebersetzt (Menue = Start, Optionen = Back)
    fn poll(&mut self) -> Vec<PadState> {
        use objc2_game_controller::{GCController, GCControllerButtonInput};
        let on = |b: &GCControllerButtonInput, bit: u16| if unsafe { b.isPressed() } { bit } else { 0 };
        let level = |b: &GCControllerButtonInput| (unsafe { b.value() }.clamp(0.0, 1.0) * 255.0) as u8;
        let mut out = Vec::new();
        for c in unsafe { GCController::controllers() }.iter() {
            let Some(g) = (unsafe { c.extendedGamepad() }) else { continue };
            unsafe {
                let d = g.dpad();
                let mut b = on(&d.up(), 0x0001) | on(&d.down(), 0x0002) | on(&d.left(), 0x0004) | on(&d.right(), 0x0008);
                b |= on(&g.buttonMenu(), 0x0010) | on(&g.leftShoulder(), 0x0100) | on(&g.rightShoulder(), 0x0200);
                b |= on(&g.buttonA(), 0x1000) | on(&g.buttonB(), 0x2000) | on(&g.buttonX(), 0x4000) | on(&g.buttonY(), 0x8000);
                for (x, bit) in [(g.buttonOptions(), 0x0020), (g.leftThumbstickButton(), 0x0040), (g.rightThumbstickButton(), 0x0080)] {
                    if let Some(x) = x {
                        b |= on(&x, bit);
                    }
                }
                let (l, r) = (g.leftThumbstick(), g.rightThumbstick());
                out.push(PadState {
                    slot: objc2::rc::Retained::as_ptr(&c) as usize,
                    buttons: b,
                    lt: level(&g.leftTrigger()),
                    rt: level(&g.rightTrigger()),
                    ax: [l.xAxis().value(), -l.yAxis().value(), r.xAxis().value(), -r.yAxis().value()],
                });
            }
        }
        out
    }
}

/// Mac: Controller-Eingaben auch bekommen, waehrend eine andere App (das Spiel) vorne ist. Auf dem Hauptfaden aufrufen.
#[cfg(target_os = "macos")]
pub fn mac_background() {
    unsafe { objc2_game_controller::GCController::setShouldMonitorBackgroundEvents(true) };
}

pub fn spawn(app: AppHandle) {
    std::thread::spawn(move || {
        let mut toggle = Toggle::new();
        let mut talk = TalkGate::new();
        let mut pads = Pads::new();
        let mut cards = crate::padcard::Cards::new();
        let mut cfg = pad_cfg();
        let mut cfg_at = Instant::now();
        let mut shown: Vec<&'static str> = Vec::new();
        loop {
            // Einstellungen alle 0,5 s neu lesen (aendern sich selten)
            if cfg_at.elapsed() > Duration::from_millis(500) {
                cfg = pad_cfg();
                cfg_at = Instant::now();
            }
            let capture = CAPTURE.load(Ordering::Relaxed);
            let mut all: Vec<&'static str> = Vec::new();
            let mut pressed = Pressed { peek: Mode::Off, talk: false };
            let states = pads.poll();
            cards.update(&app, &states);
            for &PadState { buttons: b, lt, rt, .. } in &states {
                if capture {
                    for n in names(b, lt, rt) {
                        if !all.contains(&n) {
                            all.push(n);
                        }
                    }
                    continue;
                }
                let p = read(b, lt, rt, &cfg);
                if p.peek != Mode::Off {
                    pressed.peek = p.peek;
                }
                pressed.talk |= p.talk;
            }

            // Aufnehmen: gedrueckte Tasten ans Einstellungsfenster (nur bei Aenderung)
            if capture && all != shown {
                shown = all.clone();
                let _ = app.emit("pad-buttons", &shown);
            } else if !capture {
                shown.clear();
            }

            // Sprachassistent: erst nach 1,5 s Halten zuhoeren, Loslassen weitergeben
            for t in talk.update(pressed.talk, Instant::now()) {
                let _ = match t {
                    Talk::Arm(ms) => app.emit("voice-arm", ms),
                    Talk::Ptt(on) => app.emit("voice-ptt", on),
                };
            }

            // Notch herausholen: nur im Vollbild mit "Am Rand"
            let peek_mode = crate::FULLSCREEN.load(Ordering::Relaxed) && crate::peek_enabled();
            let change = if peek_mode { toggle.update(pressed.peek, Instant::now()) } else { toggle.reset() };
            if let Some(m) = change {
                let _ = app.emit("pad", m.name());
            }

            // ohne Controller selten nachsehen
            std::thread::sleep(Duration::from_millis(if states.is_empty() { 250 } else { 16 }));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    const LEFT: u16 = 0x0004;
    const RB: u16 = 0x0200;
    const R3: u16 = 0x0080;
    const Y: u16 = 0x8000;

    #[test]
    fn kombinationen() {
        let d = PadCfg::default();
        assert_eq!(read(LEFT | RB, 0, 0, &d).peek, Mode::Compact);
        assert_eq!(read(LEFT, 0, 255, &d).peek, Mode::Expanded);
        assert_eq!(read(LEFT | RB, 0, 200, &d).peek, Mode::Expanded, "gleich lang: aufgeklappt gewinnt");
        assert_eq!(read(RB, 0, 255, &d).peek, Mode::Off, "ohne Steuerkreuz links nichts");
        assert_eq!(read(LEFT, 0, 50, &d).peek, Mode::Off, "Trigger nur angetippt");
        assert!(read(LEFT | R3, 0, 0, &d).talk);
        assert!(!read(R3, 0, 0, &d).talk, "R3 allein ist im Spiel oft belegt");
        assert_eq!(read(LEFT | R3, 0, 0, &d).peek, Mode::Off, "Sprechen holt nicht zusaetzlich die Notch");
    }

    #[test]
    fn eigene_kombinationen() {
        // Sprechen: LB + Y, klein: LT + RT
        let c = PadCfg { voice: Combo::of(&["lb", "y"]), compact: Combo::of(&["lt", "rt"]), expanded: Combo::of(&["lt", "rt", "y"]) };
        assert!(read(0x0100 | Y, 0, 0, &c).talk);
        assert_eq!(read(0, 255, 255, &c).peek, Mode::Compact);
        assert_eq!(read(Y, 255, 255, &c).peek, Mode::Expanded, "die laengere Kombination gewinnt");
        assert!(!read(LEFT | R3, 0, 0, &c).talk, "alte Kombination tut nichts mehr");
        assert_eq!(names(LEFT | Y, 0, 200), vec!["dpad-left", "y", "rt"]);
        assert_eq!(Combo::of(&["y"]).len(), 1);
        assert!(!Combo::of(&["y"]).held(Y, 0, 0), "eine Taste allein loest nie aus");
    }

    #[test]
    fn druecken_schaltet_festhalten_nicht() {
        let t0 = Instant::now();
        let mut t = Toggle::new();
        assert_eq!(t.update(Mode::Compact, t0), Some(Mode::Compact));
        assert_eq!(t.update(Mode::Compact, t0 + Duration::from_millis(500)), None, "gehalten");
        assert_eq!(t.update(Mode::Off, t0 + Duration::from_secs(1)), None, "losgelassen");
        assert_eq!(t.update(Mode::Compact, t0 + Duration::from_secs(2)), Some(Mode::Off), "nochmal = weg");
    }

    #[test]
    fn klein_dann_aufgeklappt_und_ablauf() {
        let t0 = Instant::now();
        let mut t = Toggle::new();
        t.update(Mode::Compact, t0);
        assert_eq!(t.update(Mode::Expanded, t0 + Duration::from_millis(300)), Some(Mode::Expanded), "RT nachdruecken");
        t.update(Mode::Off, t0 + Duration::from_secs(1));
        assert_eq!(t.update(Mode::Off, t0 + Duration::from_secs(5)), None);
        assert_eq!(t.update(Mode::Off, t0 + Duration::from_millis(300) + SHOW_FOR), Some(Mode::Off), "nach 10 s weg");
        assert_eq!(t.mode(), Mode::Off);
        assert_eq!(t.reset(), None);
    }

    #[test]
    fn sprechen_erst_nach_anderthalb_sekunden() {
        let t0 = Instant::now();
        let ms = |n: u64| t0 + Duration::from_millis(n);
        let mut g = TalkGate::new();
        assert!(g.update(true, t0).is_empty(), "kurzer Druck: noch nichts");
        assert!(g.update(true, ms(100)).is_empty());
        assert_eq!(g.update(true, ms(300)), vec![Talk::Arm(1200)], "Ladering mit Restzeit");
        assert!(g.update(true, ms(800)).is_empty(), "Ring nur einmal");
        assert_eq!(g.update(true, ms(1500)), vec![Talk::Arm(0), Talk::Ptt(true)]);
        assert!(g.update(true, ms(4000)).is_empty(), "Halten bleibt an");
        assert_eq!(g.update(false, ms(4100)), vec![Talk::Ptt(false)]);
    }

    #[test]
    fn zu_frueh_losgelassen_bricht_ab() {
        let t0 = Instant::now();
        let mut g = TalkGate::new();
        assert!(g.update(true, t0).is_empty());
        assert!(g.update(false, t0 + Duration::from_millis(120)).is_empty(), "Antippen: gar nichts");
        g.update(true, t0 + Duration::from_millis(200));
        assert_eq!(g.update(true, t0 + Duration::from_millis(700)), vec![Talk::Arm(1000)]);
        assert_eq!(g.update(false, t0 + Duration::from_millis(900)), vec![Talk::Arm(0)], "Ring weg, kein Zuhoeren");
        // neuer Anlauf zaehlt von vorn
        g.update(true, t0 + Duration::from_millis(1000));
        assert!(!g.update(true, t0 + Duration::from_millis(2000)).contains(&Talk::Ptt(true)));
        assert!(g.update(true, t0 + Duration::from_millis(2500)).contains(&Talk::Ptt(true)));
    }
}
