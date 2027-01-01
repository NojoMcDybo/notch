import Foundation
import Network
import UIKit

/// PCs mit Notch im WLAN finden und koppeln, Gegenstueck zu src-tauri/src/koppeln.rs.
///
/// Der PC meldet sich per Bonjour (`_notch._tcp`) mit Name, Art und Adresse. Antippen schickt ihm eine Anfrage, PC und
/// iPhone zeigen dieselben vier Ziffern, und erst der Klick am PC gibt den Schluessel heraus. Gesucht wird nur, solange
/// die Ansicht offen ist.
@MainActor
final class Finder: ObservableObject {
    struct Found: Identifiable, Equatable {
        /// oeffentliche Kennung des PCs (nicht der Schluessel)
        let id: String
        let name: String
        let laptop: Bool
        /// `http://<IP>:<Port>` und `http://<Name>.local:<Port>`
        let roots: [String]
    }
    enum Phase: Equatable { case search, ask(Found, String), done(Found) }

    @Published private(set) var found: [Found] = []
    @Published private(set) var phase = Phase.search
    /// eine Weile gesucht: jetzt darf „Kein PC gefunden“ dastehen
    @Published private(set) var waited = false
    /// „Lokales Netzwerk“ ist fuer die App ausgeschaltet
    @Published private(set) var denied = false
    @Published private(set) var message = ""

    private var browser: NWBrowser?
    private var patience: Task<Void, Never>?
    private var asking: Task<Void, Never>?
    /// laufende Anfrage, zum Zuruecknehmen
    private var pending: (root: String, id: String)?

    func start() {
        browser?.cancel()
        waited = false
        denied = false
        message = ""
        let b = NWBrowser(for: .bonjourWithTXTRecord(type: "_notch._tcp", domain: nil), using: NWParameters())
        b.browseResultsChangedHandler = { [weak self] results, _ in
            let list = results.compactMap(Self.read)
            Task { @MainActor in self?.show(list) }
        }
        b.stateUpdateHandler = { [weak self] st in
            // -65570: der Nutzer hat „Lokales Netzwerk“ abgelehnt
            if case .waiting(.dns(let code)) = st, code == -65570 {
                Task { @MainActor in self?.denied = true }
            }
        }
        b.start(queue: .main)
        browser = b
        patience?.cancel()
        patience = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 7_000_000_000)
            if !Task.isCancelled { self?.waited = true }
        }
    }

    func stop() {
        cancel()
        browser?.cancel()
        browser = nil
        patience?.cancel()
        found = []
        phase = .search
    }

    /// Bleibt stehen, wer schon da war: die Kreise sollen nicht die Plaetze tauschen
    private func show(_ list: [Found]) {
        var next = found.compactMap { old in list.first { $0.id == old.id } }
        for f in list where !next.contains(where: { $0.id == f.id }) { next.append(f) }
        found = next
    }

    /// Was ein Geraet im WLAN von sich behauptet, nur in der erwarteten Form uebernehmen
    nonisolated static func read(_ r: NWBrowser.Result) -> Found? {
        guard case .bonjour(let record) = r.metadata else { return nil }
        let t = record.dictionary
        guard let id = t["id"], id.count == 16, id.allSatisfy(\.isHexDigit),
              let ip = t["ip"], IPv4Address(ip) != nil, let port = t["p"].flatMap(UInt16.init) else { return nil }
        var roots = ["http://\(ip):\(port)"]
        if let h = t["h"], !h.isEmpty, h.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }) { roots.append("http://\(h).local:\(port)") }
        let name = (t["n"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return Found(id: id, name: name.isEmpty ? "PC" : String(name.prefix(24)), laptop: t["art"] == "laptop", roots: roots)
    }

    // MARK: Anfragen

    /// `paired` kommt genau einmal, wenn am PC angenommen wurde
    func ask(_ f: Found, paired: @escaping (Pairing) -> Void) {
        cancel()
        message = ""
        asking = Task { [weak self] in
            do { try await self?.run(f, paired) } catch {
                guard let self, !Task.isCancelled else { return }
                self.message = (error as? NotchError)?.localizedDescription ?? "„\(f.name)“ antwortet nicht"
                self.pending = nil
                self.phase = .search
            }
        }
    }

    private func run(_ f: Found, _ paired: (Pairing) -> Void) async throws {
        let (root, o) = try await begin(f)
        guard let id = o["anfrage"] as? String, let code = o["code"] as? String, code.count == 4, code.allSatisfy(\.isNumber) else { throw NotchError.badAddress }
        // schon abgebrochen: nur diese Anfrage zuruecknehmen, eine neue laeuft vielleicht schon
        if Task.isCancelled { withdraw(root, id); return }
        pending = (root, id)
        phase = .ask(f, code)
        var misses = 0
        while true {
            try await Task.sleep(nanoseconds: 700_000_000)
            let r: [String: Any]
            do { r = try await call("\(root)/pair/stand?anfrage=\(enc(id))") } catch {
                misses += 1   // ein Aussetzer im WLAN bricht die Anfrage nicht ab
                if misses > 5 || Task.isCancelled { throw error }
                continue
            }
            misses = 0
            switch r["stand"] as? String {
            case "warten": continue
            case "ja":
                guard let p = Pairing(reply: r, roots: f.roots) else { throw NotchError.badAddress }
                pending = nil
                phase = .done(f)
                paired(p)
                return
            default:
                pending = nil
                message = "Am PC nicht angenommen"
                phase = .search
                return
            }
        }
    }

    /// Erste Adresse, die antwortet; sagt der PC selbst ab (belegt, zu oft), gilt das
    private func begin(_ f: Found) async throws -> (String, [String: Any]) {
        var last: Error = NotchError.offline("")
        for root in f.roots {
            do { return (root, try await call("\(root)/pair/frage?geraet=\(enc(UIDevice.current.name))", post: true)) } catch let e as NotchError { throw e } catch { last = error }
        }
        throw last
    }

    /// Zuruecknehmen: die Frage am PC verschwindet
    func cancel() {
        asking?.cancel()
        asking = nil
        if let o = pending {
            pending = nil
            withdraw(o.root, o.id)
        }
        if case .ask = phase { phase = .search }
    }

    private func withdraw(_ root: String, _ id: String) {
        Task { _ = try? await call("\(root)/pair/ende?anfrage=\(enc(id))", post: true) }
    }

    private func call(_ url: String, post: Bool = false) async throws -> [String: Any] {
        guard let u = URL(string: url) else { throw NotchError.badAddress }
        var r = URLRequest(url: u)
        r.httpMethod = post ? "POST" : "GET"
        r.timeoutInterval = 4
        r.setValue("1", forHTTPHeaderField: "X-Notch")
        let (d, resp) = try await NotchNet.session.data(for: r)
        try NotchNet.check(resp, d)
        return (try? JSONSerialization.jsonObject(with: d) as? [String: Any]) ?? [:]
    }
}
