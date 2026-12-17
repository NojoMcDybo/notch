//! Audio-Zeile: Ein- und Ausgaenge ueber SteelSeries Sonar umschalten, ohne das Mixer-Menue.
//!
//! Sonar (SteelSeries GG) hat einen lokalen Webserver ohne Anmeldung. Die Adresse steht nicht fest: GG nennt sie in
//! `coreProps.json` (https, selbstsigniert, nur auf diesem Rechner), und `GET /subApps` liefert daraus die Sonar-Adresse.
//! Danach: `GET /audioDevices`, `GET /classicRedirections`, `PUT /classicRedirections/{kanal}/deviceId/{geraet}`.
//! Das ist nicht offiziell dokumentiert (am 17.12.2026 am eigenen PC geprueft). Ein GG-Update kann es aendern;
//! dann meldet `sonar_state` einfach "nicht verfuegbar" und die Zeile bleibt weg.
//!
//! Sicherheit: Es wird nur mit Loopback-Adressen gesprochen, und an Sonar gehen nur Kennungen, die Sonar uns
//! vorher selbst genannt hat (nie Text aus dem Frontend).

use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;

/// Gemerkte Sonar-Adresse (aendert sich bei jedem Start von GG), 30 s
static BASE: Mutex<Option<(String, Instant)>> = Mutex::new(None);

fn agent(verify: bool) -> ureq::Agent {
    let tls = ureq::tls::TlsConfig::builder().disable_verification(!verify).build();
    ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(3)))
        .tls_config(tls)
        .build()
        .into()
}

fn loopback(addr: &str) -> bool {
    let host = addr.trim_start_matches("http://").trim_start_matches("https://");
    let host = host.split(['/', ':']).next().unwrap_or("");
    host == "127.0.0.1" || host == "localhost"
}

/// Adresse von GG aus coreProps.json (nur Windows; auf dem Mac gibt es kein Sonar)
fn gg_address() -> Option<String> {
    let dir = std::env::var_os("ProgramData")?;
    let f = std::path::Path::new(&dir).join("SteelSeries").join("SteelSeries Engine 3").join("coreProps.json");
    let v: Value = serde_json::from_str(&std::fs::read_to_string(f).ok()?).ok()?;
    let a = v.get("ggEncryptedAddress")?.as_str()?.to_string();
    loopback(&a).then_some(a)
}

fn discover() -> Result<String, String> {
    let gg = gg_address().ok_or("SteelSeries GG nicht gefunden")?;
    // selbstsigniertes Zertifikat, Gegenstelle ist 127.0.0.1: Pruefung aus
    let mut resp = agent(false).get(&format!("https://{gg}/subApps")).call().map_err(|e| format!("GG antwortet nicht: {e}"))?;
    let subs: Value = resp.body_mut().read_json().map_err(|e| e.to_string())?;
    let sonar = subs.pointer("/subApps/sonar").ok_or("Sonar nicht in GG")?;
    if sonar.get("isRunning").and_then(Value::as_bool) != Some(true) {
        return Err("Sonar läuft nicht".into());
    }
    let url = sonar.pointer("/metadata/webServerAddress").and_then(Value::as_str).unwrap_or("");
    if url.is_empty() || !loopback(url) {
        return Err("Sonar-Adresse fehlt".into());
    }
    Ok(url.trim_end_matches('/').to_string())
}

fn base() -> Result<String, String> {
    let mut b = BASE.lock().unwrap();
    if let Some((u, t)) = b.as_ref() {
        if t.elapsed() < Duration::from_secs(30) {
            return Ok(u.clone());
        }
    }
    let u = discover()?;
    *b = Some((u.clone(), Instant::now()));
    Ok(u)
}

fn forget() {
    *BASE.lock().unwrap() = None;
}

fn get(path: &str) -> Result<Value, String> {
    let url = format!("{}{}", base()?, path);
    agent(true)
        .get(&url)
        .call()
        .and_then(|mut r| r.body_mut().read_json::<Value>())
        .map_err(|e| {
            forget();
            e.to_string()
        })
}

/// Alles ausser Buchstaben, Ziffern und `-._~` als %XX (die Kennungen enthalten `{` und `}`)
fn pct(s: &str) -> String {
    let mut o = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            o.push(b as char);
        } else {
            o.push_str(&format!("%{b:02X}"));
        }
    }
    o
}

fn put(path: &str) -> Result<(), String> {
    let url = format!("{}{}", base()?, path);
    agent(true).put(&url).send_empty().map(|_| ()).map_err(|e| {
        forget();
        e.to_string()
    })
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Dev {
    pub id: String,
    /// Name aus Windows, schlicht: "Arctis Nova Pro Wireless"
    pub name: String,
    /// kurze Beschriftung fuer den Knopf: "Sonos", "Arctis", "AirPods Pro" (in den Einstellungen aenderbar)
    pub label: String,
    /// "kopfhoerer" | "sonos" | "lautsprecher" | "andere"
    pub kind: &'static str,
    /// Kopfhoerer/Headset: dann zieht der Chat mit um; Lautsprecher (Sonos, Monitor) lassen den Chat im Kopfhoerer
    pub headphones: bool,
}

#[derive(Serialize, Default, Debug)]
pub struct SonarState {
    pub available: bool,
    pub error: Option<String>,
    pub outputs: Vec<Dev>,
    pub mics: Vec<Dev>,
    /// Ausgabe je Kanal: game, media, aux, chat
    pub channels: std::collections::BTreeMap<String, String>,
    pub mic: Option<String>,
    /// Geraet, auf dem Spiel, Musik und Aux gemeinsam liegen (sonst keins)
    pub active: Option<String>,
}

/// Namen wie Windows sie liefert: "Kopfhörer (2- Arctis Nova Pro Wireless)", "5 - 27E6QC (3- AMD High Definition Audio Device)"
fn parts(n: &str) -> (String, String) {
    let mut outer = n.trim().to_string();
    let mut inner = String::new();
    if n.trim_end().ends_with(')') {
        let mut depth = 0;
        for (i, c) in n.char_indices().rev() {
            match c {
                ')' => depth += 1,
                '(' => {
                    depth -= 1;
                    if depth == 0 {
                        outer = n[..i].trim().to_string();
                        inner = n[i + 1..n.trim_end().len() - 1].to_string();
                        break;
                    }
                }
                _ => {}
            }
        }
    }
    // laufende Nummern am Anfang ("2- ", "5 - ")
    let strip = |t: &str| -> String {
        match t.split_once('-') {
            Some((a, b)) if !a.trim().is_empty() && a.trim().chars().all(|c| c.is_ascii_digit()) => b.trim().to_string(),
            _ => t.trim().to_string(),
        }
    };
    (strip(&outer), strip(&inner))
}

const GENERIC: [&str; 10] = ["lautsprecher", "kopfhörer", "kopfhoerer", "mikrofon", "headset", "speakers", "headphones", "microphone", "line", "eingang"];

/// Schlichter Name: bei "Kopfhörer (X)" das X, sonst der Teil vor der Klammer ("27E6QC", "Realtek Digital Output")
fn short_name(n: &str) -> String {
    let (outer, inner) = parts(n);
    if inner.is_empty() || !GENERIC.iter().any(|g| outer.to_lowercase().starts_with(g)) {
        if outer.is_empty() { inner } else { outer }
    } else {
        inner
    }
}

fn kind_of(name: &str) -> &'static str {
    let l = name.to_lowercase();
    if l.contains("sonos") {
        "sonos"
    } else if ["arctis", "kopfh", "headphone", "headset", "airpods", "buds"].iter().any(|k| l.contains(k)) {
        "kopfhoerer"
    } else if ["lautsprecher", "speaker", "digital output", "hdmi", "amd high definition", "nvidia"].iter().any(|k| l.contains(k)) {
        "lautsprecher"
    } else {
        "andere"
    }
}

/// Kurze Beschriftung: bekannte Marken auf ein Wort, sonst die ersten zwei Woerter
fn default_label(short: &str, kind: &str) -> String {
    let l = short.to_lowercase();
    if kind == "sonos" {
        return "Sonos".into();
    }
    if l.contains("arctis") {
        return "Arctis".into();
    }
    if let Some(i) = l.find("airpods") {
        // "AirPods Pro - Find My" -> "AirPods Pro"
        let t = &short[i..];
        return t.split([' ', '-']).filter(|w| !w.is_empty()).take(2).collect::<Vec<_>>().join(" ");
    }
    short.split_whitespace().take(2).collect::<Vec<_>>().join(" ")
}

/// Zweiter Eintrag desselben Bluetooth-Headsets fuers Telefonieren: als Ausgabe nur verwirrend
fn hands_free(name: &str) -> bool {
    let l = name.to_lowercase();
    l.contains("hands-free") || l.contains("freisprech")
}

pub fn dev_from(id: &str, windows_name: &str) -> Dev {
    let short = short_name(windows_name);
    let kind = kind_of(windows_name);
    Dev { id: id.to_string(), label: default_label(&short, kind), name: short, kind, headphones: kind == "kopfhoerer" }
}

/// Windows-eigene Liste (ohne Sonar): alle aktiven Geraete, Standardgeraet = aktiv. Virtuelle Sonar-Kanaele, Steam und
/// der Freisprech-Zweitname werden weggelassen.
#[cfg(windows)]
fn windows_state() -> SonarState {
    let mut st = SonarState { available: true, ..Default::default() };
    for (id, name, render) in crate::audio::endpoints() {
        if name.contains("Steam Streaming") || name.contains("Sonar - ") || (render && hands_free(&name)) {
            continue;
        }
        let dev = dev_from(&id, &name);
        if render { st.outputs.push(dev) } else { st.mics.push(dev) }
    }
    st.active = crate::audio::default_id(true);
    st.mic = crate::audio::default_id(false);
    st
}

/// Aus der Geraeteliste und den Zuordnungen den Zustand fuer die Oberflaeche bauen (ohne Netz, testbar)
pub fn build(devices: &Value, redirections: &Value) -> SonarState {
    let mut st = SonarState { available: true, ..Default::default() };
    for d in devices.as_array().into_iter().flatten() {
        let (Some(id), Some(name)) = (d["id"].as_str(), d["friendlyName"].as_str()) else { continue };
        if d["isVad"].as_bool() == Some(true) || d["state"].as_str() != Some("active") {
            continue;
        }
        // virtuelle Geraete anderer Programme (Steam) sind nie gemeint
        if name.contains("Steam Streaming") {
            continue;
        }
        let flow = d["dataFlow"].as_str();
        if flow == Some("render") && hands_free(name) {
            continue;
        }
        let dev = dev_from(id, name);
        match flow {
            Some("render") => st.outputs.push(dev),
            Some("capture") => st.mics.push(dev),
            _ => {}
        }
    }
    for r in redirections.as_array().into_iter().flatten() {
        let (Some(c), Some(id)) = (r["id"].as_str(), r["deviceId"].as_str()) else { continue };
        if c == "mic" {
            st.mic = Some(id.to_string());
        } else {
            st.channels.insert(c.to_string(), id.to_string());
        }
    }
    let same = ["game", "media", "aux"].iter().filter_map(|c| st.channels.get(*c)).collect::<Vec<_>>();
    if same.len() == 3 && same.iter().all(|x| *x == same[0]) {
        st.active = Some(same[0].clone());
    }
    st
}

/// Zustand: ueber Sonar, sonst ueber Windows selbst (damit es auch auf anderen PCs geht)
fn any_state() -> SonarState {
    let s = state();
    if s.available {
        return s;
    }
    #[cfg(windows)]
    {
        let w = windows_state();
        if !w.outputs.is_empty() || !w.mics.is_empty() {
            return w;
        }
    }
    s
}

/// Letzter gelesener Zustand: audio.rs fragt damit, welches echte Geraet hinter einem Sonar-Kanal steckt
static LAST: Mutex<Option<(Instant, SonarState)>> = Mutex::new(None);

fn state() -> SonarState {
    let run = || -> Result<SonarState, String> {
        let dev = get("/audioDevices")?;
        let red = get("/classicRedirections")?;
        Ok(build(&dev, &red))
    };
    let st = run().unwrap_or_else(|e| SonarState { available: false, error: Some(e), ..Default::default() });
    if st.available {
        *LAST.lock().unwrap() = Some((Instant::now(), SonarState { available: true, error: None, outputs: st.outputs.clone(), mics: vec![], channels: st.channels.clone(), mic: st.mic.clone(), active: st.active.clone() }));
    }
    st
}

/// Windows-Kennung des echten Geraets hinter einem virtuellen Sonar-Kanal ("SteelSeries Sonar - Media (…)" -> Arctis).
/// `None`, wenn es kein Sonar-Kanal ist oder Sonar nicht antwortet.
pub fn real_device_for(virtual_name: &str) -> Option<String> {
    let ch = [("gaming", "game"), ("media", "media"), ("chat", "chat"), ("aux", "aux")]
        .iter()
        .find(|(n, _)| virtual_name.to_lowercase().contains(&format!("sonar - {n}")))?
        .1;
    let fresh = |l: &Option<(Instant, SonarState)>| l.as_ref().is_some_and(|(t, _)| t.elapsed() < Duration::from_secs(10));
    if !fresh(&LAST.lock().unwrap()) {
        state();
    }
    LAST.lock().unwrap().as_ref().and_then(|(_, s)| s.channels.get(ch).cloned())
}

/// Ausgabe waehlen: Spiel, Musik und Aux auf das Geraet; bei Kopfhoerern zieht der Chat mit um, bei Lautsprechern
/// (Sonos, Monitor) bleibt er im Kopfhoerer. Danach kommt die zuletzt dort eingestellte Lautstaerke zurueck
/// (Sonos beim ersten Mal auf ein Drittel).
fn output(id: &str) -> Result<(), String> {
    let s = state();
    if !s.available {
        return windows_switch(id, true, s.error);
    }
    let dev = s.outputs.iter().find(|o| o.id == id).ok_or("Unbekanntes Gerät")?;
    // alle vier Kanaele wechseln: Spiel, Medien, Aux und Chat
    for c in ["game", "media", "aux", "chat"] {
        put(&format!("/classicRedirections/{c}/deviceId/{}", pct(id)))?;
    }
    #[cfg(windows)]
    match crate::sonos::room_of(&dev.name).filter(|_| dev.kind == "sonos") {
        // Sonos-Box: gemerkte Lautstaerke der Box, beim ersten Mal ein Drittel
        Some(room) => crate::audio::apply_remembered(&format!("sonos:{room}"), Some(1.0 / 3.0)),
        // alles andere: Lautstaerke bleibt am Sonar-Kanal, nichts zu setzen
        None => {}
    }
    Ok(())
}

/// Ohne Sonar: Standardgeraet von Windows umstellen
fn windows_switch(id: &str, output: bool, _err: Option<String>) -> Result<(), String> {
    #[cfg(windows)]
    {
        let w = windows_state();
        let list = if output { &w.outputs } else { &w.mics };
        let dev = list.iter().find(|d| d.id == id).ok_or("Unbekanntes Gerät")?;
        crate::audio::set_default(id)?;
        if output {
            if let Some(room) = crate::sonos::room_of(&dev.name).filter(|_| dev.kind == "sonos") {
                crate::audio::apply_remembered(&format!("sonos:{room}"), Some(1.0 / 3.0));
            }
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (id, output);
        Err(_err.unwrap_or_else(|| "Sonar nicht erreichbar".into()))
    }
}

/// Ein einzelnes Mikrofon waehlen (nur aus der Liste, die Sonar selbst geliefert hat)
fn mic(id: &str) -> Result<(), String> {
    let s = state();
    if !s.available {
        return windows_switch(id, false, s.error);
    }
    if !s.mics.iter().any(|m| m.id == id) {
        return Err("Unbekanntes Mikrofon".into());
    }
    put(&format!("/classicRedirections/mic/deviceId/{}", pct(id)))
}

#[tauri::command]
pub async fn sonar_state() -> SonarState {
    tauri::async_runtime::spawn_blocking(any_state).await.unwrap_or_default()
}

#[tauri::command]
pub async fn sonar_output(id: String) -> Result<SonarState, String> {
    tauri::async_runtime::spawn_blocking(move || output(&id).map(|_| any_state())).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn sonar_mic(id: String) -> Result<SonarState, String> {
    tauri::async_runtime::spawn_blocking(move || mic(&id).map(|_| any_state())).await.map_err(|e| e.to_string())?
}

/// Sonos-Box fuer die Karte: Raum, Lautstaerke 0…1, stumm, spielt im WLAN mit der Bluetooth-Box
#[derive(Serialize, Default, Clone)]
pub struct Room {
    room: String,
    volume: f32,
    muted: bool,
    member: bool,
}

/// Zustand der Karte: die Boxen, welche per Bluetooth am PC haengt, und welche anderen per WLAN mitspielen
#[derive(Serialize, Default)]
pub struct SonosState {
    rooms: Vec<Room>,
    /// Raum, der per Bluetooth am PC haengt (sonst die erste Box)
    bluetooth: String,
    /// mindestens eine weitere Box spielt mit
    wifi: bool,
}

#[cfg(windows)]
fn sonos_read() -> SonosState {
    let sp = crate::sonos::speakers();
    let mut rooms: Vec<Room> = sp
        .iter()
        .filter_map(|b| Some(Room { volume: crate::sonos::volume(b.ip).ok()?, muted: crate::sonos::muted(b.ip), room: b.room.clone(), member: false }))
        .collect();
    let bluetooth = crate::audio::endpoints()
        .iter()
        .filter(|(_, _, render)| *render)
        .find_map(|(_, n, _)| crate::sonos::room_of(n).filter(|r| rooms.iter().any(|x| x.room.eq_ignore_ascii_case(r))))
        .or_else(|| rooms.first().map(|r| r.room.clone()))
        .unwrap_or_default();
    if let Some(z) = sp.first().and_then(|b| crate::sonos::zones(b.ip).ok()) {
        let lead = z.iter().find(|(_, r, _)| r.eq_ignore_ascii_case(&bluetooth)).map(|(_, _, l)| l.clone());
        for r in rooms.iter_mut().filter(|r| !r.room.eq_ignore_ascii_case(&bluetooth)) {
            r.member = lead.as_ref().is_some_and(|l| z.iter().any(|(_, name, x)| name.eq_ignore_ascii_case(&r.room) && x == l));
        }
    }
    let wifi = rooms.iter().any(|r| r.member);
    SonosState { rooms, bluetooth, wifi }
}

/// Zonenliste neu lesen, bis sie dem Wunsch entspricht (Sonos braucht dafuer bis zu ein paar Sekunden)
#[cfg(windows)]
fn sonos_settle(want: &[String]) -> SonosState {
    let mut s = sonos_read();
    for _ in 0..10 {
        let have: Vec<&str> = s.rooms.iter().filter(|r| r.member).map(|r| r.room.as_str()).collect();
        if want.iter().all(|w| have.iter().any(|h| h.eq_ignore_ascii_case(w))) && have.iter().all(|h| want.iter().any(|w| w.eq_ignore_ascii_case(h))) {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(400));
        s = sonos_read();
    }
    s
}

#[tauri::command]
pub async fn sonos_rooms() -> SonosState {
    #[cfg(windows)]
    {
        return tauri::async_runtime::spawn_blocking(sonos_read).await.unwrap_or_default();
    }
    #[cfg(not(windows))]
    SonosState::default()
}

/// Gruppe auf genau diese Boxen stellen: die Boxen in `members` spielen mit der Bluetooth-Box, alle anderen allein.
/// Leere Liste = Bluetooth (nur die eine Box).
#[tauri::command]
pub async fn sonos_group(members: Vec<String>) -> Result<SonosState, String> {
    #[cfg(windows)]
    {
        return tauri::async_runtime::spawn_blocking(move || {
            let s = sonos_read();
            let sp = crate::sonos::speakers();
            let main = sp.iter().find(|b| b.room.eq_ignore_ascii_case(&s.bluetooth)).or(sp.first()).ok_or("Keine Sonos-Box gefunden")?.clone();
            let zones = crate::sonos::zones(main.ip)?;
            let lead = zones.iter().find(|(_, r, _)| r.eq_ignore_ascii_case(&main.room)).map(|(id, _, _)| id.clone()).ok_or("Box nicht in der Zonenliste")?;
            let want: Vec<String> = members.into_iter().filter(|m| !m.eq_ignore_ascii_case(&main.room)).collect();
            let mut err = None;
            for b in sp.iter().filter(|b| b.room != main.room) {
                let on = want.iter().any(|w| w.eq_ignore_ascii_case(&b.room));
                let r = if on { crate::sonos::join(b.ip, &lead) } else { crate::sonos::leave(b.ip) };
                if let Err(e) = r {
                    err = Some(format!("{}: {e}", b.room));
                }
            }
            let out = sonos_settle(&want);
            match err {
                Some(e) if out.rooms.iter().filter(|r| r.member).count() != want.len() => Err(e),
                _ => Ok(out),
            }
        })
        .await
        .map_err(|e| e.to_string())?;
    }
    #[cfg(not(windows))]
    {
        let _ = members;
        Err("nur Windows".into())
    }
}

/// Lautstaerke (0…1) oder Stumm einer Box setzen; gemerkt wird die Lautstaerke fuer den naechsten Wechsel
#[tauri::command]
pub async fn sonos_set(room: String, volume: Option<f32>, muted: Option<bool>) -> Result<(), String> {
    #[cfg(windows)]
    {
        return tauri::async_runtime::spawn_blocking(move || {
            let b = crate::sonos::find(&room).ok_or("Box nicht gefunden")?;
            if let Some(v) = volume {
                crate::sonos::set_volume(b.ip, v)?;
                crate::audio::remember(&format!("sonos:{}", b.room), v);
            }
            if let Some(m) = muted {
                crate::sonos::set_muted(b.ip, m)?;
            }
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())?;
    }
    #[cfg(not(windows))]
    {
        let _ = (room, volume, muted);
        Err("nur Windows".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn devices() -> Value {
        json!([
            {"friendlyName":"Lautsprecher (Bedroom (SONOS 9EF2))","id":"S","dataFlow":"render","isVad":false,"state":"active"},
            {"friendlyName":"Kopfhörer (2- Arctis Nova Pro Wireless)","id":"K","dataFlow":"render","isVad":false,"state":"active"},
            {"friendlyName":"SteelSeries Sonar - Gaming (SteelSeries Sonar Virtual Audio Device)","id":"V","dataFlow":"render","isVad":true,"state":"active"},
            {"friendlyName":"Lautsprecher (Steam Streaming Speakers)","id":"T","dataFlow":"render","isVad":false,"state":"active"},
            {"friendlyName":"5 - 27E6QC (3- AMD High Definition Audio Device)","id":"M","dataFlow":"render","isVad":false,"state":"disabled"},
            {"friendlyName":"Mikrofon (2- Arctis Nova Pro Wireless)","id":"MK","dataFlow":"capture","isVad":false,"state":"active"},
            {"friendlyName":"SteelSeries Sonar - Microphone (SteelSeries Sonar Virtual Audio Device)","id":"MV","dataFlow":"capture","isVad":true,"state":"active"}
        ])
    }

    #[test]
    fn filtert_virtuelle_inaktive_und_freisprechen() {
        let mut d = devices().as_array().unwrap().clone();
        d.push(json!({"friendlyName":"Headset (AirPods Pro Hands-Free)","id":"HF","dataFlow":"render","isVad":false,"state":"active"}));
        d.push(json!({"friendlyName":"Kopfhörer (AirPods Pro - Find My)","id":"AP","dataFlow":"render","isVad":false,"state":"active"}));
        d.push(json!({"friendlyName":"Headset (AirPods Pro Hands-Free)","id":"APM","dataFlow":"capture","isVad":false,"state":"active"}));
        let r = json!([{"id":"game","deviceId":"K"},{"id":"media","deviceId":"K"},{"id":"aux","deviceId":"K"},{"id":"chat","deviceId":"K"},{"id":"mic","deviceId":"MK"}]);
        let s = build(&Value::Array(d), &r);
        let ids: Vec<_> = s.outputs.iter().map(|o| o.id.as_str()).collect();
        assert_eq!(ids, ["S", "K", "AP"]);
        assert_eq!(s.mics.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["MK", "APM"]);
        assert_eq!(s.outputs[0].kind, "sonos");
        assert_eq!(s.outputs[0].label, "Sonos");
        assert_eq!(s.outputs[1].label, "Arctis");
        assert_eq!(s.outputs[2].label, "AirPods Pro");
        assert!(s.outputs[1].headphones && s.outputs[2].headphones && !s.outputs[0].headphones);
        assert_eq!(s.active.as_deref(), Some("K"));
        assert_eq!(s.mic.as_deref(), Some("MK"));
    }

    #[test]
    fn aktiv_nur_wenn_drei_kanaele_gleich() {
        let r = json!([{"id":"game","deviceId":"S"},{"id":"media","deviceId":"S"},{"id":"aux","deviceId":"S"},{"id":"chat","deviceId":"K"}]);
        assert_eq!(build(&devices(), &r).active.as_deref(), Some("S"));
        let r = json!([{"id":"game","deviceId":"S"},{"id":"media","deviceId":"K"},{"id":"aux","deviceId":"K"}]);
        assert_eq!(build(&devices(), &r).active, None);
    }

    #[test]
    fn namen() {
        assert_eq!(short_name("Kopfhörer (2- Arctis Nova Pro Wireless)"), "Arctis Nova Pro Wireless");
        assert_eq!(short_name("Realtek Digital Output (2- Realtek(R) Audio)"), "Realtek Digital Output");
        assert_eq!(short_name("5 - 27E6QC (3- AMD High Definition Audio Device)"), "27E6QC");
        assert_eq!(short_name("Lautsprecher (Bedroom (SONOS 9EF2))"), "Bedroom (SONOS 9EF2)");
        assert_eq!(short_name("Mikrofon (2- Arctis Nova Pro Wireless)"), "Arctis Nova Pro Wireless");
        assert_eq!(short_name("Ohne Klammer"), "Ohne Klammer");
    }

    #[test]
    fn kennung_wird_kodiert() {
        assert_eq!(pct("{0.0.0.00000000}.{ab-1}"), "%7B0.0.0.00000000%7D.%7Bab-1%7D");
    }

    #[test]
    fn nur_loopback() {
        assert!(loopback("127.0.0.1:6327"));
        assert!(loopback("http://127.0.0.1:56595"));
        assert!(!loopback("http://evil.example:1/"));
        assert!(!loopback("http://127.0.0.1.evil.example/"));
    }

    /// Echter PC mit laufendem Sonar: nur lesen
    #[test]
    #[ignore]
    fn echt_lesen() {
        let s = state();
        println!("{s:#?}");
        assert!(s.available, "{:?}", s.error);
    }
}
