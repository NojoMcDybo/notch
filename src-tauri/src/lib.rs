mod activities;
#[cfg(windows)]
mod airpods;
mod apps;
#[cfg(not(windows))]
#[path = "airpods_stub.rs"]
mod airpods;
#[cfg_attr(target_os = "macos", path = "mac/audio.rs")]
mod audio;
#[cfg_attr(target_os = "macos", path = "mac/autostart.rs")]
mod autostart;
mod clipboard;
#[cfg_attr(windows, path = "clipboard_win.rs")]
#[cfg_attr(target_os = "macos", path = "mac/clipboard.rs")]
mod clipboard_sys;
mod convert;
mod gamepad;
mod padcard;
mod geraete;
#[cfg(windows)]
mod prellen;
mod kalender;
mod ancs;
#[cfg(windows)]
mod cam;
#[cfg(windows)]
mod cam_audio;
#[cfg(not(windows))]
#[path = "cam_stub.rs"]
mod cam;
mod iphone;
mod koppeln;
mod iphone_screen;
#[cfg(windows)]
mod vcam;
mod jarvis;
mod laya;
mod health;
mod health_import;
mod lol;
mod lol_phone;
mod memory;
mod screen;
mod spotify;
#[cfg_attr(target_os = "macos", path = "mac/media.rs")]
mod media;
mod music_style;
mod open;
mod share;
mod cleanup;
mod sonar;
#[cfg(windows)]
mod sonos;
mod shelf;
mod spectrum;
mod sport;
mod shortcuts;
mod thumb;
mod timer;
mod usb;
mod update;
mod voice;
#[cfg(target_os = "macos")]
mod mac {
    pub mod loopback;
    pub mod service;
}
#[cfg_attr(target_os = "macos", path = "mac/win.rs")]
mod win;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde::Deserialize;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewWindow};

/// Fenster ist eine unsichtbare Leinwand; die Notch wird darin gezeichnet.
/// Hoch wie der ganze Monitor: aufgeklappt waechst die Notch mit ihrem Inhalt (ausserhalb der Form klickt man durch).
const WIN_W: f64 = 640.0;

/// Bereich der Notch im Fenster (CSS-Pixel), meldet das Frontend.
/// Nur dort faengt das Fenster die Maus ab, ueberall sonst klickt man durch.
#[derive(Clone, Copy, Deserialize)]
struct Rect {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}
static HIT: Mutex<Rect> = Mutex::new(Rect { x: 0.0, y: 0.0, w: 0.0, h: 0.0 });
/// Kreis des Sprachassistenten: faengt Klicks, zaehlt aber nicht als Hover (oeffnet die Notch nicht)
static BUBBLE: Mutex<Rect> = Mutex::new(Rect { x: 0.0, y: 0.0, w: 0.0, h: 0.0 });
/// AirPods-, Controller- oder Sonos-Karte: wie der Kreis klickbar, ohne die Notch aufzuklappen
static CARD: Mutex<Rect> = Mutex::new(Rect { x: 0.0, y: 0.0, w: 0.0, h: 0.0 });
/// Weg von der Notch zur Sonos-Karte: haelt die Notch aufgeklappt, solange die Maus dorthin unterwegs ist
static KEEP: Mutex<Rect> = Mutex::new(Rect { x: 0.0, y: 0.0, w: 0.0, h: 0.0 });
/// letzte sichtbare Form — im Vollbild meldet das Frontend eine leere; daran misst sich die Kante
static LAST_HIT: Mutex<Rect> = Mutex::new(Rect { x: 0.0, y: 0.0, w: 0.0, h: 0.0 });

#[tauri::command]
fn set_hit_rect(rect: Rect, bubble: Option<Rect>, card: Option<Rect>, keep: Option<Rect>) {
    if rect.w > 0.0 && rect.h > 0.0 {
        *LAST_HIT.lock().unwrap() = rect;
    }
    *HIT.lock().unwrap() = rect;
    *BUBBLE.lock().unwrap() = bubble.unwrap_or(Rect { x: 0.0, y: 0.0, w: 0.0, h: 0.0 });
    *CARD.lock().unwrap() = card.unwrap_or(Rect { x: 0.0, y: 0.0, w: 0.0, h: 0.0 });
    *KEEP.lock().unwrap() = keep.unwrap_or(Rect { x: 0.0, y: 0.0, w: 0.0, h: 0.0 });
}

/// Einstellung "Im Vollbild: Am Rand einblenden" (compact.fullscreen.mode == "peek", Schema im Frontend)
pub(crate) fn peek_enabled() -> bool {
    TAB_HELD.load(Ordering::Relaxed) || settings_value("/fullscreen/mode").and_then(|v| v.as_str().map(|m| m == "peek")).unwrap_or(false)
}

/// Tab wird in League gehalten (Scoreboard): die Notch verhaelt sich dann wie im Modus "Am Rand"
static TAB_HELD: AtomicBool = AtomicBool::new(false);

/// Einstellung "Bei Tab in League am Rand erreichbar" (standardmaessig an)
fn tab_enabled() -> bool {
    settings_value("/fullscreen/tab").and_then(|v| v.as_bool()).unwrap_or(true)
}

/// Letzter Stand der Geraete fuer die Kreise und Karten (src/devices.ts), je Schluessel Ereignis und Inhalt
static DEVICES: Mutex<Vec<(&'static str, &'static str, serde_json::Value)>> = Mutex::new(Vec::new());

/// Stand melden und merken: beim Start hoert die Oberflaeche noch nicht zu und holt ihn sich mit `cards_now`
pub(crate) fn emit_card(app: &AppHandle, key: &'static str, event: &'static str, state: &impl serde::Serialize) {
    let Ok(v) = serde_json::to_value(state) else { return };
    let _ = app.emit(event, &v);
    let mut all = DEVICES.lock().unwrap();
    all.retain(|c| c.0 != key);
    all.push((key, event, v));
}

#[tauri::command]
fn cards_now() -> Vec<(&'static str, serde_json::Value)> {
    DEVICES.lock().unwrap().iter().map(|(_, e, v)| (*e, v.clone())).collect()
}

/// Ein Wert aus den Einstellungen (Schema im Frontend), z. B. "/music/react"
pub(crate) fn settings_value(pointer: &str) -> Option<serde_json::Value> {
    SETTINGS.lock().unwrap().pointer(pointer).cloned()
}

/// Steht der Cursor an der Monitorkante, an der die Notch sitzt, und auf ihrer Hoehe bzw. Breite?
/// `span`: Ausdehnung der Notch entlang der Kante in Bildschirmpixeln (x fuer oben, y fuer seitlich).
fn at_peek_edge(dock: &str, (cx, cy): (f64, f64), (mx, my, mw, _mh): (i32, i32, i32, i32), (a, b): (f64, f64)) -> bool {
    let (mx, my, mw) = (mx as f64, my as f64, mw as f64);
    match dock {
        "left" => cx <= mx + 1.0 && cy >= a && cy <= b,
        "right" => cx >= mx + mw - 2.0 && cy >= a && cy <= b,
        _ => cy <= my + 1.0 && cx >= a && cx <= b,
    }
}

#[tauri::command]
fn snapshot() -> serde_json::Value {
    serde_json::json!({
        "media": media::last(),
        "cover": media::last_cover(),
        "activities": activities::list(),
        "shelf": shelf::shelf_list(),
        "clips": clipboard::list(),
        "port": activities::PORT,
        "fullscreen": FULLSCREEN.load(Ordering::Relaxed),
        "peek": PEEK.load(Ordering::Relaxed),
        "hover": HOVER.load(Ordering::Relaxed),
        "dock": dock(),
        "voice_key": VOICE_KEY.lock().unwrap().clone(),
        "sport": sport::last(),
    })
}

/// Tastenkuerzel fuer den Sprachassistenten, das sich registrieren liess
static VOICE_KEY: Mutex<String> = Mutex::new(String::new());

// Fuer den Fall, dass das Frontend (neu) laedt, nachdem ein Event schon raus ist.
static FULLSCREEN: AtomicBool = AtomicBool::new(false);
/// im Vollbild per Maus an der Kante ausgefahren
static PEEK: AtomicBool = AtomicBool::new(false);
static HOVER: AtomicBool = AtomicBool::new(false);
/// Ein Eingabefeld in der Notch hat den Fokus -> Fenster darf vorne bleiben (Tastatur)
static KEYBOARD: AtomicBool = AtomicBool::new(false);
static HWND: std::sync::atomic::AtomicIsize = std::sync::atomic::AtomicIsize::new(0);

/// Bis zu diesem Zeitpunkt (ms) gibt das Polling den Fokus nicht zurueck — damit eine App,
/// die per Doppelklick nach vorn geholt wird, nicht sofort wieder weggedrueckt wird.
static FOCUS_HOLD: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Doppelklick auf einen Verlauf (z. B. Haze-Graph): die App soll nach vorn kommen.
/// Bewusste Ausnahme zu "ein Klick klaut nie den Fokus". Die Notch erlaubt dem App-Prozess,
/// sich selbst in den Vordergrund zu holen, und legt ein "open"-Ereignis in /events.
/// Die App pollt /events und macht Restore/Show/Activate selbst (klappt auch aus Tray/minimiert).
#[tauri::command]
fn activity_focus_app(id: String) {
    #[cfg(windows)]
    {
        use windows::Win32::UI::WindowsAndMessaging::AllowSetForegroundWindow;
        let pid = activities::get(&id).and_then(|a| a.pid).unwrap_or(u32::MAX); // MAX = ASFW_ANY
        unsafe {
            let _ = AllowSetForegroundWindow(pid);
        }
    }
    FOCUS_HOLD.store(activities::now_ms() + 1200, Ordering::Relaxed);
    activities::push_event(&id, "open");
}

/// Tippen in der Notch: solange `on`, gibt das Polling den Fokus nicht zurueck.
#[tauri::command]
fn keyboard(on: bool) {
    KEYBOARD.store(on, Ordering::Relaxed);
    let h = HWND.load(Ordering::Relaxed);
    if on && h != 0 && win::foreground() != h {
        win::set_foreground(h);
    }
}

/// Cursor in physischen Bildschirmpixeln (wie Fensterpositionen)
#[cfg(windows)]
fn pointer(_app: &AppHandle) -> Option<(i32, i32)> {
    win::cursor()
}
#[cfg(not(windows))]
fn pointer(app: &AppHandle) -> Option<(i32, i32)> {
    app.cursor_position().ok().map(|p| (p.x.round() as i32, p.y.round() as i32))
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Geo {
    wx: i32,
    wy: i32,
    ww: i32,
    wh: i32,
    scale: f64,
    /// Monitor x, y, Breite, Hoehe (physisch)
    mon: (i32, i32, i32, i32),
}

// ---------- Andocken: oben (Standard), links, rechts ----------

/// Fensterbreite beim seitlichen Andocken (logische Pixel); die Hoehe ist dann die ganze Monitorhoehe.
const SIDE_W: f64 = 440.0;
static DOCK: Mutex<String> = Mutex::new(String::new());
/// Fenster neu platzieren (nach Wechsel der Andockseite)
static REPLACE: AtomicBool = AtomicBool::new(false);
static DOCK_DRAG: AtomicBool = AtomicBool::new(false);
static MON: Mutex<(i32, i32, i32, i32)> = Mutex::new((0, 0, 1920, 1080));

fn dock() -> String {
    let d = DOCK.lock().unwrap().clone();
    if d.is_empty() { "top".into() } else { d }
}

fn config_file(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|d| d.join("config.json"))
}

/// Einstellungen der kompakten Anzeige (Rangliste, Extras). Das Schema gehoert dem Frontend
/// (src/settings-model.ts) — Rust speichert es nur und verteilt Aenderungen an alle Fenster.
static SETTINGS: Mutex<serde_json::Value> = Mutex::new(serde_json::Value::Null);
/// Karten in der aufgeklappten Notch: Reihenfolge und weggeklickte (Schema in main.ts, `cards` in config.json)
static CARDS: Mutex<serde_json::Value> = Mutex::new(serde_json::Value::Null);

fn load_config(app: &AppHandle) {
    let Some(f) = config_file(app) else { return };
    let Ok(bytes) = std::fs::read(f) else { return };
    let Ok(v) = serde_json::from_slice::<serde_json::Value>(&bytes) else { return };
    if let Some(d) = v.get("dock").and_then(|d| d.as_str()) {
        if matches!(d, "top" | "left" | "right") {
            *DOCK.lock().unwrap() = d.into();
        }
    }
    if let Some(c) = v.get("compact").filter(|c| c.is_object()) {
        *SETTINGS.lock().unwrap() = c.clone();
    }
    if let Some(c) = v.get("cards").filter(|c| c.is_object()) {
        *CARDS.lock().unwrap() = c.clone();
    }
}

fn save_config(app: &AppHandle) {
    let Some(f) = config_file(app) else { return };
    if let Some(dir) = f.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let compact = SETTINGS.lock().unwrap().clone();
    let cards = CARDS.lock().unwrap().clone();
    let _ = std::fs::write(f, serde_json::json!({ "dock": dock(), "compact": compact, "cards": cards }).to_string());
}

#[tauri::command]
fn cards_get() -> serde_json::Value {
    CARDS.lock().unwrap().clone()
}

/// Reihenfolge / weggeklickte Karten merken (bleibt ueber Neustarts und neue Meldungen der Apps)
#[tauri::command]
fn cards_set(app: AppHandle, cards: serde_json::Value) {
    if !cards.is_object() || cards.to_string().len() > 64 * 1024 {
        return;
    }
    *CARDS.lock().unwrap() = cards;
    save_config(&app);
}

#[tauri::command]
fn settings_get() -> serde_json::Value {
    SETTINGS.lock().unwrap().clone()
}

/// Einstellung aus Rust aendern (z. B. Geraet als vertrauenswuerdig merken), speichern und verteilen
pub(crate) fn settings_update(app: &AppHandle, f: impl FnOnce(&mut serde_json::Value)) {
    let v = {
        let mut s = SETTINGS.lock().unwrap();
        if !s.is_object() {
            *s = serde_json::json!({});
        }
        f(&mut s);
        s.clone()
    };
    save_config(app);
    let _ = app.emit("settings", v);
}

/// Speichern und an alle Fenster schicken (Notch + Einstellungsfenster)
#[tauri::command]
fn settings_set(app: AppHandle, settings: serde_json::Value) {
    if !settings.is_object() {
        return;
    }
    *SETTINGS.lock().unwrap() = settings.clone();
    save_config(&app);
    #[cfg(windows)]
    prellen::apply(&app);
    let _ = app.emit("settings", settings);
}

/// Einstellungen in einem eigenen, normalen Fenster (nicht in der Notch).
/// async, weil Fenster aus synchronen Befehlen unter Windows haengen bleiben koennen.
#[tauri::command]
async fn open_settings(app: AppHandle, tab: Option<String>) -> Result<(), String> {
    // Klick kam aus der Notch: Polling soll den Fokus nicht ans vorige Programm zurueckgeben,
    // waehrend das neue Fenster nach vorn kommt
    FOCUS_HOLD.store(activities::now_ms() + 1500, Ordering::Relaxed);
    show_settings(&app, tab.as_deref()).map_err(|e| e.to_string())
}

/// Einstellungen › System › „Suchen“ (wie im Tray: Ergebnis erscheint in der Notch und in den Einstellungen)
#[tauri::command]
async fn check_updates(app: AppHandle) {
    update::check(&app, true).await;
}

/// Einstellungsfenster: so breit wie das Notch-Fenster und mittig unter der Leiste, damit die Form, die sich aus der
/// Notch loest (detach.ts), genau darauf landet. Masse wie in settings.css.
const SET_W: f64 = 640.0;
const SET_TOP: f64 = 66.0;
/// zuletzt gemeldete Hoehe (CSS-Pixel)
static SET_H: Mutex<f64> = Mutex::new(484.0);

/// Platz unter der Notch: Lage und Groesse in physischen Pixeln
fn settings_home(app: &AppHandle) -> Option<(PhysicalPosition<i32>, PhysicalSize<u32>)> {
    let m = app.primary_monitor().ok()??;
    let (s, h) = (m.scale_factor(), *SET_H.lock().unwrap());
    let w = (SET_W * s).round() as i32;
    let top = if dock() == "top" { SET_TOP * s } else { ((m.size().height as f64 - h * s) / 2.0).max(0.0) };
    let pos = PhysicalPosition::new(m.position().x + (m.size().width as i32 - w) / 2, m.position().y + top.round() as i32);
    Some((pos, PhysicalSize::new(w as u32, (h * s).round() as u32)))
}

/// `tab`: Bereich oder Stelle, die vorn sein soll (z. B. "key" fuer den fehlenden Schluessel)
///
/// Ablauf: Fenster unsichtbar bauen und "settings-open" an die Notch. Die loest die Form aus sich heraus, und sobald
/// auch die Seite steht (`settings_ready`), holt sie das Fenster an deren Stelle (`settings_land`).
pub(crate) fn show_settings(app: &AppHandle, tab: Option<&str>) -> tauri::Result<()> {
    let tab = tab.filter(|t| t.chars().all(|c| c.is_ascii_alphanumeric()));
    if let Some(w) = app.get_webview_window("settings") {
        if let Some(t) = tab {
            let _ = w.eval(format!("window.notchTab && window.notchTab('{t}')"));
        }
        // noch unsichtbar: es loest sich gerade erst aus der Notch und kommt gleich von selbst
        if w.is_visible().unwrap_or(false) {
            let _ = w.unminimize();
            let _ = w.set_focus();
        }
        return Ok(());
    }
    let url = match tab {
        Some(t) => format!("settings.html#{t}"),
        None => "settings.html".into(),
    };
    // gleiche Browser-Argumente wie das Notch-Fenster — sonst lehnt WebView2 die zweite
    // Umgebung ab (alle Fenster teilen sich einen Datenordner)
    let w = tauri::WebviewWindowBuilder::new(app, "settings", tauri::WebviewUrl::App(url.into()))
        .title("Notch – Einstellungen")
        .inner_size(SET_W, *SET_H.lock().unwrap())
        .resizable(false)
        .maximizable(false)
        // die Seite zeichnet die runde schwarze Form selbst; Ziehen übernimmt der Kopf (data-tauri-drag-region)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .visible(false)
        .additional_browser_args(
            "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --autoplay-policy=no-user-gesture-required",
        )
        .build()?;
    if let Some((pos, size)) = settings_home(app) {
        let _ = w.set_position(pos);
        let _ = w.set_size(size);
    }
    let a = app.clone();
    w.on_window_event(move |e| {
        if matches!(e, tauri::WindowEvent::Destroyed) {
            let _ = a.emit("settings-open", false);
        }
    });
    let _ = app.emit("settings-open", true);
    // Meldet sich die Notch nicht, kommt das Fenster trotzdem
    let a = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(5));
        if a.get_webview_window("settings").is_some_and(|w| !w.is_visible().unwrap_or(true)) {
            settings_land(a);
        }
    });
    Ok(())
}

/// Seite steht: Hoehe merken, Notch darf uebergeben
#[tauri::command]
fn settings_ready(app: AppHandle, h: f64) {
    settings_size(app.clone(), h);
    let _ = app.emit("settings-ready", h);
}

/// Fenster so hoch wie sein Inhalt
#[tauri::command]
fn settings_size(app: AppHandle, h: f64) {
    let h = h.clamp(120.0, 2000.0);
    *SET_H.lock().unwrap() = h;
    if let Some(w) = app.get_webview_window("settings") {
        let s = w.scale_factor().unwrap_or(1.0);
        let _ = w.set_size(PhysicalSize::new((SET_W * s).round() as u32, (h * s).round() as u32));
    }
}

/// Die Form ist angekommen: das Fenster uebernimmt
#[tauri::command]
fn settings_land(app: AppHandle) {
    if let Some(w) = app.get_webview_window("settings") {
        FOCUS_HOLD.store(activities::now_ms() + 1500, Ordering::Relaxed);
        let _ = w.show();
        let _ = w.set_focus();
        let _ = app.emit("settings-in", ());
    }
}

/// Zahnrad bei offenem Fenster: die Seite schliesst sich selbst (Aufnahme beenden, dann `settings_close`)
#[tauri::command]
fn settings_shut(app: AppHandle) {
    let _ = app.emit("settings-close", ());
}

/// Schliessen. true: Fenster steht an seinem Platz, die Notch zieht es zurueck und ruft dann `settings_drop`
#[tauri::command]
fn settings_close(app: AppHandle) -> bool {
    let Some(w) = app.get_webview_window("settings") else { return true };
    let near = |a: i32, b: i32| (a - b).abs() <= 2;
    let home = dock() == "top"
        && !FULLSCREEN.load(Ordering::Relaxed)
        && w.outer_position().ok().zip(settings_home(&app)).is_some_and(|(p, (q, _))| near(p.x, q.x) && near(p.y, q.y));
    if home {
        let _ = app.emit("settings-fold", *SET_H.lock().unwrap());
        // zur Sicherheit, falls die Notch nicht antwortet
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(1200));
            let _ = w.destroy();
        });
    }
    home
}

#[tauri::command]
fn settings_drop(app: AppHandle) {
    if let Some(w) = app.get_webview_window("settings") {
        let _ = w.destroy();
    }
}

fn set_dock(app: &AppHandle, d: &str) {
    if !matches!(d, "top" | "left" | "right") {
        return;
    }
    *DOCK.lock().unwrap() = d.into();
    save_config(app);
    REPLACE.store(true, Ordering::Relaxed);
    let _ = app.emit("dock", d);
}

#[tauri::command]
fn dock_set(app: AppHandle, dock: String) {
    set_dock(&app, &dock);
}

/// Notch mit gedrueckter Maus ziehen: solange die Taste unten ist, meldet Rust,
/// welche Kante gerade am naechsten ist; beim Loslassen dockt die Notch dort an.
#[tauri::command]
fn dock_drag_start(app: AppHandle) {
    if DOCK_DRAG.swap(true, Ordering::Relaxed) {
        return;
    }
    std::thread::spawn(move || {
        let (mx, _, mw, _) = *MON.lock().unwrap();
        let mut edge = dock();
        let _ = app.emit("dock-preview", Some(edge.clone()));
        loop {
            std::thread::sleep(Duration::from_millis(16));
            if let Some((cx, _)) = pointer(&app) {
                let rel = (cx - mx) as f64 / mw.max(1) as f64;
                let e = if rel < 0.22 { "left" } else if rel > 0.78 { "right" } else { "top" };
                if e != edge {
                    edge = e.into();
                    let _ = app.emit("dock-preview", Some(edge.clone()));
                }
            }
            if !win::lbutton_down() {
                break;
            }
        }
        let _ = app.emit("dock-preview", None::<String>);
        if edge != dock() {
            set_dock(&app, &edge);
        }
        DOCK_DRAG.store(false, Ordering::Relaxed);
    });
}

/// Fenster an die gewaehlte Kante des Hauptmonitors legen. Nur bewegen, wenn noetig.
fn place(w: &WebviewWindow, prev: Option<Geo>) -> Option<Geo> {
    let m = w.primary_monitor().ok()??;
    let s = m.scale_factor();
    let (mx, my) = (m.position().x, m.position().y);
    let (mw, mh) = (m.size().width as i32, m.size().height as i32);
    *MON.lock().unwrap() = (mx, my, mw, mh);
    let d = dock();
    let ww = ((if d == "top" { WIN_W } else { SIDE_W }) * s).round() as i32;
    let wh = mh;
    let wx = match d.as_str() {
        "left" => mx,
        "right" => mx + mw - ww,
        _ => mx + (mw - ww) / 2,
    };
    let g = Geo { wx, wy: my, ww, wh, scale: s, mon: (mx, my, mw, mh) };
    let (pos, size) = (PhysicalPosition::new(g.wx, g.wy), PhysicalSize::new(ww as u32, wh as u32));
    // Windows (und Wechsel zwischen Monitoren mit anderer Skalierung) aendern Groesse/Lage von selbst, z. B. auf 80 %:
    // dann sitzt die Mitte der Notch nicht mehr in der Bildschirmmitte. Darum gegen das echte Fenster pruefen,
    // nicht nur gegen den letzten Sollwert.
    if prev != Some(g) || w.outer_position().ok() != Some(pos) || w.outer_size().ok() != Some(size) {
        let _ = w.set_size(size);
        let _ = w.set_position(pos);
    }
    Some(g)
}

/// Maus abfragen statt auf Fenster-Events zu warten: das Fenster ist ja meist durchklickbar
/// und bekommt dann gar keine Mausereignisse. ~60x pro Sekunde, kostet praktisch nichts.
fn spawn_pointer(w: WebviewWindow, hwnd: isize) {
    HWND.store(hwnd, Ordering::Relaxed);
    std::thread::spawn(move || {
        let mut geo = place(&w, None)
            .unwrap_or(Geo { wx: 0, wy: 0, ww: 640, wh: 400, scale: 1.0, mon: (0, 0, 1920, 1080) });
        let mut inside_prev = false;
        let mut click_prev = false;
        let mut lbutton_prev = false;
        let mut fs_prev = false;
        let mut league_fg = false;
        let mut tab_prev = false;
        let mut peek = false;
        let mut away_since: Option<std::time::Instant> = None;
        let mut tick: u32 = 0;
        let mut last_fg: isize = 0;
        loop {
            // click_prev (Notch, Kreis oder Karte), nicht inside_prev: sonst macht diese Zeile das Fenster in jeder Runde wieder
            // durchklickbar, solange die Maus nur auf Karte oder Kreis liegt, und deren Knoepfe nehmen kaum Klicks an
            win::enforce(hwnd, !click_prev);
            // Klick auf die Notch soll dem aktuellen Programm nicht den Fokus klauen
            let fg = win::foreground();
            // Mac: vorne ist „die Notch“ auch, wenn das Einstellungsfenster den Fokus hat — das darf ihn behalten
            #[cfg(target_os = "macos")]
            // (nur alle ~250 ms nachfragen: is_focused geht ueber den Hauptfaden)
            let fg = if fg == hwnd && (tick % 15 != 0 || !w.is_focused().unwrap_or(false)) { 0 } else { fg };
            if fg == hwnd {
                let hold = activities::now_ms() < FOCUS_HOLD.load(Ordering::Relaxed);
                if last_fg != 0 && !DOCK_DRAG.load(Ordering::Relaxed) && !KEYBOARD.load(Ordering::Relaxed) && !hold {
                    win::set_foreground(last_fg);
                }
            } else if fg != 0 {
                last_fg = fg;
            }
            if tick % 15 == 0 {
                league_fg = win::foreground_exe() == "league of legends.exe";
                let fs = win::fullscreen_foreground(geo.mon);
                if fs != fs_prev {
                    fs_prev = fs;
                    FULLSCREEN.store(fs, Ordering::Relaxed);
                    let _ = w.emit("fullscreen", fs);
                    if !fs && peek {
                        peek = false;
                        PEEK.store(false, Ordering::Relaxed);
                        let _ = w.emit("peek", false);
                    }
                }
            }
            // Tab in League: nur abfragen, ob die Taste unten ist (nichts abfangen, nichts ins Spiel schicken)
            let tab = league_fg && fs_prev && tab_enabled() && win::key_down(0x09);
            if tab != tab_prev {
                tab_prev = tab;
                TAB_HELD.store(tab, Ordering::Relaxed);
                let _ = w.emit("tab-held", tab);
            }
            if REPLACE.swap(false, Ordering::Relaxed) {
                if let Some(g) = place(&w, None) {
                    geo = g;
                }
            }
            if tick % 30 == 0 && tick > 0 {
                // Aufloesung / Monitore koennen sich aendern
                if let Some(g) = place(&w, Some(geo)) {
                    geo = g;
                }
            }
            tick = tick.wrapping_add(1);

            let (wx, wy, s) = (geo.wx, geo.wy, geo.scale);
            let cursor = pointer(w.app_handle());
            // Vollbild: Maus an die Kante, wo die Notch sitzt -> ausfahren; weg davon -> wieder rein
            let at_edge = fs_prev
                && cursor.is_some_and(|(cx, cy)| {
                    let d = dock();
                    let r = *LAST_HIT.lock().unwrap();
                    let margin = 24.0 * s;
                    let span = match (d.as_str(), r.w > 0.0) {
                        ("left" | "right", true) => (wy as f64 + r.y * s - margin, wy as f64 + (r.y + r.h) * s + margin),
                        (_, true) => (wx as f64 + r.x * s - margin, wx as f64 + (r.x + r.w) * s + margin),
                        // noch nie sichtbar gewesen: Mitte des Fensters
                        ("left" | "right", false) => (wy as f64 + geo.wh as f64 / 2.0 - 150.0 * s, wy as f64 + geo.wh as f64 / 2.0 + 150.0 * s),
                        (_, false) => (wx as f64 + geo.ww as f64 / 2.0 - 150.0 * s, wx as f64 + geo.ww as f64 / 2.0 + 150.0 * s),
                    };
                    at_peek_edge(&d, (cx as f64, cy as f64), geo.mon, span)
                });
            if at_edge && !peek && peek_enabled() {
                peek = true;
                away_since = None;
                PEEK.store(true, Ordering::Relaxed);
                let _ = w.emit("peek", true);
            }
            let within = |r: Rect, pad: f64| match cursor {
                Some((cx, cy)) => {
                    let l = wx as f64 + (r.x - pad) * s;
                    let rr = wx as f64 + (r.x + r.w + pad) * s;
                    let t = wy as f64 + (r.y - pad) * s;
                    let b = wy as f64 + (r.y + r.h + pad) * s;
                    let (cx, cy) = (cx as f64, cy as f64);
                    r.w > 0.0 && cx >= l && cx <= rr && cy >= t && cy <= b
                }
                None => false,
            };
            let inside = (!fs_prev || peek) && (within(*HIT.lock().unwrap(), 6.0) || within(*KEEP.lock().unwrap(), 0.0));
            let on_bubble = within(*BUBBLE.lock().unwrap(), 2.0) || within(*CARD.lock().unwrap(), 2.0);
            if peek && fs_prev {
                if inside || at_edge {
                    away_since = None;
                } else if away_since.get_or_insert_with(std::time::Instant::now).elapsed() > Duration::from_millis(400) {
                    peek = false;
                    PEEK.store(false, Ordering::Relaxed);
                    let _ = w.emit("peek", false);
                }
            }
            // Klicks fangen: Notch oder Kreis; Hover (Notch aufklappen): nur die Notch
            if (inside || on_bubble) != click_prev {
                click_prev = inside || on_bubble;
                win::enforce(hwnd, !click_prev);
                #[cfg(not(windows))]
                let _ = w.set_ignore_cursor_events(!click_prev);
            }
            // Klick neben die Notch: das Frontend schliesst, was sie ohne Maus offen haelt (Fehlermeldung, Hinweis)
            let lbutton = win::lbutton_down();
            if lbutton && !lbutton_prev && !inside && !on_bubble {
                let _ = w.emit("outside-click", ());
            }
            lbutton_prev = lbutton;
            if inside != inside_prev {
                inside_prev = inside;
                HOVER.store(inside, Ordering::Relaxed);
                let _ = w.emit("hover", inside);
            }
            std::thread::sleep(Duration::from_millis(16));
        }
    });
}

/// macOS: kein Dock-Symbol, Fenster ueber der Menueleiste (sonst laege die Notch darunter), auf allen
/// Schreibtischen und neben Vollbild-Apps, durchklickbar bis die Maus auf der Notch ist.
#[cfg(target_os = "macos")]
fn mac_overlay(app: &mut tauri::App, w: &WebviewWindow) {
    use objc2::runtime::AnyObject;
    app.set_activation_policy(tauri::ActivationPolicy::Accessory);
    let _ = w.set_ignore_cursor_events(true);
    gamepad::mac_background();
    mac::service::register(app.handle());
    if let Ok(ns) = w.ns_window() {
        let ns = ns as *mut AnyObject;
        // NSStatusWindowLevel (25) liegt ueber der Menueleiste (24)
        const LEVEL: isize = 25;
        // CanJoinAllSpaces | Stationary | IgnoresCycle | FullScreenAuxiliary
        const BEHAVIOR: usize = 1 | 16 | 64 | 256;
        unsafe {
            let _: () = objc2::msg_send![ns, setLevel: LEVEL];
            let _: () = objc2::msg_send![ns, setCollectionBehavior: BEHAVIOR];
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
/// `notch-bar.exe --vcam-setup` (mit Administratorrechten gestartet): Rueckgabe = Exitcode
pub fn vcam_setup() -> i32 {
    #[cfg(windows)]
    {
        return match vcam::system_install() {
            Ok(()) => 0,
            Err(e) => {
                eprintln!("[notch] vcam-setup: {e}");
                1
            }
        };
    }
    #[cfg(not(windows))]
    1
}

pub fn run() {
    tauri::Builder::default()
        // Vorschau der iPhone-Kamera in der Notch (camcard.ts): neuestes JPEG je Geraet, ohne Umweg ueber Befehle
        .register_asynchronous_uri_scheme_protocol("camprev", |_ctx, req, responder| cam::preview_protocol(req, responder))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_drag::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(
            // Tastenkuerzel (shortcuts.rs): Sprachassistent an/aus — egal, welches Programm vorne ist
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, ev| {
                    if ev.state == tauri_plugin_global_shortcut::ShortcutState::Pressed {
                        let _ = app.emit("voice-toggle", ());
                    }
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            set_hit_rect,
            snapshot,
            dock_set,
            dock_drag_start,
            settings_get,
            settings_set,
            cards_get,
            cards_set,
            open_settings,
            settings_ready,
            settings_size,
            settings_land,
            settings_close,
            settings_shut,
            settings_drop,
            apps::apps_installed,
            check_updates,
            autostart::autostart_get,
            autostart::autostart_set,
            voice::voice_ready,
            voice::voice_setup,
            voice::voice_token,
            voice::voice_key_status,
            voice::voice_key_save,
            voice::voice_key_remove,
            voice::claude_key_status,
            voice::claude_key_save,
            voice::claude_key_remove,
            voice::claude_messages,
            voice::voice_stt,
            voice::voice_tts,
            media::media_control,
            media::media_seek,
            media::media_focus,
            media::media_next_source,
            audio::volume_get,
            audio::volume_set,
            audio::volume_mute,
            activities::dismiss_activity,
            activities::activity_open,
            activities::activity_action,
            activities::activity_input,
            activity_focus_app,
            keyboard,
            clipboard::clip_list,
            clipboard::clip_copy,
            clipboard::clip_remove,
            clipboard::clip_clear,
            clipboard::clip_to_shelf,
            open::open,
            iphone::open_messenger,
            timer::timer_start,
            timer::pomo_start,
            thumb::thumb,
            jarvis::jarvis_app,
            jarvis::jarvis_window,
            jarvis::jarvis_page,
            jarvis::jarvis_video,
            screen::screen_read,
            screen::screen_click,
            screen::screen_type,
            screen::screen_key,
            screen::screen_shot,
            lol::lol_queue,
            memory::memory_get,
            memory::memory_set,
            memory::memory_delete,
            memory::discord_channel,
            memory::memory_learn,
            spotify::spotify_status,
            spotify::spotify_connect,
            spotify::spotify_disconnect,
            spotify::spotify_library,
            spotify::spotify_play,
            jarvis::jarvis_hint,
            jarvis::jarvis_keywords,
            jarvis::jarvis_undo,
            laya::laya_status,
            laya::laya_install,
            laya::laya_uninstall,
            shelf::shelf_list,
            shelf::shelf_add,
            shelf::shelf_remove,
            shelf::shelf_clear,
            shelf::reveal,
            shelf::drag_icon,
            convert::convert_targets,
            convert::convert,
            convert::ffmpeg_available,
            sport::sport_watch,
            sport::sport_leagues,
            sport::sport_teams,
            sport::arena_installed,
            shortcuts::shortcut_set,
            shortcuts::shortcut_pause,
            gamepad::pad_capture,
            padcard::pad_watch,
            padcard::pad_buzz,
            padcard::pad_off,
            padcard::pad_nexus,
            cards_now,
            geraete::device_watch,
            geraete::device_set,
            kalender::cal_status,
            kalender::cal_connect,
            kalender::cal_disconnect,
            kalender::cal_load,
            kalender::cal_put,
            kalender::cal_delete,
            share::share_status,
            share::share_qr,
            share::share_offer,
            share::share_send,
            iphone::iphone_setup,
            iphone::iphone_unpair,
            iphone::iphone_offer,
            iphone::iphone_push,
            iphone::iphone_sendto,
            iphone_screen::iphone_screen_open,
            ancs::ancs_set,
            cam::cam_set,
            cam::cam_setup,
            cam::cam_sources,
            cam::cam_live,
            cam::cam_config,
            airpods::airpods_connect,
            sonar::sonar_state,
            sonar::sonar_output,
            sonar::sonar_mic,
            cleanup::cleanup_running,
            cleanup::cleanup_close,
            cleanup::cleanup_start,
            sonar::sonos_rooms,
            sonar::sonos_group,
            sonar::sonos_set,
            airpods::airpods_release
        ])
        .setup(|app| {
            shelf::load(app.handle());
            load_config(app.handle());
            let w = app.get_webview_window("notch").expect("Fenster 'notch' fehlt");
            place(&w, None);
            #[cfg(windows)]
            let hwnd = w.hwnd().map(|h| h.0 as isize).unwrap_or(0);
            // Mac: die eigene pid (win.rs arbeitet dort mit Apps statt Fenstern)
            #[cfg(not(windows))]
            let hwnd = std::process::id() as isize;
            win::enforce(hwnd, true);
            win::show_noactivate(hwnd);
            #[cfg(windows)]
            let _ = w.with_webview(|wv| voice::allow_microphone(wv.controller()));
            #[cfg(target_os = "macos")]
            mac_overlay(app, &w);
            // Tastenkuerzel des Sprachassistenten: eigenes aus den Einstellungen, sonst das erste freie
            shortcuts::init(app.handle());

            let settings = MenuItem::with_id(app, "settings", "Einstellungen …", true, None::<&str>)?;
            let sep0 = PredefinedMenuItem::separator(app)?;
            let top = MenuItem::with_id(app, "dock:top", "Oben andocken", true, None::<&str>)?;
            let left = MenuItem::with_id(app, "dock:left", "Links andocken", true, None::<&str>)?;
            let right = MenuItem::with_id(app, "dock:right", "Rechts andocken", true, None::<&str>)?;
            let sep = PredefinedMenuItem::separator(app)?;
            let updates = MenuItem::with_id(app, "updates", "Nach Updates suchen", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Notch beenden", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&settings, &sep0, &top, &left, &right, &sep, &updates, &quit])?;
            TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("Notch")
                .menu(&menu)
                .on_menu_event(|app, e| {
                    let id = e.id().as_ref();
                    if id == "quit" {
                        app.exit(0);
                    } else if id == "settings" {
                        // nicht direkt im Menue-Handler bauen (WebView2 haengt sonst, wry#583)
                        let app = app.clone();
                        tauri::async_runtime::spawn(async move {
                            let _ = show_settings(&app, None);
                        });
                    } else if id == "updates" {
                        let app = app.clone();
                        tauri::async_runtime::spawn(async move { update::check(&app, true).await });
                    } else if let Some(d) = id.strip_prefix("dock:") {
                        set_dock(app, d);
                    }
                })
                .build(app)?;

            media::spawn(app.handle().clone());
            activities::spawn(app.handle().clone());
            timer::spawn(app.handle().clone());
            laya::spawn(app.handle().clone());
            screen::spawn();
            audio::spawn_meter(app.handle().clone());
            #[cfg(windows)]
            cleanup::spawn_game_watch(app.handle().clone());
            #[cfg(windows)]
            autostart::migrate();
            spawn_pointer(w, hwnd);
            clipboard::spawn(app.handle().clone());
            update::spawn(app.handle().clone());
            spectrum::spawn(app.handle().clone());
            gamepad::spawn(app.handle().clone());
            geraete::spawn(app.handle().clone());
            #[cfg(windows)]
            prellen::apply(app.handle());
            sport::spawn(app.handle().clone());
            thumb::spawn();
            share::spawn(app.handle().clone());
            iphone::spawn(app.handle().clone());
            koppeln::spawn();
            ancs::spawn(app.handle().clone());
            cam::spawn(app.handle().clone());
            airpods::spawn(app.handle().clone());
            lol_phone::spawn(app.handle().clone());
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("Notch konnte nicht starten");
}

#[cfg(test)]
mod tests {
    use super::at_peek_edge;

    const MON: (i32, i32, i32, i32) = (0, 0, 1920, 1080);

    #[test]
    fn oben_nur_ganz_oben_und_ueber_der_notch() {
        let span = (760.0, 1160.0);
        assert!(at_peek_edge("top", (960.0, 0.0), MON, span));
        assert!(at_peek_edge("top", (760.0, 1.0), MON, span));
        assert!(!at_peek_edge("top", (960.0, 3.0), MON, span), "knapp unter der Kante");
        assert!(!at_peek_edge("top", (300.0, 0.0), MON, span), "Kante, aber nicht bei der Notch");
    }

    #[test]
    fn seitlich_und_zweiter_monitor() {
        let span = (340.0, 740.0);
        assert!(at_peek_edge("left", (0.0, 540.0), MON, span));
        assert!(!at_peek_edge("left", (1919.0, 540.0), MON, span));
        assert!(at_peek_edge("right", (1919.0, 540.0), MON, span));
        assert!(!at_peek_edge("right", (1919.0, 100.0), MON, span));
        // rechter Monitor (x ab 1920), Notch oben
        assert!(at_peek_edge("top", (2880.0, 0.0), (1920, 0, 2560, 1440), (2680.0, 3080.0)));
    }
}
