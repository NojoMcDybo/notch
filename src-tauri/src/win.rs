//! Duenne Win32-Helfer: Cursor, Vollbild-Erkennung, Overlay-Fensterstil, Apps nach vorn holen.

pub use std::os::windows::process::CommandExt;
use std::process::Command;

use windows::core::{BOOL, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, POINT, RECT};
use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON};
use windows::Win32::System::Threading::{
    AttachThreadInput, GetCurrentThreadId, OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::WindowsAndMessaging::{
    AllowSetForegroundWindow, BringWindowToTop, EnumWindows, GetClassNameW, GetCursorPos, GetForegroundWindow, GetWindow, GetWindowLongPtrW,
    GetWindowRect, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible, IsZoomed,
    PostMessageW, SetForegroundWindow, SetWindowLongPtrW, ShowWindow, GWL_EXSTYLE, GWL_STYLE, GW_OWNER, SW_RESTORE,
    WM_CLOSE, WS_CAPTION,
    SW_SHOWNOACTIVATE, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT,
};

pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub fn foreground() -> isize {
    unsafe { GetForegroundWindow().0 as isize }
}

/// Fokus zurueckgeben. WebView2 aktiviert das Notch-Fenster beim Klick trotz WS_EX_NOACTIVATE;
/// wir geben den Fokus sofort an das Programm zurueck, in dem man vorher war (Spiel, Editor …).
pub fn set_foreground(h: isize) {
    unsafe {
        let _ = SetForegroundWindow(HWND(h as *mut core::ffi::c_void));
    }
}

/// Linke Maustaste gerade gedrueckt? (auch ausserhalb unseres Fensters)
pub fn lbutton_down() -> bool {
    unsafe { (GetAsyncKeyState(VK_LBUTTON.0 as i32) as u16 & 0x8000) != 0 }
}

/// Taste (virtueller Tastencode) gerade gedrueckt? Nur abgefragt, nichts abgefangen oder verschickt.
pub fn key_down(vk: i32) -> bool {
    unsafe { (GetAsyncKeyState(vk) as u16 & 0x8000) != 0 }
}

/// Programmname (klein, ohne Pfad) des Vordergrundfensters, z. B. "league of legends.exe"
pub fn foreground_exe() -> String {
    unsafe {
        let mut pid = 0u32;
        GetWindowThreadProcessId(GetForegroundWindow(), Some(&mut pid));
        process_path(pid).and_then(|p| p.rsplit('\\').next().map(str::to_lowercase)).unwrap_or_default()
    }
}

/// Cursor in physischen Bildschirmpixeln.
pub fn cursor() -> Option<(i32, i32)> {
    let mut p = POINT::default();
    unsafe { GetCursorPos(&mut p).ok()? };
    Some((p.x, p.y))
}

/// true, wenn das Vordergrundfenster den ganzen Monitor bedeckt (Spiel, Video, F11-Browser).
/// Bewusst NICHT SHQueryUserNotificationState: das meldet auch bei Wallpaper Engine & Co.
/// dauerhaft "busy". Vollbild erkennen wir an: deckt den ganzen Monitor UND hat keine
/// Titelleiste (Browser-Vollbild und Spiele entfernen sie; ein maximiertes Fenster bei
/// automatisch ausgeblendeter Taskleiste behaelt sie und zaehlt deshalb nicht).
pub fn fullscreen_foreground(mon: (i32, i32, i32, i32)) -> bool {
    unsafe {
        let fg = GetForegroundWindow();
        if fg.0.is_null() {
            return false;
        }
        let style = GetWindowLongPtrW(fg, GWL_STYLE) as u32;
        if style & WS_CAPTION.0 == WS_CAPTION.0 && IsZoomed(fg).as_bool() {
            return false;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(fg, Some(&mut pid));
        if pid == std::process::id() {
            return false;
        }
        let mut cls = [0u16; 64];
        let n = GetClassNameW(fg, &mut cls) as usize;
        let cls = String::from_utf16_lossy(&cls[..n]);
        if matches!(cls.as_str(), "Progman" | "WorkerW" | "Shell_TrayWnd" | "Shell_SecondaryTrayWnd") {
            return false;
        }
        let mut r = RECT::default();
        if GetWindowRect(fg, &mut r).is_err() {
            return false;
        }
        let (mx, my, mw, mh) = mon;
        r.left <= mx && r.top <= my && r.right >= mx + mw && r.bottom >= my + mh
    }
}

/// Erweiterte Fensterstile erzwingen:
/// - NOACTIVATE: Klick auf Play klaut dem aktuellen Programm nicht den Fokus
/// - TOOLWINDOW: nicht in Alt-Tab
/// - TRANSPARENT (+LAYERED): Maus faellt durch, solange sie nicht auf der Notch ist
/// Tauri/tao schreibt den Stil bei manchen Ereignissen neu, deshalb wird das in jeder
/// Runde geprueft und nur bei Abweichung gesetzt (ein billiger Systemaufruf).
pub fn enforce(raw: isize, click_through: bool) {
    let hwnd = HWND(raw as *mut core::ffi::c_void);
    unsafe {
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        // wie tao selbst: LAYERED + TRANSPARENT zusammen an/aus
        let base = (WS_EX_NOACTIVATE.0 | WS_EX_TOOLWINDOW.0) as isize;
        let t = (WS_EX_TRANSPARENT.0 | WS_EX_LAYERED.0) as isize;
        let want = if click_through { ex | base | t } else { (ex | base) & !t };
        if want != ex {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, want);
        }
    }
}

pub fn show_noactivate(raw: isize) {
    unsafe {
        let _ = ShowWindow(HWND(raw as *mut core::ffi::c_void), SW_SHOWNOACTIVATE);
    }
}

pub fn process_path(pid: u32) -> Option<String> {
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(h, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len);
        let _ = CloseHandle(h);
        ok.ok()?;
        Some(String::from_utf16_lossy(&buf[..len as usize]))
    }
}

struct Search {
    target: String,
    by_path: bool,
    /// statt nach Programm nach Fenstertitel suchen (enthaelt diesen Text)
    by_title: bool,
    found: Option<HWND>,
}

unsafe extern "system" fn enum_cb(hwnd: HWND, lp: LPARAM) -> BOOL {
    let s = &mut *(lp.0 as *mut Search);
    if !IsWindowVisible(hwnd).as_bool()
        || GetWindowTextLengthW(hwnd) == 0
        || GetWindow(hwnd, GW_OWNER).map(|o| !o.0.is_null()).unwrap_or(false)
    {
        return true.into();
    }
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if pid == std::process::id() {
        return true.into();
    }
    if s.by_title {
        let mut buf = [0u16; 512];
        let n = GetWindowTextW(hwnd, &mut buf) as usize;
        if String::from_utf16_lossy(&buf[..n]).to_lowercase().contains(&s.target) {
            s.found = Some(hwnd);
            return false.into();
        }
        return true.into();
    }
    if let Some(p) = process_path(pid) {
        let p = p.to_lowercase();
        let hit = if s.by_path { p == s.target } else { p.rsplit('\\').next() == Some(s.target.as_str()) };
        if hit {
            s.found = Some(hwnd);
            return false.into();
        }
    }
    true.into()
}

/// Sichtbares Hauptfenster eines laufenden Programms nach vorn holen.
/// `target` ist ein voller Pfad (…\Haze.exe) oder nur ein Dateiname (spotify.exe).
/// Das klappt, weil der Klick auf die Notch die letzte Eingabe war -> Windows erlaubt uns den Fokuswechsel.
pub fn focus_exe(target: &str) -> bool {
    let t = target.to_lowercase();
    focus(Search { by_path: t.contains('\\'), by_title: false, target: t, found: None })
}

/// Fenster nach vorn holen, dessen Titel `text` enthaelt (z. B. ein schon offenes Dokument).
pub fn focus_title(text: &str) -> bool {
    if text.len() < 3 {
        return false;
    }
    focus(Search { by_path: false, by_title: true, target: text.to_lowercase(), found: None })
}

fn focus(mut s: Search) -> bool {
    unsafe {
        let _ = EnumWindows(Some(enum_cb), LPARAM(&mut s as *mut Search as isize));
    }
    s.found.is_some_and(|h| bring_to_front(h.0 as isize))
}

/// Fenster nach vorn holen. Kommt der Wunsch nicht von einem Klick (Sprachbefehl), sperrt Windows den Fokuswechsel
/// oft; dann kurz an die Eingabe des vorderen Fensters haengen — derselbe Weg, den Umschalt-Werkzeuge nehmen.
pub fn bring_to_front(raw: isize) -> bool {
    let h = HWND(raw as *mut core::ffi::c_void);
    unsafe {
        if IsIconic(h).as_bool() {
            let _ = ShowWindow(h, SW_RESTORE);
        }
        if SetForegroundWindow(h).as_bool() {
            return true;
        }
        let fg = GetForegroundWindow();
        let fg_thread = GetWindowThreadProcessId(fg, None);
        let me = GetCurrentThreadId();
        let attached = fg_thread != 0 && fg_thread != me && AttachThreadInput(me, fg_thread, true).as_bool();
        let _ = BringWindowToTop(h);
        let ok = SetForegroundWindow(h).as_bool();
        if attached {
            let _ = AttachThreadInput(me, fg_thread, false);
        }
        ok
    }
}

/// Jedem Prozess erlauben, sich nach vorn zu holen (vor dem Start eines Programms per Sprache)
pub fn allow_foreground_any() {
    unsafe {
        let _ = AllowSetForegroundWindow(u32::MAX); // ASFW_ANY
    }
}

/// Laeuft ein Prozess mit diesem Programmnamen (z. B. "EpicGamesLauncher.exe")? Auch ohne Fenster (Infobereich).
pub fn process_running(exe: &str) -> bool {
    Command::new("tasklist")
        .args(["/FI", &format!("IMAGENAME eq {exe}"), "/NH", "/FO", "CSV"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .is_ok_and(|o| String::from_utf8_lossy(&o.stdout).to_lowercase().contains(&format!("\"{}\"", exe.to_lowercase())))
}

/// Fenster bitten zu schliessen (wie das × in der Titelleiste)
pub fn close(raw: isize) {
    unsafe {
        let _ = PostMessageW(Some(HWND(raw as *mut core::ffi::c_void)), WM_CLOSE, Default::default(), Default::default());
    }
}

/// Sichtbares Hauptfenster: Titel und Programmname (ohne die Notch selbst)
pub struct Win {
    pub hwnd: isize,
    pub title: String,
    pub exe: String,
}

unsafe extern "system" fn list_cb(hwnd: HWND, lp: LPARAM) -> BOOL {
    let out = &mut *(lp.0 as *mut Vec<Win>);
    if !IsWindowVisible(hwnd).as_bool()
        || GetWindowTextLengthW(hwnd) == 0
        || GetWindow(hwnd, GW_OWNER).map(|o| !o.0.is_null()).unwrap_or(false)
        || GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32 & WS_EX_TOOLWINDOW.0 != 0
    {
        return true.into();
    }
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if pid == std::process::id() {
        return true.into();
    }
    let mut buf = [0u16; 512];
    let n = GetWindowTextW(hwnd, &mut buf) as usize;
    let exe = process_path(pid).and_then(|p| p.rsplit('\\').next().map(|e| e.to_lowercase())).unwrap_or_default();
    out.push(Win { hwnd: hwnd.0 as isize, title: String::from_utf16_lossy(&buf[..n]), exe });
    true.into()
}

/// Alle sichtbaren Hauptfenster, vorderstes zuerst
pub fn top_windows() -> Vec<Win> {
    let mut v: Vec<Win> = Vec::new();
    unsafe {
        let _ = EnumWindows(Some(list_cb), LPARAM(&mut v as *mut Vec<Win> as isize));
    }
    v
}

/// Medien-Quelle nach vorn holen. Store-Apps (AUMID mit "!") ueber shell:AppsFolder starten —
/// laufende Einzelinstanz-Apps wie Spotify kommen dabei nach vorn. Sonst ueber den Prozessnamen.
pub fn activate_app(source: &str) {
    if source.is_empty() {
        return;
    }
    if source.contains('!') {
        let exe = source.rsplit('!').next().unwrap_or("").to_lowercase() + ".exe";
        if focus_exe(&exe) {
            return;
        }
        let _ = Command::new("explorer.exe")
            .arg(format!("shell:AppsFolder\\{source}"))
            .creation_flags(CREATE_NO_WINDOW)
            .spawn();
        return;
    }
    let exe = if source.to_lowercase().ends_with(".exe") { source.to_string() } else { format!("{source}.exe") };
    focus_exe(&exe);
}

pub fn reveal(path: &str) {
    let _ = Command::new("explorer.exe").raw_arg(format!("/select,\"{path}\"")).spawn();
}
