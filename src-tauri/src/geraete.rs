//! Karte fuer Maus und Headset (src/devicecard.ts): liest Akku und Einstellungen direkt vom Geraet, ohne G HUB oder GG.
//!
//! - Logitech-Maeuse: HID++ 2.0 ueber Empfaenger oder Kabel (Akku 0x1004, DPI 0x2201, Abtastrate 0x8060,
//!   Profile im Geraet 0x8100). Laeuft die Maus mit ihrem eigenen Profil, schaltet die Karte nur zwischen dessen
//!   DPI-Stufen um; in den Speicher der Maus schreibt sie nie.
//! - SteelSeries Arctis Nova Pro Wireless: Abfrage 06 B0 an die Basisstation; Mithoeren und Abschaltzeit sind stellbar,
//!   die Geraeuschunterdrueckung nur ablesbar. Quellen: Sapd/HeadsetControl, elegos/Linux-Arctis-Manager.
//!
//! Schickt „device-card“: beim Einschalten (Maus: erst nach Stunden Pause, sie schlaeft staendig ein), beim Anstecken zum Laden und wenn der Akku zur Neige geht.

use serde::Serialize;

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Info {
    /// zaehlt jeden Anlass: nur dann erscheint die Karte (wieder)
    pub seq: u32,
    pub on: bool,
    /// "mouse" | "headset"
    pub kind: &'static str,
    pub name: String,
    /// Prozent
    pub battery: u8,
    pub charging: bool,
    /// Headset: zweiter Akku in der Basisstation
    pub spare: Option<u8>,
    pub dpi: Option<u16>,
    /// waehlbare Stufen (leer: nur Anzeige)
    pub dpis: Vec<u16>,
    pub hz: Option<u16>,
    pub hzs: Vec<u16>,
    /// Headset: 0 aus, 1 Transparenz, 2 an
    pub anc: Option<u8>,
    /// Headset: Stufe 0..6 (nie, 1, 5, 10, 15, 30, 60 Minuten)
    pub auto_off: Option<u8>,
}

/// Zaehlt ein Geraet, das wieder antwortet, als eingeschaltet? `away`: Sekunden seit der letzten Antwort (None: noch nie).
/// Das Headset schaltet man wirklich aus. Eine Maus schlaeft nach etwa 30 s ein und sieht dabei genauso aus wie
/// ausgeschaltet: sie meldet sich nur nach einer langen Pause, sonst ginge die Karte dauernd auf.
#[cfg_attr(not(windows), allow(dead_code))]
fn came_back(was_on: bool, naps: bool, away: Option<u64>) -> bool {
    const LONG: u64 = 4 * 3600;
    if naps { away.is_some_and(|s| s >= LONG) } else { !was_on }
}

/// Anlass fuer die Karte: war vorher weg, laedt neu oder ist gerade unter die Schwelle gefallen
#[cfg_attr(not(windows), allow(dead_code))]
fn reason(before: Option<&Info>, now: &Info, came_back: bool) -> bool {
    const LOW: u8 = 15;
    came_back || before.is_some_and(|b| (now.charging && !b.charging) || (now.battery <= LOW && b.battery > LOW))
}

/// Antwort der Basisstation auf 06 B0 (ab Byte 0 die Report-Nummer); None, wenn das Headset aus ist
#[cfg_attr(not(windows), allow(dead_code))]
fn headset(b: &[u8]) -> Option<Info> {
    let pct = |v: u8| (v.min(8) as u16 * 25 / 2) as u8;
    if b.len() < 16 || b[1] != 0xb0 || !matches!(b[15], 2 | 8) {
        return None;
    }
    Some(Info {
        on: true,
        kind: "headset",
        name: "Arctis Nova Pro".into(),
        battery: pct(b[6]),
        charging: b[15] == 2,
        spare: Some(pct(b[7])),
        anc: Some(b[10].min(2)),
        auto_off: Some(b[12].min(6)),
        ..Default::default()
    })
}

/// DPI-Stufen aus dem Anfang eines Profils im Geraet: ab Byte 3 fuenf Werte zu 2 Byte, 0 und FFFF sind leer
#[cfg_attr(not(windows), allow(dead_code))]
fn stages(profile: &[u8]) -> Vec<u16> {
    profile.get(3..13).unwrap_or(&[]).chunks(2).map(|c| u16::from_le_bytes([c[0], c[1]])).take_while(|d| *d != 0 && *d != 0xffff).collect()
}

/// Abtastraten aus der Bitmaske von 0x8060 (Bit n = alle n+1 ms), langsam zuerst
#[cfg_attr(not(windows), allow(dead_code))]
fn rates(mask: u8) -> Vec<u16> {
    (0..8).rev().filter(|b| mask >> b & 1 == 1).map(|b| 1000 / (b as u16 + 1)).collect()
}

#[cfg(windows)]
mod hid {
    use windows::core::HSTRING;
    use windows::Win32::Devices::DeviceAndDriverInstallation::*;
    use windows::Win32::Devices::HumanInterfaceDevice::*;
    use windows::Win32::Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0};
    use windows::Win32::Storage::FileSystem::*;
    use windows::Win32::System::Threading::{CreateEventW, WaitForSingleObject};
    use windows::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};

    #[derive(Clone, Debug)]
    pub struct Dev {
        pub path: String,
        pub vid: u16,
        pub pid: u16,
        pub page: u16,
        pub in_len: usize,
        pub out_len: usize,
    }

    struct File(HANDLE);
    impl Drop for File {
        fn drop(&mut self) {
            unsafe { let _ = CloseHandle(self.0); }
        }
    }

    fn open(path: &str, access: u32) -> Option<File> {
        let share = FILE_SHARE_READ | FILE_SHARE_WRITE;
        unsafe { CreateFileW(&HSTRING::from(path), access, share, None, OPEN_EXISTING, FILE_FLAG_OVERLAPPED, None) }.ok().map(File)
    }

    /// angeschlossene Geraete der gesuchten Hersteller
    pub fn list(vendors: &[u16]) -> Vec<Dev> {
        let mut out = Vec::new();
        unsafe {
            let guid = HidD_GetHidGuid();
            let Ok(set) = SetupDiGetClassDevsW(Some(&guid), None, None, DIGCF_PRESENT | DIGCF_DEVICEINTERFACE) else { return out };
            for i in 0.. {
                let mut d = SP_DEVICE_INTERFACE_DATA { cbSize: size_of::<SP_DEVICE_INTERFACE_DATA>() as u32, ..Default::default() };
                if SetupDiEnumDeviceInterfaces(set, None, &guid, i, &mut d).is_err() {
                    break;
                }
                let mut need = 0;
                let _ = SetupDiGetDeviceInterfaceDetailW(set, &d, None, 0, Some(&mut need), None);
                if need < 8 {
                    continue;
                }
                let mut buf = vec![0u32; (need as usize).div_ceil(4)]; // auf 4 Byte ausgerichtet
                let detail = buf.as_mut_ptr() as *mut SP_DEVICE_INTERFACE_DETAIL_DATA_W;
                (*detail).cbSize = size_of::<SP_DEVICE_INTERFACE_DETAIL_DATA_W>() as u32;
                if SetupDiGetDeviceInterfaceDetailW(set, &d, Some(detail), need, None, None).is_err() {
                    continue;
                }
                let text = std::slice::from_raw_parts((buf.as_ptr() as *const u16).add(2), need as usize / 2 - 2);
                let path = String::from_utf16_lossy(text.split(|c| *c == 0).next().unwrap_or(&[]));
                if !vendors.iter().any(|v| path.contains(&format!("vid_{v:04x}"))) {
                    continue;
                }
                let Some(f) = open(&path, 0) else { continue };
                let mut a = HIDD_ATTRIBUTES { Size: size_of::<HIDD_ATTRIBUTES>() as u32, ..Default::default() };
                let mut p = PHIDP_PREPARSED_DATA::default();
                if !HidD_GetAttributes(f.0, &mut a) || !HidD_GetPreparsedData(f.0, &mut p) {
                    continue;
                }
                let mut c = HIDP_CAPS::default();
                let _ = HidP_GetCaps(p, &mut c);
                let _ = HidD_FreePreparsedData(p);
                out.push(Dev { path, vid: a.VendorID, pid: a.ProductID, page: c.UsagePage, in_len: c.InputReportByteLength as usize, out_len: c.OutputReportByteLength as usize });
            }
            let _ = SetupDiDestroyDeviceInfoList(set);
        }
        out
    }

    /// Eine Ein-/Ausgabe zu Ende bringen oder nach `ms` abbrechen (dann wartet sie noch, bis der Puffer frei ist)
    unsafe fn finish(h: HANDLE, o: &OVERLAPPED, ms: u32) -> Option<usize> {
        let mut n = 0;
        let ok = WaitForSingleObject(o.hEvent, ms) == WAIT_OBJECT_0;
        if !ok {
            let _ = CancelIoEx(h, Some(o));
        }
        GetOverlappedResult(h, o, &mut n, true).ok().filter(|_| ok).map(|_| n as usize)
    }

    /// `msg` schicken; mit `want` auf die passende Antwort warten (hoechstens `ms`)
    pub fn ask(d: &Dev, msg: &[u8], ms: u64, want: Option<&dyn Fn(&[u8]) -> bool>) -> Option<Vec<u8>> {
        let mut out = msg.to_vec();
        out.resize(d.out_len, 0);
        let f = open(&d.path, (FILE_GENERIC_READ | FILE_GENERIC_WRITE).0)?;
        unsafe {
            let ev = File(CreateEventW(None, true, false, None).ok()?);
            let end = std::time::Instant::now() + std::time::Duration::from_millis(ms);
            let mut o = OVERLAPPED { hEvent: ev.0, ..Default::default() };
            let _ = WriteFile(f.0, Some(&out), None, Some(&mut o));
            finish(f.0, &o, 300)?;
            let Some(want) = want else { return Some(Vec::new()) };
            loop {
                let left = end.saturating_duration_since(std::time::Instant::now()).as_millis() as u32;
                if left == 0 {
                    return None;
                }
                let mut b = vec![0u8; d.in_len];
                let mut o = OVERLAPPED { hEvent: ev.0, ..Default::default() };
                let _ = ReadFile(f.0, Some(&mut b), None, Some(&mut o));
                let n = finish(f.0, &o, left)?;
                b.truncate(n);
                if want(&b) {
                    return Some(b);
                }
            }
        }
    }
}

#[cfg(windows)]
mod win {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Mutex;
    use std::time::{Duration, Instant};

    use tauri::AppHandle;

    use super::{came_back, hid, headset, rates, reason, stages, Info};

    const LOGITECH: u16 = 0x046d;
    const STEELSERIES: u16 = 0x1038;
    /// Karte ist offen: oefter nachsehen
    pub static WATCH: AtomicBool = AtomicBool::new(false);
    /// ein Gespraech mit den Geraeten zur Zeit (Abfrage und Knopfdruck kaemen sich sonst in die Quere)
    static BUS: Mutex<()> = Mutex::new(());
    static MOUSE: Mutex<Option<Mouse>> = Mutex::new(None);
    static BASE: Mutex<Option<hid::Dev>> = Mutex::new(None);

    #[derive(Clone)]
    pub struct Mouse {
        dev: hid::Dev,
        idx: u8,
        name: String,
        battery: u8,
        dpi: u8,
        rate: u8,
        profiles: u8,
    }

    impl Mouse {
        fn call(dev: &hid::Dev, idx: u8, feat: u8, func: u8, args: &[u8]) -> Option<Vec<u8>> {
            let f = func << 4 | 0x0a;
            let mut m = vec![0x11, idx, feat, f];
            m.extend(args);
            let r = hid::ask(dev, &m, 500, Some(&|b: &[u8]| {
                b.len() > 4 && b[1] == idx && ((b[2] == feat && b[3] == f) || (matches!(b[2], 0xff | 0x8f) && b[3] == feat))
            }))?;
            (r[2] == feat && r.len() >= 20).then(|| r[4..].to_vec())
        }
        fn q(&self, feat: u8, func: u8, args: &[u8]) -> Option<Vec<u8>> {
            (feat != 0).then(|| Self::call(&self.dev, self.idx, feat, func, args)).flatten()
        }

        fn find(devs: &[hid::Dev]) -> Option<Self> {
            devs.iter().filter(|d| d.vid == LOGITECH && d.page >= 0xff00 && d.out_len == 20).find_map(|dev| {
                // 1: erstes Geraet am Empfaenger, FF: direkt am Kabel
                [1, 0xff].into_iter().find_map(|idx| {
                    let feature = |id: u16| Self::call(dev, idx, 0, 0, &id.to_be_bytes()).map_or(0, |r| r[0]);
                    let info = Some(feature(0x0005)).filter(|f| *f != 0)?;
                    if Self::call(dev, idx, info, 2, &[])?[0] != 3 {
                        return None; // keine Maus
                    }
                    let len = Self::call(dev, idx, info, 0, &[])?[0] as usize;
                    let mut name = Vec::new();
                    while name.len() < len.min(48) {
                        name.extend(Self::call(dev, idx, info, 1, &[name.len() as u8])?);
                    }
                    name.truncate(len);
                    let battery = Some(feature(0x1004)).filter(|f| *f != 0)?;
                    Some(Self {
                        dev: dev.clone(), idx, battery,
                        name: String::from_utf8_lossy(&name).trim().trim_end_matches(" Wireless").to_string(),
                        dpi: feature(0x2201), rate: feature(0x8060), profiles: feature(0x8100),
                    })
                })
            })
        }

        /// eigenes Profil im Geraet aktiv? Dann dessen DPI-Stufen
        fn onboard(&self) -> Option<Vec<u16>> {
            (self.q(self.profiles, 2, &[])?[0] == 1).then(|| {
                let cur = self.q(self.profiles, 4, &[])?;
                let page = [cur[0], cur[1]];
                self.q(self.profiles, 5, &[page[0], page[1], 0, 0]).map(|p| stages(&p))
            }).map(Option::unwrap_or_default)
        }

        fn read(&self) -> Option<Info> {
            let b = self.q(self.battery, 1, &[])?;
            let onboard = self.onboard();
            let rate = self.q(self.rate, 1, &[]).map(|r| r[0]).filter(|ms| *ms > 0);
            Some(Info {
                on: true,
                kind: "mouse",
                name: self.name.clone(),
                battery: b[0].min(100),
                charging: matches!(b[2], 1 | 2),
                dpi: self.q(self.dpi, 2, &[0]).map(|r| u16::from_be_bytes([r[1], r[2]])),
                dpis: onboard.clone().unwrap_or_else(|| vec![800, 1600, 2400, 3200]),
                hz: rate.map(|ms| 1000 / ms as u16),
                // im eigenen Profil steht die Rate fest
                hzs: if onboard.is_some() { vec![] } else { self.q(self.rate, 0, &[]).map(|r| rates(r[0])).unwrap_or_default() },
                ..Default::default()
            })
        }

        fn set(&self, what: &str, value: u16) -> Option<()> {
            match (what, self.onboard()) {
                ("dpi", Some(list)) => {
                    let i = list.iter().position(|d| *d == value)? as u8;
                    self.q(self.profiles, 12, &[i])
                }
                ("dpi", None) => {
                    let [h, l] = value.to_be_bytes();
                    self.q(self.dpi, 3, &[0, h, l])
                }
                ("hz", None) if value > 0 => self.q(self.rate, 2, &[(1000 / value) as u8]),
                _ => None,
            }
            .map(|_| ())
        }
    }

    fn mouse_now(devs: &dyn Fn() -> Vec<hid::Dev>) -> Option<Info> {
        let mut m = MOUSE.lock().unwrap();
        if let Some(i) = m.as_ref().and_then(Mouse::read) {
            return Some(i);
        }
        *m = Mouse::find(&devs());
        m.as_ref()?.read()
    }

    fn base_now(devs: &dyn Fn() -> Vec<hid::Dev>) -> Option<Info> {
        let mut base = BASE.lock().unwrap();
        if base.is_none() {
            *base = devs().into_iter().find(|d| d.vid == STEELSERIES && matches!(d.pid, 0x12e0 | 0x12e5) && d.page >= 0xff00 && d.out_len >= 3);
        }
        let r = hid::ask(base.as_ref()?, &[6, 0xb0], 800, Some(&|b: &[u8]| b.len() > 1 && b[1] == 0xb0));
        if r.is_none() {
            *base = None; // abgezogen
        }
        headset(&r?)
    }

    pub fn set(kind: &str, what: &str, value: u16) -> Option<()> {
        let _bus = BUS.lock().unwrap();
        if kind == "mouse" {
            return MOUSE.lock().unwrap().as_ref()?.set(what, value);
        }
        let base = BASE.lock().unwrap();
        let cmd = match what { "sidetone" if value <= 3 => 0x39, "auto_off" if value <= 6 => 0xc1, _ => return None };
        hid::ask(base.as_ref()?, &[6, cmd, value as u8], 500, None)?;
        hid::ask(base.as_ref()?, &[6, 0x09], 500, None).map(|_| ()) // merken
    }

    /// Verlauf eines Geraets: entscheidet, wann die Karte erscheint
    #[derive(Default)]
    struct Track {
        last: Option<Info>,
        /// beim Start schon Vorhandenes zaehlt nicht als „eingeschaltet“
        started: bool,
        /// letzte Antwort
        seen: Option<Instant>,
    }

    impl Track {
        fn update(&mut self, app: &AppHandle, now: Option<Info>, naps: bool) {
            let was_on = self.last.as_ref().is_some_and(|l| l.on);
            match now {
                Some(mut i) => {
                    let seq = self.last.as_ref().map_or(0, |l| l.seq);
                    let back = self.started && came_back(was_on, naps, self.seen.map(|s| s.elapsed().as_secs()));
                    self.seen = Some(Instant::now());
                    i.seq = seq + reason(self.last.as_ref(), &i, back) as u32;
                    if self.last.as_ref() != Some(&i) {
                        crate::emit_card(app, i.kind, "device-card", &i);
                    }
                    self.last = Some(i);
                }
                None if was_on => {
                    let mut l = self.last.clone().unwrap_or_default();
                    l.on = false;
                    crate::emit_card(app, l.kind, "device-card", &l);
                    self.last = Some(l);
                }
                None => {}
            }
            self.started = true;
        }
    }

    pub fn spawn(app: AppHandle) {
        std::thread::spawn(move || {
            let (mut mouse, mut head) = (Track::default(), Track::default());
            let (mut at, mut moved) = (crate::win::cursor(), Instant::now());
            let (mut polled, mut scan) = (None::<Instant>, None::<Instant>);
            loop {
                std::thread::sleep(Duration::from_secs(1));
                let c = crate::win::cursor();
                if c != at {
                    (at, moved) = (c, Instant::now());
                }
                let watch = WATCH.load(Ordering::Relaxed);
                if polled.is_some_and(|p| p.elapsed() < Duration::from_secs(if watch { 2 } else { 10 })) {
                    continue;
                }
                polled = Some(Instant::now());
                let _bus = BUS.lock().unwrap();
                // Geraeteliste ist teurer als eine Abfrage: hoechstens alle 10 s neu holen
                let fresh = scan.is_none_or(|s| s.elapsed() > Duration::from_secs(9));
                let list = std::cell::OnceCell::new();
                let devs = || list.get_or_init(|| if fresh { hid::list(&[LOGITECH, STEELSERIES]) } else { Vec::new() }).clone();
                let still = moved.elapsed() > Duration::from_secs(45);
                // eine ruhende Maus nicht anfunken: sie schlaeft, und dabei soll sie bleiben
                if !still || watch {
                    mouse.update(&app, mouse_now(&devs), true);
                }
                head.update(&app, base_now(&devs), false);
                if list.get().is_some() && fresh {
                    scan = Some(Instant::now());
                }
            }
        });
    }

    /// Selbsttest am echten Geraet: liest alles und stellt nur ein, was schon eingestellt ist
    #[cfg(test)]
    #[test]
    #[ignore = "braucht Maus und Headset"]
    fn am_geraet() {
        let devs = || hid::list(&[LOGITECH, STEELSERIES]);
        let m = mouse_now(&devs);
        println!("{m:#?}");
        if let Some(d) = m.as_ref().and_then(|m| m.dpi) {
            println!("DPI {d} setzen: {:?}, danach {:?}", set("mouse", "dpi", d), mouse_now(&devs).and_then(|m| m.dpi));
        }
        let h = base_now(&devs);
        println!("{h:#?}");
        if let Some(v) = h.as_ref().and_then(|h| h.auto_off) {
            println!("Abschaltzeit {v} setzen: {:?}, danach {:?}", set("headset", "auto_off", v as u16), base_now(&devs).and_then(|h| h.auto_off));
        }
    }
}

#[cfg(windows)]
pub use win::spawn;
// shortcut: Maus und Headset nur unter Windows, am Mac braucht es IOHIDManager
#[cfg(not(windows))]
pub fn spawn(_: tauri::AppHandle) {}

#[tauri::command]
pub fn device_watch(on: bool) {
    #[cfg(windows)]
    win::WATCH.store(on, std::sync::atomic::Ordering::Relaxed);
    #[cfg(not(windows))]
    let _ = on;
}

#[tauri::command]
pub async fn device_set(kind: String, what: String, value: u16) -> Result<(), String> {
    #[cfg(windows)]
    return tauri::async_runtime::spawn_blocking(move || win::set(&kind, &what, value))
        .await
        .ok()
        .flatten()
        .ok_or_else(|| "nicht angenommen".to_string());
    #[cfg(not(windows))]
    {
        let _ = (kind, what, value);
        Err("nur unter Windows".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn headset_antwort() {
        let mut b = vec![0u8; 64];
        (b[0], b[1], b[6], b[7], b[10], b[12], b[15]) = (6, 0xb0, 1, 8, 2, 5, 8);
        let h = headset(&b).unwrap();
        assert_eq!((h.battery, h.spare, h.anc, h.auto_off, h.charging), (12, Some(100), Some(2), Some(5), false));
        b[15] = 1;
        assert!(headset(&b).is_none(), "ausgeschaltet");
        assert!(headset(&b[..8]).is_none(), "zu kurz");
    }

    #[test]
    fn maus_werte() {
        assert_eq!(rates(0x8b), [125, 250, 500, 1000]);
        assert_eq!(stages(&[1, 2, 0, 0x20, 3, 0x60, 9, 0xff, 0xff, 0, 0, 0, 0]), [800, 2400]);
        assert!(stages(&[1, 2]).is_empty());
    }

    #[test]
    fn schlafende_maus_ist_kein_einschalten() {
        assert!(!came_back(false, true, Some(40)), "eingeschlafen");
        assert!(!came_back(false, true, Some(3600)), "Pause");
        assert!(came_back(false, true, Some(5 * 3600)), "naechster Morgen");
        assert!(!came_back(false, true, None), "schlief schon, als die Notch startete");
        assert!(came_back(false, false, Some(40)), "Headset aus und wieder an");
        assert!(!came_back(true, false, Some(10)), "Headset war nie weg");
    }

    #[test]
    fn anlass() {
        let i = |battery, charging| Info { on: true, battery, charging, ..Default::default() };
        assert!(!reason(None, &i(10, false), false), "beim Start nicht");
        assert!(reason(None, &i(80, false), true), "eingeschaltet");
        assert!(reason(Some(&i(16, false)), &i(15, false), false), "faellt unter die Schwelle");
        assert!(!reason(Some(&i(15, false)), &i(14, false), false), "nur einmal");
        assert!(reason(Some(&i(50, false)), &i(50, true), false), "laedt neu");
    }
}
