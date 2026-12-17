//! AirPods an diesem PC ohne neues Koppeln: geht das Case in der Naehe auf, meldet `airpods` das ans Frontend
//! (Karte, airpods.ts). Verbinden/Trennen ist derselbe Auftrag an den Bluetooth-Treiber wie in den
//! Windows-Einstellungen; die Kopplung zum iPhone bleibt dabei bestehen.
//!
//! Aufbau der Apple-Meldung nach sinanovicanes/winpods, Verbinden nach SumirSeth/wisp (beide MIT,
//! siehe docs/drittcode.md).

use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter};
use windows::core::{Interface, Ref};
use windows::Devices::Bluetooth::Advertisement::*;
use windows::Foundation::TypedEventHandler;
use windows::Storage::Streams::DataReader;
use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
use windows::Win32::Media::Audio::*;
use windows::Win32::Media::KernelStreaming::*;
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_ALL, COINIT_MULTITHREADED, STGM_READ};

// ---------- Apples "Proximity Pairing"-Meldung (BLE) ----------

const APPLE: u16 = 0x004C;
/// Signalstaerke, ab der die AirPods als „hier am Schreibtisch“ gelten (gemessen: -52 bis -58 dBm)
const NEAR_DBM: i16 = -70;
/// AirPods 1–4, Pro 1–3, Max
const MODELS: [u16; 11] = [0x2002, 0x200F, 0x2013, 0x2019, 0x201B, 0x200E, 0x2014, 0x2024, 0x2027, 0x200A, 0x201F];

#[derive(Debug, PartialEq, Eq)]
struct Pods {
    model: u16,
    left: Option<u8>,
    right: Option<u8>,
    /// nur bekannt, solange ein Stoepsel im Case steckt
    case: Option<u8>,
    lid_open: bool,
}

/// `data`: Herstellerdaten ohne Herstellerkennung. Die hinteren 16 Byte sind verschluesselt und bleiben ungelesen.
fn parse(data: &[u8]) -> Option<Pods> {
    if data.len() != 27 || data[0] != 0x07 || data[1] != 25 {
        return None;
    }
    let percent = |n: u8| (n <= 10).then_some(n * 10);
    // die Meldung kommt von einem der beiden Stoepsel; "eigener" steht im unteren Halbbyte
    let from_left = data[5] & 0x20 != 0;
    let (own, other) = (percent(data[6] & 0x0F), percent(data[6] >> 4));
    let (left, right) = if from_left { (own, other) } else { (other, own) };
    Some(Pods { model: u16::from_le_bytes([data[3], data[4]]), left, right, case: percent(data[7] & 0x0F), lid_open: data[8] & 0x08 == 0 })
}

// ---------- Wann die Karte erscheint ----------

#[derive(Serialize, Clone, Default, Debug, PartialEq)]
pub struct State {
    /// zaehlt jedes neue Oeffnen des Case
    seq: u32,
    open: bool,
    name: String,
    connected: bool,
    left: Option<u8>,
    right: Option<u8>,
    case: Option<u8>,
}

#[derive(Default)]
struct Lid {
    state: State,
    heard: Option<Instant>,
}

impl Lid {
    fn feed(&mut self, p: &Pods, dbm: i16, now: Instant) {
        if dbm < NEAR_DBM || !MODELS.contains(&p.model) {
            return;
        }
        let s = &mut self.state;
        if p.case.is_some() && !p.lid_open {
            // beide Stoepsel senden: ein einzelnes „zu“ direkt nach „offen“ zaehlt nicht
            if self.heard.is_some_and(|t| now - t > Duration::from_secs(2)) {
                s.open = false;
            }
            return;
        }
        if !s.open {
            // nur ein offenes Case loest aus, nicht AirPods, die schon getragen werden
            if p.case.is_none() {
                return;
            }
            (s.seq, s.open, s.left, s.right, s.case) = (s.seq + 1, true, None, None, None);
        }
        (s.left, s.right, s.case) = (p.left.or(s.left), p.right.or(s.right), p.case.or(s.case));
        self.heard = Some(now);
    }

    fn tick(&mut self, now: Instant) {
        if self.heard.is_some_and(|t| now - t > Duration::from_secs(10)) {
            self.state.open = false;
        }
    }
}

// ---------- Gekoppelte AirPods als Wiedergabegeraet ----------

struct Headphones {
    name: String,
    /// Musik-Eintrag (nicht der fuers Headset/Telefonieren)
    stereo: bool,
    endpoint: IMMDevice,
    control: IKsControl,
}

impl Headphones {
    fn connected(&self) -> bool {
        unsafe { self.endpoint.GetState() }.is_ok_and(|s| s == DEVICE_STATE_ACTIVE)
    }
}

/// „Verbunden“ heisst: der Musik-Eintrag laeuft. Windows haelt das Headset oft allein verbunden.
fn playing(pods: &[Headphones]) -> bool {
    let stereo = pods.iter().any(|h| h.stereo);
    pods.iter().any(|h| (h.stereo || !stereo) && h.connected())
}

/// "Kopfhörer (AirPods Pro - Find My)" -> "AirPods Pro"; Ton- und Headset-Eintrag bekommen denselben Namen
fn display_name(endpoint: &str) -> String {
    let inner = endpoint.split_once('(').and_then(|(_, r)| r.rsplit_once(')')).map_or(endpoint, |(i, _)| i);
    inner.trim().trim_end_matches(" Hands-Free").trim_end_matches(" Stereo").trim_end_matches(" - Find My").trim().to_string()
}

/// Der Auftrag geht nicht an das Audiogeraet selbst, sondern an den Bluetooth-Treiber dahinter.
unsafe fn control(endpoint: &IMMDevice, devices: &IMMDeviceEnumerator) -> Option<IKsControl> {
    let topology: IDeviceTopology = endpoint.Activate(CLSCTX_ALL, None).ok()?;
    for i in 0..topology.GetConnectorCount().ok()? {
        let Ok(other) = topology.GetConnector(i).and_then(|c| c.GetConnectedTo()) else { continue };
        let Ok(part) = other.cast::<IPart>() else { continue };
        let Ok(id) = part.GetTopologyObject().and_then(|t| t.GetDeviceId()) else { continue };
        let adapter = devices.GetDevice(id);
        CoTaskMemFree(Some(id.0.cast()));
        if let Ok(control) = adapter.and_then(|a| a.Activate::<IKsControl>(CLSCTX_ALL, None)) {
            return Some(control);
        }
    }
    None
}

unsafe fn request(control: &IKsControl, id: KSPROPERTY_BTAUDIO, flags: u32, buffer: &mut [u8]) -> windows::core::Result<()> {
    let property = KSIDENTIFIER {
        Anonymous: KSIDENTIFIER_0 { Anonymous: KSIDENTIFIER_0_0 { Set: KSPROPSETID_BtAudio, Id: id.0 as u32, Flags: flags } },
    };
    let data = if buffer.is_empty() { std::ptr::null_mut() } else { buffer.as_mut_ptr().cast() };
    let mut returned = 0;
    control.KsProperty(&property, size_of::<KSIDENTIFIER>() as u32, data, buffer.len() as u32, &mut returned)
}

/// Die Eintraege eines Paars AirPods (verbunden oder nur gekoppelt); bei mehreren Paaren das verbundene, sonst das erste.
// shortcut: erkannt am Namen „AirPods“; umbenannte ohne das Wort fehlen -> dann nach Apples Herstellerkennung suchen
fn paired() -> windows::core::Result<Vec<Headphones>> {
    let mut found = Vec::new();
    unsafe {
        let devices: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
        let all = devices.EnumAudioEndpoints(eRender, DEVICE_STATE(DEVICE_STATE_ACTIVE.0 | DEVICE_STATE_UNPLUGGED.0))?;
        for i in 0..all.GetCount()? {
            let Ok(endpoint) = all.Item(i) else { continue };
            let name = endpoint
                .OpenPropertyStore(STGM_READ)
                .and_then(|s| s.GetValue(&PKEY_Device_FriendlyName))
                .map(|v| v.to_string())
                .unwrap_or_default();
            if !name.to_lowercase().contains("airpods") {
                continue;
            }
            let Some(control) = control(&endpoint, &devices) else { continue };
            if request(&control, KSPROPERTY_ONESHOT_RECONNECT, KSPROPERTY_TYPE_BASICSUPPORT, &mut [0; 64]).is_ok() {
                found.push(Headphones { name: display_name(&name), stereo: !name.contains("Hands-Free"), endpoint, control });
            }
        }
    }
    if let Some(pick) = found.iter().find(|h| h.connected()).or(found.first()).map(|h| h.name.clone()) {
        found.retain(|h| h.name == pick);
    }
    Ok(found)
}

/// Auftrag schicken und warten: „angenommen“ heisst noch nicht „verbunden“. Nach Benutzung am iPhone braucht Windows
/// oft mehrere Anlaeufe, darum alle 5 s erneut anstossen, solange sich nichts getan hat (insgesamt 30 s).
fn switch(connect: bool) -> Result<(), String> {
    let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    let pods = paired().map_err(|e| e.to_string())?;
    if pods.is_empty() {
        return Err("Nicht gekoppelt".into());
    }
    let id = if connect { KSPROPERTY_ONESHOT_RECONNECT } else { KSPROPERTY_ONESHOT_DISCONNECT };
    for _ in 0..6 {
        // trennen: erst fertig, wenn auch das Headset weg ist
        let done = |pods: &[Headphones]| if connect { playing(pods) } else { !pods.iter().any(Headphones::connected) };
        if done(&pods) {
            return Ok(());
        }
        for h in &pods {
            let _ = unsafe { request(&h.control, id, KSPROPERTY_TYPE_GET, &mut []) };
        }
        for _ in 0..20 {
            std::thread::sleep(Duration::from_millis(250));
            if done(&pods) {
                return Ok(());
            }
        }
    }
    Err(if connect { "Nicht erreichbar" } else { "Trennen ging nicht" }.into())
}

#[tauri::command]
pub async fn airpods_connect() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(|| switch(true)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn airpods_release() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(|| switch(false)).await.map_err(|e| e.to_string())?
}

// ---------- Lauschen ----------

fn apple_data(args: &BluetoothLEAdvertisementReceivedEventArgs) -> windows::core::Result<Option<Vec<u8>>> {
    for item in args.Advertisement()?.ManufacturerData()? {
        if item.CompanyId()? == APPLE {
            let data = item.Data()?;
            let mut bytes = vec![0; data.Length()? as usize];
            DataReader::FromBuffer(&data)?.ReadBytes(&mut bytes)?;
            return Ok(Some(bytes));
        }
    }
    Ok(None)
}

fn watch(tx: mpsc::Sender<(Pods, i16)>) -> windows::core::Result<BluetoothLEAdvertisementWatcher> {
    let watcher = BluetoothLEAdvertisementWatcher::new()?;
    watcher.Received(&TypedEventHandler::new(move |_, args: Ref<BluetoothLEAdvertisementReceivedEventArgs>| {
        let Some(args) = args.as_ref() else { return Ok(()) };
        if let Some(pods) = apple_data(args)?.as_deref().and_then(parse) {
            let _ = tx.send((pods, args.RawSignalStrengthInDBm()?));
        }
        Ok(())
    }))?;
    watcher.Start()?;
    Ok(watcher)
}

/// Lauscht nur, solange die Karte an ist und AirPods gekoppelt sind.
pub fn spawn(app: AppHandle) {
    std::thread::spawn(move || {
        let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        let (tx, rx) = mpsc::channel();
        let mut watcher: Option<BluetoothLEAdvertisementWatcher> = None;
        let mut lid = Lid::default();
        let mut last = State::default();
        let mut checked: Option<Instant> = None;
        loop {
            match rx.recv_timeout(Duration::from_millis(500)) {
                Ok((pods, dbm)) => lid.feed(&pods, dbm, Instant::now()),
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => return,
            }
            lid.tick(Instant::now());

            // Geraeteliste: bei offenem Case jede Sekunde (Stand „verbunden“), sonst alle 5 s
            let fresh = lid.state.open != last.open;
            if fresh || checked.is_none_or(|t| t.elapsed() > Duration::from_secs(if lid.state.open { 1 } else { 5 })) {
                checked = Some(Instant::now());
                let on = crate::settings_value("/airpods/card").and_then(|v| v.as_bool()).unwrap_or(true);
                let pods = if on { paired().unwrap_or_default() } else { Vec::new() };
                lid.state.connected = playing(&pods);
                lid.state.name = pods.first().map(|h| h.name.clone()).unwrap_or_default();
                let died = watcher.as_ref().is_some_and(|w| w.Status().is_ok_and(|s| s == BluetoothLEAdvertisementWatcherStatus::Aborted));
                if pods.is_empty() || died {
                    if let Some(w) = watcher.take() {
                        let _ = w.Stop();
                    }
                    lid.state.open = false;
                }
                if !pods.is_empty() && watcher.is_none() {
                    // Bluetooth aus: beim naechsten Durchlauf wieder versuchen
                    watcher = watch(tx.clone()).ok();
                }
            }

            if lid.state != last && lid.state.seq > 0 {
                last = lid.state.clone();
                let _ = app.emit("airpods", &last);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn packet(status: u8, pods: u8, case: u8, lid: u8) -> Vec<u8> {
        let mut d = vec![0x07, 25, 0x01, 0x14, 0x20, status, pods, case, lid];
        d.resize(27, 0);
        d
    }

    #[test]
    fn akku_seiten_und_deckel() {
        // von links gemeldet: unteres Halbbyte = links
        let p = parse(&packet(0x24, 0x87, 0x05, 0x00)).unwrap();
        assert_eq!((p.model, p.left, p.right, p.case, p.lid_open), (0x2014, Some(70), Some(80), Some(50), true));
        // von rechts gemeldet: getauscht; 15 = unbekannt; Deckel zu
        let p = parse(&packet(0x00, 0xF7, 0x0F, 0x08)).unwrap();
        assert_eq!((p.left, p.right, p.case, p.lid_open), (None, Some(70), None, false));
        assert!(parse(&[0x10, 5, 0, 0]).is_none());
        assert!(parse(&packet(0, 0, 0, 0)[..26]).is_none());
    }

    #[test]
    fn karte_nur_beim_oeffnen_in_der_naehe() {
        let (open, closed, worn) = (packet(0x24, 0xAA, 0x08, 0), packet(0x24, 0xAA, 0x08, 0x08), packet(0x20, 0xAA, 0x0F, 0));
        let p = |d: &[u8]| parse(d).unwrap();
        let t = Instant::now();
        let at = |s| t + Duration::from_secs(s);
        let mut lid = Lid::default();
        lid.feed(&p(&open), -90, at(0)); // zu weit weg
        lid.feed(&p(&worn), -50, at(0)); // getragen, Case unbekannt
        assert_eq!(lid.state.seq, 0);
        lid.feed(&p(&open), -55, at(1));
        lid.feed(&p(&closed), -55, at(2)); // Ausreisser des zweiten Stoepsels
        assert!(lid.state.open);
        lid.feed(&p(&worn), -55, at(3)); // herausgenommen: Karte bleibt, Case-Akku bleibt bekannt
        assert_eq!((lid.state.seq, lid.state.open, lid.state.case), (1, true, Some(80)));
        lid.feed(&p(&closed), -55, at(6));
        assert!(!lid.state.open);
        lid.feed(&p(&open), -55, at(8));
        assert_eq!((lid.state.seq, lid.state.open), (2, true));
        lid.tick(at(20)); // Funkstille
        assert!(!lid.state.open);
    }

    /// Am echten Rechner, ohne zu verbinden: `cargo test --lib airpods -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn echt_gekoppelt_und_empfang() {
        let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        for h in paired().unwrap() {
            let full = unsafe { h.endpoint.OpenPropertyStore(STGM_READ).and_then(|s| s.GetValue(&PKEY_Device_FriendlyName)) };
            println!("gekoppelt: {} = {} (stereo: {}, aktiv: {})", h.name, full.map(|v| v.to_string()).unwrap_or_default(), h.stereo, h.connected());
        }
        println!("Musik verbunden: {}", playing(&paired().unwrap()));
        let (tx, rx) = mpsc::channel();
        let watcher = watch(tx).unwrap();
        let (start, mut lid, mut count) = (Instant::now(), Lid::default(), 0);
        while start.elapsed() < Duration::from_secs(20) {
            if let Ok((pods, dbm)) = rx.recv_timeout(Duration::from_millis(500)) {
                count += 1;
                lid.feed(&pods, dbm, Instant::now());
            }
        }
        let _ = watcher.Stop();
        println!("{count} Meldungen, Stand {:?}", lid.state);
    }

    #[test]
    fn name_ohne_windows_beiwerk() {
        assert_eq!(display_name("Kopfhörer (AirPods Pro - Find My)"), "AirPods Pro");
        assert_eq!(display_name("Headset (AirPods von Nojo (2))"), "AirPods von Nojo (2)");
        assert_eq!(display_name("AirPods Max"), "AirPods Max");
        assert_eq!(display_name("Headset (AirPods Pro - Find My Hands-Free)"), "AirPods Pro");
    }
}
