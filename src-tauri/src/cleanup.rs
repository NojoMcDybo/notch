//! Aufraeumen: Programme im Hintergrund auflisten, beenden und danach wieder starten (Reiter „Spiel“, cleanup.ts).
//! Beenden geht erst hoeflich (WM_CLOSE an alle Fenster, 2 s warten), dann hart ueber den ganzen Prozessbaum, weil
//! Programme im Infobereich sich bei „Schliessen“ oft nur verstecken. Was geschuetzt ist, steht in `PROTECTED`
//! und wird weder angeboten noch beendet (auch nicht auf Zuruf aus dem Frontend).

use serde::Serialize;

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Prog {
    /// Programmname klein, z. B. "whatsapp.exe"
    pub exe: String,
    /// lesbarer Name (Fenstertitel-frei): Dateiname ohne .exe
    pub name: String,
    pub path: String,
    pub mem_mb: u32,
    /// hat ein sichtbares Fenster (sonst nur im Infobereich)
    pub window: bool,
}

#[derive(Serialize, Clone, Debug)]
pub struct Closed {
    pub exe: String,
    pub name: String,
    pub path: String,
    pub ok: bool,
}

/// Nie anbieten, nie beenden. Kleingeschrieben.
const PROTECTED: &[&str] = &[
    // Windows
    "explorer.exe", "dwm.exe", "csrss.exe", "winlogon.exe", "wininit.exe", "services.exe", "lsass.exe", "svchost.exe", "smss.exe",
    "sihost.exe", "ctfmon.exe", "fontdrvhost.exe", "audiodg.exe", "taskmgr.exe", "searchhost.exe", "searchapp.exe",
    "startmenuexperiencehost.exe", "shellexperiencehost.exe", "textinputhost.exe", "runtimebroker.exe", "applicationframehost.exe",
    "securityhealthsystray.exe", "msmpeng.exe", "conhost.exe", "cmd.exe", "powershell.exe", "pwsh.exe", "wudfhost.exe",
    // diese App und ihre Teile
    "notch.exe", "notch-bar.exe", "msedgewebview2.exe",
    // Programme, in denen gerade gearbeitet wird (diese Sitzung laeuft in claude.exe)
    "claude.exe", "windowsterminal.exe", "code.exe", "devenv.exe", "cargo.exe", "rustc.exe",
    // Riot / League / Anti-Cheat
    "league of legends.exe", "leagueclient.exe", "leagueclientux.exe", "leagueclientuxrender.exe", "riotclientservices.exe",
    "riotclientux.exe", "riotclientuxrender.exe", "vgc.exe", "vgtray.exe", "easyanticheat.exe", "beservice.exe", "battleye.exe",
    // Sonar / SteelSeries GG (Audio-Zeile)
    "steelseriesgg.exe", "steelseriesengine.exe", "steelseriesggclient.exe", "steelseriessonar.exe", "steelseriesggsonar.exe",
    // Sicherheit
    "avgui.exe", "avastui.exe", "mbam.exe", "bdagent.exe", "kaspersky.exe",
];

pub fn protected(exe: &str) -> bool {
    let e = exe.to_lowercase();
    PROTECTED.contains(&e.as_str()) || e.starts_with("steelseries")
}

#[cfg(windows)]
mod imp {
    use super::*;
    use std::collections::HashMap;
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    /// (Programmname klein, Prozesskennung, Sitzung, Speicher in KB) aus `tasklist /FO CSV`
    fn tasks() -> Vec<(String, u32, u32, u32)> {
        let out = Command::new("tasklist").args(["/FO", "CSV", "/NH"]).creation_flags(CREATE_NO_WINDOW).output();
        let Ok(o) = out else { return vec![] };
        String::from_utf8_lossy(&o.stdout).lines().filter_map(parse_line).collect()
    }

    pub fn parse_line(l: &str) -> Option<(String, u32, u32, u32)> {
        let f: Vec<&str> = l.trim().trim_matches('"').split("\",\"").collect();
        if f.len() < 5 {
            return None;
        }
        let num = |s: &str| s.chars().filter(char::is_ascii_digit).collect::<String>().parse::<u32>().ok();
        Some((f[0].to_lowercase(), f[1].parse().ok()?, f[3].parse().ok()?, num(f[4]).unwrap_or(0)))
    }

    fn system_path(p: &str) -> bool {
        let l = p.to_lowercase();
        l.starts_with("c:\\windows\\") || l.contains("\\windows\\system32\\") || l.contains("\\windows\\syswow64\\")
    }

    pub fn running() -> Vec<Prog> {
        let windows: Vec<String> = crate::win::top_windows().into_iter().map(|w| w.exe).collect();
        let mut by: HashMap<String, Prog> = HashMap::new();
        for (exe, pid, session, kb) in tasks() {
            if session == 0 || protected(&exe) {
                continue;
            }
            let Some(path) = crate::win::process_path(pid) else { continue };
            if system_path(&path) {
                continue;
            }
            let e = by.entry(exe.clone()).or_insert_with(|| Prog {
                name: exe.trim_end_matches(".exe").to_string(),
                window: windows.contains(&exe),
                path,
                mem_mb: 0,
                exe,
            });
            e.mem_mb += kb / 1024;
        }
        // Rauschen weglassen: nur mit Fenster oder ab 30 MB
        let mut v: Vec<Prog> = by.into_values().filter(|p| p.window || p.mem_mb >= 30).collect();
        v.sort_by_key(|p| std::cmp::Reverse(p.mem_mb));
        v.truncate(60);
        v
    }

    fn alive(exe: &str) -> bool {
        crate::win::process_running(exe)
    }

    pub fn close(exes: &[String]) -> Vec<Closed> {
        let progs = running();
        let mut out = vec![];
        for exe in exes {
            let e = exe.to_lowercase();
            if protected(&e) {
                continue;
            }
            let info = progs.iter().find(|p| p.exe == e);
            let path = info.map(|p| p.path.clone()).unwrap_or_default();
            let name = info.map(|p| p.name.clone()).unwrap_or_else(|| e.trim_end_matches(".exe").to_string());
            if !alive(&e) {
                continue;
            }
            for w in crate::win::top_windows().into_iter().filter(|w| w.exe == e) {
                crate::win::close(w.hwnd);
            }
            for _ in 0..8 {
                if !alive(&e) {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(250));
            }
            if alive(&e) {
                let _ = Command::new("taskkill").args(["/F", "/T", "/IM", &e]).creation_flags(CREATE_NO_WINDOW).output();
                std::thread::sleep(std::time::Duration::from_millis(300));
            }
            out.push(Closed { ok: !alive(&e), exe: e, name, path });
        }
        out
    }

    pub fn start(paths: &[String]) -> u32 {
        let mut n = 0;
        for p in paths {
            let path = std::path::Path::new(p);
            // nur vorhandene .exe-Dateien; Store-Apps (WindowsApps) lassen sich so nicht starten
            if path.extension().is_some_and(|e| e.eq_ignore_ascii_case("exe")) && path.is_file() && !p.to_lowercase().contains("\\windowsapps\\") {
                let mut c = Command::new(path);
                if let Some(d) = path.parent() {
                    c.current_dir(d);
                }
                if c.creation_flags(0x0000_0008 | CREATE_NO_WINDOW).spawn().is_ok() {
                    n += 1;
                }
            }
        }
        n
    }
}

#[cfg(not(windows))]
mod imp {
    use super::*;
    pub fn running() -> Vec<Prog> {
        vec![]
    }
    pub fn close(_: &[String]) -> Vec<Closed> {
        vec![]
    }
    pub fn start(_: &[String]) -> u32 {
        0
    }
}

/// Beobachtet League of Legends (nur mit „Automatisch aufräumen“): meldet „game-mode“ true beim Start, false beim Ende.
/// Ohne die Einstellung wird gar nicht nachgefragt.
#[cfg(windows)]
pub fn spawn_game_watch(app: tauri::AppHandle) {
    use tauri::Emitter;
    std::thread::spawn(move || {
        let mut on = false;
        loop {
            std::thread::sleep(std::time::Duration::from_secs(4));
            let want = crate::settings_value("/cleanup/auto").and_then(|v| v.as_bool()).unwrap_or(false);
            if !want {
                on = false;
                continue;
            }
            let now = crate::win::process_running("League of Legends.exe");
            if now != on {
                on = now;
                let _ = app.emit("game-mode", now);
            }
        }
    });
}

#[tauri::command]
pub async fn cleanup_running() -> Vec<Prog> {
    tauri::async_runtime::spawn_blocking(imp::running).await.unwrap_or_default()
}

#[tauri::command]
pub async fn cleanup_close(exes: Vec<String>) -> Vec<Closed> {
    tauri::async_runtime::spawn_blocking(move || imp::close(&exes)).await.unwrap_or_default()
}

#[tauri::command]
pub async fn cleanup_start(paths: Vec<String>) -> u32 {
    tauri::async_runtime::spawn_blocking(move || imp::start(&paths)).await.unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn geschuetzte_werden_erkannt() {
        assert!(protected("Explorer.exe"));
        assert!(protected("League of Legends.exe"));
        assert!(protected("SteelSeriesGGClient.exe"));
        assert!(protected("notch-bar.exe"));
        assert!(protected("Claude.exe"));
        assert!(!protected("whatsapp.exe"));
    }

    #[cfg(windows)]
    #[test]
    fn tasklist_zeile() {
        let l = r#""chrome.exe","1234","Console","1","123.456 K""#;
        assert_eq!(imp::parse_line(l), Some(("chrome.exe".into(), 1234, 1, 123456)));
        assert_eq!(imp::parse_line(r#""Dienst.exe","4","Services","0","1.000 K""#).map(|t| t.2), Some(0));
        assert!(imp::parse_line("INFO: nichts").is_none());
    }

    /// Echt: nur lesen (kein Beenden)
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn echt_lesen() {
        let v = imp::running();
        for p in &v {
            println!("{:<28} {:>5} MB fenster={} {}", p.exe, p.mem_mb, p.window, p.path);
        }
        assert!(!v.is_empty());
    }
}
