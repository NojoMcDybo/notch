import Foundation
import Network

/// Kabel zum PC, Gegenstueck zu src-tauri/src/usb.rs.
///
/// Die Notch oeffnet ueber Apples USB-Dienst Leitungen zu Port 53318 dieses iPhones und schickt auf jeder zuerst
/// „NOTCH <UDID>\n“. Die App sammelt diese Leitungen und bietet auf 127.0.0.1:53319 einen Proxy an: jede
/// Verbindung dorthin (die normalen URLSession-Anfragen) wird mit einer gesammelten Leitung verbunden, die Notch
/// reicht sie an ihren Server weiter. Beide Ports lauschen nur auf 127.0.0.1 (usbmuxd verbindet auf dem iPhone
/// lokal), im WLAN sind sie nicht erreichbar.
final class UsbLink: ObservableObject {
    static let shared = UsbLink()
    static let base = "http://127.0.0.1:53319"
    private static let cablePort: UInt16 = 53318
    private static let proxyPort: UInt16 = 53319

    /// mindestens eine Leitung zum PC liegt bereit
    @Published private(set) var linked = false

    private let queue = DispatchQueue(label: "de.nojo.notch.usb")
    private var cable: NWListener?
    private var proxy: NWListener?
    /// bereitliegende Leitungen, die neueste zuletzt (nur auf `queue` anfassen)
    private var pipes: [NWConnection] = []

    /// Beim Oeffnen der App; iOS haelt Lauscher im Hintergrund an, darum bei jedem Oeffnen neu
    func start() {
        queue.async { [self] in
            guard cable == nil else { return }
            cable = listen(Self.cablePort) { [weak self] c in self?.acceptPipe(c) }
            proxy = listen(Self.proxyPort) { [weak self] c in self?.acceptLocal(c) }
        }
    }

    func stop() {
        queue.async { [self] in
            cable?.cancel()
            proxy?.cancel()
            cable = nil
            proxy = nil
            pipes.forEach { $0.cancel() }
            pipes = []
            publish()
        }
    }

    private func listen(_ port: UInt16, _ onNew: @escaping (NWConnection) -> Void) -> NWListener? {
        let p = NWParameters.tcp
        p.allowLocalEndpointReuse = true
        p.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: NWEndpoint.Port(rawValue: port)!)
        guard let l = try? NWListener(using: p) else { return nil }
        l.newConnectionHandler = onNew
        l.stateUpdateHandler = { [weak self] st in
            if case .failed = st { self?.queue.async { self?.restart() } }
        }
        l.start(queue: queue)
        return l
    }

    private func restart() {
        cable?.cancel()
        proxy?.cancel()
        cable = nil
        proxy = nil
        queue.asyncAfter(deadline: .now() + 2) { [weak self] in self?.start() }
    }

    private func publish() {
        let on = !pipes.isEmpty
        DispatchQueue.main.async { if self.linked != on { self.linked = on } }
    }

    // MARK: Leitungen vom PC

    private func acceptPipe(_ c: NWConnection) {
        c.stateUpdateHandler = { [weak self] st in
            switch st {
            case .failed, .cancelled: self?.drop(c)
            default: break
            }
        }
        c.start(queue: queue)
        readGreeting(c, Data())
    }

    /// Erste Zeile „NOTCH <UDID>“; alles andere ist nicht die Notch
    private func readGreeting(_ c: NWConnection, _ got: Data) {
        c.receive(minimumIncompleteLength: 1, maximumLength: 256) { [weak self] data, _, done, err in
            guard let self else { return }
            var buf = got
            if let data { buf.append(data) }
            if let nl = buf.firstIndex(of: 0x0A) {
                let line = String(decoding: buf[..<nl], as: UTF8.self)
                guard line.hasPrefix("NOTCH "), nl == buf.count - 1 else { c.cancel(); return }
                let udid = String(line.dropFirst(6)).trimmingCharacters(in: .whitespaces)
                if UserDefaults.standard.string(forKey: "usbUDID") != udid { UserDefaults.standard.set(udid, forKey: "usbUDID") }
                self.pipes.append(c)
                self.publish()
            } else if done || err != nil || buf.count >= 256 {
                c.cancel()
            } else {
                self.readGreeting(c, buf)
            }
        }
    }

    private func drop(_ c: NWConnection) {
        pipes.removeAll { $0 === c }
        publish()
    }

    // MARK: Proxy fuer die eigenen Anfragen

    private func acceptLocal(_ local: NWConnection) {
        // die neueste Leitung ist am wahrscheinlichsten noch offen; keine da = ablehnen, die App nimmt dann das WLAN
        guard let pipe = pipes.popLast() else { local.cancel(); return }
        publish()
        pipe.stateUpdateHandler = { st in
            switch st {
            case .failed, .cancelled: local.cancel()
            default: break
            }
        }
        local.stateUpdateHandler = { st in
            switch st {
            case .failed, .cancelled: pipe.cancel()
            default: break
            }
        }
        local.start(queue: queue)
        pump(local, pipe)
        pump(pipe, local)
    }

    /// Bytes von `from` nach `to`, erst weiterlesen, wenn gesendet ist; Ende oder Fehler schliesst beide
    private func pump(_ from: NWConnection, _ to: NWConnection) {
        from.receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) { [weak self] data, _, done, err in
            let kill = { from.cancel(); to.cancel() }
            // Gegenseite fertig: erst alles Gesendete hinausschieben, dann beide schliessen
            let finish = {
                to.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in kill() })
            }
            guard let data, !data.isEmpty else {
                if err != nil { kill() } else if done { finish() } else { self?.pump(from, to) }
                return
            }
            to.send(content: data, completion: .contentProcessed { e in
                if e != nil || err != nil { kill() } else if done { finish() } else { self?.pump(from, to) }
            })
        }
    }
}
