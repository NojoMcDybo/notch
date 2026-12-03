//! iPhone-Bildschirm am PC: Bild und Bedienung mit der Maus, per Kabel (iOS 27+, Entwicklermodus am iPhone).
//!
//! Baut auf pymobiledevice3 auf (doronz88, GPL-3.0). Es ist NICHT Teil der Notch: der Nutzer installiert es
//! selbst; die Notch sucht `pymobiledevice3.exe` (Einstellungen › iPhone, sonst im PATH) und startet mit dem
//! Python daneben `iphone_screen.py` (liegt im Programm, landet im App-Ordner). Das Skript oeffnet die Web-Ansicht
//! nur auf 127.0.0.1; die Notch zeigt sie in einem eigenen Fenster. Fenster zu = Server aus.
//!
//! Beim Start bindet `mounter auto-mount` Apples Entwickler-Abbild ein: es wird fuer das Geraet signiert,
//! dafuer gehen Geraetekennungen an Apple.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use crate::{activities, share};

pub const ACT_ID: &str = "notch:iphone:screen";
const WINDOW: &str = "iphone-screen";
const PORT: u16 = 53320;
const SCRIPT: &str = include_str!("iphone_screen.py");
/// Fensteroberflaeche (nur das iPhone, Menue in Glas); das Skript setzt sie in die Ansicht von pymobiledevice3
const UI: &str = include_str!("iphone_screen_ui.html");

static CHILD: Mutex<Option<Child>> = Mutex::new(None);
static STARTING: Mutex<bool> = Mutex::new(false);

fn exe_name() -> &'static str {
    if cfg!(windows) { "pymobiledevice3.exe" } else { "pymobiledevice3" }
}

/// pymobiledevice3: Pfad aus den Einstellungen (Datei oder ihr Ordner), sonst aus dem PATH
fn tool() -> Option<PathBuf> {
    let set = crate::settings_value("/share/pmd3").and_then(|v| v.as_str().map(|s| s.trim().trim_matches('"').to_string()));
    if let Some(p) = set.filter(|s| !s.is_empty()).map(PathBuf::from) {
        let p = if p.is_dir() { p.join(exe_name()) } else { p };
        return p.is_file().then_some(p);
    }
    std::env::split_paths(&std::env::var_os("PATH")?).map(|d| d.join(exe_name())).find(|p| p.is_file())
}

/// Python der Umgebung, in der pymobiledevice3 liegt (venv: gleicher Ordner wie die exe)
fn python_for(exe: &std::path::Path) -> Option<PathBuf> {
    let dir = exe.parent()?;
    ["python.exe", "python3", "python"].iter().map(|n| dir.join(n)).find(|p| p.is_file())
}

fn command(prog: &std::path::Path) -> Command {
    let mut c = Command::new(prog);
    #[cfg(windows)]
    {
        use crate::win::{CommandExt, CREATE_NO_WINDOW};
        c.creation_flags(CREATE_NO_WINDOW);
    }
    c
}

fn note(app: &AppHandle, text: &str, ttl: Option<u64>) {
    let mut a = share::act(ACT_ID, "iPhone-Bildschirm".into(), text.into());
    a.ttl = ttl;
    activities::upsert(app, a);
}

fn stop() {
    if let Some(mut c) = CHILD.lock().unwrap().take() {
        let _ = c.kill();
        let _ = c.wait();
    }
}

/// Fuer Einstellungen › iPhone
pub fn status(app: &AppHandle) -> Value {
    json!({ "tool": tool().map(|p| p.to_string_lossy().to_string()), "open": app.get_webview_window(WINDOW).is_some() })
}

/// Fenster mit dem iPhone-Bildschirm oeffnen (Server bei Bedarf starten)
pub fn open(app: &AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window(WINDOW) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        return Ok(());
    }
    let exe = tool().ok_or("pymobiledevice3 nicht gefunden: Pfad in Einstellungen › iPhone eintragen")?;
    let py = python_for(&exe).ok_or("Neben pymobiledevice3 liegt kein Python (als venv installieren)")?;
    let udid = crate::iphone::screen_udid()
        .or_else(|| crate::usb::attached().into_iter().next())
        .ok_or("Kein iPhone am Kabel")?;
    let script = app.path().app_data_dir().map_err(|e| e.to_string())?.join("iphone_screen.py");
    std::fs::write(&script, SCRIPT).map_err(|e| e.to_string())?;
    std::fs::write(script.with_file_name("iphone_screen_ui.html"), UI).map_err(|e| e.to_string())?;
    {
        let mut s = STARTING.lock().unwrap();
        if *s {
            return Ok(());
        }
        *s = true;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let r = start(&app, &exe, &py, &script, &udid);
        *STARTING.lock().unwrap() = false;
        match r {
            Ok(()) => {
                activities::remove(&app, ACT_ID);
            }
            Err(e) => {
                stop();
                note(&app, &e, Some(12));
            }
        }
    });
    Ok(())
}

fn start(app: &AppHandle, exe: &std::path::Path, py: &std::path::Path, script: &std::path::Path, udid: &str) -> Result<(), String> {
    stop();
    note(app, "Verbinde (Entwickler-Abbild) …", None);
    let m = command(exe).args(["mounter", "auto-mount", "--udid", udid]).output().map_err(|e| e.to_string())?;
    let log = String::from_utf8_lossy(&m.stderr).to_lowercase();
    if !m.status.success() && !log.contains("already mounted") {
        let last = String::from_utf8_lossy(&m.stderr).lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("").to_string();
        let hint = if log.contains("developer mode") { "Entwicklermodus am iPhone einschalten" } else { "iPhone entsperren und dem PC vertrauen" };
        return Err(format!("{hint} ({})", last.chars().take(120).collect::<String>()));
    }
    note(app, "Starte Bild …", None);
    let child = command(py)
        .arg("-I")
        .arg(script)
        .args(["--udid", udid, "--bind", "127.0.0.1", "--http-port", &PORT.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    *CHILD.lock().unwrap() = Some(child);
    let t = Instant::now();
    loop {
        if std::net::TcpStream::connect_timeout(&([127, 0, 0, 1], PORT).into(), Duration::from_millis(300)).is_ok() {
            break;
        }
        let ended = CHILD.lock().unwrap().as_mut().is_none_or(|c| c.try_wait().ok().flatten().is_some());
        if ended || t.elapsed() > Duration::from_secs(40) {
            return Err("Bild startet nicht (iPhone entsperrt? iOS 27 oder neuer?)".into());
        }
        std::thread::sleep(Duration::from_millis(300));
    }
    let h = app.clone();
    app.run_on_main_thread(move || {
        let url = format!("http://127.0.0.1:{PORT}/");
        let built = tauri::WebviewWindowBuilder::new(&h, WINDOW, tauri::WebviewUrl::External(url.parse().expect("feste Adresse")))
            .title("iPhone")
            // nur das iPhone: ohne Rahmen, durchsichtig; die Seite legt das Fenster um das Bild (set_size),
            // verschoben wird am Griff oben, Schliessen/Minimieren im Menue (capabilities/iphone-screen.json)
            .decorations(false)
            .transparent(true)
            .shadow(false)
            .inner_size(900.0, 440.0)
            .min_inner_size(160.0, 160.0)
            .resizable(true)
            // gleiche Browser-Argumente wie die anderen Fenster (eine WebView2-Umgebung)
            .additional_browser_args(
                "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --autoplay-policy=no-user-gesture-required",
            )
            .build();
        match built {
            Ok(w) => {
                w.on_window_event(|e| {
                    if matches!(e, tauri::WindowEvent::Destroyed) {
                        stop();
                    }
                });
                let _ = w.set_focus();
            }
            Err(e) => {
                stop();
                note(&h, &e.to_string(), Some(10));
            }
        }
    })
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn iphone_screen_open(app: AppHandle) -> Result<(), String> {
    open(&app)
}
