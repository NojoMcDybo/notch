//! iPhone per Kurzbefehl: Teilen-Menue, Zwischenablage und Verbindungsanzeige, ohne App auf dem iPhone.
//!
//! Ein Kurzbefehl „Notch“ (Anleitung auf der Einrichtungsseite `/k/<schluessel>/`) schickt alles an den
//! Server aus share.rs:
//! - `POST /k/<s>/senden?name=…` aus dem Teilen-Menue: Dateien -> Downloads\Notch + Ablage, ein Link oeffnet
//!   sich im Browser, anderer Text landet in der Zwischenablage.
//! - `POST /k/<s>/clip` ohne Eingabe (Rueckseite tippen): Zwischenablage des iPhones -> Karte zum Kopieren in der Notch.
//! - `GET /k/<s>/hallo?akku=64` (Automation „WLAN verbunden“ / „Ladegeraet“): meldet sich und den Akku.
//! Jede Anfrage darf `geraet` (Geraetename) und `akku` (0..1 oder 0..100) mitschicken; `name` ist der Dateiname.
//!
//! Ob das iPhone im WLAN ist, sieht die Notch ohne App: Sie loest seine Adresse per ARP neu auf
//! (ResolveIpNetEntry2, das WLAN-Modul antwortet auch, wenn das iPhone gesperrt ist). Erst nach drei
//! Fehlversuchen hintereinander gilt es als weg (Energiesparen im WLAN verschluckt einzelne Anfragen).
//!
//! Sicherheit: ein fester Schluessel (128 Bit, `iphone-token.txt` im App-Ordner), „Neu koppeln“ macht den
//! alten ungueltig. Gekoppelte Kurzbefehle muessen nicht bestaetigt werden. Dateinamen wie in share.rs bereinigt.

use std::fs::File;
use std::io::Read;
use std::net::{IpAddr, Ipv4Addr};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};
use tiny_http::{Method, Request, Response};

use crate::activities;
use crate::share::{self, count_text, fmt_size, header, json_resp, plain, query, safe_name, url_decode};

/// dauerhafte Karte in der aufgeklappten Notch (nie in der kleinen, siehe main.ts currentPlan)
pub const CARD_ID: &str = "notch:iphone";
/// kurz in der kleinen Notch, wenn das iPhone ins WLAN kommt
const HELLO_ID: &str = "notch:iphone:hallo";
const CLIP_ID: &str = "notch:iphone:clip";

/// bis hierhin gilt ein Text als Text (darueber: Datei)
const TEXT_MAX: usize = 256 * 1024;
const MAX_FILE: u64 = 50 * 1024 * 1024 * 1024;
/// Dateien, die so kurz nacheinander kommen, zaehlen als eine Sendung („3 Fotos vom iPhone“)
const BATCH_GAP: Duration = Duration::from_secs(8);
const PROBE_EVERY: Duration = Duration::from_secs(20);
const MISSES_UNTIL_GONE: u32 = 3;
/// aelterer Akkustand wird nicht mehr gezeigt
const BATTERY_FOR: Duration = Duration::from_secs(6 * 3600);

const PAGE: &str = include_str!("iphone-page.html");
const SHORTCUT: &[u8] = include_bytes!("Notch.shortcut");

/// Adresse eines iPhones, das ueber das Kabel kommt (usb.rs); wird nicht per ARP geprueft
const VIA_USB: &str = "usb";

#[derive(Default, Clone, Serialize, Deserialize, PartialEq, Debug)]
struct Phone {
    name: String,
    ip: String,
    /// Kennung der App (identifierForVendor); leer, solange nur der Kurzbefehl kam
    #[serde(default)]
    id: String,
    /// "dock" = fest am PC (Steuerpult), sonst Haupt-iPhone
    #[serde(default)]
    role: String,
    /// UDID, sobald das iPhone einmal per Kabel kam (fuer die Bildschirm-Steuerung)
    #[serde(default)]
    udid: String,
}

impl Phone {
    fn dock(&self) -> bool {
        self.role == "dock"
    }
}

#[derive(Default)]
struct Known {
    phone: Phone,
    present: bool,
    misses: u32,
    battery: Option<(u8, Instant)>,
    charging: Option<bool>,
    seen: Option<Instant>,
}

#[derive(Default)]
struct Live {
    /// gekoppelte iPhones, in der Reihenfolge ihrer ersten Meldung
    phones: Vec<Known>,
    batch: Option<(Vec<&'static str>, Instant)>,
}

impl Live {
    /// das Haupt-iPhone (erstes ohne Dock-Rolle, sonst das erste)
    fn main(&self) -> Option<&Known> {
        self.phones.iter().find(|k| !k.phone.dock()).or(self.phones.first())
    }
}

/// Was eine Anfrage ueber ihr iPhone sagt (leere Felder = unbekannt, bleiben wie gemerkt)
#[derive(Default)]
struct Report {
    id: String,
    name: String,
    ip: String,
    role: String,
    udid: String,
}

/// Gemerktes iPhone zu einer Anfrage: per App-Kennung, sonst (Kurzbefehl oder erste Meldung der App) per Name,
/// sonst per Adresse. Ein Eintrag mit anderer App-Kennung wird nie uebernommen.
fn find(phones: &[Known], r: &Report) -> Option<usize> {
    let open = |k: &Known| k.phone.id.is_empty() || r.id.is_empty();
    (!r.id.is_empty())
        .then(|| phones.iter().position(|k| k.phone.id == r.id))
        .flatten()
        .or_else(|| phones.iter().position(|k| open(k) && !r.name.is_empty() && k.phone.name == r.name))
        .or_else(|| phones.iter().position(|k| open(k) && r.ip != VIA_USB && k.phone.ip == r.ip))
}

/// Meldung einarbeiten -> (Index, neu im WLAN/am Kabel, geaendert und zu speichern)
fn apply(phones: &mut Vec<Known>, r: Report) -> (usize, bool, bool) {
    let i = find(phones, &r).unwrap_or_else(|| {
        phones.push(Known { phone: Phone { name: "iPhone".into(), ..Default::default() }, ..Default::default() });
        phones.len() - 1
    });
    let k = &mut phones[i];
    let old = k.phone.clone();
    let p = &mut k.phone;
    if !r.name.is_empty() {
        p.name = r.name;
    }
    p.ip = r.ip;
    if !r.id.is_empty() {
        p.id = r.id;
    }
    if r.role == "dock" || r.role == "haupt" {
        p.role = if r.role == "dock" { r.role } else { String::new() };
    }
    if !r.udid.is_empty() {
        p.udid = r.udid;
    }
    let arrived = !k.present;
    k.present = true;
    k.misses = 0;
    k.seen = Some(Instant::now());
    (i, arrived, k.phone != old)
}

static LIVE: LazyLock<Mutex<Live>> = LazyLock::new(Default::default);
static TOKEN: Mutex<String> = Mutex::new(String::new());

// ---------- Schluessel und gemerktes Geraet ----------

fn data_file(app: &AppHandle, name: &str) -> Option<std::path::PathBuf> {
    app.path().app_data_dir().ok().map(|d| d.join(name))
}

fn token(app: &AppHandle) -> String {
    let mut t = TOKEN.lock().unwrap();
    if t.is_empty() {
        let f = data_file(app, "iphone-token.txt");
        let saved = f.as_ref().and_then(|f| std::fs::read_to_string(f).ok()).map(|s| s.trim().to_string());
        *t = match saved.filter(|s| s.len() >= 32 && s.bytes().all(|b| b.is_ascii_hexdigit())) {
            Some(s) => s,
            None => new_token(app),
        };
    }
    t.clone()
}

/// Schluessel fuer die HTTPS-Kameraseite (cam.rs)
pub(crate) fn token_ok(app: &AppHandle, t: &str) -> bool {
    same(t, &token(app))
}

pub(crate) fn token_for(app: &AppHandle) -> String {
    token(app)
}

fn new_token(app: &AppHandle) -> String {
    let t = share::random_hex(16);
    if let Some(f) = data_file(app, "iphone-token.txt") {
        if let Some(d) = f.parent() {
            let _ = std::fs::create_dir_all(d);
        }
        let _ = std::fs::write(f, &t);
    }
    t
}

/// Vergleich ohne frueh abzubrechen (Laufzeit verraet nichts ueber den Schluessel)
pub(crate) fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Gemerkte iPhones laden (`iphones.json`; aeltere Versionen kannten nur eines in `iphone.json`)
fn load_phone(app: &AppHandle) {
    let mut l = LIVE.lock().unwrap();
    if l.phones.is_empty() {
        let read = |n: &str| data_file(app, n).and_then(|f| std::fs::read_to_string(f).ok());
        let list: Vec<Phone> = read("iphones.json")
            .and_then(|s| serde_json::from_str(&s).ok())
            .or_else(|| read("iphone.json").and_then(|s| serde_json::from_str::<Phone>(&s).ok()).map(|p| vec![p]))
            .unwrap_or_default();
        l.phones = list.into_iter().map(|phone| Known { phone, ..Default::default() }).collect();
    }
}

fn save_phones(app: &AppHandle) {
    let list: Vec<Phone> = LIVE.lock().unwrap().phones.iter().map(|k| k.phone.clone()).collect();
    if let Some(f) = data_file(app, "iphones.json") {
        let _ = std::fs::write(f, serde_json::to_string(&list).unwrap_or_default());
    }
}

/// Wo ist ein iPhone gerade („per Kabel“, „im WLAN“, „zuletzt vor 5 Min“)
fn where_now(k: &Known) -> String {
    if k.present {
        let mut s = if k.phone.ip == VIA_USB { "per Kabel".to_string() } else { "im WLAN".to_string() };
        if k.charging == Some(true) {
            s.push_str(" · lädt");
        }
        s
    } else {
        match k.seen {
            Some(t) => format!("nicht verbunden · zuletzt {}", ago(t)),
            None => "nicht verbunden".into(),
        }
    }
}

fn battery_of(k: &Known) -> Option<u8> {
    k.battery.filter(|(_, at)| at.elapsed() < BATTERY_FOR).map(|b| b.0)
}

/// UDID fuer die Bildschirm-Steuerung: das Dock-iPhone, sonst irgendein gemerktes iPhone am Kabel
pub(crate) fn screen_udid() -> Option<String> {
    let on_cable = crate::usb::attached();
    let l = LIVE.lock().unwrap();
    let mut cands: Vec<&Phone> = l.phones.iter().map(|k| &k.phone).filter(|p| on_cable.contains(&p.udid)).collect();
    cands.sort_by_key(|p| !p.dock());
    cands.first().map(|p| p.udid.clone())
}

// ---------- Anzeige ----------

fn ago(t: Instant) -> String {
    let m = t.elapsed().as_secs() / 60;
    match m {
        0 => "gerade eben".into(),
        1..=59 => format!("vor {m} Min"),
        60..=1439 => format!("vor {} Std", m / 60),
        _ => format!("vor {} Tagen", m / 1440),
    }
}

/// Karte „iPhone“ (aufgeklappt): das Haupt-iPhone mit Akku und Ort, ein Dock-iPhone in der Unterzeile.
/// Schickt nur bei Aenderung.
fn card(app: &AppHandle) {
    let cable = !crate::usb::attached().is_empty();
    let a = {
        let l = LIVE.lock().unwrap();
        let Some(m) = l.main().filter(|_| share::enabled()) else {
            drop(l);
            activities::remove(app, CARD_ID);
            return;
        };
        let w = where_now(m);
        let mut sub = format!("{}{}", w[..1].to_uppercase(), &w[1..]);
        for d in l.phones.iter().filter(|k| k.phone.dock() && !std::ptr::eq(*k, m)) {
            sub.push_str(&format!(" · Dock: {}", where_now(d).split(" · zuletzt").next().unwrap_or("")));
            if let Some(b) = battery_of(d) {
                sub.push_str(&format!(" {b} %"));
            }
        }
        let mut a = share::act(CARD_ID, m.phone.name.clone(), sub);
        if let Some(b) = battery_of(m) {
            a.value = Some(b.to_string());
            a.unit = Some("%".into());
        }
        let any = l.phones.iter().any(|k| k.present);
        a.color = Some(if any { "#64d2ff" } else { "#8e8e93" }.into());
        a.priority = 0;
        a.actions = vec![share::btn("clip", "Zwischenablage senden", None)];
        if cable {
            a.actions.push(share::btn("screen", "Bildschirm", None));
        }
        a
    };
    let same_as_before = activities::get(CARD_ID).is_some_and(|o| {
        o.title == a.title && o.subtitle == a.subtitle && o.value == a.value && o.color == a.color && o.actions.len() == a.actions.len()
    });
    if !same_as_before {
        activities::upsert(app, a);
    }
}

/// kurz „Verbunden“ in der kleinen Notch; nicht fuers Dock-iPhone, das ist ohnehin immer da
fn hello_pop(app: &AppHandle, i: usize) {
    let (name, battery) = {
        let l = LIVE.lock().unwrap();
        let Some(k) = l.phones.get(i).filter(|k| !k.phone.dock()) else { return };
        (k.phone.name.clone(), k.battery.map(|b| b.0))
    };
    let mut a = share::act(HELLO_ID, name, "Verbunden".into());
    if let Some(b) = battery {
        a.value = Some(b.to_string());
        a.unit = Some("%".into());
    }
    a.ttl = Some(4);
    activities::upsert(app, a);
}

// ---------- Anrufe und Nachrichten ----------

const CALL_ID: &str = "notch:iphone:call";
/// Klingeln hoert spaetestens nach so vielen Sekunden auf, auch wenn das „entfernt“ des iPhones fehlt
const RING_FOR: u64 = 45;

/// Eingehender Anruf: klappt die Notch auf, Annehmen/Ablehnen wirken am iPhone (Ton bleibt dort)
pub(crate) fn show_call(app: &AppHandle, who: &str, via: &str, can_answer: bool, can_decline: bool) {
    let mut a = share::act(CALL_ID, who.chars().take(60).collect(), format!("Eingehender Anruf · {via}"));
    a.icon = Some("📞".into());
    a.color = Some("#30d158".into());
    a.priority = 90;
    a.alert = true;
    a.ttl = Some(RING_FOR);
    if can_answer {
        a.actions.push(share::btn("answer", "Annehmen", Some("check")));
    }
    if can_decline {
        a.actions.push(share::btn("decline", "Ablehnen", Some("close")));
    }
    activities::upsert(app, a);
}

pub(crate) fn end_call(app: &AppHandle) {
    activities::remove(app, CALL_ID);
}

/// Messenger -> (Farbe, Adresse der App am Rechner, sonst Webseite). Antworten kann die Notch nicht: Apple gibt
/// ueber Bluetooth nur „annehmen/ablehnen“ frei, keinen Text (ANCS).
fn messenger(app: &str) -> (&'static str, &'static str, &'static str) {
    match app {
        "WhatsApp" => ("#25a35a", "whatsapp", "https://web.whatsapp.com"),
        "Telegram" => ("#2a9fd8", "tg", "https://web.telegram.org"),
        "Signal" => ("#3a76f0", "sgnl", ""),
        "Discord" => ("#5865f2", "discord", "https://discord.com/channels/@me"),
        "Slack" => ("#7a3b80", "slack", "https://app.slack.com/client"),
        "Messenger" => ("#0a7cff", "", "https://www.messenger.com"),
        "Instagram" => ("#d62976", "", "https://www.instagram.com/direct/inbox/"),
        // iMessage, Telefon, FaceTime: am PC nur ueber Microsofts Smartphone-Link
        _ => ("#30a14e", "ms-phone", ""),
    }
}

/// Adresse, die den Messenger oeffnet; None, wenn es am Rechner nichts zu oeffnen gibt
fn messenger_url(app: &str) -> Option<String> {
    let (_, scheme, web) = messenger(app);
    if !scheme.is_empty() && crate::open::scheme_known(scheme) {
        return Some(format!("{scheme}:"));
    }
    (!web.is_empty()).then(|| web.to_string())
}

#[tauri::command]
pub fn open_messenger(handle: AppHandle, app: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let url = messenger_url(&app).ok_or("nichts zu öffnen")?;
    handle.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
}

/// Nachricht vom iPhone (Bluetooth oder Kurzbefehl): Kapsel unter der Notch, danach ist sie weg
pub(crate) fn show_message(app: &AppHandle, via: &str, from: &str, text: &str) {
    use tauri::Emitter;
    let clip = |s: &str, n: usize| -> String {
        let one: String = s.split_whitespace().collect::<Vec<_>>().join(" ");
        if one.chars().count() > n { format!("{}…", one.chars().take(n).collect::<String>().trim_end()) } else { one }
    };
    let _ = app.emit(
        "phone-message",
        serde_json::json!({ "app": via, "from": clip(from, 60), "text": clip(text, 600), "color": messenger(via).0, "open": messenger_url(via).is_some() }),
    );
}

/// Jede Anfrage vom Kurzbefehl oder der App: Adresse, Name, Rolle und Akku merken, „ist da“
fn seen(app: &AppHandle, ip: IpAddr, q: &str) {
    let field = |k: &str, n: usize| -> String { query(q, k).map(url_decode).unwrap_or_default().trim().chars().take(n).collect() };
    let id = field("id", 64);
    // Anfragen vom PC selbst (Einrichtungsseite im eigenen Browser, Tests) sind kein iPhone. Ueber das Kabel
    // (usb.rs) kommt die App ebenfalls von 127.0.0.1, schickt aber ihre Kennung mit.
    let local = ip.is_loopback() || ip.to_string() == share::addr().0;
    if local && id.is_empty() && !share::test_mode() {
        return;
    }
    let name = field("geraet", 40);
    let battery = query(q, "akku").and_then(|s| s.trim().replace(',', ".").parse::<f64>().ok()).map(|b| {
        // Kurzbefehle liefern je nach Version 0..1 oder 0..100
        let pct = if b <= 1.0 { b * 100.0 } else { b };
        pct.round().clamp(0.0, 100.0) as u8
    });
    let charging = query(q, "laedt").map(|s| matches!(s, "1" | "true" | "Ja" | "ja" | "yes"));
    let report = Report {
        ip: if ip.is_loopback() && !id.is_empty() { VIA_USB.to_string() } else { ip.to_string() },
        id,
        name,
        role: field("rolle", 10),
        udid: field("udid", 64),
    };
    let (i, arrived, changed) = {
        let mut l = LIVE.lock().unwrap();
        let (i, arrived, changed) = apply(&mut l.phones, report);
        let k = &mut l.phones[i];
        if let Some(b) = battery {
            k.battery = Some((b, Instant::now()));
        }
        if charging.is_some() {
            k.charging = charging;
        }
        (i, arrived, changed)
    };
    if changed {
        save_phones(app);
    }
    if arrived {
        hello_pop(app, i);
    }
    card(app);
    share::status_event(app);
}

// ---------- Empfangen ----------

fn has_ext(name: &str) -> bool {
    name.rsplit_once('.').is_some_and(|(a, b)| !a.is_empty() && (1..=5).contains(&b.len()) && b.bytes().all(|c| c.is_ascii_alphanumeric()) && b.bytes().any(|c| c.is_ascii_alphabetic()))
}

fn ext_for(ctype: &str) -> &'static str {
    match ctype.split(';').next().unwrap_or("").trim() {
        "image/jpeg" => ".jpg",
        "image/png" => ".png",
        "image/heic" | "image/heif" => ".heic",
        "image/gif" => ".gif",
        "image/webp" => ".webp",
        "video/quicktime" => ".mov",
        "video/mp4" => ".mp4",
        "application/pdf" => ".pdf",
        "audio/mpeg" => ".mp3",
        "audio/x-m4a" | "audio/mp4" => ".m4a",
        "text/plain" => ".txt",
        _ => "",
    }
}

/// Ist das ein Text (und keine Datei)? Klein, gueltiges UTF-8, kein Bild/Video/PDF, und ohne Dateiendung
/// (Kurzbefehle nennen geteilten Text „Text“, Links nach dem Seitentitel; Fotos heissen IMG_1234.HEIC).
pub(crate) fn looks_like_text(head: &[u8], ctype: &str, name: &str, clip: bool) -> bool {
    let binary = ["image/", "video/", "audio/", "application/pdf", "application/zip"].iter().any(|p| ctype.starts_with(p));
    !binary && head.len() <= TEXT_MAX && std::str::from_utf8(head).is_ok() && (clip || !has_ext(name))
}

fn text_in(app: &AppHandle, text: &str, clip: bool) -> Response<std::io::Cursor<Vec<u8>>> {
    let t = text.trim();
    if t.is_empty() {
        return plain(400, "leer");
    }
    // ein einzelner Link aus dem Teilen-Menue: wie AirDrop am Mac direkt oeffnen
    if !clip && share::first_url(t).is_some_and(|u| u == t) {
        if let Err(e) = crate::open::open_target(app, t) {
            return plain(500, &e);
        }
        let host = t.split("://").nth(1).and_then(|r| r.split('/').next()).unwrap_or(t);
        let mut a = share::act(CLIP_ID, "Link vom iPhone geöffnet".into(), host.chars().take(60).collect());
        a.ttl = Some(5);
        activities::upsert(app, a);
        return json_resp(json!({ "ok": true, "was": "link" }));
    }
    share::text_card(app, if clip { "Zwischenablage vom iPhone" } else { "Text vom iPhone" }.into(), t.to_string());
    json_resp(json!({ "ok": true, "was": "text" }))
}

fn file_in(app: &AppHandle, req: &mut Request, head: Vec<u8>, name: &str, ctype: &str) -> Response<std::io::Cursor<Vec<u8>>> {
    let mut name = safe_name(if name.trim().is_empty() { "iPhone" } else { name });
    if !has_ext(&name) {
        name.push_str(ext_for(ctype));
    }
    let dir = share::folder(app);
    let _ = std::fs::create_dir_all(&dir);
    let Some(target) = share::reserve(&dir, &name) else { return plain(500, "konnte nicht speichern") };
    let size = File::create(&target).ok().and_then(|mut f| {
        use std::io::Write;
        f.write_all(&head).ok()?;
        let rest = std::io::copy(&mut req.as_reader().take(MAX_FILE), &mut f).ok()?;
        Some(head.len() as u64 + rest)
    });
    let Some(size) = size else {
        let _ = std::fs::remove_file(&target);
        return plain(500, "konnte nicht speichern");
    };
    let p = target.to_string_lossy().to_string();
    crate::shelf::shelf_add(app.clone(), vec![p]);
    // Apples Health-Export (Health › Profil › Alle Gesundheitsdaten exportieren) wird von selbst eingelesen
    if crate::health_import::looks_like_export(&name) {
        crate::health::import_in_background(app, target.clone());
    }
    let kind = share::kind_of(&name, ctype);
    let kinds = {
        let mut l = LIVE.lock().unwrap();
        let b = l.batch.take().filter(|(_, at)| at.elapsed() < BATCH_GAP);
        let mut kinds = b.map(|b| b.0).unwrap_or_default();
        kinds.push(kind);
        l.batch = Some((kinds.clone(), Instant::now()));
        kinds
    };
    let shown = target.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or(name);
    let mut a = share::act(share::DONE_ID, format!("{} vom iPhone", count_text(&kinds)), format!("{shown} · {}", fmt_size(size)));
    a.actions = vec![share::btn("folder", "Ordner", Some("folder"))];
    a.ttl = Some(15);
    a.alert = kinds.len() == 1; // nur die erste Datei einer Sendung klappt auf
    activities::upsert(app, a);
    json_resp(json!({ "ok": true, "was": "datei", "name": shown }))
}

fn receive(app: &AppHandle, req: &mut Request, q: &str, clip: bool) -> Response<std::io::Cursor<Vec<u8>>> {
    let ctype = req
        .headers()
        .iter()
        .find(|h| h.field.equiv("Content-Type"))
        .map(|h| h.value.as_str().to_ascii_lowercase())
        .unwrap_or_default();
    let name = url_decode(query(q, "name").unwrap_or(""));
    let mut head = Vec::new();
    if req.as_reader().take(TEXT_MAX as u64 + 1).read_to_end(&mut head).is_err() {
        return plain(400, "abgebrochen");
    }
    if looks_like_text(&head, &ctype, &name, clip) {
        return text_in(app, &String::from_utf8_lossy(&head), clip);
    }
    let name = if clip && name.is_empty() { "Zwischenablage".to_string() } else { name };
    file_in(app, req, head, &name, &ctype)
}

/// Protokoll der Kurzbefehl-Anfragen (`iphone-log.txt` im App-Ordner, ohne Schluessel), zur Fehlersuche
fn log(app: &AppHandle, line: String) {
    let Some(f) = data_file(app, "iphone-log.txt") else { return };
    // klein halten: ab 200 KB von vorn
    let keep = std::fs::metadata(&f).is_ok_and(|m| m.len() < 200 * 1024);
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs();
    let t = format!("{:02}:{:02}:{:02} UTC", secs / 3600 % 24, secs / 60 % 60, secs % 60);
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(keep).write(true).truncate(!keep).open(&f) {
        use std::io::Write;
        let _ = writeln!(file, "{t} {line}");
    }
}

/// Einrichtungsseite befuellen (alle Platzhalter; der Test prueft, dass keiner uebrig bleibt)
fn render_page(base: &str, host_base: &str, name: &str, ntfy: &str, cam: &str) -> String {
    PAGE.replace("{{BASE}}", &share::html_escape(base))
        .replace("{{HOSTBASE}}", &share::html_escape(host_base))
        .replace("{{NAME}}", &share::html_escape(name))
        .replace("{{NTFY}}", &share::html_escape(ntfy))
        .replace("{{CAMURL}}", &share::html_escape(cam))
}

/// Adressen fuers iPhone: per IP und per Rechnername (<PC>.local, Bonjour; leer, wenn der Name nicht taugt). Der Name
/// uebersteht eine neue IP, klappt aber nicht in jedem Netz: Seite und App probieren ihn aus und nehmen sonst die IP.
fn bases(tok: &str) -> (String, String) {
    let (ip, port, _) = share::addr();
    let host = share::computer_name().filter(|n| n.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'));
    (format!("http://{ip}:{port}/k/{tok}"), host.map(|h| format!("http://{h}.local:{port}/k/{tok}")).unwrap_or_default())
}

/// Am PC angenommen (koppeln.rs): alles, was sonst auf der Einrichtungsseite steht
pub(crate) fn link_info(app: &AppHandle, laptop: bool) -> Value {
    ntfy_default(app);
    let tok = token(app);
    let (ip, host) = bases(&tok);
    let list: Vec<String> = [host, ip].into_iter().filter(|b| !b.is_empty()).collect();
    json!({ "stand": "ja", "token": tok, "bases": list, "pc": share::alias(), "id": crate::koppeln::pc_id(), "ntfy": ntfy_topic(app), "laptop": laptop })
}

/// Alles unter /k/ (aus share.rs weitergereicht)
pub fn handle(app: &AppHandle, req: &mut Request, path: &str, q: &str, ip: IpAddr) -> Response<Box<dyn Read + Send>> {
    let method = req.method().to_string();
    let (tok, sub) = path.strip_prefix("/k/").and_then(|r| r.split_once('/')).unwrap_or(("", "?"));
    // Dateien fuers iPhone werden gestreamt, alles andere ist klein
    let r = match sub.strip_prefix("datei/") {
        Some(rest) if *req.method() == Method::Get && same(tok, &token(app)) => serve(app, rest.split('/').next().unwrap_or("")),
        _ => handle_inner(app, req, path, q, ip).boxed(),
    };
    if sub != "lol" {   // die App fragt es jede Sekunde ab
        log(app, format!("{ip} {method} /{sub} -> {}", r.status_code().0));
    }
    r
}

fn handle_inner(app: &AppHandle, req: &mut Request, path: &str, q: &str, ip: IpAddr) -> Response<std::io::Cursor<Vec<u8>>> {
    let rest = path.strip_prefix("/k/").unwrap_or("");
    let (tok, sub) = rest.split_once('/').unwrap_or((rest, ""));
    if !same(tok, &token(app)) {
        return plain(403, "Nicht gekoppelt: Kurzbefehl in der Notch neu einrichten (Einstellungen › iPhone).");
    }
    load_phone(app);
    match (req.method(), sub) {
        (Method::Get, "") => {
            seen(app, ip, q); // QR-Code mit dem iPhone gescannt = gekoppelt
            ntfy_default(app);
            let (base, host_base) = bases(tok);
            let page = render_page(&base, &host_base, &share::alias(), &ntfy_topic(app).unwrap_or_default(), &crate::cam::url(app));
            Response::from_string(page)
                .with_header(header("Content-Type", "text/html; charset=utf-8"))
                .with_header(header("Cache-Control", "no-store"))
        }
        // signierter Kurzbefehl (Quelle tools/shortcuts/notch.cherri), fragt beim Hinzufuegen nach der Adresse
        (Method::Get, "Notch.shortcut") => Response::from_data(SHORTCUT)
            .with_header(header("Content-Type", "application/octet-stream"))
            .with_header(header("Content-Disposition", "attachment; filename=\"Notch.shortcut\"")),
        (Method::Get | Method::Post, "hallo") => {
            seen(app, ip, q);
            json_resp(json!({ "ok": true, "pc": share::alias(), "id": crate::koppeln::pc_id() }))
        }
        (Method::Get, "abholen") => {
            seen(app, ip, q);
            if not_for(q) {
                return Response::from_string("senden").with_header(header("Content-Type", "text/plain; charset=utf-8"));
            }
            fetch_list(app, tok)
        }
        (Method::Get, "text") if not_for(q) => Response::from_string(""),
        (Method::Get, "text") => fetch_text(app),
        // Health-Export (health.rs): die App schickt Werte aus Apple Health, GET liefert die Uebersicht
        (Method::Get, "health") => match crate::health::dir(app) {
            Some(d) => json_resp(crate::health::overview(&d)),
            None => plain(500, "Kein Dokumente-Ordner"),
        },
        (Method::Post, "health") => {
            seen(app, ip, q);
            let mut body = Vec::new();
            if req.as_reader().take(32 * 1024 * 1024).read_to_end(&mut body).is_err() {
                return plain(400, "abgebrochen");
            }
            let res = serde_json::from_slice::<Value>(&body).map_err(|e| format!("ungueltiges JSON: {e}")).and_then(|v| {
                let d = crate::health::dir(app).ok_or("Kein Dokumente-Ordner")?;
                crate::health::ingest_into(&d, &v)
            });
            match res {
                Ok((added, skipped)) => {
                    if added > 0 {
                        let mut a = share::act("notch:iphone:health", "Health synchronisiert".into(), format!("{added} neue Werte vom iPhone"));
                        a.ttl = Some(6);
                        activities::upsert(app, a);
                    }
                    json_resp(json!({ "ok": true, "added": added, "skipped": skipped }))
                }
                Err(e) => plain(400, &e),
            }
        }
        // League am iPhone (lol_phone.rs): Zustand lesen, Spiel annehmen, bannen, picken
        (Method::Get, "lol") => json_resp(crate::lol_phone::state()),
        (Method::Post, s) if s.starts_with("lol/") => {
            let get = |k: &str| query(q, k).map(String::from);
            match crate::lol_phone::act(&s[4..], &get) {
                Ok(v) => json_resp(v),
                Err(e) => plain(400, &e),
            }
        }
        // Standby am iPhone (quer am Ladekabel): alles fuer die Seiten in einer Abfrage, die App fragt alle 2 s
        (Method::Get, "standby") => json_resp(json!({
            "media": crate::media::last(),
            "activities": crate::activities::list(),
            "lol": crate::lol_phone::state()["phase"],
        })),
        // Cover des laufenden Stuecks als Bild (im Speicher liegt es als data:-URL)
        (Method::Get, "standby/cover") => {
            let c = crate::media::last_cover().unwrap_or_default();
            match c.strip_prefix("data:").and_then(|r| r.split_once(";base64,")) {
                Some((ct, b64)) => match base64::Engine::decode(&base64::engine::general_purpose::STANDARD, b64) {
                    Ok(bytes) => Response::from_data(bytes).with_header(header("Content-Type", ct)),
                    Err(_) => plain(404, "kein Cover"),
                },
                None => plain(404, "kein Cover"),
            }
        }
        // Musik steuern: toggle | play | pause | next | prev
        (Method::Post, s) if s.starts_with("media/") => {
            match tauri::async_runtime::block_on(crate::media::media_control(s[6..].to_string())) {
                Ok(()) => json_resp(json!({ "ok": true })),
                Err(e) => plain(400, &e),
            }
        }
        // Automation „Wenn ich eine Nachricht bekomme“: ?von=Absender, Text im Body (Ersatz, wenn Bluetooth nicht geht)
        (Method::Post, "nachricht") => {
            seen(app, ip, q);
            let mut body = Vec::new();
            let _ = req.as_reader().take(4096).read_to_end(&mut body);
            show_message(app, "Nachrichten", &url_decode(query(q, "von").unwrap_or("")), &String::from_utf8_lossy(&body));
            json_resp(json!({ "ok": true }))
        }
        // /datei/<id>/<art> beantwortet handle (gestreamt); die Art steht nur fuer den Kurzbefehl in der Adresse
        (Method::Post, "senden" | "clip") => {
            seen(app, ip, q);
            receive(app, req, q, sub == "clip")
        }
        _ => plain(404, "nicht gefunden"),
    }
}

// ---------- PC -> iPhone ----------
//
// Dateien (Ablage, Explorer „Senden an“) und Text (Knopf an der iPhone-Karte) werden bereitgelegt. Der
// Kurzbefehl ohne Eingabe fragt zuerst `/abholen`: liegt etwas bereit, holt er es (`/datei/<id>`, Fotos und
// Videos in die Fotos-App, anderes per Sichern-Dialog, Text in die Zwischenablage), sonst schickt er wie
// bisher seine Zwischenablage. Auf Wunsch weckt eine ntfy-Mitteilung das iPhone (nur „2 Fotos bereit“, nie
// Inhalte oder Namen); antippen startet den Kurzbefehl.

const OUT_ID: &str = "notch:iphone:out";
/// so lange liegt Bereitgelegtes fuers iPhone bereit
const OUT_FOR: Duration = Duration::from_secs(60 * 60);
const NTFY: &str = "https://ntfy.sh";

struct Out {
    id: String,
    path: std::path::PathBuf,
    name: String,
    art: &'static str,
}

#[derive(Default)]
struct Outbox {
    files: Vec<Out>,
    text: Option<String>,
    since: Option<Instant>,
    /// schon abgeholt (fuer „Auf dem iPhone · 2 Fotos“)
    fetched: Vec<&'static str>,
    text_fetched: bool,
}

static OUTBOX: LazyLock<Mutex<Outbox>> = LazyLock::new(Default::default);

fn outbox() -> std::sync::MutexGuard<'static, Outbox> {
    let mut o = OUTBOX.lock().unwrap();
    if o.since.is_some_and(|s| s.elapsed() > OUT_FOR) {
        *o = Outbox::default();
    }
    o
}

/// „2 Fotos und Text“
fn waiting(o: &Outbox) -> String {
    let kinds: Vec<&str> = o.files.iter().map(|f| f.art).collect();
    let mut parts = Vec::new();
    if !kinds.is_empty() {
        parts.push(count_text(&kinds));
    }
    if o.text.is_some() {
        parts.push("Text".to_string());
    }
    parts.join(" und ")
}

fn out_activity(app: &AppHandle) {
    let (what, done) = {
        let mut o = outbox();
        if o.files.is_empty() && o.text.is_none() {
            let mut done = Vec::new();
            if !o.fetched.is_empty() {
                done.push(count_text(&std::mem::take(&mut o.fetched)));
            }
            if std::mem::take(&mut o.text_fetched) {
                done.push("Text in der Zwischenablage".to_string());
            }
            (String::new(), done)
        } else {
            (waiting(&o), Vec::new())
        }
    };
    if what.is_empty() {
        if done.is_empty() {
            activities::remove(app, OUT_ID);
        } else {
            let mut a = share::act(OUT_ID, "Auf dem iPhone".into(), done.join(" · "));
            a.ttl = Some(6);
            activities::upsert(app, a);
        }
        return;
    }
    let mut a = share::act(OUT_ID, format!("Für iPhone bereit · {what}"), "Auf dem iPhone die Mitteilung antippen oder hinten doppeltippen".into());
    a.actions = vec![share::btn("cancel", "Zurücknehmen", Some("close"))];
    a.ttl = Some(OUT_FOR.as_secs());
    activities::upsert(app, a);
}

fn ntfy_topic(app: &AppHandle) -> Option<String> {
    let t = std::fs::read_to_string(data_file(app, "iphone-ntfy.txt")?).ok()?;
    let t = t.trim().to_string();
    (!t.is_empty() && t.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')).then_some(t)
}

/// Mitteilungen sind beim Einrichten an, solange niemand sie ausgeschaltet hat (aus = leere Datei)
fn ntfy_default(app: &AppHandle) {
    if let Some(f) = data_file(app, "iphone-ntfy.txt").filter(|f| !f.exists()) {
        if std::fs::write(&f, format!("notch-{}", share::random_hex(12))).is_ok() {
            share::status_event(app);
        }
    }
}

/// Mitteilung aufs iPhone (ntfy.sh): nur was wartet, nie Namen oder Inhalte
fn push(app: &AppHandle) {
    let Some(topic) = ntfy_topic(app) else { return };
    let what = waiting(&outbox());
    if what.is_empty() {
        return;
    }
    std::thread::spawn(move || {
        // ohne Tags (die setzt ntfy als Emoji vor den Titel); das Symbol ist auf iOS immer das der ntfy-App
        let r = ureq::post(&format!("{NTFY}/{topic}"))
            .header("Title", "NotchDrop")
            .header("Click", "shortcuts://run-shortcut?name=Notch")
            .send(what);
        if let Err(e) = r {
            eprintln!("[notch] ntfy: {e}");
        }
    });
}

/// Freie Mitteilung aufs iPhone (nur wenn ntfy an ist)
pub fn notify(app: &AppHandle, title: &str, body: &str) {
    let Some(topic) = ntfy_topic(app) else { return };
    let (title, body) = (title.to_string(), body.to_string());
    std::thread::spawn(move || {
        if let Err(e) = ureq::post(&format!("{NTFY}/{topic}")).header("Title", &title).send(body) {
            eprintln!("[notch] ntfy: {e}");
        }
    });
}

/// Bereitgelegtes ist fuers Haupt-iPhone: das Dock-iPhone (App immer offen) wuerde es sonst sofort wegholen.
/// Gibt es nur das Dock-iPhone, holt es selbst.
fn not_for(q: &str) -> bool {
    let id = query(q, "id").map(url_decode).unwrap_or_default();
    let l = LIVE.lock().unwrap();
    !id.is_empty()
        && l.phones.iter().any(|k| k.phone.id == id && k.phone.dock())
        && l.phones.iter().any(|k| !k.phone.dock())
}

/// Dateien fuers iPhone bereitlegen (Ablage, Explorer, loopback `/iphone`)
pub fn offer(app: &AppHandle, paths: Vec<String>) -> Result<(), String> {
    load_phone(app);
    if LIVE.lock().unwrap().phones.is_empty() {
        return Err("Kein iPhone gekoppelt (Einstellungen › iPhone).".into());
    }
    let files: Vec<Out> = paths
        .iter()
        .filter_map(|p| {
            let path = std::path::PathBuf::from(p);
            std::fs::metadata(&path).ok().filter(|m| m.is_file())?;
            let name = path.file_name()?.to_string_lossy().to_string();
            Some(Out { id: share::random_hex(8), art: share::kind_of(&name, ""), name, path })
        })
        .collect();
    if files.is_empty() {
        return Err("Nur Dateien lassen sich senden (keine Ordner).".into());
    }
    {
        let mut o = outbox();
        o.files.extend(files);
        o.since = Some(Instant::now());
    }
    out_activity(app);
    push(app);
    Ok(())
}

fn offer_text(app: &AppHandle, text: String) {
    {
        let mut o = outbox();
        o.text = Some(text);
        o.since = Some(Instant::now());
    }
    out_activity(app);
    push(app);
}

/// Knoepfe an der iPhone-Karte und an „Für iPhone bereit“
pub fn action(app: &AppHandle, id: &str, action: &str) {
    match (id, action) {
        (CALL_ID, _) => crate::ancs::call_action(app, action),
        (crate::koppeln::ASK_ID, _) => crate::koppeln::answer(app, action == "yes"),
        (CARD_ID, "screen") => {
            if let Err(e) = crate::iphone_screen::open(app) {
                let mut a = share::act(crate::iphone_screen::ACT_ID, "iPhone-Bildschirm".into(), e);
                a.ttl = Some(10);
                activities::upsert(app, a);
            }
        }
        (CARD_ID, "clip") => match arboard::Clipboard::new().and_then(|mut c| c.get_text()) {
            Ok(t) if !t.trim().is_empty() => offer_text(app, t),
            _ => {
                let mut a = share::act(OUT_ID, "Nichts zu senden".into(), "In der Zwischenablage liegt kein Text".into());
                a.ttl = Some(4);
                activities::upsert(app, a);
            }
        },
        (OUT_ID, "cancel") => {
            *OUTBOX.lock().unwrap() = Outbox::default();
            activities::remove(app, OUT_ID);
        }
        _ => {
            if action == "dismiss" || action == "close" {
                activities::remove(app, id);
            }
        }
    }
}

/// Was liegt bereit? Klartext statt JSON (Kurzbefehle werten verschachteltes JSON unzuverlaessig aus):
/// "senden" = nichts da, der Kurzbefehl schickt seine Zwischenablage; sonst "abholen" und je Datei eine
/// Zeile mit ihrer Adresse, die auf /foto, /video oder /datei endet (danach entscheidet der Kurzbefehl).
fn fetch_list(app: &AppHandle, tok: &str) -> Response<std::io::Cursor<Vec<u8>>> {
    let (ip, port, _) = share::addr();
    let body = {
        let o = outbox();
        if o.files.is_empty() && o.text.is_none() {
            "senden".to_string()
        } else {
            let mut lines = vec!["abholen".to_string()];
            for f in &o.files {
                lines.push(format!("http://{ip}:{port}/k/{tok}/datei/{}/{}", f.id, f.art.to_lowercase()));
            }
            lines.join("\n")
        }
    };
    log(app, format!("  -> {} · {} Dateien", body.lines().next().unwrap_or(""), body.lines().count() - 1));
    Response::from_string(body).with_header(header("Content-Type", "text/plain; charset=utf-8"))
}

/// Bereitgelegter Text (leer = keiner); einmal abgeholt ist er weg
fn fetch_text(app: &AppHandle) -> Response<std::io::Cursor<Vec<u8>>> {
    let text = {
        let mut o = outbox();
        let t = o.text.take();
        o.text_fetched |= t.is_some();
        t.unwrap_or_default()
    };
    out_activity(app);
    Response::from_string(text).with_header(header("Content-Type", "text/plain; charset=utf-8"))
}

/// Eine bereitgelegte Datei ausliefern; sie verschwindet damit aus der Ablage fuers iPhone
/// Gestreamt (nicht erst in den Speicher), damit auch grosse Videos gehen
fn serve(app: &AppHandle, id: &str) -> Response<Box<dyn Read + Send>> {
    let found = {
        let mut o = outbox();
        let i = o.files.iter().position(|f| f.id == id);
        i.map(|i| {
            let f = o.files.remove(i);
            o.fetched.push(f.art);
            f
        })
    };
    let Some(f) = found else { return plain(404, "nicht mehr da").boxed() };
    let Ok(file) = File::open(&f.path) else { return plain(404, "Datei fehlt").boxed() };
    out_activity(app);
    let disp = format!("attachment; filename*=UTF-8''{}", share::pct(&f.name));
    Response::from_file(file)
        .with_header(header("Content-Type", share::mime_of(&f.name)))
        .with_header(header("Content-Disposition", &disp))
        .boxed()
}

// ---------- Explorer: Senden an › iPhone ----------

const SENDTO_LNK: &str = "iPhone (Notch).lnk";

fn sendto_dir() -> Option<std::path::PathBuf> {
    std::env::var_os("APPDATA").map(|a| std::path::PathBuf::from(a).join(r"Microsoft\Windows\SendTo"))
}

fn sendto_on() -> bool {
    sendto_dir().is_some_and(|d| d.join(SENDTO_LNK).exists())
}

/// Verknuepfung in „Senden an“: startet PowerShell unsichtbar mit einem kleinen Skript, das die Pfade an
/// `127.0.0.1:47800/iphone` schickt (die Notch hat keinen Einzelinstanz-Start mit Argumenten).
#[cfg(not(windows))]
fn sendto_set(_app: &AppHandle, on: bool) -> Result<(), String> {
    if on { Err("„Senden an“ gibt es nur unter Windows.".into()) } else { Ok(()) }
}

#[cfg(windows)]
fn sendto_set(app: &AppHandle, on: bool) -> Result<(), String> {
    let dir = sendto_dir().ok_or("Ordner „Senden an“ nicht gefunden")?;
    let lnk = dir.join(SENDTO_LNK);
    if !on {
        let _ = std::fs::remove_file(&lnk);
        return Ok(());
    }
    let script = data_file(app, "an-iphone.ps1").ok_or("App-Ordner fehlt")?;
    std::fs::write(&script, SENDTO_PS1).map_err(|e| e.to_string())?;
    let ps = std::path::PathBuf::from(std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into()))
        .join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    let args = format!("-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"{}\"", script.display());
    let icon = std::env::current_exe().map_err(|e| e.to_string())?;
    // COM in einem eigenen Faden (der aufrufende kann schon anders initialisiert sein)
    std::thread::spawn(move || -> Result<(), String> {
        use windows::core::{Interface, HSTRING};
        use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, IPersistFile, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED};
        use windows::Win32::UI::Shell::{IShellLinkW, ShellLink};
        use windows::Win32::UI::WindowsAndMessaging::SW_SHOWMINNOACTIVE;
        unsafe {
            let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).map_err(|e| e.to_string())?;
            link.SetPath(&HSTRING::from(ps.as_os_str())).map_err(|e| e.to_string())?;
            link.SetArguments(&HSTRING::from(args)).map_err(|e| e.to_string())?;
            link.SetShowCmd(SW_SHOWMINNOACTIVE).map_err(|e| e.to_string())?;
            link.SetIconLocation(&HSTRING::from(icon.as_os_str()), 0).map_err(|e| e.to_string())?;
            link.SetDescription(&HSTRING::from("Fürs iPhone bereitlegen (Notch)")).map_err(|e| e.to_string())?;
            let file: IPersistFile = link.cast().map_err(|e| e.to_string())?;
            file.Save(&HSTRING::from(lnk.as_os_str()), true).map_err(|e| e.to_string())
        }
    })
    .join()
    .map_err(|_| "Verknüpfung konnte nicht angelegt werden".to_string())?
}

/// Skript hinter „Senden an › iPhone“ (nur ASCII: PowerShell 5.1 liest Dateien ohne BOM als ANSI)
#[cfg(windows)]
const SENDTO_PS1: &str = r#"# Notch: Explorer "Senden an > iPhone" legt die Dateien fuers iPhone bereit
$body = ConvertTo-Json @{ paths = @($args) } -Compress
try {
  Invoke-RestMethod -Uri 'http://127.0.0.1:47800/iphone' -Method Post -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body)) | Out-Null
} catch {
  Add-Type -AssemblyName PresentationFramework
  $msg = if ($_.ErrorDetails.Message) { $_.ErrorDetails.Message } else { 'Notch laeuft nicht.' }
  [System.Windows.MessageBox]::Show($msg, 'Notch') | Out-Null
}
"#;

// ---------- Im WLAN? ----------

/// Mac: einmal anpingen (das iPhone antwortet oft nicht, loest aber ARP aus), dann den ARP-Eintrag lesen.
/// shortcut: macOS behaelt Eintraege ~20 min; ohne Adminrechte laesst er sich nicht verwerfen, die Abmeldung kommt daher spaeter.
#[cfg(not(windows))]
fn arp_ok(ip: Ipv4Addr) -> bool {
    use std::process::Command;
    let ip = ip.to_string();
    let _ = Command::new("ping").args(["-c", "1", "-t", "1", &ip]).output();
    Command::new("arp")
        .args(["-n", &ip])
        .output()
        .is_ok_and(|o| arp_resolved(&String::from_utf8_lossy(&o.stdout)))
}

/// "? (192.168.1.5) at 1a:2b:3c:4d:5e:6f on en0 ifscope [ethernet]" vs. "… at (incomplete) on en0 …"
#[cfg(not(windows))]
fn arp_resolved(line: &str) -> bool {
    line.split(" at ").nth(1).and_then(|r| r.split_whitespace().next()).is_some_and(|mac| mac.contains(':'))
}

/// Adresse per ARP neu aufloesen (vorhandener Eintrag wird verworfen). true = das Geraet hat geantwortet.
#[cfg(windows)]
fn arp_ok(ip: Ipv4Addr) -> bool {
    use windows::Win32::NetworkManagement::IpHelper::{GetBestInterface, ResolveIpNetEntry2, MIB_IPNET_ROW2};
    use windows::Win32::Networking::WinSock::{AF_INET, IN_ADDR, IN_ADDR_0};
    let addr = u32::from_ne_bytes(ip.octets());
    let mut idx = 0u32;
    if unsafe { GetBestInterface(addr, &mut idx) } != 0 {
        return false;
    }
    let mut row = MIB_IPNET_ROW2 { InterfaceIndex: idx, ..Default::default() };
    row.Address.Ipv4.sin_family = AF_INET;
    row.Address.Ipv4.sin_addr = IN_ADDR { S_un: IN_ADDR_0 { S_addr: addr } };
    unsafe { ResolveIpNetEntry2(&mut row, None) }.is_ok()
}

/// Alle 20 s je iPhone nachsehen, ob es noch da ist (WLAN per ARP, Kabel ueber usb.rs); Karte nachfuehren
pub fn spawn(app: AppHandle) {
    crate::usb::spawn();
    std::thread::spawn(move || {
        load_phone(&app);
        let mut cables = 0;
        loop {
            std::thread::sleep(PROBE_EVERY);
            if !share::enabled() {
                card(&app);
                continue;
            }
            // Kabel an/ab: Einstellungen (Knopf „Bildschirm öffnen“) nachziehen
            let now = crate::usb::attached().len();
            if now != cables {
                cables = now;
                share::status_event(&app);
            }
            let linked = crate::usb::linked();
            // (Index, Kabel-Leitung steht | WLAN-Adresse) fuer alle, die sich nicht gerade selbst gemeldet haben
            let todo: Vec<(usize, Option<bool>, Option<Ipv4Addr>)> = {
                let l = LIVE.lock().unwrap();
                l.phones
                    .iter()
                    .enumerate()
                    .filter(|(_, k)| !k.seen.is_some_and(|s| s.elapsed() < PROBE_EVERY))
                    .map(|(i, k)| {
                        let p = &k.phone;
                        if p.ip == VIA_USB {
                            (i, Some(!p.udid.is_empty() && linked.contains(&p.udid)), None)
                        } else {
                            (i, None, p.ip.parse::<Ipv4Addr>().ok().filter(|a| !a.is_loopback()))
                        }
                    })
                    .collect()
            };
            for (i, cable, ip) in todo {
                let Some(ok) = cable.or_else(|| ip.map(arp_ok)) else { continue };
                let (arrived, left) = {
                    let mut l = LIVE.lock().unwrap();
                    let Some(k) = l.phones.get_mut(i) else { continue };
                    let was = k.present;
                    if ok {
                        k.present = true;
                        k.misses = 0;
                        k.seen = Some(Instant::now());
                    } else {
                        k.misses += 1;
                        if k.misses >= MISSES_UNTIL_GONE {
                            k.present = false;
                        }
                    }
                    (!was && k.present, was && !k.present)
                };
                if arrived {
                    hello_pop(&app, i);
                }
                if arrived || left {
                    share::status_event(&app);
                }
            }
            card(&app);
        }
    });
}

// ---------- Einstellungen ----------

/// fuer share::status (Einstellungen › iPhone)
pub fn status_json(app: &AppHandle) -> Value {
    let cable = crate::usb::attached();
    let l = LIVE.lock().unwrap();
    let phones: Vec<Value> = l
        .phones
        .iter()
        .map(|k| json!({ "name": k.phone.name, "dock": k.phone.dock(), "where": where_now(k), "present": k.present, "battery": battery_of(k) }))
        .collect();
    match l.main() {
        Some(k) => json!({
            "name": k.phone.name,
            "present": k.present,
            "battery": battery_of(k),
            "seen": k.seen.map(ago),
            "ntfy": ntfy_topic(app),
            "sendto": sendto_on(),
            "phones": phones,
            "cable": cable.len(),
            "screen": crate::iphone_screen::status(app),
        }),
        None => Value::Null,
    }
}

/// Ablage › An iPhone senden › <iPhone>
#[tauri::command]
pub fn iphone_offer(app: AppHandle, paths: Vec<String>) -> Result<(), String> {
    offer(&app, paths)
}

/// Mitteilungen ueber ntfy an/aus; an = neues zufaelliges Thema (wer es kennt, liest nur „2 Fotos bereit“)
#[tauri::command]
pub fn iphone_push(app: AppHandle, on: bool) -> Result<(), String> {
    let f = data_file(&app, "iphone-ntfy.txt").ok_or("App-Ordner fehlt")?;
    if on {
        if ntfy_topic(&app).is_none() {
            std::fs::write(&f, format!("notch-{}", share::random_hex(12))).map_err(|e| e.to_string())?;
        }
    } else {
        // leer statt loeschen: so weiss ntfy_default, dass es bewusst aus ist
        std::fs::write(&f, "").map_err(|e| e.to_string())?;
    }
    share::status_event(&app);
    Ok(())
}

/// Explorer › Senden an › iPhone an/aus
#[tauri::command]
pub fn iphone_sendto(app: AppHandle, on: bool) -> Result<(), String> {
    let r = sendto_set(&app, on);
    share::status_event(&app);
    r
}

/// QR-Code zur Einrichtungsseite (dort steht die Adresse fuer den Kurzbefehl und die Anleitung)
#[tauri::command]
pub fn iphone_setup(app: AppHandle) -> Result<Value, String> {
    let (ip, port, running) = share::addr();
    if !running {
        return Err("iPhone-Austausch ist aus.".into());
    }
    if ip.is_empty() {
        return Err("Kein lokales Netzwerk gefunden.".into());
    }
    let url = format!("http://{ip}:{port}/k/{}/", token(&app));
    Ok(json!({ "url": url, "svg": share::qr_svg(&url)? }))
}

/// Neuer Schluessel: der alte Kurzbefehl geht nicht mehr, das gemerkte iPhone wird vergessen
#[tauri::command]
pub fn iphone_unpair(app: AppHandle) {
    *TOKEN.lock().unwrap() = new_token(&app);
    *LIVE.lock().unwrap() = Live::default();
    for n in ["iphone.json", "iphones.json"] {
        if let Some(f) = data_file(&app, n) {
            let _ = std::fs::remove_file(f);
        }
    }
    activities::remove(&app, CARD_ID);
    share::status_event(&app);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_oder_datei() {
        assert!(looks_like_text(b"Hallo", "text/plain", "Text", false));
        assert!(looks_like_text(b"https://example.com", "", "Beispielseite", false));
        assert!(!looks_like_text(b"\xff\xd8\xff", "image/jpeg", "IMG_1.JPG", false));
        assert!(!looks_like_text(b"hallo", "text/plain", "notiz.txt", false)); // geteilte Datei bleibt Datei
        assert!(looks_like_text(b"notiz.txt", "text/plain", "", true)); // Zwischenablage ist immer Text
        assert!(!looks_like_text(b"%PDF-1.7", "application/pdf", "", true));
        assert!(!looks_like_text(&vec![b'a'; TEXT_MAX + 1], "text/plain", "Text", false));
    }

    #[test]
    fn wartet_text() {
        let out = |art| Out { id: String::new(), path: Default::default(), name: String::new(), art };
        let mut o = Outbox { files: vec![out("Foto"), out("Foto"), out("Datei")], ..Default::default() };
        assert_eq!(waiting(&o), "2 Fotos und 1 Datei");
        o.text = Some("x".into());
        assert_eq!(waiting(&o), "2 Fotos und 1 Datei und Text");
        o.files.clear();
        assert_eq!(waiting(&o), "Text");
    }

    #[test]
    fn einrichtungsseite_vollstaendig() {
        let p = render_page("http://192.168.2.5:53317/k/abc", "http://PC.local:53317/k/abc", "Notch · PC", "notch-123", "https://192.168.2.5:53443/cam/abc/");
        assert!(!p.contains("{{"), "Platzhalter uebrig: {}", &p[p.find("{{").unwrap()..][..30]);
        assert!(p.contains("http://192.168.2.5:53317/k/abc") && p.contains("http://PC.local:53317/k/abc") && p.contains("notch-123"));
        // ohne Rechnername und ohne Mitteilung bleibt nichts Ungefuelltes stehen
        assert!(!render_page("http://1.2.3.4:53317/k/x", "", "N", "", "").contains("{{"));
    }

    fn rep(id: &str, name: &str, ip: &str, role: &str) -> Report {
        Report { id: id.into(), name: name.into(), ip: ip.into(), role: role.into(), udid: String::new() }
    }

    #[test]
    fn mehrere_iphones() {
        let mut ps: Vec<Known> = Vec::new();
        // Kurzbefehl (ohne Kennung) legt an, die App uebernimmt den Eintrag ueber den Namen
        assert_eq!(apply(&mut ps, rep("", "iPhone Nojo", "192.168.2.20", "")).0, 0);
        let (i, arrived, changed) = apply(&mut ps, rep("A", "iPhone Nojo", "192.168.2.20", "haupt"));
        assert_eq!((i, arrived, changed), (0, false, true));
        assert_eq!(ps[0].phone.id, "A");
        // zweites iPhone mit gleichem Namen, aber eigener Kennung: eigener Eintrag
        let (i, arrived, _) = apply(&mut ps, rep("B", "iPhone Nojo", VIA_USB, "dock"));
        assert_eq!((i, arrived), (1, true));
        assert!(ps[1].phone.dock() && !ps[0].phone.dock());
        // Kurzbefehl des Haupt-iPhones (ohne Kennung) landet nicht beim Dock-iPhone
        assert_eq!(find(&ps, &rep("", "", "192.168.2.20", "")), Some(0));
        // ohne Rolle bleibt die gemerkte, „haupt“ setzt zurueck
        apply(&mut ps, rep("B", "", VIA_USB, ""));
        assert!(ps[1].phone.dock() && ps[1].phone.name == "iPhone Nojo");
        apply(&mut ps, rep("B", "", VIA_USB, "haupt"));
        assert!(!ps[1].phone.dock());
        // ueber das Kabel wird nie per Adresse zugeordnet (alle kommen von 127.0.0.1)
        assert_eq!(find(&ps, &rep("", "", VIA_USB, "")), None);
    }

    #[test]
    fn haupt_iphone() {
        let k = |role: &str, name: &str| Known { phone: Phone { name: name.into(), role: role.into(), ..Default::default() }, ..Default::default() };
        let l = Live { phones: vec![k("dock", "Dock"), k("", "Haupt")], ..Default::default() };
        assert_eq!(l.main().unwrap().phone.name, "Haupt");
        let l = Live { phones: vec![k("dock", "Dock")], ..Default::default() };
        assert_eq!(l.main().unwrap().phone.name, "Dock");
    }

    #[test]
    fn schluessel_vergleich() {
        assert!(same("abc", "abc"));
        assert!(!same("abc", "abd"));
        assert!(!same("abc", "ab"));
    }

    #[test]
    fn endungen() {
        assert!(has_ext("IMG_1234.HEIC"));
        assert!(!has_ext("Text"));
        assert!(!has_ext("Version 2.0 der Seite"));
        assert_eq!(ext_for("image/jpeg; charset=binary"), ".jpg");
    }

    #[test]
    #[cfg(not(windows))]
    fn arp_zeile_mac() {
        assert!(super::arp_resolved("? (192.168.1.5) at 1a:2b:3c:4d:5e:6f on en0 ifscope [ethernet]"));
        assert!(!super::arp_resolved("? (192.168.1.5) at (incomplete) on en0 ifscope [ethernet]"));
        assert!(!super::arp_resolved("192.168.1.5 (192.168.1.5) -- no entry"));
    }

    #[test]
    #[ignore]
    fn arp_probe() {
        let ip: Ipv4Addr = std::env::var("ARP_IP").unwrap().parse().unwrap();
        let t = Instant::now();
        println!("{ip}: {} in {:?}", arp_ok(ip), t.elapsed());
        let dead = Ipv4Addr::new(ip.octets()[0], ip.octets()[1], ip.octets()[2], 253);
        let t = Instant::now();
        println!("{dead}: {} in {:?}", arp_ok(dead), t.elapsed());
    }

}
