//! Controller-Karte (src/padcard.ts): meldet neu verbundene Controller mit Modell und Akku und schickt,
//! solange die Karte offen ist, die Eingaben fuer das 3D-Modell. Gefuettert von der Schleife in gamepad.rs.
//!
//! Schickt "pad-card" (Info) und "pad-live" (Live). Ausgelesen wird nur ueber XInput bzw. GameController;
//! PlayStation- und Switch-Controller spricht Windows nicht ueber XInput an: die werden hier nur erkannt,
//! ihre Eingaben liest die Karte selbst (Gamepad-Schnittstelle der WebView).

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::gamepad::PadState;

/// So lange nach dem Start zaehlen Controller als „war schon da“ (der Mac meldet sie erst nach und nach)
const SETTLE: Duration = Duration::from_secs(3);

/// Karte ist offen: Eingaben mitschicken
static WATCH: AtomicBool = AtomicBool::new(false);

#[tauri::command]
pub fn pad_watch(on: bool) {
    WATCH.store(on, Ordering::Relaxed);
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Info {
    /// zaehlt jedes neue Verbinden: nur dann erscheint die Karte (wieder); 0: war beim Start schon da
    pub seq: u32,
    pub on: bool,
    /// None: nur erkannt, Eingaben liest die Karte selbst
    pub slot: Option<usize>,
    /// 3D-Modell: "gamesir" | "xbox" | "dualsense" | "switch"
    pub kind: &'static str,
    pub name: String,
    /// 0 (leer) bis 3 (voll); None: am Kabel oder unbekannt
    pub battery: Option<u8>,
    pub can_buzz: bool,
    pub can_off: bool,
    pub nexus: bool,
}

/// Modell und Name aus Hersteller- und Produktnummer; None: keine Karte
/// (Steam legt beim Spielstart eigene, unechte Controller an)
#[cfg_attr(not(windows), allow(dead_code))]
fn identify(vid: u16, pid: u16) -> Option<(&'static str, &'static str)> {
    Some(match (vid, pid) {
        (0x28de, _) => return None,
        (0x3537, 0x10b8) => ("gamesir", "GameSir G7 Pro 8K"),
        (0x3537, 0x1022 | 0x109c | 0x100a | 0x1003 | 0x1004) => ("gamesir", "GameSir G7 Pro"),
        (0x3537, _) => ("gamesir", "GameSir Controller"),
        (0x054c, 0x05c4 | 0x09cc) => ("dualsense", "DualShock 4"),
        (0x054c, _) => ("dualsense", "DualSense"),
        (0x057e, _) => ("switch", "Switch Pro Controller"),
        (0x045e | 0, _) => ("xbox", "Xbox Controller"),
        _ => ("xbox", "Controller"),
    })
}

#[derive(Clone, PartialEq, Serialize)]
struct Live {
    ax: [f32; 4],
    /// Reihenfolge der Standardbelegung (Gamepad-Schnittstelle), Trigger mit Zwischenwerten
    b: [f32; 17],
}

fn live(s: &PadState) -> Live {
    // XInput-Bits in der Reihenfolge a b x y lb rb (lt rt) back start l3 r3 hoch runter links rechts
    const ORDER: [u16; 16] =
        [0x1000, 0x2000, 0x4000, 0x8000, 0x0100, 0x0200, 0, 0, 0x0020, 0x0010, 0x0040, 0x0080, 0x0001, 0x0002, 0x0004, 0x0008];
    let mut b = [0.0; 17];
    for (v, bit) in b.iter_mut().zip(ORDER) {
        *v = (s.buttons & bit != 0) as u8 as f32;
    }
    b[6] = s.lt as f32 / 255.0;
    b[7] = s.rt as f32 / 255.0;
    Live { ax: s.ax, b }
}

/// Wer ist neu? Beim Start schon verbundene zaehlen nicht.
struct Seen {
    born: Instant,
    slots: Vec<usize>,
}

impl Seen {
    fn update(&mut self, now: &[usize], at: Instant) -> Option<usize> {
        let fresh = now.iter().copied().find(|s| !self.slots.contains(s));
        self.slots = now.to_vec();
        fresh.filter(|_| at.duration_since(self.born) > SETTLE)
    }
}

/// Platznummer der nur erkannten Controller (PlayStation, Switch unter Windows)
const FOREIGN: usize = usize::MAX;

pub struct Cards {
    seen: Seen,
    shown: Option<(usize, Info)>,
    sent: Option<Live>,
    checked: Instant,
    foreign: Option<(u16, u16)>,
    foreign_at: Option<Instant>,
}

impl Cards {
    pub fn new() -> Self {
        let now = Instant::now();
        Self { seen: Seen { born: now, slots: Vec::new() }, shown: None, sent: None, checked: now, foreign: None, foreign_at: None }
    }

    pub fn update(&mut self, app: &AppHandle, states: &[PadState]) {
        if self.foreign_at.is_none_or(|t| t.elapsed() > Duration::from_secs(2)) {
            self.foreign_at = Some(Instant::now());
            self.foreign = sys::foreign();
        }
        let mut slots: Vec<usize> = states.iter().map(|s| s.slot).collect();
        slots.extend(self.foreign.map(|_| FOREIGN));

        if let Some(slot) = self.seen.update(&slots, Instant::now()) {
            let seq = self.shown.as_ref().map_or(0, |(_, i)| i.seq) + 1;
            if let Some(info) = self.info(slot, seq) {
                crate::emit_card(app, "pad", "pad-card", &info);
                self.shown = Some((slot, info));
                self.sent = None;
                self.checked = Instant::now();
            }
        } else if self.shown.is_none() && !slots.is_empty() && self.checked.elapsed() > Duration::from_secs(1) {
            // war beim Start schon da: keine Karte, aber ein Kreis (devices.ts)
            self.checked = Instant::now();
            if let Some(info) = self.info(slots[0], 0) {
                crate::emit_card(app, "pad", "pad-card", &info);
                self.shown = Some((slots[0], info));
            }
        }
        let Some((slot, old)) = self.shown.clone() else { return };
        if !slots.contains(&slot) {
            if old.on {
                let gone = Info { on: false, ..old };
                crate::emit_card(app, "pad", "pad-card", &gone);
                self.shown = Some((slot, gone));
            }
            return;
        }
        let watch = WATCH.load(Ordering::Relaxed);
        // Akkustand kommt oft erst kurz nach dem Verbinden
        if self.checked.elapsed() > Duration::from_secs(if watch { 1 } else { 30 }) {
            self.checked = Instant::now();
            if let Some(info) = self.info(slot, old.seq).filter(|i| *i != old) {
                crate::emit_card(app, "pad", "pad-card", &info);
                self.shown = Some((slot, info));
            }
        }
        if !watch {
            self.sent = None;
            return;
        }
        if let Some(l) = states.iter().find(|s| s.slot == slot).map(live) {
            if self.sent.as_ref() != Some(&l) {
                let _ = app.emit("pad-live", &l);
                self.sent = Some(l);
            }
        }
    }

    fn info(&self, slot: usize, seq: u32) -> Option<Info> {
        if slot != FOREIGN {
            return sys::info(slot, seq);
        }
        let (vid, pid) = self.foreign?;
        let (kind, name) = identify(vid, pid)?;
        Some(Info { seq, on: true, slot: None, kind, name: name.into(), battery: None, can_buzz: true, can_off: false, nexus: false })
    }
}

#[cfg(windows)]
mod sys {
    use super::*;
    use windows::core::{w, PCSTR};
    use windows::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
    use windows::Win32::UI::Input::XboxController::*;
    use windows::Win32::UI::Input::{GetRawInputDeviceInfoW, GetRawInputDeviceList, RAWINPUTDEVICELIST, RIDI_DEVICEINFO, RID_DEVICE_INFO, RIM_TYPEHID};

    /// Funktionen, die xinput1_4.dll nur unter einer Nummer anbietet (die DLL ist ueber XInputGetState schon geladen)
    unsafe fn ordinal(n: usize) -> Option<unsafe extern "system" fn() -> isize> {
        GetProcAddress(GetModuleHandleW(w!("xinput1_4.dll")).ok()?, PCSTR(n as *const u8))
    }

    #[repr(C)]
    #[derive(Default)]
    struct CapsEx {
        caps: XINPUT_CAPABILITIES,
        vid: u16,
        pid: u16,
        version: u16,
        _a: u16,
        _b: u32,
    }

    /// Hersteller- und Produktnummer (XInputGetCapabilitiesEx); (0, 0), wenn Windows sie nicht verraet
    fn ids(slot: usize) -> (u16, u16) {
        type F = unsafe extern "system" fn(u32, u32, u32, *mut CapsEx) -> u32;
        let mut c = CapsEx::default();
        unsafe {
            let Some(f) = ordinal(108) else { return (0, 0) };
            let f: F = std::mem::transmute(f);
            if f(1, slot as u32, 0, &mut c) != 0 { (0, 0) } else { (c.vid, c.pid) }
        }
    }

    pub fn info(slot: usize, seq: u32) -> Option<Info> {
        let (vid, pid) = ids(slot);
        let (kind, name) = identify(vid, pid)?;
        let mut b = XINPUT_BATTERY_INFORMATION::default();
        let ok = unsafe { XInputGetBatteryInformation(slot as u32, BATTERY_DEVTYPE_GAMEPAD, &mut b) } == 0;
        let cells = ok && matches!(b.BatteryType, BATTERY_TYPE_ALKALINE | BATTERY_TYPE_NIMH);
        Some(Info {
            seq,
            on: true,
            slot: Some(slot),
            kind,
            name: name.into(),
            battery: cells.then_some(b.BatteryLevel.0),
            can_buzz: true,
            can_off: !(ok && b.BatteryType == BATTERY_TYPE_WIRED),
            nexus: kind == "gamesir" && nexus_installed(),
        })
    }

    /// PlayStation- oder Switch-Controller angeschlossen? (Liste der Eingabegeraete, liest nichts vom Geraet)
    pub fn foreign() -> Option<(u16, u16)> {
        const SIZE: u32 = std::mem::size_of::<RAWINPUTDEVICELIST>() as u32;
        unsafe {
            let mut n = 0;
            GetRawInputDeviceList(None, &mut n, SIZE);
            let mut list = vec![RAWINPUTDEVICELIST::default(); n as usize];
            let got = GetRawInputDeviceList(Some(list.as_mut_ptr()), &mut n, SIZE);
            if got == u32::MAX {
                return None; // inzwischen kam ein Geraet dazu: beim naechsten Mal
            }
            list.truncate(got as usize);
            list.iter().filter(|d| d.dwType == RIM_TYPEHID).find_map(|d| {
                let mut i = RID_DEVICE_INFO { cbSize: std::mem::size_of::<RID_DEVICE_INFO>() as u32, ..Default::default() };
                let mut len = i.cbSize;
                let r = GetRawInputDeviceInfoW(Some(d.hDevice), RIDI_DEVICEINFO, Some(&mut i as *mut _ as *mut _), &mut len);
                if r == u32::MAX || r == 0 {
                    return None;
                }
                let h = i.Anonymous.hid;
                let (vid, pid) = (h.dwVendorId as u16, h.dwProductId as u16);
                (h.usUsagePage == 1 && super::is_foreign(vid, pid)).then_some((vid, pid))
            })
        }
    }

    const NEXUS: &str = "GuangzhouChickenRunNetwor.16460D2A87234_0zmrycy25r4k8";

    pub fn nexus_installed() -> bool {
        let (mut count, mut len) = (0, 0);
        let family = windows::core::HSTRING::from(NEXUS);
        let _ = unsafe { windows::Win32::Storage::Packaging::Appx::GetPackagesByPackageFamily(&family, &mut count, None, &mut len, None) };
        count > 0
    }

    pub fn nexus() -> Result<(), String> {
        std::process::Command::new("explorer.exe").arg(format!("shell:AppsFolder\\{NEXUS}!App")).spawn().map(|_| ()).map_err(|e| e.to_string())
    }

    pub fn buzz(slot: usize) {
        let set = |l: u16, r: u16| unsafe { XInputSetState(slot as u32, &XINPUT_VIBRATION { wLeftMotorSpeed: l, wRightMotorSpeed: r }) };
        set(52_000, 39_000);
        std::thread::sleep(Duration::from_millis(500));
        set(0, 0);
    }

    pub fn off(slot: usize) -> Result<(), String> {
        type F = unsafe extern "system" fn(u32) -> u32;
        let rc = unsafe { ordinal(103).map(|f| std::mem::transmute::<_, F>(f)(slot as u32)) };
        if rc == Some(0) { Ok(()) } else { Err(format!("XInput: {rc:?}")) }
    }
}

#[cfg(target_os = "macos")]
mod sys {
    use super::*;
    use objc2::rc::Retained;
    use objc2_game_controller::{GCController, GCDevice};

    pub fn info(slot: usize, seq: u32) -> Option<Info> {
        let all = unsafe { GCController::controllers() };
        let c = all.iter().find(|c| Retained::as_ptr(c) as usize == slot)?;
        let cat = unsafe { c.productCategory() }.to_string();
        let kind = if cat.starts_with("Dual") { "dualsense" } else if cat.contains("Switch") { "switch" } else { "xbox" };
        let name = unsafe { c.vendorName() }.map(|n| n.to_string()).unwrap_or(cat);
        let kind = if name.contains("GameSir") { "gamesir" } else { kind };
        let battery = unsafe { c.battery() }.map(|b| (unsafe { b.batteryLevel() } * 3.0).ceil().clamp(0.0, 3.0) as u8);
        Some(Info { seq, on: true, slot: Some(slot), kind, name, battery, can_buzz: false, can_off: false, nexus: false })
    }
    /// GameController kennt alle
    pub fn foreign() -> Option<(u16, u16)> {
        None
    }
    pub fn nexus() -> Result<(), String> {
        Err("nur unter Windows".into())
    }
    pub fn buzz(_: usize) {}
    pub fn off(_: usize) -> Result<(), String> {
        Err("nur unter Windows".into())
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn is_foreign(vid: u16, pid: u16) -> bool {
    matches!((vid, pid), (0x054c, 0x05c4 | 0x09cc | 0x0ce6 | 0x0df2) | (0x057e, 0x2009))
}

#[tauri::command]
pub fn pad_buzz(slot: usize) {
    std::thread::spawn(move || sys::buzz(slot));
}

/// Ob er wirklich ausgeht, sieht die Karte daran, dass er verschwindet: nicht jeder Controller hoert darauf
#[tauri::command]
pub fn pad_off(slot: usize) -> Result<(), String> {
    sys::off(slot)
}

#[tauri::command]
pub fn pad_nexus() -> Result<(), String> {
    sys::nexus()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn modelle_und_unechte_controller() {
        assert_eq!(identify(0x3537, 0x109c), Some(("gamesir", "GameSir G7 Pro")));
        assert_eq!(identify(0x045e, 0x02e0).unwrap().0, "xbox");
        assert_eq!(identify(0, 0).unwrap().1, "Xbox Controller", "ohne Nummern: haeufigster Fall");
        assert_eq!(identify(0x2dc8, 0x3106).unwrap().1, "Controller", "anderer Hersteller");
        assert_eq!(identify(0x28de, 0x11ff), None, "Steam Input");
        assert!(is_foreign(0x054c, 0x0ce6) && !is_foreign(0x057e, 0x2006), "einzelne Joy-Con nicht");
    }

    #[test]
    fn nur_neu_verbundene() {
        let t0 = Instant::now();
        let s = |n| t0 + Duration::from_secs(n);
        let mut seen = Seen { born: t0, slots: Vec::new() };
        assert_eq!(seen.update(&[0], s(0)), None, "war beim Start schon da");
        assert_eq!(seen.update(&[0], s(10)), None);
        assert_eq!(seen.update(&[0, 1], s(11)), Some(1));
        assert_eq!(seen.update(&[0, 1], s(12)), None, "nur einmal");
        assert_eq!(seen.update(&[1], s(13)), None);
        assert_eq!(seen.update(&[0, 1], s(14)), Some(0), "wieder eingeschaltet");
    }

    /// cargo test padcard -- --ignored --nocapture: was sieht dieser PC gerade?
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn echter_pc() {
        for slot in 0..4 {
            eprintln!("Platz {slot}: {:?}", sys::info(slot, 1));
        }
        eprintln!("ohne XInput: {:?}, Nexus: {}, Ausschalten: {:?}", sys::foreign(), sys::nexus_installed(), sys::off(3));
    }

    #[test]
    fn eingaben_in_standardreihenfolge() {
        let l = live(&PadState { slot: 0, buttons: 0x1000 | 0x0200 | 0x0010 | 0x0004, lt: 255, rt: 0, ax: [0.5, -1.0, 0.0, 0.0] });
        let on: Vec<usize> = (0..17).filter(|&i| l.b[i] > 0.0).collect();
        assert_eq!(on, vec![0, 5, 6, 9, 14], "a, rb, lt, start, links");
        assert_eq!(l.ax[1], -1.0);
    }
}
