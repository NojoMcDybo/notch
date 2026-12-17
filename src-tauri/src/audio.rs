//! Lautstaerke ueber Core Audio (ohne das Windows-Lautstaerke-Popup auszuloesen).
//!
//! Gesteuert wird das Ausgabegeraet, auf dem der angezeigte Player gerade wirklich spielt —
//! nicht stur das Standardgeraet. Bei SteelSeries Sonar z. B. laeuft Spotify auf
//! "Sonar - Media", Spiele auf "Sonar - Gaming"; die Notch findet die Audio-Sitzung des
//! Players auf allen Ausgabegeraeten und regelt genau diesen Kanal. Spielt nichts,
//! gilt das Windows-Standardgeraet.

use serde::Serialize;
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use windows::core::{Interface, GUID, HRESULT, IUnknown, PCWSTR};
use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
use windows::Win32::Media::Audio::Endpoints::{IAudioEndpointVolume, IAudioMeterInformation};
use windows::Win32::Media::Audio::{
    eCapture, eCommunications, eConsole, eMultimedia, eRender, AudioSessionStateActive, IAudioSessionControl2, IAudioSessionManager2, IMMDevice,
    IMMDeviceEnumerator, MMDeviceEnumerator, DEVICE_STATE_ACTIVE,
};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_ALL, COINIT_MULTITHREADED, STGM_READ};

#[derive(Serialize)]
pub struct Volume {
    level: f32,
    muted: bool,
    /// Name des Ausgabegeraets, z. B. "SteelSeries Sonar - Media (SteelSeries Sonar Virtual Audio Device)"
    device: String,
    /// true = Geraet des Players gefunden, false = Windows-Standardgeraet
    follows_player: bool,
}

pub(crate) fn enumerator() -> windows::core::Result<IMMDeviceEnumerator> {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
    }
}

pub(crate) fn device_name(dev: &IMMDevice) -> String {
    unsafe {
        dev.OpenPropertyStore(STGM_READ)
            .and_then(|ps| ps.GetValue(&PKEY_Device_FriendlyName))
            .map(|v| v.to_string())
            .unwrap_or_default()
    }
}

/// Exe-Name des Players aus der Medienquelle: "SpotifyAB…!Spotify" -> "spotify.exe", "chrome.exe" bleibt.
pub(crate) fn player_exe() -> Option<String> {
    let src = crate::media::last()?.source;
    let s = src.rsplit('!').next().unwrap_or(&src).to_lowercase();
    Some(if s.ends_with(".exe") { s } else { format!("{s}.exe") })
}

/// Ausgabegeraet, auf dem der Player eine Audio-Sitzung hat (aktive Sitzungen zuerst).
pub(crate) fn player_device(en: &IMMDeviceEnumerator, exe: &str) -> Option<IMMDevice> {
    unsafe {
        let devices = en.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE).ok()?;
        let mut fallback = None;
        for i in 0..devices.GetCount().ok()? {
            let Ok(dev) = devices.Item(i) else { continue };
            let Ok(mgr) = dev.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) else { continue };
            let Ok(list) = mgr.GetSessionEnumerator() else { continue };
            for j in 0..list.GetCount().unwrap_or(0) {
                let Ok(ctl) = list.GetSession(j) else { continue };
                let Ok(ctl2) = ctl.cast::<IAudioSessionControl2>() else { continue };
                let Ok(pid) = ctl2.GetProcessId() else { continue };
                let name = crate::win::process_path(pid)
                    .map(|p| p.rsplit('\\').next().unwrap_or("").to_lowercase())
                    .unwrap_or_default();
                if name != exe {
                    continue;
                }
                if ctl.GetState().map(|s| s == AudioSessionStateActive).unwrap_or(false) {
                    return Some(dev);
                }
                if fallback.is_none() {
                    fallback = Some(dev.clone());
                }
            }
        }
        fallback
    }
}

/// Geraet waehlen: das des Players, sonst Standard. Spielt der Player auf einem virtuellen Sonar-Kanal, zaehlt das
/// echte Geraet dahinter (Kopfhoerer, Sonos): der Regler der Notch verschiebt den echten Lautstaerkeregler,
/// nicht eine zweite Lautstaerke obendrauf.
enum Tgt {
    Win(IAudioEndpointVolume),
    /// Sonos-Box im WLAN: die Lautstaerke der Box selbst, nicht der digitale Regler am PC
    Sonos(crate::sonos::Speaker),
}

fn target() -> windows::core::Result<(Tgt, String, bool, String)> {
    let en = enumerator()?;
    let (mut dev, follows) = match player_exe().and_then(|exe| player_device(&en, &exe)) {
        Some(d) => (d, true),
        None => (unsafe { en.GetDefaultAudioEndpoint(eRender, eConsole)? }, false),
    };
    // Hinter dem Sonar-Kanal steht eine Sonos-Box: deren eigene Lautstaerke regeln. Bei Kopfhoerern (Arctis, AirPods)
    // bleibt der Sonar-Kanal der Regler; der Windows-Regler des echten Geraets wirkt dort oft nicht (feste 100 %).
    if let Some(real) = crate::sonar::real_device_for(&device_name(&dev)) {
        if let Ok(d) = unsafe { en.GetDevice(&windows::core::HSTRING::from(real)) } {
            if crate::sonos::room_of(&device_name(&d)).is_some() {
                dev = d;
            }
        }
    }
    let name = device_name(&dev);
    if let Some(sp) = crate::sonos::room_of(&name).and_then(|r| crate::sonos::find(&r)) {
        let id = format!("sonos:{}", sp.room);
        return Ok((Tgt::Sonos(sp), name, follows, id));
    }
    let vol = unsafe { dev.Activate::<IAudioEndpointVolume>(CLSCTX_ALL, None)? };
    let id = unsafe { dev.GetId().ok().and_then(|p| p.to_string().ok()).unwrap_or_default() };
    Ok((Tgt::Win(vol), name, follows, id))
}

// ---------- Lautstaerke je Geraet merken ----------

fn volumes_file() -> Option<std::path::PathBuf> {
    Some(std::path::PathBuf::from(std::env::var_os("APPDATA")?).join("de.nojo.notch").join("audio-volumes.json"))
}

fn volumes() -> std::collections::BTreeMap<String, f32> {
    volumes_file()
        .and_then(|f| std::fs::read_to_string(f).ok())
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

/// Zuletzt an der Notch eingestellte Lautstaerke dieses Geraets merken
pub fn remember(id: &str, level: f32) {
    if id.is_empty() {
        return;
    }
    let mut m = volumes();
    m.insert(id.to_string(), (level.clamp(0.0, 1.0) * 100.0).round() / 100.0);
    if let Some(f) = volumes_file() {
        if let Some(d) = f.parent() {
            let _ = std::fs::create_dir_all(d);
        }
        let _ = std::fs::write(f, serde_json::to_string(&m).unwrap_or_default());
    }
}

/// Beim Wechsel auf ein Geraet: gemerkte Lautstaerke zurueck, sonst `default` (None = nicht anfassen)
pub fn apply_remembered(id: &str, default: Option<f32>) {
    // Sonos: id = "sonos:<Raum>", gesetzt wird die Lautstaerke der Box
    if let Some(room) = id.strip_prefix("sonos:") {
        if let (Some(level), Some(sp)) = (volumes().get(id).copied().or(default), crate::sonos::find(room)) {
            let _ = crate::sonos::set_volume(sp.ip, level);
            let _ = crate::sonos::set_muted(sp.ip, false);
        }
        return;
    }
    let Some(level) = volumes().get(id).copied().or(default) else { return };
    let Ok(en) = enumerator() else { return };
    let Ok(dev) = (unsafe { en.GetDevice(&windows::core::HSTRING::from(id)) }) else { return };
    if let Ok(e) = unsafe { dev.Activate::<IAudioEndpointVolume>(CLSCTX_ALL, None) } {
        unsafe {
            let _ = e.SetMasterVolumeLevelScalar(level.clamp(0.0, 1.0), &GUID::zeroed());
            let _ = e.SetMute(false, &GUID::zeroed());
        }
    }
}

fn read(t: &Tgt, device: String, follows_player: bool) -> windows::core::Result<Volume> {
    match t {
        Tgt::Win(e) => unsafe {
            Ok(Volume { level: e.GetMasterVolumeLevelScalar()?, muted: e.GetMute()?.as_bool(), device, follows_player })
        },
        Tgt::Sonos(sp) => Ok(Volume {
            level: crate::sonos::volume(sp.ip).map_err(|e| windows::core::Error::new(windows::core::HRESULT(-1), e))?,
            muted: crate::sonos::muted(sp.ip),
            device,
            follows_player,
        }),
    }
}

// ---------- Pegel fuer den Equalizer ----------

/// Peak-Messer aller Audio-Sitzungen des Players (Spotify hat oft mehrere).
fn player_meters(en: &IMMDeviceEnumerator, exe: &str) -> Vec<IAudioMeterInformation> {
    let mut out = Vec::new();
    unsafe {
        let Ok(devices) = en.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE) else { return out };
        for i in 0..devices.GetCount().unwrap_or(0) {
            let Ok(dev) = devices.Item(i) else { continue };
            let Ok(mgr) = dev.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) else { continue };
            let Ok(list) = mgr.GetSessionEnumerator() else { continue };
            for j in 0..list.GetCount().unwrap_or(0) {
                let Ok(ctl) = list.GetSession(j) else { continue };
                let Ok(ctl2) = ctl.cast::<IAudioSessionControl2>() else { continue };
                let Ok(pid) = ctl2.GetProcessId() else { continue };
                let name = crate::win::process_path(pid)
                    .map(|p| p.rsplit('\\').next().unwrap_or("").to_lowercase())
                    .unwrap_or_default();
                if name == exe {
                    if let Ok(m) = ctl.cast::<IAudioMeterInformation>() {
                        out.push(m);
                    }
                }
            }
        }
    }
    out
}

/// Misst ~30x pro Sekunde den Pegel des Players und schickt ihn als "level" ans Frontend —
/// nur solange Musik laeuft und die Notch sichtbar ist. Findet sich keine Sitzung des Players,
/// wird der Standardausgang gemessen.
pub fn spawn_meter(app: AppHandle) {
    std::thread::spawn(move || {
        let Ok(en) = enumerator() else { return };
        let mut meters: Vec<IAudioMeterInformation> = Vec::new();
        let mut tick = 0u32;
        let mut silent = 0u32;
        loop {
            let playing = crate::media::last().map(|m| m.playing).unwrap_or(false);
            if !playing || crate::FULLSCREEN.load(std::sync::atomic::Ordering::Relaxed) {
                meters.clear();
                std::thread::sleep(Duration::from_millis(250));
                continue;
            }
            // Sitzungen alle ~2 s neu suchen (Player gewechselt, Geraet gewechselt)
            if meters.is_empty() || tick % 60 == 0 {
                meters = player_meters(&en, &player_exe().unwrap_or_default());
                if meters.is_empty() {
                    if let Ok(dev) = unsafe { en.GetDefaultAudioEndpoint(eRender, eConsole) } {
                        if let Ok(m) = unsafe { dev.Activate::<IAudioMeterInformation>(CLSCTX_ALL, None) } {
                            meters.push(m);
                        }
                    }
                }
            }
            tick = tick.wrapping_add(1);
            let peak = meters
                .iter()
                .filter_map(|m| unsafe { m.GetPeakValue().ok() })
                .fold(0.0f32, f32::max);
            // Stille nicht dauernd schicken
            if peak < 0.001 {
                silent += 1;
            } else {
                silent = 0;
            }
            if silent < 3 {
                let _ = app.emit("level", (peak * 1000.0).round() / 1000.0);
            }
            std::thread::sleep(Duration::from_millis(33));
        }
    });
}

#[tauri::command]
pub async fn volume_get() -> Result<Volume, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let run = || -> windows::core::Result<Volume> {
            let (t, d, f, _) = target()?;
            read(&t, d, f)
        };
        run().map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn volume_set(level: f32) -> Result<Volume, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let run = || -> windows::core::Result<Volume> {
            let (t, d, f, id) = target()?;
            remember(&id, level);
            match &t {
                Tgt::Win(e) => unsafe {
                    e.SetMasterVolumeLevelScalar(level.clamp(0.0, 1.0), &GUID::zeroed())?;
                    if level > 0.0 {
                        e.SetMute(false, &GUID::zeroed())?;
                    }
                },
                Tgt::Sonos(sp) => {
                    let to_err = |e: String| windows::core::Error::new(windows::core::HRESULT(-1), e);
                    crate::sonos::set_volume(sp.ip, level).map_err(to_err)?;
                    if level > 0.0 {
                        let _ = crate::sonos::set_muted(sp.ip, false);
                    }
                }
            }
            read(&t, d, f)
        };
        run().map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn volume_mute() -> Result<Volume, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let run = || -> windows::core::Result<Volume> {
            let (t, d, f, _) = target()?;
            match &t {
                Tgt::Win(e) => unsafe {
                    let m = e.GetMute()?.as_bool();
                    e.SetMute(!m, &GUID::zeroed())?;
                },
                Tgt::Sonos(sp) => {
                    let _ = crate::sonos::set_muted(sp.ip, !crate::sonos::muted(sp.ip));
                }
            }
            read(&t, d, f)
        };
        run().map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}


// ---------- Ohne Sonar: Windows-Geraete erkennen und umschalten ----------

/// Undokumentierte, aber seit Windows 7 stabile Schnittstelle IPolicyConfig (nutzen auch SoundSwitch & Co.). Nur
/// `SetDefaultEndpoint` (Eintrag 13 der Funktionstabelle: 3x IUnknown + 10 Methoden davor) wird per Hand aufgerufen.
const IID_POLICY_CONFIG: GUID = GUID::from_u128(0xf8679f50_850a_41cf_9c72_430f290290c8);
type SetDefaultEndpointFn = unsafe extern "system" fn(*mut core::ffi::c_void, PCWSTR, i32) -> HRESULT;

const POLICY_CONFIG_CLIENT: GUID = GUID::from_u128(0x870af99c_171d_4f9e_af0d_e63df40c2bc9);

/// Aktive Wiedergabe- und Aufnahmegeraete: (Kennung, Windows-Name, Wiedergabe?)
pub fn endpoints() -> Vec<(String, String, bool)> {
    let mut out = Vec::new();
    let Ok(en) = enumerator() else { return out };
    for (flow, render) in [(eRender, true), (eCapture, false)] {
        let Ok(list) = (unsafe { en.EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE) }) else { continue };
        for i in 0..unsafe { list.GetCount().unwrap_or(0) } {
            let Ok(dev) = (unsafe { list.Item(i) }) else { continue };
            if let Some(id) = unsafe { dev.GetId().ok().and_then(|p| p.to_string().ok()) } {
                out.push((id, device_name(&dev), render));
            }
        }
    }
    out
}

/// Kennung des Standardgeraets (Wiedergabe oder Aufnahme)
pub fn default_id(render: bool) -> Option<String> {
    let en = enumerator().ok()?;
    let dev = unsafe { en.GetDefaultAudioEndpoint(if render { eRender } else { eCapture }, eConsole).ok()? };
    unsafe { dev.GetId().ok().and_then(|p| p.to_string().ok()) }
}

/// Standardgeraet fuer Spiele/Musik, Filme und Anrufe setzen (Kennung muss ein aktives Geraet sein)
pub fn set_default(id: &str) -> Result<(), String> {
    if !endpoints().iter().any(|(i, _, _)| i == id) {
        return Err("Unbekanntes Gerät".into());
    }
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let unk: IUnknown = CoCreateInstance(&POLICY_CONFIG_CLIENT, None, CLSCTX_ALL).map_err(|e| e.to_string())?;
        let mut raw: *mut core::ffi::c_void = std::ptr::null_mut();
        unk.query(&IID_POLICY_CONFIG, &mut raw).ok().map_err(|e| e.to_string())?;
        let owner = IUnknown::from_raw(raw); // gibt die Schnittstelle am Ende wieder frei
        let vtbl = *(raw as *const *const SetDefaultEndpointFn);
        let set = *vtbl.add(13);
        let wide = windows::core::HSTRING::from(id);
        let mut res = Ok(());
        for role in [eConsole, eMultimedia, eCommunications] {
            if let Err(e) = set(raw, PCWSTR(wide.as_ptr()), role.0).ok() {
                res = Err(e.to_string());
                break;
            }
        }
        drop(owner);
        res
    }
}
