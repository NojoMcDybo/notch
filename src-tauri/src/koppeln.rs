//! Finden und Koppeln im WLAN: die Notch-App auf dem iPhone sieht diesen PC von selbst, statt einen QR-Code zu scannen.
//!
//! - Der PC meldet sich per Bonjour (`_notch._tcp`) mit Name, Art und Adresse, nie mit dem Schluessel.
//! - Tippt man ihn in der App an, kommt `POST /pair/frage`. Notch und iPhone zeigen dieselben vier Ziffern, erst ein
//!   Klick am PC gibt den Schluessel heraus (`GET /pair/stand`, einmal, nur an dieselbe Adresse).
//! - Danach ist alles wie beim Kurzbefehl (iphone.rs). Der QR-Code bleibt fuer Netze, die keine Geraetesuche zulassen.
//!
//! Sicherheit: nur wenn der Austausch an und „Im WLAN sichtbar“ nicht abgeschaltet ist, nur aus dem lokalen Netz, eine
//! Frage zur Zeit. Webseiten im Browser kommen nicht heran (eigener Kopf und Host-Pruefung, auch gegen DNS-Rebinding).
//! Uebertragen wird unverschluesselt wie alles andere aus share.rs: wer das WLAN mitliest, koennte den Schluessel sehen.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde_json::json;
use sha2::{Digest, Sha256};
use tauri::AppHandle;
use tiny_http::{Method, Request, Response};

use crate::activities;
use crate::share::{self, json_resp, plain, query, url_decode};

/// Zeile „iPhone verbinden?“ (beginnt mit iphone::CARD_ID, die Knoepfe kommen darum ueber iphone::action)
pub const ASK_ID: &str = "notch:iphone:koppeln";
const ASK_FOR: Duration = Duration::from_secs(60);
/// angenommen: so lange darf das iPhone den Schluessel abholen
const FETCH_FOR: Duration = Duration::from_secs(20);
/// hoechstens so viele Fragen in diesem Zeitraum, egal von wem
const MAX_ASKS: usize = 10;
const WINDOW: Duration = Duration::from_secs(5 * 60);
/// so oft abgelehnt (in WINDOW): dieses Geraet fragt nicht mehr
const MAX_NO: usize = 2;

#[derive(Clone, Copy, PartialEq, Debug)]
enum State {
    Wait,
    Yes,
    No,
}

struct Ask {
    req: String,
    ip: IpAddr,
    state: State,
    at: Instant,
}

/// Offene Frage und was zuletzt war; ohne Uhr und Netz, damit es sich pruefen laesst
#[derive(Default)]
struct Desk {
    ask: Option<Ask>,
    asked: Vec<Instant>,
    denied: HashMap<IpAddr, Vec<Instant>>,
}

impl Desk {
    /// Neue Frage -> Nummer der Anfrage, oder der HTTP-Status der Absage
    fn open(&mut self, ip: IpAddr, now: Instant, req: String) -> Result<(), u16> {
        let fresh = |t: &Instant| now.duration_since(*t) < WINDOW;
        self.asked.retain(fresh);
        self.denied.retain(|_, v| {
            v.retain(fresh);
            !v.is_empty()
        });
        if self.ask.as_ref().is_some_and(|a| a.state == State::Wait && a.ip != ip && now.duration_since(a.at) < ASK_FOR) {
            return Err(409);
        }
        if self.asked.len() >= MAX_ASKS || self.denied.get(&ip).is_some_and(|v| v.len() >= MAX_NO) {
            return Err(429);
        }
        self.asked.push(now);
        self.ask = Some(Ask { req, ip, state: State::Wait, at: now });
        Ok(())
    }

    /// Klick am PC; `false` = es gab nichts mehr zu beantworten
    fn answer(&mut self, yes: bool, now: Instant) -> bool {
        let Some(a) = self.ask.as_mut().filter(|a| a.state == State::Wait && now.duration_since(a.at) < ASK_FOR) else { return false };
        a.state = if yes { State::Yes } else { State::No };
        a.at = now;
        if !yes {
            let ip = a.ip;
            self.denied.entry(ip).or_default().push(now);
        }
        true
    }

    /// Nachfrage des iPhones. Ja und Nein gibt es genau einmal, danach ist die Anfrage vergessen.
    fn poll(&mut self, req: &str, ip: IpAddr, now: Instant) -> State {
        let Some(a) = self.ask.as_ref().filter(|a| crate::iphone::same(&a.req, req) && a.ip == ip) else { return State::No };
        let limit = if a.state == State::Wait { ASK_FOR } else { FETCH_FOR };
        let s = if now.duration_since(a.at) < limit { a.state } else { State::No };
        if s != State::Wait {
            self.ask = None;
        }
        s
    }
}

static DESK: LazyLock<Mutex<Desk>> = LazyLock::new(Default::default);

// ---------- Wer darf fragen ----------

/// „Im WLAN sichtbar“ (Einstellungen › iPhone), an, solange es niemand ausschaltet
fn visible() -> bool {
    share::enabled() && crate::settings_value("/share/visible").and_then(|v| v.as_bool()).unwrap_or(true)
}

/// Lokales Netz: private Adresse oder dasselbe /24 wie der PC (manche Uni-Netze vergeben oeffentliche Adressen)
fn local(ip: IpAddr, pc: &str) -> bool {
    let IpAddr::V4(v) = ip else { return false };
    let near = pc.parse::<Ipv4Addr>().is_ok_and(|p| p.octets()[..3] == v.octets()[..3]);
    v.is_private() || v.is_link_local() || near || (v.is_loopback() && share::test_mode())
}

/// Die App ruft Adresse oder <PC>.local auf; eine Webseite mit umgebogenem Namen faellt hier durch
fn host_ok(host: &str) -> bool {
    let name = host.rsplit_once(':').map_or(host, |(h, _)| h);
    name.parse::<Ipv4Addr>().is_ok() || name.to_ascii_lowercase().ends_with(".local")
}

/// Oeffentliche Kennung dieses PCs: daran erkennt die App, welche sie schon hat
pub(crate) fn pc_id() -> String {
    let d = Sha256::digest(format!("notch-pc:{}", share::own_fp()).as_bytes());
    d[..8].iter().map(|b| format!("{b:02x}")).collect()
}

/// Name ohne unser „Notch · “ davor, das haben auf dem iPhone alle
fn short_name() -> String {
    let a = share::alias();
    a.strip_prefix("Notch · ").unwrap_or(&a).to_string()
}

fn four_digits() -> String {
    let n = u32::from_str_radix(&share::random_hex(4), 16).unwrap_or(0);
    format!("{:04}", n % 10_000)
}

/// Alles unter /pair/ (aus share.rs weitergereicht)
pub fn handle(app: &AppHandle, req: &mut Request, path: &str, q: &str, ip: IpAddr) -> Response<std::io::Cursor<Vec<u8>>> {
    let head = |n: &'static str| req.headers().iter().find(|h| h.field.equiv(n)).map(|h| h.value.as_str().to_string()).unwrap_or_default();
    if !visible() || !local(ip, &share::addr().0) || head("X-Notch").is_empty() || !host_ok(&head("Host")) {
        return plain(404, "nicht gefunden");
    }
    let now = Instant::now();
    match (req.method(), path) {
        (Method::Post, "/pair/frage") => {
            let (id, code) = (share::random_hex(16), four_digits());
            if let Err(c) = DESK.lock().unwrap().open(ip, now, id.clone()) {
                return plain(c, if c == 409 { "Der PC koppelt gerade ein anderes Gerät" } else { "Zu viele Anfragen, bitte ein paar Minuten warten" });
            }
            show(app, &url_decode(query(q, "geraet").unwrap_or("")), &code);
            json_resp(json!({ "anfrage": id, "code": code }))
        }
        (Method::Get, "/pair/stand") => {
            let state = DESK.lock().unwrap().poll(query(q, "anfrage").unwrap_or(""), ip, now);
            json_resp(match state {
                State::Wait => json!({ "stand": "warten" }),
                State::No => json!({ "stand": "nein" }),
                State::Yes => crate::iphone::link_info(app, is_laptop()),
            })
        }
        // in der App abgebrochen
        (Method::Post, "/pair/ende") => {
            let gone = {
                let mut d = DESK.lock().unwrap();
                let hit = d.ask.as_ref().is_some_and(|a| crate::iphone::same(&a.req, query(q, "anfrage").unwrap_or("")) && a.ip == ip);
                if hit {
                    d.ask = None;
                }
                hit
            };
            if gone {
                activities::remove(app, ASK_ID);
            }
            json_resp(json!({ "ok": true }))
        }
        _ => plain(404, "nicht gefunden"),
    }
}

fn show(app: &AppHandle, phone: &str, code: &str) {
    let name: String = phone.chars().filter(|c| !c.is_control()).take(24).collect();
    let name = if name.trim().is_empty() { "iPhone" } else { name.trim() };
    let mut a = share::act(ASK_ID, format!("{name} verbinden?"), format!("Code {code}"));
    a.actions = vec![share::btn("yes", "Verbinden", Some("check")), share::btn("no", "Ablehnen", Some("close"))];
    a.priority = 30;
    a.alert = true;
    a.ttl = Some(ASK_FOR.as_secs());
    // fragt dasselbe iPhone neu, muss die Kapsel die neuen Ziffern zeigen: alte Zeile erst weg
    activities::remove(app, ASK_ID);
    activities::upsert(app, a);
}

/// Klick auf Haken oder Kreuz (auch: Zeile weggeklickt = ablehnen)
pub fn answer(app: &AppHandle, yes: bool) {
    DESK.lock().unwrap().answer(yes, Instant::now());
    activities::remove(app, ASK_ID);
}

// ---------- Im WLAN melden ----------

const SERVICE: &str = "_notch._tcp";

/// Was ueber den PC bekannt gegeben wird; aendert sich etwas davon, wird neu gemeldet
#[derive(Clone, PartialEq, Debug)]
struct Sign {
    id: String,
    name: String,
    kind: &'static str,
    ip: String,
    port: u16,
}

impl Sign {
    /// Felder fuer Bonjour. Die Adresse steht dabei, dann muss die App den Dienst nicht erst aufloesen.
    fn fields(&self) -> [(&'static str, String); 6] {
        let host = share::computer_name().filter(|n| n.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')).unwrap_or_default();
        [("id", self.id.clone()), ("n", self.name.clone()), ("art", self.kind.into()), ("ip", self.ip.clone()), ("p", self.port.to_string()), ("h", host)]
    }
    /// Name des Dienstes: nur ASCII, der richtige Name steht in den Feldern
    fn instance(&self) -> String {
        format!("Notch-{}", self.id)
    }
}

#[cfg(windows)]
fn is_laptop() -> bool {
    use windows::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};
    let mut s = SYSTEM_POWER_STATUS::default();
    // 128 = kein Akku, 255 = unbekannt
    unsafe { GetSystemPowerStatus(&mut s) }.is_ok() && s.BatteryFlag & 128 == 0
}

#[cfg(not(windows))]
fn is_laptop() -> bool {
    std::process::Command::new("pmset").args(["-g", "batt"]).output().is_ok_and(|o| String::from_utf8_lossy(&o.stdout).contains("InternalBattery"))
}

/// Windows meldet selbst (Dnscache), es braucht keinen eigenen Dienst und keine weitere Firewall-Freigabe
#[cfg(windows)]
mod beacon {
    use super::{Sign, SERVICE};
    use std::ffi::c_void;
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::Foundation::DNS_REQUEST_PENDING;
    use windows::Win32::NetworkManagement::Dns::{
        DnsServiceConstructInstance, DnsServiceDeRegister, DnsServiceFreeInstance, DnsServiceRegister, DNS_QUERY_REQUEST_VERSION1, DNS_SERVICE_INSTANCE,
        DNS_SERVICE_REGISTER_REQUEST,
    };

    /// shortcut: die Beschreibung bleibt nach dem Abmelden im Speicher (Windows liest sie noch eine Weile), ~300 Byte je
    /// Wechsel von Name oder Adresse; freigeben, falls das je haeufig vorkommt
    pub struct Beacon(*mut DNS_SERVICE_INSTANCE);

    unsafe extern "system" fn done(status: u32, _: *const c_void, inst: *const DNS_SERVICE_INSTANCE) {
        if status != 0 {
            eprintln!("[notch] Bonjour: {status}");
        }
        if !inst.is_null() {
            unsafe { DnsServiceFreeInstance(inst) };
        }
    }

    fn request(inst: *mut DNS_SERVICE_INSTANCE) -> DNS_SERVICE_REGISTER_REQUEST {
        DNS_SERVICE_REGISTER_REQUEST { Version: DNS_QUERY_REQUEST_VERSION1.0, pServiceInstance: inst, pRegisterCompletionCallback: Some(done), ..Default::default() }
    }

    pub fn start(s: &Sign) -> Option<Beacon> {
        let host = HSTRING::from(format!("{}.local", crate::share::computer_name()?));
        let name = HSTRING::from(format!("{}.{SERVICE}.local", s.instance()));
        let fields = s.fields().map(|(k, v)| (HSTRING::from(k), HSTRING::from(v)));
        let keys = fields.each_ref().map(|f| PCWSTR(f.0.as_ptr()));
        let values = fields.each_ref().map(|f| PCWSTR(f.1.as_ptr()));
        unsafe {
            let inst = DnsServiceConstructInstance(&name, &host, None, None, s.port, 0, 0, keys.len() as u32, keys.as_ptr(), values.as_ptr());
            if inst.is_null() {
                return None;
            }
            (DnsServiceRegister(&request(inst), None) == DNS_REQUEST_PENDING as u32).then_some(Beacon(inst))
        }
    }

    impl Drop for Beacon {
        fn drop(&mut self) {
            unsafe { DnsServiceDeRegister(&request(self.0), None) };
        }
    }
}

/// Mac: `dns-sd` gehoert zum System. Die Huelle beendet es, sobald die Notch die Leitung schliesst oder selbst endet.
#[cfg(not(windows))]
mod beacon {
    use super::{Sign, SERVICE};
    use std::process::{Child, Command, Stdio};

    pub struct Beacon(Child);

    pub fn start(s: &Sign) -> Option<Beacon> {
        Command::new("/bin/sh")
            .args(["-c", "dns-sd \"$@\" & p=$!; cat >/dev/null; kill $p", "notch", "-R", &s.instance(), SERVICE, "local", &s.port.to_string()])
            .args(s.fields().map(|(k, v)| format!("{k}={v}")))
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .ok()
            .map(Beacon)
    }

    impl Drop for Beacon {
        fn drop(&mut self) {
            drop(self.0.stdin.take());
            let _ = self.0.wait();
        }
    }
}

/// An- und abmelden folgt den Einstellungen, der Adresse und dem Namen
pub fn spawn() {
    std::thread::spawn(|| {
        let kind = if is_laptop() { "laptop" } else { "pc" };
        let mut now: Option<(Sign, beacon::Beacon)> = None;
        loop {
            let (ip, port, running) = share::addr();
            let want = (visible() && running && !ip.is_empty() && !share::test_mode()).then(|| Sign { id: pc_id(), name: short_name(), kind, ip, port });
            if now.as_ref().map(|n| &n.0) != want.as_ref() {
                drop(now.take()); // erst ab-, dann neu anmelden
                now = want.and_then(|s| beacon::start(&s).map(|b| (s, b)));
            }
            std::thread::sleep(Duration::from_secs(3));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: IpAddr = IpAddr::V4(Ipv4Addr::new(192, 168, 2, 20));
    const B: IpAddr = IpAddr::V4(Ipv4Addr::new(192, 168, 2, 21));

    fn ask(d: &mut Desk, ip: IpAddr, t: Instant, id: &str) -> Result<(), u16> {
        d.open(ip, t, id.into())
    }

    #[test]
    fn annehmen_gibt_den_schluessel_genau_einmal() {
        let (mut d, t) = (Desk::default(), Instant::now());
        ask(&mut d, A, t, "x").unwrap();
        assert_eq!(d.poll("x", A, t), State::Wait);
        assert!(d.answer(true, t));
        // falsche Nummer oder fremde Adresse bekommt nichts und verbraucht nichts
        assert_eq!(d.poll("y", A, t), State::No);
        assert_eq!(d.poll("x", B, t), State::No);
        assert_eq!(d.poll("x", A, t), State::Yes);
        assert_eq!(d.poll("x", A, t), State::No);
    }

    #[test]
    fn ohne_klick_nichts() {
        let (mut d, t) = (Desk::default(), Instant::now());
        ask(&mut d, A, t, "x").unwrap();
        assert_eq!(d.poll("x", A, t + ASK_FOR), State::No);
        // ein spaeter Klick zaehlt nicht mehr
        ask(&mut d, A, t, "z").unwrap();
        assert!(!d.answer(true, t + ASK_FOR));
        // angenommen, aber nie abgeholt: verfaellt
        ask(&mut d, A, t, "w").unwrap();
        assert!(d.answer(true, t));
        assert_eq!(d.poll("w", A, t + FETCH_FOR), State::No);
    }

    #[test]
    fn eine_frage_zur_zeit_und_nicht_endlos() {
        let (mut d, t) = (Desk::default(), Instant::now());
        ask(&mut d, A, t, "a").unwrap();
        assert_eq!(ask(&mut d, B, t, "b"), Err(409));
        // wer wartet, darf neu fragen; die alte Nummer gilt dann nicht mehr
        ask(&mut d, A, t, "a2").unwrap();
        assert_eq!(d.poll("a", A, t), State::No);
        // zweimal abgelehnt: dieses Geraet ist still, ein anderes nicht
        d.answer(false, t);
        ask(&mut d, A, t, "a3").unwrap();
        d.answer(false, t);
        assert_eq!(ask(&mut d, A, t, "a4"), Err(429));
        ask(&mut d, B, t, "b").unwrap();
        // und insgesamt ist auch irgendwann Schluss
        let ok = (0..20).filter(|i| ask(&mut d, B, t, &i.to_string()).is_ok()).count();
        assert_eq!(ok, MAX_ASKS - 4);
        assert!(ask(&mut d, A, t + WINDOW, "neu").is_ok());
    }

    #[test]
    fn nur_aus_dem_eigenen_netz() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        assert!(local(ip("192.168.2.20"), "192.168.2.5") && local(ip("10.3.4.5"), "") && local(ip("128.176.9.20"), "128.176.9.5"));
        assert!(!local(ip("8.8.8.8"), "192.168.2.5") && !local(ip("128.176.8.20"), "128.176.9.5") && !local(ip("::1"), ""));
        assert!(host_ok("192.168.2.5:53317") && host_ok("DESKTOP-1.local:53317") && host_ok("mein-mac.local"));
        assert!(!host_ok("evil.example:53317") && !host_ok("") && !host_ok("192.168.2.5.evil.com"));
    }

    #[test]
    fn vier_ziffern() {
        for _ in 0..200 {
            let c = four_digits();
            assert!(c.len() == 4 && c.bytes().all(|b| b.is_ascii_digit()));
        }
    }

    /// meldet sich 25 s im echten WLAN; von aussen pruefen (mDNS-Anfrage nach _notch._tcp.local)
    #[test]
    #[ignore]
    fn bonjour_probe() {
        let s = Sign { id: "0011223344556677".into(), name: "Prüfstand ä".into(), kind: if is_laptop() { "laptop" } else { "pc" }, ip: share::lan_ip(), port: 53399 };
        println!("{s:?}");
        let b = beacon::start(&s).expect("nicht angemeldet");
        std::thread::sleep(Duration::from_secs(15));
        drop(b);
        println!("abgemeldet");
        std::thread::sleep(Duration::from_secs(10));
    }
}
