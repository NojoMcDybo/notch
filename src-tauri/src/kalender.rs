//! Kalender-Abgleich ueber CalDAV (iCloud oder ein anderer Server): Lesen, Anlegen, Aendern, Loeschen.
//!
//! Hier steckt nur der Weg zum Server; Termine selbst (ICS, Zeitzonen, Serien) liest src/ical.ts. Das App-Passwort
//! liegt verschluesselt im App-Ordner (voice.rs `store_as`) und verlaesst Rust nie Richtung Oberflaeche.
//! Es geht ausschliesslich an den eingetragenen Server; bei iCloud auch an dessen Teilserver (pNN-caldav.icloud.com).

use std::sync::Mutex;
use std::time::Duration;

use quick_xml::events::Event;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Url};

use crate::voice::{data_file, dpapi, store_as};

const APPLE: &str = "https://caldav.icloud.com/";
const FILE: &str = "kalender.bin";
/// Antworten groesser als das sind kein Kalender mehr
const MAX_BODY: u64 = 40 << 20;

#[derive(Clone, Serialize, Deserialize)]
struct Login {
    server: String,
    user: String,
    password: String,
    /// Ordner mit den Kalendern, beim Verbinden gefunden
    home: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Cal {
    href: String,
    name: String,
    color: String,
    writable: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct Item {
    cal: String,
    href: String,
    etag: String,
    ics: String,
}

#[derive(Serialize)]
pub struct Loaded {
    cals: Vec<Cal>,
    items: Vec<Item>,
}

/// Zuletzt geladener Stand je Kalender: ohne neue Aenderungsmarke (ctag) wird nichts erneut geholt
struct Cached {
    href: String,
    ctag: String,
    range: (String, String),
    items: Vec<Item>,
}

static LOGIN: Mutex<Option<Login>> = Mutex::new(None);
static CACHE: Mutex<Vec<Cached>> = Mutex::new(Vec::new());

// ---------- XML ----------

#[derive(Default, Debug)]
struct Node {
    name: String,
    /// `name="…"` (fuer <comp name="VEVENT"/>)
    attr: String,
    text: String,
    kids: Vec<Node>,
}

impl Node {
    fn parse(xml: &str) -> Result<Node, String> {
        let mut r = quick_xml::Reader::from_str(xml);
        let open = |e: &quick_xml::events::BytesStart| Node {
            name: String::from_utf8_lossy(e.local_name().as_ref()).into_owned(),
            attr: e.try_get_attribute("name").ok().flatten().and_then(|a| a.unescape_value().ok().map(|v| v.into_owned())).unwrap_or_default(),
            ..Default::default()
        };
        let mut stack = vec![Node::default()];
        loop {
            match r.read_event().map_err(|e| format!("Antwort nicht lesbar: {e}"))? {
                Event::Start(e) => {
                    if stack.len() > 64 {
                        return Err("Antwort zu tief verschachtelt".into());
                    }
                    stack.push(open(&e));
                }
                Event::Empty(e) => stack.last_mut().unwrap().kids.push(open(&e)),
                Event::Text(t) => stack.last_mut().unwrap().text.push_str(&t.unescape().map_err(|e| e.to_string())?),
                Event::CData(t) => stack.last_mut().unwrap().text.push_str(&String::from_utf8_lossy(&t)),
                Event::End(_) if stack.len() > 1 => {
                    let n = stack.pop().unwrap();
                    stack.last_mut().unwrap().kids.push(n);
                }
                Event::Eof => return Ok(stack.swap_remove(0)),
                _ => {}
            }
        }
    }
    /// erster Nachfahre mit diesem Namen
    fn find(&self, name: &str) -> Option<&Node> {
        self.kids.iter().find_map(|k| if k.name == name { Some(k) } else { k.find(name) })
    }
    fn all<'a>(&'a self, name: &'a str) -> Box<dyn Iterator<Item = &'a Node> + 'a> {
        Box::new(self.kids.iter().flat_map(move |k| (k.name == name).then_some(k).into_iter().chain(k.all(name))))
    }
    fn text_of(&self, name: &str) -> Option<String> {
        self.find(name).map(|n| n.text.trim().to_string()).filter(|t| !t.is_empty())
    }
    fn href_in(&self, name: &str) -> Option<String> {
        self.find(name)?.text_of("href")
    }
}

// ---------- Verbindung ----------

fn local(u: &Url) -> bool {
    matches!(u.host_str(), Some("localhost" | "127.0.0.1"))
}

/// Nur ueber https (oder auf diesem Rechner), und nur zum eingetragenen Server
fn trusted(server: &Url, to: &Url) -> bool {
    let (Some(a), Some(b)) = (server.host_str(), to.host_str()) else { return false };
    let apple = |h: &str| h.ends_with(".icloud.com");
    (to.scheme() == "https" || (to.scheme() == "http" && local(server) && local(to))) && (a == b || (apple(a) && apple(b)))
}

struct Answer {
    status: u16,
    url: Url,
    body: String,
}

fn send(l: &Login, method: &str, href: &str, headers: &[(&str, &str)], body: &str) -> Result<Answer, String> {
    use base64::Engine;
    let server = Url::parse(&l.server).map_err(|_| "Die Server-Adresse stimmt nicht")?;
    let mut url = server.join(href).map_err(|_| "Der Server nennt eine ungültige Adresse")?;
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .allow_non_standard_methods(true)
        .max_redirects(0) // unten selbst: die Anmeldung darf nicht zu fremden Servern mitwandern
        .timeout_global(Some(Duration::from_secs(30)))
        .build()
        .into();
    let auth = base64::engine::general_purpose::STANDARD.encode(format!("{}:{}", l.user, l.password));
    for _ in 0..5 {
        if !trusted(&server, &url) {
            return Err(if url.scheme() == "https" { "Der Server leitet an eine fremde Adresse weiter" } else { "Nur verschlüsselte Adressen (https) sind erlaubt" }.into());
        }
        let mut r = ureq::http::Request::builder()
            .method(method)
            .uri(url.as_str())
            .header("Authorization", format!("Basic {auth}"))
            .header("User-Agent", "Notch");
        for (k, v) in headers {
            r = r.header(*k, *v);
        }
        let mut res = agent.run(r.body(body.to_string()).map_err(|e| e.to_string())?).map_err(|e| format!("Server nicht erreichbar: {e}"))?;
        let status = res.status().as_u16();
        if matches!(status, 301 | 302 | 307 | 308) {
            let to = res.headers().get("location").and_then(|v| v.to_str().ok()).ok_or("Weiterleitung ohne Ziel")?;
            url = url.join(to).map_err(|_| "Der Server nennt eine ungültige Adresse")?;
            continue;
        }
        let body = res.body_mut().with_config().limit(MAX_BODY).read_to_string().map_err(|e| e.to_string())?;
        return match status {
            401 => Err("Anmeldung abgelehnt. Bei Apple braucht es ein app-spezifisches Passwort, nicht das normale.".into()),
            403 => Err("Der Server erlaubt das nicht".into()),
            412 => Err("Der Termin wurde inzwischen woanders geändert".into()),
            200..=299 | 404 => Ok(Answer { status, url, body }),
            s => Err(format!("Der Server antwortet mit {s}")),
        };
    }
    Err("Zu viele Weiterleitungen".into())
}

const NS: &str = r#"xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:s="http://calendarserver.org/ns/" xmlns:a="http://apple.com/ns/ical/""#;
const XML: (&str, &str) = ("Content-Type", "application/xml; charset=utf-8");

fn propfind(l: &Login, href: &str, depth: &str, props: &str) -> Result<(Url, Node), String> {
    let body = format!(r#"<?xml version="1.0" encoding="utf-8"?><d:propfind {NS}><d:prop>{props}</d:prop></d:propfind>"#);
    let a = send(l, "PROPFIND", href, &[XML, ("Depth", depth)], &body)?;
    if a.status == 404 {
        return Err("Unter dieser Adresse gibt es keinen Kalender".into());
    }
    Ok((a.url, Node::parse(&a.body)?))
}

/// Adresse des Ordners mit den Kalendern
fn discover(l: &Login) -> Result<String, String> {
    let ask = |href: &str, prop: &str| -> Result<Option<String>, String> {
        let (url, n) = propfind(l, href, "0", &format!("<{prop}/>"))?;
        Ok(n.href_in(prop.split(':').nth(1).unwrap()).and_then(|h| url.join(&h).ok()).map(String::from))
    };
    let me = match ask(&l.server, "d:current-user-principal") {
        Ok(Some(p)) => p,
        Err(e) if e.starts_with("Anmeldung") => return Err(e),
        _ => ask("/.well-known/caldav", "d:current-user-principal")?.ok_or("Auf diesem Server ist kein Kalender zu finden")?,
    };
    ask(&me, "c:calendar-home-set")?.ok_or_else(|| "Zu diesem Konto gehört kein Kalender".into())
}

fn color(raw: Option<String>) -> String {
    raw.filter(|c| c.starts_with('#') && c.len() >= 7 && c.bytes().skip(1).all(|b| b.is_ascii_hexdigit())).map_or("#0a84ff".into(), |c| c[..7].to_lowercase())
}

fn cals_from(url: &Url, n: &Node) -> Vec<(Cal, String)> {
    n.all("response").filter_map(|r| {
        r.find("resourcetype")?.find("calendar")?;
        // Erinnerungslisten sind auch „Kalender“, aber ohne Termine
        if let Some(set) = r.find("supported-calendar-component-set") {
            if !set.all("comp").any(|c| c.attr == "VEVENT") {
                return None;
            }
        }
        let href = url.join(r.text_of("href")?.as_str()).ok()?;
        let rights = r.find("current-user-privilege-set");
        Some((Cal {
            href: href.into(),
            name: r.text_of("displayname").unwrap_or_else(|| "Kalender".into()),
            color: color(r.text_of("calendar-color")),
            writable: rights.is_none_or(|p| ["write", "write-content", "all"].iter().any(|w| p.find(w).is_some())),
        }, r.text_of("getctag").unwrap_or_default()))
    }).collect()
}

fn calendars(l: &Login) -> Result<Vec<(Cal, String)>, String> {
    let (url, n) = propfind(l, &l.home, "1", "<d:resourcetype/><d:displayname/><a:calendar-color/><s:getctag/><c:supported-calendar-component-set/><d:current-user-privilege-set/>")?;
    Ok(cals_from(&url, &n))
}

fn items(l: &Login, cal: &str, from: &str, to: &str) -> Result<Vec<Item>, String> {
    let body = format!(
        r#"<?xml version="1.0" encoding="utf-8"?><c:calendar-query {NS}><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="{from}" end="{to}"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>"#
    );
    let a = send(l, "REPORT", cal, &[XML, ("Depth", "1")], &body)?;
    let n = Node::parse(&a.body)?;
    Ok(n.all("response").filter_map(|r| {
        Some(Item {
            cal: cal.into(),
            href: a.url.join(r.text_of("href")?.as_str()).ok()?.into(),
            etag: r.text_of("getetag").unwrap_or_default(),
            ics: r.find("calendar-data")?.text.clone(),
        })
    }).filter(|i| !i.ics.is_empty()).collect())
}

fn load(l: &Login, from: &str, to: &str) -> Result<Loaded, String> {
    // nur Zeitstempel wie 20261231T000000Z in die Anfrage lassen
    if [from, to].iter().any(|t| t.len() != 16 || !t.bytes().all(|b| b.is_ascii_digit() || b == b'T' || b == b'Z')) {
        return Err("Zeitraum ungültig".into());
    }
    let cals = calendars(l)?;
    let range = (from.to_string(), to.to_string());
    let stale: Vec<&(Cal, String)> = {
        let cache = CACHE.lock().unwrap();
        cals.iter().filter(|(c, tag)| tag.is_empty() || !cache.iter().any(|k| k.href == c.href && k.ctag == *tag && k.range == range)).collect()
    };
    let fresh: Vec<Result<Cached, String>> = std::thread::scope(|s| {
        let jobs: Vec<_> = stale.iter().map(|(c, tag)| {
            let range = range.clone();
            s.spawn(move || Ok(Cached { href: c.href.clone(), ctag: tag.clone(), items: items(l, &c.href, from, to)?, range }))
        }).collect();
        jobs.into_iter().map(|j| j.join().unwrap_or_else(|_| Err("Abgleich abgebrochen".into()))).collect()
    });
    let fresh = fresh.into_iter().collect::<Result<Vec<_>, _>>()?;
    let mut cache = CACHE.lock().unwrap();
    cache.retain(|k| cals.iter().any(|(c, _)| c.href == k.href) && !fresh.iter().any(|f| f.href == k.href));
    cache.extend(fresh);
    Ok(Loaded { items: cache.iter().flat_map(|k| k.items.clone()).collect(), cals: cals.into_iter().map(|c| c.0).collect() })
}

fn put(l: &Login, href: &str, etag: Option<&str>, ics: &str) -> Result<(), String> {
    let guard = match etag { Some(e) if !e.is_empty() => ("If-Match", e), Some(_) => ("X-Notch", "1"), None => ("If-None-Match", "*") };
    match send(l, "PUT", href, &[("Content-Type", "text/calendar; charset=utf-8"), guard], ics)?.status {
        404 => Err("Den Kalender gibt es nicht mehr".into()),
        _ => Ok(()),
    }
}

/// 404 heisst: schon weg, also geschafft
fn delete(l: &Login, href: &str, etag: &str) -> Result<(), String> {
    let guard = if etag.is_empty() { ("X-Notch", "1") } else { ("If-Match", etag) };
    send(l, "DELETE", href, &[guard], "").map(|_| ())
}

fn connect(server: &str, user: &str, password: &str) -> Result<Login, String> {
    let server = server.trim();
    let server = if server.is_empty() { APPLE.into() } else if server.contains("://") { server.to_string() } else { format!("https://{server}") };
    let mut l = Login { server, user: user.trim().into(), password: password.trim().into(), home: String::new() };
    l.home = discover(&l)?;
    if calendars(&l)?.is_empty() {
        return Err("In diesem Konto gibt es keinen Kalender".into());
    }
    Ok(l)
}

// ---------- Befehle ----------

fn login(app: &AppHandle) -> Option<Login> {
    let mut l = LOGIN.lock().unwrap();
    if l.is_none() {
        let bytes = std::fs::read(data_file(app, FILE)?).ok()?;
        *l = serde_json::from_slice(&dpapi(&bytes, false).ok()?).ok();
    }
    l.clone()
}

async fn with<T: Send + 'static>(app: AppHandle, f: impl FnOnce(&Login) -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || f(&login(&app).ok_or("Kein Kalender verbunden")?)).await.map_err(|e| e.to_string())?
}

/// verbundenes Konto oder None
#[tauri::command]
pub fn cal_status(app: AppHandle) -> Option<String> {
    login(&app).map(|l| l.user)
}

#[tauri::command]
pub async fn cal_connect(app: AppHandle, server: String, user: String, password: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let l = connect(&server, &user, &password)?;
        store_as(&app, FILE, &serde_json::to_string(&l).map_err(|e| e.to_string())?)?;
        CACHE.lock().unwrap().clear();
        *LOGIN.lock().unwrap() = Some(l);
        let _ = app.emit("calendar", ());
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn cal_disconnect(app: AppHandle) {
    if let Some(f) = data_file(&app, FILE) {
        let _ = std::fs::remove_file(f);
    }
    CACHE.lock().unwrap().clear();
    *LOGIN.lock().unwrap() = None;
    let _ = app.emit("calendar", ());
}

#[tauri::command]
pub async fn cal_load(app: AppHandle, from: String, to: String) -> Result<Loaded, String> {
    with(app, move |l| load(l, &from, &to)).await
}

#[tauri::command]
pub async fn cal_put(app: AppHandle, href: String, etag: Option<String>, ics: String) -> Result<(), String> {
    with(app, move |l| put(l, &href, etag.as_deref(), &ics)).await
}

#[tauri::command]
pub async fn cal_delete(app: AppHandle, href: String, etag: String) -> Result<(), String> {
    with(app, move |l| delete(l, &href, &etag)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    #[test]
    fn passwort_nur_zum_eigenen_server() {
        let apple = u(APPLE);
        assert!(trusted(&apple, &u("https://p42-caldav.icloud.com:443/1/calendars/")));
        assert!(!trusted(&apple, &u("https://caldav.icloud.com.boese.de/")));
        assert!(!trusted(&apple, &u("http://p42-caldav.icloud.com/")), "unverschluesselt");
        assert!(!trusted(&u("https://dav.example.org"), &u("https://andere.example.org/")));
        assert!(!trusted(&u("http://192.168.1.4:5232"), &u("http://192.168.1.4:5232/")), "im WLAN nur mit https");
        assert!(trusted(&u("http://127.0.0.1:5232"), &u("http://127.0.0.1:5232/a/")));
    }

    #[test]
    fn kalenderliste() {
        let xml = r##"<?xml version="1.0"?><multistatus xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><response><href>/1/calendars/</href><propstat><prop><resourcetype><collection/></resourcetype></prop></propstat></response>
          <response><href>/1/calendars/home/</href><propstat><prop><resourcetype><collection/><C:calendar/></resourcetype><displayname>Privat &amp; Uni</displayname><calendar-color xmlns="http://apple.com/ns/ical/">#FF9F0AFF</calendar-color><getctag xmlns="http://calendarserver.org/ns/">7</getctag><C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set><current-user-privilege-set><privilege><read/></privilege></current-user-privilege-set></prop></propstat></response>
          <response><href>/1/calendars/tasks/</href><propstat><prop><resourcetype><C:calendar/></resourcetype><C:supported-calendar-component-set><C:comp name="VTODO"/></C:supported-calendar-component-set></prop></propstat></response></multistatus>"##;
        let l = cals_from(&u("https://p1-caldav.icloud.com/1/calendars/"), &Node::parse(xml).unwrap());
        assert_eq!(l, [(Cal { href: "https://p1-caldav.icloud.com/1/calendars/home/".into(), name: "Privat & Uni".into(), color: "#ff9f0a".into(), writable: false }, "7".into())]);
        assert!(Node::parse("<a><b></a>").is_err());
        assert_eq!(color(Some("red;}".into())), "#0a84ff");
    }

    /// Ganzer Weg gegen einen echten CalDAV-Server auf diesem Rechner (Radicale), Adresse in NOTCH_DAV
    #[test]
    #[ignore = "braucht einen CalDAV-Server"]
    fn am_server() {
        let server = std::env::var("NOTCH_DAV").unwrap();
        assert!(connect(&server, "test", "falsch").err().unwrap().starts_with("Anmeldung"));
        let l = connect(&server, "test", "test").unwrap();
        let (a, b) = ("20270101T000000Z", "20280101T000000Z");
        let cal = calendars(&l).unwrap()[0].0.href.clone();
        let ics = |t: &str| format!("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Notch//DE\r\nBEGIN:VEVENT\r\nUID:notch-1\r\nDTSTAMP:20261231T120000Z\r\nDTSTART:20270105T090000Z\r\nDTEND:20270105T100000Z\r\nSUMMARY:{t}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n");
        let href = format!("{cal}notch-1.ics");
        put(&l, &href, None, &ics("Eins & <zwei>")).unwrap();
        assert!(put(&l, &href, None, &ics("x")).is_err(), "darf nichts ueberschreiben");
        let one = load(&l, a, b).unwrap().items.into_iter().find(|i| i.href == href).unwrap();
        assert!(one.ics.contains("SUMMARY:Eins & <zwei>"));
        put(&l, &href, Some(&one.etag), &ics("Drei")).unwrap();
        assert!(put(&l, &href, Some(&one.etag), &ics("Vier")).unwrap_err().contains("inzwischen"), "veralteter Stand");
        let two = load(&l, a, b).unwrap().items.into_iter().find(|i| i.href == href).unwrap();
        assert!(two.ics.contains("SUMMARY:Drei"), "Aenderung kommt trotz Zwischenspeicher an");
        assert!(load(&l, "20280201T000000Z", "20280301T000000Z").unwrap().items.is_empty(), "anderer Zeitraum");
        assert!(delete(&l, &href, &one.etag).is_err());
        delete(&l, &href, &two.etag).unwrap();
        assert!(load(&l, a, b).unwrap().items.iter().all(|i| i.href != href));
        assert!(load(&l, "x\"/>", b).is_err());
    }
}
