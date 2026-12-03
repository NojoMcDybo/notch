//! iPhone am Kabel: Leitung zur Notch-App ueber Apples USB-Dienst (usbmuxd; unter Windows der „Apple Mobile
//! Device Service“ auf 127.0.0.1:27015, am Mac /var/run/usbmuxd). Kein eigener Treiber noetig.
//!
//! Die App lauscht auf dem iPhone an Port 53318 (ios/Notch/UsbLink.swift). Die Notch haelt je angestecktem iPhone
//! vier offene Leitungen dorthin bereit (URLSession oeffnet mehrere gleichzeitig) und schickt auf jeder zuerst eine Zeile „NOTCH <UDID>\n“ (daran erkennt die
//! App ihr Kabel). Benutzt die App eine Leitung fuer eine HTTP-Anfrage, verbindet die Notch sie mit ihrem eigenen
//! Server (127.0.0.1:<Port aus share.rs>) und reicht die Bytes in beide Richtungen durch. Faellt das Kabel weg,
//! nimmt die App wieder das WLAN.

use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::net::{Shutdown, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

/// Port der App auf dem iPhone
pub const APP_PORT: u16 = 53318;
/// so viele unbenutzte Leitungen je iPhone liegen bereit
const IDLE: usize = 4;
/// App nicht offen: so lange bis zum naechsten Versuch
const RETRY: Duration = Duration::from_secs(3);

struct Dev {
    udid: String,
    idle: Arc<AtomicUsize>,
    busy: Arc<AtomicUsize>,
    retry_at: Option<Instant>,
}

static DEVS: LazyLock<Mutex<HashMap<u32, Dev>>> = LazyLock::new(Default::default);

/// Verbindung zu usbmuxd (TCP unter Windows, Unix-Socket am Mac)
enum Conn {
    Tcp(TcpStream),
    #[cfg(unix)]
    Unix(std::os::unix::net::UnixStream),
}

impl Conn {
    fn try_clone(&self) -> io::Result<Conn> {
        match self {
            Conn::Tcp(s) => s.try_clone().map(Conn::Tcp),
            #[cfg(unix)]
            Conn::Unix(s) => s.try_clone().map(Conn::Unix),
        }
    }

    fn shutdown(&self) {
        let _ = match self {
            Conn::Tcp(s) => s.shutdown(Shutdown::Both),
            #[cfg(unix)]
            Conn::Unix(s) => s.shutdown(Shutdown::Both),
        };
    }
}

impl Read for Conn {
    fn read(&mut self, b: &mut [u8]) -> io::Result<usize> {
        match self {
            Conn::Tcp(s) => s.read(b),
            #[cfg(unix)]
            Conn::Unix(s) => s.read(b),
        }
    }
}

impl Write for Conn {
    fn write(&mut self, b: &[u8]) -> io::Result<usize> {
        match self {
            Conn::Tcp(s) => s.write(b),
            #[cfg(unix)]
            Conn::Unix(s) => s.write(b),
        }
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn mux() -> io::Result<Conn> {
    #[cfg(unix)]
    return std::os::unix::net::UnixStream::connect("/var/run/usbmuxd").map(Conn::Unix);
    #[cfg(not(unix))]
    TcpStream::connect_timeout(&([127, 0, 0, 1], 27015).into(), Duration::from_secs(2)).map(Conn::Tcp)
}

/// Eine Anfrage im Plist-Format (Kopf: Laenge, Version 1, Art 8 = Plist, Kennung; alles little-endian)
fn request(c: &mut Conn, fields: &str, tag: u32) -> io::Result<String> {
    let body = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\"><dict>{fields}<key>ClientVersionString</key><string>notch</string><key>ProgName</key><string>notch</string></dict></plist>\n"
    );
    let mut msg = Vec::with_capacity(16 + body.len());
    for v in [16 + body.len() as u32, 1, 8, tag] {
        msg.extend_from_slice(&v.to_le_bytes());
    }
    msg.extend_from_slice(body.as_bytes());
    c.write_all(&msg)?;
    let mut head = [0u8; 16];
    c.read_exact(&mut head)?;
    let n = u32::from_le_bytes([head[0], head[1], head[2], head[3]]) as usize;
    if !(16..=1 << 20).contains(&n) {
        return Err(io::Error::other("usbmuxd: ungueltige Antwort"));
    }
    let mut buf = vec![0; n - 16];
    c.read_exact(&mut buf)?;
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

/// Text des Elements nach `<key>name</key>` (z. B. `<integer>3</integer>` -> "3")
fn value_after<'a>(xml: &'a str, key: &str) -> Option<&'a str> {
    let at = xml.find(&format!("<key>{key}</key>"))? + key.len() + 11;
    let rest = &xml[at..];
    let start = rest.find('>')? + 1;
    let end = rest[start..].find('<')? + start;
    Some(rest[start..end].trim())
}

/// Antwort auf ListDevices -> (DeviceID, UDID) der per USB angesteckten Geraete (WLAN-Geraete nicht)
fn parse_devices(xml: &str) -> Vec<(u32, String)> {
    xml.split("<key>Properties</key>")
        .skip(1)
        .filter_map(|seg| {
            let seg = &seg[..seg.find("</dict>").unwrap_or(seg.len())];
            if value_after(seg, "ConnectionType")? != "USB" {
                return None;
            }
            Some((value_after(seg, "DeviceID")?.parse().ok()?, value_after(seg, "SerialNumber")?.to_string()))
        })
        .collect()
}

fn list() -> io::Result<Vec<(u32, String)>> {
    let mut c = mux()?;
    let r = request(&mut c, "<key>MessageType</key><string>ListDevices</string>", 1)?;
    Ok(parse_devices(&r))
}

/// Leitung zum Port der App; Fehler, wenn die App nicht offen ist
fn connect(id: u32) -> io::Result<Conn> {
    let mut c = mux()?;
    // usbmuxd erwartet die Portnummer in Netzwerk-Byte-Reihenfolge
    let port = APP_PORT.to_be();
    let r = request(
        &mut c,
        &format!("<key>MessageType</key><string>Connect</string><key>DeviceID</key><integer>{id}</integer><key>PortNumber</key><integer>{port}</integer>"),
        2,
    )?;
    match value_after(&r, "Number") {
        Some("0") => Ok(c),
        n => Err(io::Error::other(format!("usbmuxd Connect: {}", n.unwrap_or("?")))),
    }
}

/// Bytes in beide Richtungen, bis eine Seite schliesst
fn splice(a: Conn, b: TcpStream) {
    let (Ok(mut a2), Ok(mut b2)) = (a.try_clone(), b.try_clone()) else { return };
    let t = std::thread::spawn(move || {
        let (mut a, mut b) = (a, b);
        let _ = io::copy(&mut a, &mut b);
        let _ = b.shutdown(Shutdown::Write);
    });
    let _ = io::copy(&mut b2, &mut a2);
    a2.shutdown();
    let _ = t.join();
}

/// Eine bereitliegende Leitung: wartet, bis die App sie benutzt, dann zum eigenen Server durchreichen
fn pipe(mut c: Conn, udid: String, idle: Arc<AtomicUsize>, busy: Arc<AtomicUsize>) {
    let first = c.write_all(format!("NOTCH {udid}\n").as_bytes()).and_then(|_| {
        let mut buf = vec![0u8; 16 * 1024];
        let n = c.read(&mut buf)?;
        buf.truncate(n);
        Ok(buf)
    });
    idle.fetch_sub(1, Ordering::SeqCst);
    let Ok(first) = first.map_err(|e| eprintln!("[notch] usb: {e}")) else { return };
    if first.is_empty() {
        return;
    }
    busy.fetch_add(1, Ordering::SeqCst);
    let port = crate::share::addr().1;
    match TcpStream::connect(("127.0.0.1", port)) {
        Ok(mut s) => {
            if s.write_all(&first).is_ok() {
                splice(c, s);
            }
        }
        Err(e) => {
            eprintln!("[notch] usb: eigener Server {port}: {e}");
            c.shutdown();
        }
    }
    busy.fetch_sub(1, Ordering::SeqCst);
}

/// Per USB angesteckte iPhones (UDIDs), egal ob die App offen ist
pub fn attached() -> Vec<String> {
    DEVS.lock().unwrap().values().map(|d| d.udid.clone()).collect()
}

/// iPhones, deren App gerade ueber das Kabel erreichbar ist
pub fn linked() -> Vec<String> {
    DEVS.lock()
        .unwrap()
        .values()
        .filter(|d| d.idle.load(Ordering::SeqCst) + d.busy.load(Ordering::SeqCst) > 0)
        .map(|d| d.udid.clone())
        .collect()
}

/// Alle 2 s: angesteckte iPhones lesen und je iPhone vier Leitungen bereithalten (nur bei eingeschaltetem Austausch)
pub fn spawn() {
    std::thread::spawn(|| loop {
        std::thread::sleep(Duration::from_secs(2));
        if !crate::share::enabled() {
            DEVS.lock().unwrap().clear();
            continue;
        }
        let Ok(now) = list() else {
            // Apple-Dienst fehlt (kein iTunes/Apple Devices installiert) oder laeuft nicht
            DEVS.lock().unwrap().clear();
            continue;
        };
        let mut devs = DEVS.lock().unwrap();
        devs.retain(|id, _| now.iter().any(|(i, _)| i == id));
        for (id, udid) in now {
            let d = devs.entry(id).or_insert_with(|| Dev {
                udid,
                idle: Default::default(),
                busy: Default::default(),
                retry_at: None,
            });
            if d.retry_at.is_some_and(|t| t > Instant::now()) {
                continue;
            }
            while d.idle.load(Ordering::SeqCst) < IDLE {
                match connect(id) {
                    Ok(c) => {
                        d.idle.fetch_add(1, Ordering::SeqCst);
                        let (u, i, b) = (d.udid.clone(), d.idle.clone(), d.busy.clone());
                        std::thread::spawn(move || pipe(c, u, i, b));
                    }
                    Err(_) => {
                        d.retry_at = Some(Instant::now() + RETRY);
                        break;
                    }
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIST: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>DeviceList</key>
	<array>
		<dict>
			<key>DeviceID</key>
			<integer>3</integer>
			<key>MessageType</key>
			<string>Attached</string>
			<key>Properties</key>
			<dict>
				<key>ConnectionSpeed</key>
				<integer>480000000</integer>
				<key>ConnectionType</key>
				<string>USB</string>
				<key>DeviceID</key>
				<integer>3</integer>
				<key>LocationID</key>
				<integer>0</integer>
				<key>ProductID</key>
				<integer>4776</integer>
				<key>SerialNumber</key>
				<string>00008110-001105C63C0BA01E</string>
			</dict>
		</dict>
		<dict>
			<key>DeviceID</key>
			<integer>7</integer>
			<key>MessageType</key>
			<string>Attached</string>
			<key>Properties</key>
			<dict>
				<key>ConnectionType</key>
				<string>Network</string>
				<key>DeviceID</key>
				<integer>7</integer>
				<key>SerialNumber</key>
				<string>00008030-AAAA</string>
			</dict>
		</dict>
	</array>
</dict>
</plist>"#;

    #[test]
    fn geraeteliste() {
        assert_eq!(parse_devices(LIST), vec![(3, "00008110-001105C63C0BA01E".to_string())]);
        assert!(parse_devices("<plist><dict><key>DeviceList</key><array/></dict></plist>").is_empty());
    }

    #[test]
    fn werte() {
        let r = "<dict><key>MessageType</key>\n\t<string>Result</string><key>Number</key>\n\t<integer>0</integer></dict>";
        assert_eq!(value_after(r, "Number"), Some("0"));
        assert_eq!(value_after(r, "MessageType"), Some("Result"));
        assert_eq!(value_after(r, "Fehlt"), None);
    }

    /// echtes iPhone am Kabel: `cargo test usb_echt -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn usb_echt() {
        let mut c = mux().expect("Apple-Dienst");
        println!("{}", request(&mut c, "<key>MessageType</key><string>ListDevices</string>", 1).unwrap());
        let l = list().expect("Apple-Dienst");
        println!("{l:?}");
        for (id, _) in l {
            println!("{id}: App-Port {}", connect(id).is_ok());
        }
    }
}
