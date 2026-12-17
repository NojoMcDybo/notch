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
    pub name: String,
    /// "kopfhoerer" | "sonos" | "andere"
    pub kind: &'static str,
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
    /// "kopfhoerer" | "sonos" | "gemischt"
    pub scene: Option<&'static str>,
}

/// Schoener Name: "Kopfhörer (2- Arctis Nova Pro Wireless)" -> "Arctis Nova Pro Wireless"
fn short_name(n: &str) -> String {
    // Inhalt der letzten, zusammengehoerigen Klammer (verschachtelte zaehlen mit)
    let mut inner = n;
    if n.ends_with(')') {
        let mut depth = 0;
        for (i, c) in n.char_indices().rev() {
            match c {
                ')' => depth += 1,
                '(' => {
                    depth -= 1;
                    if depth == 0 {
                        inner = &n[i + 1..n.len() - 1];
                        break;
                    }
                }
                _ => {}
            }
        }
    }
    // Windows stellt manchmal "2- " (laufende Nummer) voran
    let inner = inner.split_once("- ").filter(|(a, _)| a.trim().chars().all(|c| c.is_ascii_digit())).map(|(_, b)| b).unwrap_or(inner);
    inner.trim().to_string()
}

fn kind_of(name: &str) -> &'static str {
    let l = name.to_lowercase();
    if l.contains("sonos") {
        "sonos"
    } else if ["arctis", "kopfh", "headphone", "headset"].iter().any(|k| l.contains(k)) {
        "kopfhoerer"
    } else {
        "andere"
    }
}

/// Aus der Geraeteliste und den Zuordnungen den Zustand fuer die Oberflaeche bauen (ohne Netz, testbar)
pub fn build(devices: &Value, redirections: &Value) -> SonarState {
    let mut st = SonarState { available: true, ..Default::default() };
    for d in devices.as_array().into_iter().flatten() {
        let (Some(id), Some(name)) = (d["id"].as_str(), d["friendlyName"].as_str()) else { continue };
        if d["isVad"].as_bool() == Some(true) || d["state"].as_str() != Some("active") {
            continue;
        }
        // virtuelle Geraete anderer Programme (Steam) taugen hier nicht
        if name.contains("Steam Streaming") {
            continue;
        }
        let dev = Dev { id: id.to_string(), name: short_name(name), kind: kind_of(name) };
        match d["dataFlow"].as_str() {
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
    // Szene: alle drei Spielkanaele auf demselben Geraet, das wir als Kopfhoerer bzw. Sonos kennen
    let same = ["game", "media", "aux"].iter().filter_map(|c| st.channels.get(*c)).collect::<Vec<_>>();
    if same.len() == 3 && same.iter().all(|x| *x == same[0]) {
        st.scene = Some(match st.outputs.iter().find(|o| &o.id == same[0]).map(|o| o.kind) {
            Some("sonos") => "sonos",
            Some("kopfhoerer") => "kopfhoerer",
            _ => "gemischt",
        });
    } else if !same.is_empty() {
        st.scene = Some("gemischt");
    }
    st
}

fn state() -> SonarState {
    let run = || -> Result<SonarState, String> {
        let dev = get("/audioDevices")?;
        let red = get("/classicRedirections")?;
        Ok(build(&dev, &red))
    };
    run().unwrap_or_else(|e| SonarState { available: false, error: Some(e), ..Default::default() })
}

fn scene(name: &str) -> Result<(), String> {
    let s = state();
    if !s.available {
        return Err(s.error.unwrap_or_else(|| "Sonar nicht erreichbar".into()));
    }
    let find = |k: &str| s.outputs.iter().find(|o| o.kind == k).map(|o| o.id.clone());
    // Kopfhoerer: alles dorthin. Sonos: Spiel, Musik und Aux auf die Box, Chat bleibt im Kopfhoerer.
    let (target, with_chat) = match name {
        "kopfhoerer" => (find("kopfhoerer").ok_or("Kein Kopfhörer gefunden")?, true),
        "sonos" => (find("sonos").ok_or("Keine Sonos-Box gefunden")?, false),
        _ => return Err("Unbekannte Szene".into()),
    };
    let mut channels = vec!["game", "media", "aux"];
    if with_chat {
        channels.push("chat");
    }
    for c in channels {
        put(&format!("/classicRedirections/{c}/deviceId/{}", pct(&target)))?;
    }
    Ok(())
}

/// Ein einzelnes Mikrofon waehlen (nur aus der Liste, die Sonar selbst geliefert hat)
fn mic(id: &str) -> Result<(), String> {
    let s = state();
    if !s.available {
        return Err(s.error.unwrap_or_else(|| "Sonar nicht erreichbar".into()));
    }
    if !s.mics.iter().any(|m| m.id == id) {
        return Err("Unbekanntes Mikrofon".into());
    }
    put(&format!("/classicRedirections/mic/deviceId/{}", pct(id)))
}

#[tauri::command]
pub async fn sonar_state() -> SonarState {
    tauri::async_runtime::spawn_blocking(state).await.unwrap_or_default()
}

#[tauri::command]
pub async fn sonar_scene(name: String) -> Result<SonarState, String> {
    tauri::async_runtime::spawn_blocking(move || scene(&name).map(|_| state())).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn sonar_mic(id: String) -> Result<SonarState, String> {
    tauri::async_runtime::spawn_blocking(move || mic(&id).map(|_| state())).await.map_err(|e| e.to_string())?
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
    fn filtert_virtuelle_und_inaktive() {
        let r = json!([{"id":"game","deviceId":"K"},{"id":"media","deviceId":"K"},{"id":"aux","deviceId":"K"},{"id":"chat","deviceId":"K"},{"id":"mic","deviceId":"MK"}]);
        let s = build(&devices(), &r);
        let ids: Vec<_> = s.outputs.iter().map(|o| o.id.as_str()).collect();
        assert_eq!(ids, ["S", "K"]);
        assert_eq!(s.mics.len(), 1);
        assert_eq!(s.outputs[0].kind, "sonos");
        assert_eq!(s.outputs[1].name, "Arctis Nova Pro Wireless");
        assert_eq!(s.scene, Some("kopfhoerer"));
        assert_eq!(s.mic.as_deref(), Some("MK"));
    }

    #[test]
    fn szene_sonos_und_gemischt() {
        let r = json!([{"id":"game","deviceId":"S"},{"id":"media","deviceId":"S"},{"id":"aux","deviceId":"S"},{"id":"chat","deviceId":"K"},{"id":"mic","deviceId":"MK"}]);
        assert_eq!(build(&devices(), &r).scene, Some("sonos"));
        let r = json!([{"id":"game","deviceId":"S"},{"id":"media","deviceId":"K"},{"id":"aux","deviceId":"K"}]);
        assert_eq!(build(&devices(), &r).scene, Some("gemischt"));
    }

    #[test]
    fn namen() {
        assert_eq!(short_name("Kopfhörer (2- Arctis Nova Pro Wireless)"), "Arctis Nova Pro Wireless");
        assert_eq!(short_name("Realtek Digital Output (2- Realtek(R) Audio)"), "Realtek(R) Audio");
        assert_eq!(short_name("Lautsprecher (Bedroom (SONOS 9EF2))"), "Bedroom (SONOS 9EF2)");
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
