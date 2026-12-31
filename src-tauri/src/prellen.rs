//! Doppelklick-Schutz: ein abgenutzter Taster meldet einen Klick manchmal doppelt. Kommt der zweite Druck schneller als
//! die eingestellte Dauer nach dem Loslassen, verschluckt ihn die Notch. Gilt fuer alle Maeuse am PC.
//!
//! Einstellung „mouse“ (settings-model.ts), bedient in der Karte der Maus. Der Haken haengt nur, solange sie an ist:
//! durch ihn laeuft jede Mausbewegung. Schickt „mouse-bounce“ mit dem Abstand in ms, wenn er etwas abfaengt.
// shortcut: prellt der Taster beim Festhalten, reisst das Ziehen trotzdem ab -> dafuer muesste das Loslassen verzoegert werden

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter};
use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
use windows::Win32::System::Threading::{GetCurrentThread, GetCurrentThreadId, SetThreadPriority, THREAD_PRIORITY_HIGHEST};
use windows::Win32::UI::WindowsAndMessaging::*;

/// links, rechts, Rad, Daumentasten
const KEYS: usize = 5;

#[derive(Default)]
struct Gate {
    up: [Option<Instant>; KEYS],
    /// Druck verschluckt: das Loslassen dazu gehoert auch weg
    eaten: [bool; KEYS],
}

impl Gate {
    const fn new() -> Self {
        Self { up: [None; KEYS], eaten: [false; KEYS] }
    }

    /// Verschlucken? Bei einem Druck mit dem Abstand zum letzten Loslassen
    fn event(&mut self, key: usize, down: bool, at: Instant, limit: Duration) -> (bool, Option<Duration>) {
        if down {
            let gap = self.up[key].map(|u| at.saturating_duration_since(u)).filter(|g| *g < limit);
            self.eaten[key] = gap.is_some();
            return (gap.is_some(), gap);
        }
        self.up[key] = Some(at);
        (std::mem::take(&mut self.eaten[key]), None)
    }
}

static GATE: Mutex<Gate> = Mutex::new(Gate::new());
static LIMIT_MS: AtomicU64 = AtomicU64::new(40);
static CAUGHT: Mutex<Option<mpsc::Sender<u64>>> = Mutex::new(None);
/// Faden, an dem der Haken haengt
static HOOK: Mutex<Option<u32>> = Mutex::new(None);

unsafe extern "system" fn hook(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 && w.0 as u32 != WM_MOUSEMOVE {
        let m = &*(l.0 as *const MSLLHOOKSTRUCT);
        let side = if (m.mouseData >> 16) as u16 == XBUTTON1 { 3 } else { 4 };
        let hit = match w.0 as u32 {
            WM_LBUTTONDOWN => Some((0, true)),
            WM_LBUTTONUP => Some((0, false)),
            WM_RBUTTONDOWN => Some((1, true)),
            WM_RBUTTONUP => Some((1, false)),
            WM_MBUTTONDOWN => Some((2, true)),
            WM_MBUTTONUP => Some((2, false)),
            WM_XBUTTONDOWN => Some((side, true)),
            WM_XBUTTONUP => Some((side, false)),
            _ => None,
        };
        // was Programme selbst schicken (Makros, Fernsteuerung), prellt nicht
        if let Some((key, down)) = hit.filter(|_| m.flags & LLMHF_INJECTED == 0) {
            let limit = Duration::from_millis(LIMIT_MS.load(Ordering::Relaxed));
            let (eat, gap) = GATE.lock().unwrap_or_else(|e| e.into_inner()).event(key, down, Instant::now(), limit);
            if let (Some(gap), Ok(tx)) = (gap, CAUGHT.lock()) {
                let _ = tx.as_ref().map(|t| t.send(gap.as_millis() as u64));
            }
            if eat {
                return LRESULT(1);
            }
        }
    }
    CallNextHookEx(None, code, w, l)
}

/// Einstellung uebernehmen: Haken setzen, abnehmen oder nur die Dauer aendern
pub fn apply(app: &AppHandle) {
    let on = crate::settings_value("/mouse/on").and_then(|v| v.as_bool()).unwrap_or(false);
    let ms = crate::settings_value("/mouse/ms").and_then(|v| v.as_u64()).unwrap_or(40);
    LIMIT_MS.store(ms.clamp(10, 100), Ordering::Relaxed);
    let mut at = HOOK.lock().unwrap();
    if !on {
        *CAUGHT.lock().unwrap() = None; // beendet auch den Faden, der meldet
        if let Some(id) = at.take() {
            let _ = unsafe { PostThreadMessageW(id, WM_QUIT, WPARAM(0), LPARAM(0)) };
        }
        return;
    }
    if at.is_some() {
        return;
    }
    *GATE.lock().unwrap_or_else(|e| e.into_inner()) = Gate::new();
    let (tx, rx) = mpsc::channel();
    *CAUGHT.lock().unwrap() = Some(tx);
    let app = app.clone();
    std::thread::spawn(move || {
        for ms in rx {
            let _ = app.emit("mouse-bounce", ms);
        }
    });
    let (ready, id) = mpsc::channel();
    std::thread::spawn(move || unsafe {
        // vorn dabei, sonst ruckelt der Zeiger, wenn der Rechner zu tun hat
        let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
        let mut m = MSG::default();
        let _ = PeekMessageW(&mut m, None, 0, 0, PM_NOREMOVE); // Warteschlange anlegen, damit WM_QUIT ankommt
        let hook = SetWindowsHookExW(WH_MOUSE_LL, Some(hook), None, 0);
        let _ = ready.send(hook.is_ok().then(|| GetCurrentThreadId()));
        let Ok(hook) = hook else { return };
        while GetMessageW(&mut m, None, 0, 0).0 > 0 {}
        let _ = UnhookWindowsHookEx(hook);
    });
    *at = id.recv().ok().flatten();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verschluckt_nur_das_prellen() {
        let (mut g, t, n) = (Gate::new(), Instant::now(), Duration::from_millis(40));
        let ms = |v| t + Duration::from_millis(v);
        assert_eq!(g.event(0, true, ms(0), n), (false, None), "erster Klick");
        assert_eq!(g.event(0, false, ms(60), n).0, false);
        assert_eq!(g.event(0, true, ms(72), n), (true, Some(Duration::from_millis(12))), "prellt");
        assert_eq!(g.event(0, false, ms(80), n).0, true, "Loslassen dazu");
        assert_eq!(g.event(0, true, ms(100), n).0, true, "prellt weiter: zaehlt ab dem letzten Loslassen");
        assert_eq!(g.event(0, false, ms(105), n).0, true);
        assert_eq!(g.event(0, true, ms(145), n).0, false, "echter Doppelklick");
        assert_eq!(g.event(0, false, ms(200), n).0, false);
        assert_eq!(g.event(1, true, ms(205), n).0, false, "andere Taste");
    }
}
