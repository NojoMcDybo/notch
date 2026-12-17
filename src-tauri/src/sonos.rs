//! Sonos-Boxen im eigenen WLAN: finden und Lautstaerke lesen/setzen (UPnP, lokal, ohne Konto, ohne Cloud).
//!
//! Warum: Windows sieht eine Sonos-Box nur als Wiedergabegeraet; dessen Lautstaerke ist ein digitaler Regler am PC,
//! nicht die Lautstaerke der Box. Die richtige Lautstaerke steht in der Box selbst (Dienst RenderingControl).
//! Gefunden wird per SSDP (Multicast 239.255.255.250:1900); gesprochen wird nur mit Adressen aus dem privaten
//! Heimnetz, die die Boxen selbst gemeldet haben. Am 17.12.2026 am eigenen Netz geprueft (zwei Era 100).

use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4, UdpSocket};
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[derive(Clone, Debug, PartialEq)]
pub struct Speaker {
    pub ip: Ipv4Addr,
    pub room: String,
}

static CACHE: Mutex<Option<(Instant, Vec<Speaker>)>> = Mutex::new(None);

fn private(ip: Ipv4Addr) -> bool {
    ip.is_private() || ip.is_link_local()
}

fn tag(xml: &str, name: &str) -> Option<String> {
    let open = format!("<{name}>");
    let i = xml.find(&open)? + open.len();
    let j = xml[i..].find(&format!("</{name}>"))? + i;
    Some(xml[i..j].to_string())
}

fn http() -> ureq::Agent {
    ureq::Agent::config_builder().timeout_global(Some(Duration::from_secs(3))).build().into()
}

/// Boxen per SSDP suchen (2,5 s)
fn search() -> Vec<Speaker> {
    use socket2::{Domain, Protocol, Socket, Type};
    let Some(me) = std::net::UdpSocket::bind("0.0.0.0:0").ok().and_then(|s| {
        s.connect("8.8.8.8:80").ok()?;
        match s.local_addr().ok()?.ip() {
            std::net::IpAddr::V4(v) if private(v) => Some(v),
            _ => None,
        }
    }) else {
        return vec![];
    };
    let Ok(sock) = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP)) else { return vec![] };
    if sock.bind(&SocketAddr::V4(SocketAddrV4::new(me, 0)).into()).is_err() || sock.set_multicast_if_v4(&me).is_err() {
        return vec![];
    }
    let _ = sock.set_multicast_ttl_v4(2);
    let sock: UdpSocket = sock.into();
    let _ = sock.set_read_timeout(Some(Duration::from_millis(400)));
    let msg = "M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: \"ssdp:discover\"\r\nMX: 2\r\nST: urn:schemas-upnp-org:device:ZonePlayer:1\r\n\r\n";
    if sock.send_to(msg.as_bytes(), (Ipv4Addr::new(239, 255, 255, 250), 1900)).is_err() {
        return vec![];
    }
    let mut ips: Vec<Ipv4Addr> = vec![];
    let t = Instant::now();
    let mut buf = [0u8; 2048];
    while t.elapsed() < Duration::from_millis(2500) {
        if let Ok((_, SocketAddr::V4(a))) = sock.recv_from(&mut buf) {
            if private(*a.ip()) && !ips.contains(a.ip()) {
                ips.push(*a.ip());
            }
        }
    }
    let agent = http();
    ips.into_iter()
        .filter_map(|ip| {
            let mut r = agent.get(&format!("http://{ip}:1400/xml/device_description.xml")).call().ok()?;
            let xml = r.body_mut().read_to_string().ok()?;
            Some(Speaker { ip, room: tag(&xml, "roomName")? })
        })
        .collect()
}

/// Gefundene Boxen, 60 s gemerkt (leere Suche nur 10 s, damit eine spaet startende Box bald auftaucht)
pub fn speakers() -> Vec<Speaker> {
    {
        let c = CACHE.lock().unwrap();
        if let Some((t, v)) = c.as_ref() {
            if t.elapsed() < Duration::from_secs(if v.is_empty() { 10 } else { 60 }) {
                return v.clone();
            }
        }
    }
    let v = search();
    *CACHE.lock().unwrap() = Some((Instant::now(), v.clone()));
    v
}

/// "Bedroom (SONOS 9EF2)" -> "Bedroom"
pub fn room_of(device: &str) -> Option<String> {
    let l = device.to_lowercase();
    let i = l.find("(sonos")?;
    let r = device[..i].trim();
    (!r.is_empty()).then(|| r.to_string())
}

pub fn find(room: &str) -> Option<Speaker> {
    speakers().into_iter().find(|s| s.room.eq_ignore_ascii_case(room))
}

/// SOAP-Aufruf an eine Box: `svc` = RenderingControl, AVTransport oder ZoneGroupTopology
fn call(ip: Ipv4Addr, svc: &str, action: &str, body: &str) -> Result<String, String> {
    let path = match svc {
        "RenderingControl" => "/MediaRenderer/RenderingControl/Control",
        "AVTransport" => "/MediaRenderer/AVTransport/Control",
        _ => "/ZoneGroupTopology/Control",
    };
    let env = format!(
        "<?xml version=\"1.0\"?><s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\" s:encodingStyle=\"http://schemas.xmlsoap.org/soap/encoding/\"><s:Body><u:{action} xmlns:u=\"urn:schemas-upnp-org:service:{svc}:1\">{body}</u:{action}></s:Body></s:Envelope>"
    );
    let mut r = http()
        .post(&format!("http://{ip}:1400{path}"))
        .header("Content-Type", "text/xml; charset=\"utf-8\"")
        .header("SOAPACTION", &format!("\"urn:schemas-upnp-org:service:{svc}:1#{action}\""))
        .send(env)
        .map_err(|e| e.to_string())?;
    r.body_mut().read_to_string().map_err(|e| e.to_string())
}

fn soap(ip: Ipv4Addr, action: &str, body: &str) -> Result<String, String> {
    call(ip, "RenderingControl", action, &format!("<InstanceID>0</InstanceID>{body}"))
}

fn unescape(s: &str) -> String {
    s.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&apos;", "'").replace("&amp;", "&")
}

/// (Kennung, Raum, Kennung der Gruppenleitung) aller Boxen, aus der Zonenliste einer Box
pub fn zones(ip: Ipv4Addr) -> Result<Vec<(String, String, String)>, String> {
    let x = call(ip, "ZoneGroupTopology", "GetZoneGroupState", "")?;
    Ok(parse_zones(&unescape(&tag(&x, "ZoneGroupState").ok_or("Zonenliste unlesbar")?)))
}

fn attr(s: &str, name: &str) -> Option<String> {
    let k = format!("{name}=\"");
    let i = s.find(&k)? + k.len();
    Some(s[i..i + s[i..].find('"')?].to_string())
}

fn parse_zones(xml: &str) -> Vec<(String, String, String)> {
    let mut out = vec![];
    for g in xml.split("<ZoneGroup ").skip(1) {
        let Some(head) = g.split('>').next() else { continue };
        let Some(lead) = attr(head, "Coordinator") else { continue };
        let end = g.find("</ZoneGroup>").unwrap_or(g.len());
        for m in g[..end].split("<ZoneGroupMember ").skip(1) {
            let m = m.split('>').next().unwrap_or("");
            if let (Some(id), Some(room)) = (attr(m, "UUID"), attr(m, "ZoneName")) {
                // Unsichtbare Zusatzboxen (Surround, Sub) gehoeren zu ihrer Zone und tauchen hier mit auf; harmlos
                out.push((id, room, lead.clone()));
            }
        }
    }
    out
}

/// Box `ip` spielt mit der Gruppe der Leitung `lead` (Kennung RINCON_…): WLAN-Gruppe
pub fn join(ip: Ipv4Addr, lead: &str) -> Result<(), String> {
    call(ip, "AVTransport", "SetAVTransportURI", &format!("<InstanceID>0</InstanceID><CurrentURI>x-rincon:{lead}</CurrentURI><CurrentURIMetaData></CurrentURIMetaData>")).map(|_| ())
}

/// Box `ip` verlaesst ihre Gruppe und spielt allein
pub fn leave(ip: Ipv4Addr) -> Result<(), String> {
    call(ip, "AVTransport", "BecomeCoordinatorOfStandaloneGroup", "<InstanceID>0</InstanceID>").map(|_| ())
}

/// 0.0 … 1.0
pub fn volume(ip: Ipv4Addr) -> Result<f32, String> {
    let x = soap(ip, "GetVolume", "<Channel>Master</Channel>")?;
    tag(&x, "CurrentVolume").and_then(|v| v.trim().parse::<f32>().ok()).map(|v| (v / 100.0).clamp(0.0, 1.0)).ok_or_else(|| "Lautstärke unlesbar".into())
}

pub fn set_volume(ip: Ipv4Addr, level: f32) -> Result<(), String> {
    let v = (level.clamp(0.0, 1.0) * 100.0).round() as u32;
    soap(ip, "SetVolume", &format!("<Channel>Master</Channel><DesiredVolume>{v}</DesiredVolume>")).map(|_| ())
}

pub fn muted(ip: Ipv4Addr) -> bool {
    soap(ip, "GetMute", "<Channel>Master</Channel>").ok().and_then(|x| tag(&x, "CurrentMute")).is_some_and(|m| m.trim() == "1")
}

pub fn set_muted(ip: Ipv4Addr, on: bool) -> Result<(), String> {
    soap(ip, "SetMute", &format!("<Channel>Master</Channel><DesiredMute>{}</DesiredMute>", u8::from(on))).map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn raum_aus_geraetenamen() {
        assert_eq!(room_of("Bedroom (SONOS 9EF2)").as_deref(), Some("Bedroom"));
        assert_eq!(room_of("Wohnzimmer (Sonos 1234)").as_deref(), Some("Wohnzimmer"));
        assert_eq!(room_of("Arctis Nova Pro Wireless"), None);
        assert_eq!(room_of("(SONOS 1)"), None);
    }

    #[test]
    fn xml_feld() {
        assert_eq!(tag("<a><CurrentVolume>51</CurrentVolume></a>", "CurrentVolume").as_deref(), Some("51"));
        assert_eq!(tag("<a></a>", "x"), None);
    }

    #[test]
    fn zonenliste() {
        let x = r#"<ZoneGroups><ZoneGroup Coordinator="RINCON_A" ID="RINCON_A:1"><ZoneGroupMember UUID="RINCON_A" Location="x" ZoneName="Bedroom" Icon="x"/><ZoneGroupMember UUID="RINCON_B" ZoneName="Kitchen"/></ZoneGroup><ZoneGroup Coordinator="RINCON_C" ID="c"><ZoneGroupMember UUID="RINCON_C" ZoneName="Büro"/></ZoneGroup></ZoneGroups>"#;
        let z = parse_zones(x);
        assert_eq!(z.len(), 3);
        assert_eq!(z[1], ("RINCON_B".into(), "Kitchen".into(), "RINCON_A".into()));
        assert_eq!(z[2].2, "RINCON_C");
        assert_eq!(unescape("&lt;a b=&quot;1&quot;&gt;"), "<a b=\"1\">");
    }

    #[test]
    fn nur_heimnetz() {
        assert!(private(Ipv4Addr::new(192, 168, 2, 194)));
        assert!(private(Ipv4Addr::new(10, 0, 0, 5)));
        assert!(!private(Ipv4Addr::new(8, 8, 8, 8)));
    }

    /// Echtes Netz: Kitchen kurz in die Gruppe von Bedroom holen und wieder loesen (hoerbar!)
    #[test]
    #[ignore]
    fn echt_gruppe() {
        let a = find("Bedroom").unwrap();
        let b = find("Kitchen").unwrap();
        let lead = zones(a.ip).unwrap().into_iter().find(|z| z.1 == "Bedroom").unwrap().0;
        let r = join(b.ip, &lead);
        std::thread::sleep(Duration::from_millis(1200));
        let z = zones(a.ip).unwrap();
        let grouped = z.iter().all(|x| x.2 == lead);
        let _ = leave(b.ip);
        std::thread::sleep(Duration::from_millis(800));
        let z2 = zones(a.ip).unwrap();
        println!("join={r:?} gruppiert={grouped} danach={z2:?}");
        assert!(r.is_ok() && grouped);
        assert!(z2.iter().any(|x| x.1 == "Kitchen" && x.2 != lead));
    }

    /// Echtes Netz mit Sonos-Boxen: nur lesen
    #[test]
    #[ignore]
    fn echt_finden_und_lesen() {
        let s = speakers();
        println!("{s:?}");
        assert!(!s.is_empty());
        for b in &s {
            println!("{} {:?}", b.room, volume(b.ip));
        }
    }
}
