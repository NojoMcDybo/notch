//! Welche Apps, die sich an die Notch haengen, sind installiert? (Einstellungen › Apps)
//! Windows: Liste der installierten Programme (…\CurrentVersion\Uninstall), Mac: Programme-Ordner.

use std::collections::HashMap;

/// Kennung im Fenster -> Anzeigename
const APPS: [(&str, &str); 6] =
    [("haze", "Haze"), ("helio", "Helio"), ("folio", "Folio"), ("kursbuch", "Kursbuch"), ("arena", "Arena"), ("vantage", "Vantage")];

/// Kennung -> Programmdatei, die `open` startet oder nach vorn holt
#[tauri::command]
pub async fn apps_installed() -> HashMap<&'static str, String> {
    find()
}

#[cfg(target_os = "macos")]
fn find() -> HashMap<&'static str, String> {
    let home = std::env::var("HOME").unwrap_or_default();
    APPS.iter()
        .filter_map(|(id, name)| {
            [format!("/Applications/{name}.app"), format!("{home}/Applications/{name}.app")]
                .into_iter()
                .find(|p| std::path::Path::new(p).exists())
                .map(|p| (*id, p))
        })
        .collect()
}

#[cfg(any(windows, test))]
/// "Haze 1.3.0" ist Haze, "Arena Breakout" nicht: nach dem Namen darf nur noch eine Version kommen
fn app_id(display: &str) -> Option<&'static str> {
    APPS.iter()
        .find(|(_, name)| {
            display.strip_prefix(name).is_some_and(|r| r.is_empty() || (r.starts_with(' ') && r[1..].starts_with(|c: char| c.is_ascii_digit())))
        })
        .map(|(id, _)| *id)
}

#[cfg(any(windows, test))]
/// DisplayIcon: `"C:\…\arena.exe"` oder `C:\…\Haze.exe,0`
fn exe_of(icon: &str) -> Option<String> {
    let p = icon.trim().trim_matches('"');
    let end = p.to_lowercase().rfind(".exe")? + 4;
    p.get(..end).map(str::to_string)
}

#[cfg(windows)]
fn find() -> HashMap<&'static str, String> {
    use windows::core::{w, HSTRING, PCWSTR, PWSTR};
    use windows::Win32::System::Registry::{
        RegCloseKey, RegEnumKeyExW, RegGetValueW, RegOpenKeyExW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, RRF_RT_REG_SZ,
    };
    const PATHS: [(HKEY, PCWSTR); 3] = [
        (HKEY_CURRENT_USER, w!("Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall")),
        (HKEY_LOCAL_MACHINE, w!("Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall")),
        (HKEY_LOCAL_MACHINE, w!("Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall")),
    ];
    let text = |root: HKEY, sub: &HSTRING, name: PCWSTR| {
        let mut buf = [0u16; 1024];
        let mut len = (buf.len() * 2) as u32;
        unsafe { RegGetValueW(root, sub, name, RRF_RT_REG_SZ, None, Some(buf.as_mut_ptr() as *mut _), Some(&mut len)) }
            .is_ok()
            .then(|| String::from_utf16_lossy(&buf[..(len as usize / 2).min(buf.len())]).trim_end_matches('\0').to_string())
    };
    let mut out = HashMap::new();
    for (root, path) in PATHS {
        let mut k = HKEY::default();
        if unsafe { RegOpenKeyExW(root, path, Some(0), KEY_READ, &mut k) }.is_err() {
            continue;
        }
        for i in 0.. {
            let mut name = [0u16; 256];
            let mut len = name.len() as u32;
            if unsafe { RegEnumKeyExW(k, i, Some(PWSTR(name.as_mut_ptr())), &mut len, None, None, None, None) }.is_err() {
                break;
            }
            let sub = HSTRING::from_wide(&name[..len as usize]);
            let Some(id) = text(k, &sub, w!("DisplayName")).and_then(|n| app_id(&n)) else { continue };
            if let Some(exe) = text(k, &sub, w!("DisplayIcon")).and_then(|v| exe_of(&v)).filter(|p| std::path::Path::new(p).is_file()) {
                out.entry(id).or_insert(exe);
            }
        }
        unsafe {
            let _ = RegCloseKey(k);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nur_die_eigenen_apps() {
        assert_eq!(app_id("Haze 1.3.0"), Some("haze"));
        assert_eq!(app_id("Arena"), Some("arena"));
        assert_eq!(app_id("Arena Breakout"), None);
        assert_eq!(app_id("Folio Ü"), None);
    }

    #[test]
    fn programmdatei_aus_dem_symbol() {
        assert_eq!(exe_of("\"C:\\Users\\x\\Arena\\arena.exe\"").as_deref(), Some("C:\\Users\\x\\Arena\\arena.exe"));
        assert_eq!(exe_of("C:\\Programme\\Haze\\Haze.exe,0").as_deref(), Some("C:\\Programme\\Haze\\Haze.exe"));
        assert_eq!(exe_of("C:\\Programme\\Haze\\haze.ico"), None);
    }
}
