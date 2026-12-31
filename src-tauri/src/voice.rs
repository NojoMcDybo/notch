//! Sprachassistent ueber die OpenAI Realtime API.
//!
//! Der echte API-Schluessel verlaesst Rust nie: hier wird nur ein kurzlebiger Schluessel
//! (client secret) geholt, mit dem das Frontend per WebRTC direkt mit OpenAI spricht.
//! Schluessel: Umgebungsvariable OPENAI_API_KEY, sonst in den Einstellungen eingetragen und
//! mit Windows (DPAPI, nur dieses Benutzerkonto) verschluesselt in
//! %APPDATA%\de.nojo.notch\openai-key.bin. Die alte Klartextdatei openai-key.txt wird
//! beim ersten Lesen uebernommen und geloescht.

use std::path::PathBuf;

use serde::Serialize;
use tauri::{AppHandle, Manager};
#[cfg(windows)]
use windows::core::w;
#[cfg(windows)]
use windows::Win32::Foundation::{LocalFree, HLOCAL};
#[cfg(windows)]
use windows::Win32::Security::Cryptography::{
    CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
};

/// Realtime-Modell nach Einstellung (voice.openaiModel): mini ist Standard, etwa ein Drittel der Kosten
fn realtime_model() -> &'static str {
    match crate::settings_value("/voice/openaiModel").and_then(|v| v.as_str().map(String::from)).as_deref() {
        Some("full") => "gpt-realtime-2.1",
        _ => "gpt-realtime-2.1-mini",
    }
}
const SECRETS_URL: &str = "https://api.openai.com/v1/realtime/client_secrets";
const MODELS_URL: &str = "https://api.openai.com/v1/models";

pub(crate) fn data_file(app: &AppHandle, name: &str) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|d| d.join(name))
}

/// Mac-Gegenstueck zu DPAPI: AES-256-GCM, der Schluessel dazu liegt im Schluesselbund (nur dieses Benutzerkonto).
/// Dateiformat: 12 Byte Nonce + Geheimtext mit Tag. Gleiche Dateien und Aufrufer wie unter Windows.
#[cfg(not(windows))]
pub(crate) fn dpapi(data: &[u8], protect: bool) -> Result<Vec<u8>, String> {
    use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN};
    use security_framework::passwords::{get_generic_password, set_generic_password};
    const SERVICE: &str = "de.nojo.notch";
    const ACCOUNT: &str = "Dateischluessel";
    let raw = match get_generic_password(SERVICE, ACCOUNT) {
        Ok(k) if k.len() == 32 => k,
        _ if protect => {
            let mut k = vec![0u8; 32];
            if !crate::share::os_random(&mut k) {
                return Err("kein Zufall vom System".into());
            }
            set_generic_password(SERVICE, ACCOUNT, &k).map_err(|e| format!("Schlüsselbund: {e}"))?;
            k
        }
        _ => return Err("Schlüssel fehlt im Schlüsselbund".into()),
    };
    let key = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, &raw).map_err(|_| "Schlüssel ungültig")?);
    if protect {
        let mut nonce = [0u8; NONCE_LEN];
        if !crate::share::os_random(&mut nonce) {
            return Err("kein Zufall vom System".into());
        }
        let mut buf = data.to_vec();
        key.seal_in_place_append_tag(Nonce::assume_unique_for_key(nonce), Aad::empty(), &mut buf)
            .map_err(|_| "verschlüsseln fehlgeschlagen")?;
        Ok([nonce.as_slice(), &buf].concat())
    } else {
        if data.len() < NONCE_LEN {
            return Err("Datei beschädigt".into());
        }
        let (n, c) = data.split_at(NONCE_LEN);
        let nonce = Nonce::try_assume_unique_for_key(n).map_err(|_| "Datei beschädigt")?;
        let mut buf = c.to_vec();
        let plain = key.open_in_place(nonce, Aad::empty(), &mut buf).map_err(|_| "entschlüsseln fehlgeschlagen")?;
        Ok(plain.to_vec())
    }
}

#[cfg(windows)]
pub(crate) fn dpapi(data: &[u8], protect: bool) -> Result<Vec<u8>, String> {
    unsafe {
        let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
        let mut out = CRYPT_INTEGER_BLOB::default();
        let res = if protect {
            CryptProtectData(&input, w!("Notch OpenAI"), None, None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut out)
        } else {
            CryptUnprotectData(&input, None, None, None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut out)
        };
        res.map_err(|e| e.to_string())?;
        let v = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        let _ = LocalFree(Some(HLOCAL(out.pbData as _)));
        Ok(v)
    }
}

fn store(app: &AppHandle, key: &str) -> Result<(), String> {
    store_as(app, "openai-key.bin", key)
}

pub(crate) fn store_as(app: &AppHandle, file: &str, key: &str) -> Result<(), String> {
    let f = data_file(app, file).ok_or("kein App-Ordner")?;
    if let Some(dir) = f.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    std::fs::write(&f, dpapi(key.as_bytes(), true)?).map_err(|e| e.to_string())
}

fn stored_key(app: &AppHandle) -> Option<String> {
    // alte Klartextdatei einmalig uebernehmen
    if let Some(txt) = data_file(app, "openai-key.txt") {
        if let Ok(text) = std::fs::read_to_string(&txt) {
            if let Some(k) = text.lines().map(str::trim).find(|l| l.starts_with("sk-")) {
                if store(app, k).is_ok() {
                    let _ = std::fs::remove_file(&txt);
                }
                return Some(k.into());
            }
        }
    }
    let bytes = std::fs::read(data_file(app, "openai-key.bin")?).ok()?;
    String::from_utf8(dpapi(&bytes, false).ok()?).ok()
}

fn env_key() -> Option<String> {
    std::env::var("OPENAI_API_KEY").ok().map(|k| k.trim().to_string()).filter(|k| k.starts_with("sk-"))
}

fn api_key(app: &AppHandle) -> Option<String> {
    env_key().or_else(|| stored_key(app))
}

/// Sind die Schluessel fuer den gewaehlten Weg da? Claude braucht zusaetzlich OpenAI (Sprache rein/raus).
#[tauri::command]
pub fn voice_ready(app: AppHandle) -> bool {
    api_key(&app).is_some() && (!claude_engine() || claude_key(&app).is_some())
}

fn claude_engine() -> bool {
    crate::settings_value("/voice/engine").is_some_and(|v| v == "claude")
}

/// "Schluessel eintragen" in der Notch: Einstellungen › Assistent mit offenem Schluesselfeld.
#[tauri::command]
pub async fn voice_setup(app: AppHandle) -> Result<(), String> {
    // wie open_settings: Klick kam aus der Notch, Fokus nicht ans vorige Programm zurueckgeben
    crate::FOCUS_HOLD.store(crate::activities::now_ms() + 1500, std::sync::atomic::Ordering::Relaxed);
    crate::show_settings(&app, Some("key")).map_err(|e| e.to_string())
}

#[derive(Serialize)]
pub struct KeyStatus {
    /// "env" | "app" | "none"
    source: &'static str,
    /// z. B. "sk-…a1b2" — nie der ganze Schluessel
    hint: Option<String>,
}

fn hint(k: &str) -> String {
    let tail: String = k.chars().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect();
    format!("sk-…{tail}")
}

#[tauri::command]
pub fn voice_key_status(app: AppHandle) -> KeyStatus {
    if let Some(k) = env_key() {
        return KeyStatus { source: "env", hint: Some(hint(&k)) };
    }
    match stored_key(&app) {
        Some(k) => KeyStatus { source: "app", hint: Some(hint(&k)) },
        None => KeyStatus { source: "none", hint: None },
    }
}

/// Schluessel bei OpenAI pruefen und erst dann verschluesselt speichern.
#[tauri::command]
pub async fn voice_key_save(app: AppHandle, key: String) -> Result<KeyStatus, String> {
    let key = key.trim().to_string();
    if !key.starts_with("sk-") || key.len() < 20 || key.chars().any(char::is_whitespace) {
        return Err("Das sieht nicht nach einem OpenAI-Schlüssel aus (beginnt mit sk-).".into());
    }
    let k = key.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let resp = ureq::get(MODELS_URL)
            .config()
            .http_status_as_error(false)
            .build()
            .header("Authorization", &format!("Bearer {k}"))
            .call()
            .map_err(|e| format!("OpenAI nicht erreichbar: {e}"))?;
        match resp.status().as_u16() {
            200 => Ok(()),
            401 => Err("OpenAI lehnt den Schlüssel ab (ungültig oder widerrufen).".to_string()),
            s => Err(format!("OpenAI antwortet mit {s} – Schlüssel nicht gespeichert.")),
        }
    })
    .await
    .map_err(|e| e.to_string())??;
    store(&app, &key)?;
    Ok(voice_key_status(app))
}

#[tauri::command]
pub fn voice_key_remove(app: AppHandle) -> KeyStatus {
    for name in ["openai-key.bin", "openai-key.txt"] {
        if let Some(f) = data_file(&app, name) {
            let _ = std::fs::remove_file(f);
        }
    }
    voice_key_status(app)
}

/// Kurzlebigen Schluessel fuer eine Sprachsitzung holen. `transcribe`: reine Mitschrift fuer Jarvis
/// (gpt-live-transcribe liefert Teiltexte beim Sprechen, docs/jarvis.md 2b; Stichwoerter setzt jarvis-live.ts).
#[tauri::command]
pub async fn voice_token(app: AppHandle, transcribe: Option<bool>) -> Result<String, String> {
    let key = api_key(&app).ok_or("Kein OpenAI-Schlüssel hinterlegt")?;
    tauri::async_runtime::spawn_blocking(move || {
        let body = if transcribe == Some(true) {
            serde_json::json!({
                "session": {
                    "type": "transcription",
                    "audio": { "input": {
                        "transcription": { "model": "gpt-live-transcribe", "languages": ["de"], "delay": "low" },
                        "turn_detection": null
                    } }
                }
            })
        } else {
            serde_json::json!({
                "session": {
                    "type": "realtime",
                    "model": realtime_model(),
                    "audio": { "output": { "voice": "marin" } }
                }
            })
        };
        let mut resp = ureq::post(SECRETS_URL)
            .config()
            .http_status_as_error(false)
            .build()
            .header("Authorization", &format!("Bearer {key}"))
            .send_json(&body)
            .map_err(|e| format!("OpenAI nicht erreichbar: {e}"))?;
        let status = resp.status();
        let text = resp.body_mut().read_to_string().map_err(|e| e.to_string())?;
        if !status.is_success() {
            // Fehlermeldung von OpenAI durchreichen (z. B. falscher Schluessel, kein Guthaben)
            let msg = serde_json::from_str::<serde_json::Value>(&text)
                .ok()
                .and_then(|v| v.pointer("/error/message").and_then(|m| m.as_str()).map(String::from))
                .unwrap_or_else(|| text.chars().take(160).collect());
            return Err(format!("OpenAI {}: {msg}", status.as_u16()));
        }
        let v: serde_json::Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
        v.get("value")
            .or_else(|| v.pointer("/client_secret/value"))
            .and_then(|x| x.as_str())
            .map(String::from)
            .ok_or_else(|| "Antwort ohne Schlüssel".to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------- Claude als Sprachassistent: Sprache -> Text (OpenAI) -> Claude -> Sprache (OpenAI) ----------
// Claude hat keine Echtzeit-Sprachschnittstelle. Die Notch nimmt deshalb selbst auf (voice-claude.ts), laesst den
// Satz hier verschriftlichen, schickt den Verlauf an Claude und laesst die Antwort vorlesen. Beide Schluessel
// bleiben in Rust; das Frontend baut nur den Nachrichtenverlauf. Rust hat kein offizielles Anthropic-SDK,
// deshalb rohes HTTP gegen die Messages-API.

const CLAUDE_URL: &str = "https://api.anthropic.com/v1/messages";
const CLAUDE_MODELS: &[&str] = &["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"];

fn claude_env() -> Option<String> {
    std::env::var("ANTHROPIC_API_KEY").ok().map(|k| k.trim().to_string()).filter(|k| k.starts_with("sk-ant-"))
}

fn claude_key(app: &AppHandle) -> Option<String> {
    claude_env().or_else(|| {
        let bytes = std::fs::read(data_file(app, "claude-key.bin")?).ok()?;
        String::from_utf8(dpapi(&bytes, false).ok()?).ok()
    })
}

#[tauri::command]
pub fn claude_key_status(app: AppHandle) -> KeyStatus {
    if let Some(k) = claude_env() {
        return KeyStatus { source: "env", hint: Some(hint(&k)) };
    }
    match claude_key(&app) {
        Some(k) => KeyStatus { source: "app", hint: Some(hint(&k)) },
        None => KeyStatus { source: "none", hint: None },
    }
}

/// Schluessel bei Anthropic pruefen (Modellliste) und erst dann verschluesselt speichern
#[tauri::command]
pub async fn claude_key_save(app: AppHandle, key: String) -> Result<KeyStatus, String> {
    let key = key.trim().to_string();
    if !key.starts_with("sk-ant-") || key.len() < 20 || key.chars().any(char::is_whitespace) {
        return Err("Das sieht nicht nach einem Claude-API-Schlüssel aus (beginnt mit sk-ant-).".into());
    }
    let k = key.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let resp = ureq::get("https://api.anthropic.com/v1/models")
            .config()
            .http_status_as_error(false)
            .build()
            .header("x-api-key", &k)
            .header("anthropic-version", "2023-06-01")
            .call()
            .map_err(|e| format!("Anthropic nicht erreichbar: {e}"))?;
        match resp.status().as_u16() {
            200 => Ok(()),
            401 => Err("Anthropic lehnt den Schlüssel ab (ungültig oder widerrufen).".to_string()),
            s => Err(format!("Anthropic antwortet mit {s} – Schlüssel nicht gespeichert.")),
        }
    })
    .await
    .map_err(|e| e.to_string())??;
    store_as(&app, "claude-key.bin", &key)?;
    Ok(claude_key_status(app))
}

#[tauri::command]
pub fn claude_key_remove(app: AppHandle) -> KeyStatus {
    if let Some(f) = data_file(&app, "claude-key.bin") {
        let _ = std::fs::remove_file(f);
    }
    claude_key_status(app)
}

/// Fehlertext aus einer JSON-Antwort ({"error":{"message":…}}) oder die ersten Zeichen
fn api_error(who: &str, status: u16, text: &str) -> String {
    let msg = serde_json::from_str::<serde_json::Value>(text)
        .ok()
        .and_then(|v| v.pointer("/error/message").and_then(|m| m.as_str()).map(String::from))
        .unwrap_or_else(|| text.chars().take(160).collect());
    format!("{who} {status}: {msg}")
}

/// Eine Anfrage an die Messages-API. Nur freigegebene Modelle, Antwortlaenge gedeckelt (kurze Sprachantworten).
#[tauri::command]
pub async fn claude_messages(app: AppHandle, mut body: serde_json::Value, beta: Option<String>) -> Result<serde_json::Value, String> {
    let key = claude_key(&app).ok_or("Kein Claude-Schlüssel hinterlegt")?;
    let model = body.get("model").and_then(|m| m.as_str()).unwrap_or_default();
    if !CLAUDE_MODELS.contains(&model) {
        return Err(format!("Modell {model} ist nicht freigegeben"));
    }
    let max = body.get("max_tokens").and_then(|m| m.as_u64()).unwrap_or(4000).min(8000);
    body["max_tokens"] = max.into();
    tauri::async_runtime::spawn_blocking(move || {
        let mut req = ureq::post(CLAUDE_URL)
            .config()
            .http_status_as_error(false)
            .build()
            .header("x-api-key", &key)
            .header("anthropic-version", "2023-06-01");
        if let Some(b) = beta.filter(|b| b.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == ',')) {
            req = req.header("anthropic-beta", &b);
        }
        let mut resp = req.send_json(&body).map_err(|e| format!("Anthropic nicht erreichbar: {e}"))?;
        let status = resp.status().as_u16();
        let text = resp.body_mut().read_to_string().map_err(|e| e.to_string())?;
        if status != 200 {
            return Err(api_error("Claude", status, &text));
        }
        serde_json::from_str(&text).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Aufgenommenen Satz (WAV, base64) verschriftlichen lassen
#[tauri::command]
pub async fn voice_stt(app: AppHandle, wav: String) -> Result<String, String> {
    use base64::Engine;
    let key = api_key(&app).ok_or("Kein OpenAI-Schlüssel hinterlegt")?;
    let audio = base64::engine::general_purpose::STANDARD.decode(wav).map_err(|e| e.to_string())?;
    if audio.len() > 20 * 1024 * 1024 {
        return Err("Aufnahme zu lang".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let boundary = "notchVoiceBoundary7f3a";
        let mut body = Vec::with_capacity(audio.len() + 512);
        for (name, value) in [("model", "gpt-transcribe"), ("language", "de")] {
            body.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n").as_bytes());
        }
        body.extend_from_slice(
            format!("--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"satz.wav\"\r\nContent-Type: audio/wav\r\n\r\n").as_bytes(),
        );
        body.extend_from_slice(&audio);
        body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
        let mut resp = ureq::post("https://api.openai.com/v1/audio/transcriptions")
            .config()
            .http_status_as_error(false)
            .build()
            .header("Authorization", &format!("Bearer {key}"))
            .header("Content-Type", &format!("multipart/form-data; boundary={boundary}"))
            .send(&body[..])
            .map_err(|e| format!("OpenAI nicht erreichbar: {e}"))?;
        let status = resp.status().as_u16();
        let text = resp.body_mut().read_to_string().map_err(|e| e.to_string())?;
        if status != 200 {
            return Err(api_error("OpenAI", status, &text));
        }
        let v: serde_json::Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
        Ok(v["text"].as_str().unwrap_or_default().trim().to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Antwort vorlesen lassen: MP3 als base64
#[tauri::command]
pub async fn voice_tts(app: AppHandle, text: String) -> Result<String, String> {
    use base64::Engine;
    let key = api_key(&app).ok_or("Kein OpenAI-Schlüssel hinterlegt")?;
    let text: String = text.chars().take(2000).collect();
    tauri::async_runtime::spawn_blocking(move || {
        let body = serde_json::json!({
            "model": "gpt-4o-mini-tts",
            "voice": "marin",
            "input": text,
            "instructions": "Sprich natürlich und freundlich auf Deutsch, eher zügig.",
            "response_format": "mp3",
        });
        let mut resp = ureq::post("https://api.openai.com/v1/audio/speech")
            .config()
            .http_status_as_error(false)
            .build()
            .header("Authorization", &format!("Bearer {key}"))
            .send_json(&body)
            .map_err(|e| format!("OpenAI nicht erreichbar: {e}"))?;
        let status = resp.status().as_u16();
        let bytes = resp.body_mut().with_config().limit(20 * 1024 * 1024).read_to_vec().map_err(|e| e.to_string())?;
        if status != 200 {
            return Err(api_error("OpenAI", status, &String::from_utf8_lossy(&bytes)));
        }
        Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Mikrofon fuer die Notch ohne Rueckfrage erlauben. WebView2 wuerde sonst ein eigenes
/// Erlaubnis-Popup zeigen — in einem randlosen Overlay-Fenster waere das kaum bedienbar.
/// Andere Rechte (Kamera, Standort …) bleiben unangetastet.
#[cfg(windows)]
pub fn allow_microphone(controller: webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PERMISSION_KIND, COREWEBVIEW2_PERMISSION_KIND_MICROPHONE, COREWEBVIEW2_PERMISSION_STATE_ALLOW,
    };
    use webview2_com::PermissionRequestedEventHandler;
    unsafe {
        let Ok(core) = controller.CoreWebView2() else { return };
        let handler = PermissionRequestedEventHandler::create(Box::new(|_, args| {
            if let Some(args) = args {
                let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                args.PermissionKind(&mut kind)?;
                if kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE {
                    args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)?;
                }
            }
            Ok(())
        }));
        let mut token = Default::default();
        let _ = core.add_PermissionRequested(&handler, &mut token);
    }
}

#[cfg(test)]
mod tests {
    use super::hint;

    #[test]
    #[cfg(windows)] // Mac: braeuchte den echten Schluesselbund
    fn dpapi_hin_und_zurueck() {
        use super::dpapi;
        let enc = dpapi(b"sk-test-1234567890abcd", true).unwrap();
        assert!(!enc.windows(4).any(|w| w == b"sk-t"), "darf nicht im Klartext stehen");
        assert_eq!(dpapi(&enc, false).unwrap(), b"sk-test-1234567890abcd");
    }

    #[test]
    fn hinweis_zeigt_nur_die_letzten_vier() {
        assert_eq!(hint("sk-proj-geheim-a1b2"), "sk-…a1b2");
    }
}
