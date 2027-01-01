import CoreTransferable
import Photos
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// Aus dem Fotos-Dialog: Datei mit Originalnamen in den Temp-Ordner kopieren (grosse Videos nie in den Speicher laden)
struct PickedFile: Transferable {
    let url: URL

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .movie) { try PickedFile(url: copy($0.file)) }
        FileRepresentation(importedContentType: .image) { try PickedFile(url: copy($0.file)) }
    }

    private static func copy(_ src: URL) throws -> URL {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let dest = dir.appendingPathComponent(src.lastPathComponent)
        try FileManager.default.copyItem(at: src, to: dest)
        return dest
    }
}

/// Eintrag im Verlauf; bleibt nach dem Schliessen der App erhalten
struct HistoryItem: Codable, Identifiable {
    var id = UUID()
    var date = Date()
    var text: String
    var ok = true
    /// Gescheiterter Versand: Pfad der aufgehobenen Datei im Ordner „Outbox“ (`<Ordner>/<Name>`), dann gibt es „Erneut senden“
    var retry: String?
    /// an welchen PC (Schluessel der Kopplung)
    var pc: String?
}

/// Ein gekoppelter PC und ob er gerade antwortet
struct PC: Identifiable, Equatable {
    var link: Pairing
    var base: String?
    var online = false
    /// Warum die letzte Suche scheiterte (Fehlercode je Adresse), zur Fehlersuche
    var detail = ""

    var id: String { link.token }
    var name: String { link.name }
    /// Laeuft die Verbindung gerade ueber das Kabel (UsbLink)?
    var viaCable: Bool { base?.hasPrefix(UsbLink.base) ?? false }
}

/// Offene Frage „Wohin?“ (TargetView)
struct TargetAsk {
    let title: String
    /// nur einer moeglich (Webcam, Bildschirm)
    let single: Bool
    let pcs: [PC]
    let answer: ([String]?) -> Void
}

@MainActor
final class NotchModel: ObservableObject {
    /// eine Instanz, damit auch der Health-Abgleich im Hintergrund (ohne Oberflaeche) senden kann
    static let shared = NotchModel()
    /// gekoppelte PCs, alle gleichzeitig verbunden
    @Published private(set) var pcs: [PC] = []
    @Published private(set) var ask: TargetAsk?
    /// zuletzt benutzter PC: fuer Standby und League, die nur einen brauchen
    @Published private(set) var active = UserDefaults.standard.string(forKey: "activePC") ?? "" {
        didSet { UserDefaults.standard.set(active, forKey: "activePC") }
    }
    /// laufende Arbeit, z. B. „Sende 2 von 3 …“
    @Published private(set) var working: String? { didSet { liveSync() } }
    /// 0…1 der laufenden Datei
    @Published private(set) var progress: Double? { didSet { if working != nil { liveSync() } } }
    // ntfy (siehe Ntfy.swift)
    @Published var ntfyConnected = false
    var ntfyTask: Task<Void, Never>?
    var appActive = true
    @Published private(set) var history: [HistoryItem] = []
    /// Kamera-Adresse; leer, solange die Kamera am PC aus ist
    @Published private(set) var camURL: URL?
    @Published private(set) var lastCheck: Date?

    /// Webcam und Bildschirm gehen an genau einen PC
    private var camPC: String?
    private var polling = false
    /// PCs, die gerade gesucht bzw. abgefragt werden (nicht doppelt)
    private var looking: Set<String> = []
    private var fetching: Set<String> = []

    private let outbox: URL = {
        let dir = (try? FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)) ?? FileManager.default.temporaryDirectory
        return dir.appendingPathComponent("Outbox", isDirectory: true)
    }()

    init() {
        // offen: alle 4 Sekunden schauen, ob am PC etwas bereitliegt (im Hintergrund haelt iOS den Timer an)
        Timer.scheduledTimer(withTimeInterval: 4, repeats: true) { [weak self] _ in
            Task { @MainActor in await self?.poll() }
        }
        pcs = PairingStore.load().map { PC(link: $0) }
        save()   // auch in die gemeinsame Gruppe, falls die Erweiterung erst jetzt dazukam
        if let d = UserDefaults.standard.data(forKey: "history"), let h = try? JSONDecoder().decode([HistoryItem].self, from: d) {
            history = h
        }
    }

    // MARK: Kopplung

    private func save() { PairingStore.save(pcs.map(\.link)) }

    /// Der PC fuer alles, was nur einen braucht: der zuletzt benutzte, solange er antwortet
    var current: PC? {
        pcs.first { $0.id == active && $0.online } ?? pcs.first(where: \.online) ?? pcs.first { $0.id == active } ?? pcs.first
    }

    /// Health geht immer an denselben PC (den ersten), sonst laegen die Werte verteilt
    var healthPC: String? { pcs.first?.id }

    private func name(_ id: String) -> String { pcs.first { $0.id == id }?.name ?? "PC" }

    private func edit(_ id: String, _ change: (inout PC) -> Void) {
        guard let i = pcs.firstIndex(where: { $0.id == id }) else { return }
        var p = pcs[i]
        change(&p)
        if p != pcs[i] { pcs[i] = p }
    }

    /// Neuer PC; die anderen bleiben verbunden. Derselbe PC noch einmal (neuer Schluessel) ersetzt den alten Eintrag.
    @discardableResult
    func add(_ p: Pairing) async -> Bool {
        if let i = pcs.firstIndex(where: { $0.id == p.token || (p.pcID != nil && $0.link.pcID == p.pcID) }) { pcs[i] = PC(link: p) } else { pcs.append(PC(link: p)) }
        active = p.token
        save()
        startNtfy()
        let ok = await resolve(p.token)
        note(ok ? "Gekoppelt mit \(name(p.token))" : "Gekoppelt, aber der PC antwortet nicht: \(pcs.first { $0.id == p.token }?.detail ?? "")", ok: ok)
        return ok
    }

    /// QR-Inhalt oder eingefuegte Adresse: `http://<ip>:53317/k/<schluessel>/`
    @discardableResult
    func pair(_ raw: String) async -> Bool {
        guard let addr = firstGroup(#"(https?://[^\s"'<>]+?/k/[0-9A-Za-z]+)"#, in: raw),
              let token = addr.components(separatedBy: "/k/").last else {
            note(NotchError.badAddress.localizedDescription, ok: false)
            return false
        }
        working = "Verbinde …"
        defer { working = nil }
        var bases = [addr]
        // Die Einrichtungsseite nennt den Rechnernamen; ihr Abruf meldet das iPhone dem PC zugleich als gekoppelt.
        if let page = try? await NotchNet.text(from: NotchNet.endpoint(addr, ""), timeout: 6),
           let host = firstGroup(#"<textarea id="hostbase" readonly>(.*?)</textarea>"#, in: page), !host.isEmpty {
            bases.insert(host, at: 0)
        }
        let topic = (try? await NotchNet.text(from: NotchNet.endpoint(addr, ""), timeout: 6)).flatMap(Self.topic)
        return await add(Pairing(token: token, bases: bases, pc: "PC", ntfy: topic))
    }

    func unpair(_ id: String) {
        pcs.removeAll { $0.id == id }
        if camPC == id || pcs.isEmpty {
            camPC = nil
            camURL = nil
            PairingStore.saveCam(nil)
        }
        save()
        startNtfy()
    }

    // MARK: Wohin?

    /// Ein PC verbunden: der. Mehrere: fragen. `nil` = abgebrochen
    func targets(_ title: String, single: Bool = false) async -> [String]? {
        let up = pcs.filter(\.online)
        guard up.count > 1 else { return (up.first ?? current).map { [$0.id] } }
        reply(nil)
        let to: [String]? = await withCheckedContinuation { c in
            ask = TargetAsk(title: title, single: single, pcs: up) { c.resume(returning: $0) }
        }
        if let to, to.count == 1 { active = to[0] }
        return to
    }

    func reply(_ ids: [String]?) {
        let a = ask
        ask = nil
        a?.answer(ids)
    }

    /// Vor Webcam und Bildschirm: an welchen PC? `false` = abgebrochen
    func chooseCam() async -> Bool {
        guard let to = await targets("An welchen PC?", single: true)?.first else { return false }
        if to != camPC { camURL = nil }
        camPC = to   // die Ansicht holt die Adresse gleich selbst (refreshCam)
        return true
    }

    // MARK: Verbindung

    /// Erste erreichbare Adresse merken; meldet dem PC nebenbei „iPhone da“ mit Akkustand.
    /// Steckt das Kabel, zuerst dieses, sonst die zuletzt gemerkte und dann das WLAN.
    /// Am Kabel haengt hoechstens ein PC: ist er gefunden, fragen die anderen dort nicht mehr nach.
    @discardableResult
    func resolve(_ id: String) async -> Bool {
        guard let p = pcs.first(where: { $0.id == id }) else { return false }
        let taken = pcs.contains { $0.viaCable && $0.id != id }
        let cable = UsbLink.shared.linked && !taken ? "\(UsbLink.base)/k/\(id)" : nil
        let r = await NotchNet.resolve(p.link, preferred: cable ?? (p.viaCable ? nil : p.base))
        edit(id) {
            $0.detail = r.detail
            $0.base = r.base
            $0.online = r.base != nil
            if r.base != nil {
                $0.link.pc = r.pc ?? $0.link.pc
                $0.link.pcID = r.id ?? $0.link.pcID
            }
        }
        guard r.base != nil else { return false }
        // derselbe PC, frueher mit einem anderen Schluessel gekoppelt
        if let pc = r.id { pcs.removeAll { $0.id != id && $0.link.pcID == pc } }
        if pcs.map(\.link) != PairingStore.load() { save() }
        return true
    }

    /// Allen PCs melden (z. B. die neue Rolle)
    func resolveAll() async {
        await withTaskGroup(of: Void.self) { g in
            for id in pcs.map(\.id) { g.addTask { _ = await self.resolve(id) } }
        }
    }

    /// Wird die gemerkte Adresse ungueltig (neue IP), einmal neu suchen und wiederholen
    private func perform<T>(_ id: String?, _ op: (String) async throws -> T) async throws -> T {
        guard let id = id ?? current?.id else { throw NotchError.offline("") }
        func base() -> String? { pcs.first { $0.id == id }?.base }
        func offline() -> NotchError { .offline(pcs.first { $0.id == id }?.detail ?? "") }
        if base() == nil { await resolve(id) }
        guard let b = base() else { throw offline() }
        do {
            return try await op(b)
        } catch where NotchNet.isUnreachable(error) {
            edit(id) { $0.base = nil }
            guard await resolve(id), let b2 = base() else { throw offline() }
            return try await op(b2)
        }
    }

    private func setProgress(_ p: Double) { progress = p }

    /// Name(n) der laufenden Uebertragung fuer die Live-Aktivitaet
    private var busy = "PC"
    private func label(_ ids: [String]) -> String { ids.count == 1 ? name(ids[0]) : "\(ids.count) PCs" }

    /// Sperrbildschirm-Aktivitaet nachziehen: nur fuer Senden und Holen. Nach dem Ende kurz warten, denn bei
    /// mehreren Dateien wird `working` zwischendurch leer.
    private func liveSync() {
        if let w = working, w.hasPrefix("Sende") || w.hasPrefix("Hole") {
            LiveManager.shared.setPC(busy)
            LiveManager.shared.transfer(kind: w.hasPrefix("Sende") ? "send" : "fetch",
                                        title: w.replacingOccurrences(of: " …", with: ""), progress: progress)
        } else if working == nil {
            Task {
                try? await Task.sleep(nanoseconds: 400_000_000)
                guard working == nil else { return }
                LiveManager.shared.finish(text: history.first?.text ?? "Fertig", ok: history.first?.ok ?? true)
            }
        }
    }

    // MARK: iPhone → PC

    func send(_ items: [PhotosPickerItem]) async {
        guard let to = await targets("Wohin damit?") else { return }
        var files: [URL] = []
        for it in items {
            if let f = try? await it.loadTransferable(type: PickedFile.self) { files.append(f.url) }
        }
        await upload(files, scoped: false, to: to)
        files.forEach { try? FileManager.default.removeItem(at: $0.deletingLastPathComponent()) }
    }

    func send(files: [URL]) async {
        guard let to = await targets("Wohin damit?") else { return }
        await send(files: files, to: to)
    }

    func send(files: [URL], to: [String]) async { await upload(files, scoped: true, to: to) }

    /// Fuer den Versand angelegte Temp-Dateien: nach dem Senden samt Ordner loeschen
    func sendTemporary(_ files: [URL], to: [String]) async {
        await upload(files, scoped: false, to: to)
        files.forEach { try? FileManager.default.removeItem(at: $0.deletingLastPathComponent()) }
    }

    private func upload(_ files: [URL], scoped: Bool, to: [String]) async {
        var sent = 0
        busy = label(to)
        for (i, f) in files.enumerated() {
            working = files.count > 1 ? "Sende \(i + 1) von \(files.count) …" : "Sende …"
            progress = 0
            let ok = scoped && f.startAccessingSecurityScopedResource()
            defer { if ok { f.stopAccessingSecurityScopedResource() } }
            let name = f.lastPathComponent
            var all = true
            for pc in to {
                do {
                    try await push(f, name: name, to: pc)
                } catch {
                    all = false
                    note("\(name), \(self.name(pc)): \(error.localizedDescription)", ok: false, retry: keep(f, name: name), pc: pc)
                }
            }
            if all { sent += 1 }
        }
        working = nil
        progress = nil
        if sent > 0 { note((sent == 1 ? "1 Datei" : "\(sent) Dateien") + " an \(label(to)) gesendet") }
    }

    private func push(_ file: URL, name: String, to pc: String?) async throws {
        try await perform(pc) { b in
            try await NotchNet.upload(file: file, name: name, base: b) { [weak self] p in
                Task { @MainActor in self?.setProgress(p) }
            }
        }
    }

    /// Gescheiterte Datei aufheben, damit „Erneut senden“ sie noch hat (die Quelle ist dann meist schon weg)
    private func keep(_ file: URL, name: String) -> String? {
        let dir = UUID().uuidString
        let target = outbox.appendingPathComponent(dir, isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: target, withIntermediateDirectories: true)
            try FileManager.default.copyItem(at: file, to: target.appendingPathComponent(name))
            return "\(dir)/\(name)"
        } catch {
            return nil
        }
    }

    /// „Erneut senden“ am Verlaufseintrag
    func retry(_ item: HistoryItem) async {
        guard let rel = item.retry, let i = history.firstIndex(where: { $0.id == item.id }) else { return }
        let file = outbox.appendingPathComponent(rel)
        guard FileManager.default.fileExists(atPath: file.path) else {
            history[i].retry = nil
            history[i].text += " (Datei nicht mehr da)"
            saveHistory()
            return
        }
        working = "Sende …"
        progress = 0
        defer { working = nil; progress = nil }
        do {
            // der PC von damals; ist er entkoppelt, der zuletzt benutzte
            let pc = item.pc.flatMap { id in pcs.contains { $0.id == id } ? id : nil }
            busy = pc.map { name($0) } ?? current?.name ?? "PC"
            try await push(file, name: file.lastPathComponent, to: pc)
            try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
            if let j = history.firstIndex(where: { $0.id == item.id }) {
                history[j].ok = true
                history[j].retry = nil
                history[j].text = "Nachträglich gesendet: \(file.lastPathComponent)"
                saveHistory()
            }
        } catch {
            note("\(file.lastPathComponent): \(error.localizedDescription)", ok: false)
        }
    }

    /// `clip`: landet in der Zwischenablage des PCs; sonst als Text/Link in der Notch (ein Link wird dort geoeffnet).
    /// `false` = nichts gesendet (auch: abgebrochen)
    @discardableResult
    func sendText(_ s: String, clip: Bool) async -> Bool {
        let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { note("Nichts zu senden"); return false }
        guard let to = await targets(clip ? "Zwischenablage an …" : "Wohin damit?") else { return false }
        busy = label(to)
        working = "Sende …"
        defer { working = nil }
        var sent: [String] = []
        for pc in to {
            do {
                try await perform(pc) { b in try await NotchNet.upload(text: t, clip: clip, base: b) }
                sent.append(pc)
            } catch {
                note("\(name(pc)): \(error.localizedDescription)", ok: false)
            }
        }
        if !sent.isEmpty { note((clip ? "Zwischenablage" : "Text") + " an \(label(sent)) gesendet") }
        return !sent.isEmpty
    }

    // MARK: PC → iPhone

    /// Alles abholen, was am PC bereitliegt. `quiet`: beim Oeffnen der App, ohne Meldung wenn nichts da ist
    func fetch(quiet: Bool = false) async {
        let up = pcs.filter(\.online)
        var empty = true
        for p in up.isEmpty ? pcs : up {
            if await fetch(from: p.id, quiet: quiet) { empty = false }
        }
        if empty, !quiet { note(up.count > 1 ? "An keinem PC liegt etwas bereit" : "Am PC liegt nichts bereit") }
    }

    /// `true` = etwas geholt oder einen Fehler gemeldet
    private func fetch(from pc: String, quiet: Bool) async -> Bool {
        // zweimal zugleich wuerde dieselben Dateien doppelt holen
        guard fetching.insert(pc).inserted else { return true }
        defer { fetching.remove(pc) }
        var told = false
        do {
            let list = try await perform(pc) { b in try await NotchNet.text(from: NotchNet.endpoint(b, "abholen")) }
            let lines = list.split(whereSeparator: \.isNewline).map(String.init)
            guard lines.first == "abholen" else { return false }
            var got = 0
            told = true
            busy = name(pc)
            for (i, l) in lines.dropFirst().enumerated() {
                working = lines.count > 2 ? "Hole \(i + 1) von \(lines.count - 1) …" : "Hole …"
                progress = 0
                guard let u = URL(string: l) else { continue }
                do { try await download(u); got += 1 } catch { note(error.localizedDescription, ok: false) }
            }
            let t = try await perform(pc) { b in try await NotchNet.text(from: NotchNet.endpoint(b, "text")) }
            if !t.isEmpty {
                UIPasteboard.general.string = t
                note("Text von \(name(pc)) in der Zwischenablage")
            }
            if got > 0 { note((got == 1 ? "1 Datei" : "\(got) Dateien") + " von \(name(pc)) geholt") }
        } catch {
            if !quiet { note("\(name(pc)): \(error.localizedDescription)", ok: false) }
            guard told else { return !quiet }
        }
        working = nil
        progress = nil
        return true
    }

    /// Fotos und Videos in die Fotos-App, alles andere nach Dateien › Notch
    private func download(_ u: URL) async throws {
        let reporter = ProgressReporter { [weak self] p in Task { @MainActor in self?.setProgress(p) } }
        let (tmp, resp) = try await NotchNet.session.download(from: u, delegate: reporter)
        withExtendedLifetime(reporter) {}
        try NotchNet.check(resp)
        let name = Self.filename(resp as? HTTPURLResponse) ?? "Notch-\(Int(Date().timeIntervalSince1970))"
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let file = dir.appendingPathComponent(name)
        try FileManager.default.moveItem(at: tmp, to: file)
        defer { try? FileManager.default.removeItem(at: dir) }

        let kind = u.lastPathComponent   // foto | video | datei, so nennt es der PC
        var allowed = false
        if kind == "foto" || kind == "video" {
            let st = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
            allowed = st == .authorized || st == .limited
        }
        if allowed {
            do {
                try await PHPhotoLibrary.shared().performChanges {
                    if kind == "video" { _ = PHAssetChangeRequest.creationRequestForAssetFromVideo(atFileURL: file) }
                    else { _ = PHAssetChangeRequest.creationRequestForAssetFromImage(atFileURL: file) }
                }
                return
            } catch {
                // Format, das Fotos nicht mag: lieber als Datei behalten als verlieren
            }
        }
        let docs = try FileManager.default.url(for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        var dest = docs.appendingPathComponent(name)
        var n = 1
        while FileManager.default.fileExists(atPath: dest.path) {
            dest = docs.appendingPathComponent("\(n)-\(name)")
            n += 1
        }
        try FileManager.default.copyItem(at: file, to: dest)
    }

    /// `attachment; filename*=UTF-8''IMG%201.heic`; der Name darf keinen Ordner enthalten
    private static func filename(_ r: HTTPURLResponse?) -> String? {
        guard let d = r?.value(forHTTPHeaderField: "Content-Disposition"),
              let raw = firstGroup(#"filename\*=UTF-8''([^;]+)"#, in: d),
              let name = raw.removingPercentEncoding?.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last,
              !name.isEmpty, name != ".." else { return nil }
        return String(name)
    }

    // MARK: Allgemeine Abfrage (League, Health)

    /// Abfrage (GET), Befehl (POST) oder Upload (POST mit `body`) an eine Anbindung des PCs (`lol`, `health`, …)
    func api(_ path: String, _ q: [String: String] = [:], post: Bool = false, body: Data? = nil, pc: String? = nil) async throws -> Data {
        try await perform(pc) { b in
            guard let u = NotchNet.endpoint(b, path, q) else { throw NotchError.badAddress }
            var r = URLRequest(url: u)
            r.timeoutInterval = body == nil ? 5 : 60
            if post || body != nil { r.httpMethod = "POST" }
            let (d, resp): (Data, URLResponse)
            if let body { (d, resp) = try await NotchNet.session.upload(for: r, from: body) } else { (d, resp) = try await NotchNet.session.data(for: r) }
            try NotchNet.check(resp, d)
            return d
        }
    }

    // MARK: Kamera

    /// Kamera-Adresse des gewaehlten PCs
    func refreshCam() async {
        guard let id = camPC ?? current?.id else { camURL = nil; return }
        camPC = id
        await readPage(id)
    }

    /// Die Einrichtungsseite nennt die Kamera-Adresse (Port und Schluessel; leer = am PC aus) und das ntfy-Thema
    private func readPage(_ id: String) async {
        guard let p = pcs.first(where: { $0.id == id }), let b = p.base ?? p.link.bases.first else { return }
        let page = try? await NotchNet.text(from: NotchNet.endpoint(b, ""), timeout: 6)
        let href = page.flatMap { firstGroup(#"id="camrow" href="([^"]*)""#, in: $0) } ?? ""
        if id == camPC {
            camURL = href.isEmpty ? nil : URL(string: href + "frame")
            PairingStore.saveCam(href.isEmpty ? nil : URL(string: href))
        }
        // hat sich das Thema am PC geaendert, neu abonnieren
        if let page {
            let t = Self.topic(page)
            if t != p.link.ntfy {
                edit(id) { $0.link.ntfy = t }
                save()
                startNtfy()
            }
        }
    }

    // MARK: Verlauf

    func note(_ s: String, ok: Bool = true, retry: String? = nil, pc: String? = nil) {
        history.insert(HistoryItem(text: s, ok: ok, retry: retry, pc: pc), at: 0)
        if history.count > 40 { dropOld() }
        saveHistory()
    }

    private func dropOld() {
        for h in history.suffix(from: 40) {
            if let r = h.retry { try? FileManager.default.removeItem(at: outbox.appendingPathComponent(r).deletingLastPathComponent()) }
        }
        history.removeLast(history.count - 40)
    }

    func clearHistory() {
        try? FileManager.default.removeItem(at: outbox)
        history = []
        saveHistory()
    }

    private func saveHistory() {
        if let d = try? JSONEncoder().encode(history) { UserDefaults.standard.set(d, forKey: "history") }
    }

    /// Kachel eines PCs angetippt: pruefen, Ergebnis im Verlauf; ab jetzt gelten Standby und League fuer ihn
    func check(_ id: String) async {
        active = id
        working = "Prüfe …"
        let ok = await resolve(id)
        working = nil
        note(ok ? "Verbunden mit \(name(id))" : "\(name(id)): \(NotchError.offline(pcs.first { $0.id == id }?.detail ?? "").localizedDescription)", ok: ok)
    }

    /// Im Vordergrund alle paar Sekunden: bereitgelegte Dateien holen, ohne laufende Arbeit zu stoeren
    func poll() async {
        guard !pcs.isEmpty, working == nil, !polling else { return }
        polling = true
        defer { polling = false }
        // Kabel eingesteckt oder abgezogen: Weg neu waehlen (am Kabel haengt hoechstens einer)
        let linked = UsbLink.shared.linked, cabled = pcs.contains(where: \.viaCable)
        if linked != cabled { for p in pcs where linked || p.viaCable { edit(p.id) { $0.base = nil } } }
        // wer nicht antwortet, wird nebenher gesucht und haelt die anderen nicht auf
        for p in pcs where p.base == nil { look(p.id) }
        for p in pcs where p.base != nil { _ = await fetch(from: p.id, quiet: true) }
        lastCheck = Date()
    }

    private func look(_ id: String) {
        guard looking.insert(id).inserted else { return }
        Task {
            if await resolve(id), working == nil { _ = await fetch(from: id, quiet: true) }
            looking.remove(id)
        }
    }

    /// App wird geoeffnet: Verbindung pruefen (meldet das iPhone dem PC) und Bereitliegendes holen
    func onActive() async {
        guard !pcs.isEmpty else { return }
        if camPC == nil { camPC = current?.id }
        await withTaskGroup(of: Void.self) { g in
            for id in pcs.map(\.id) { g.addTask { await self.wake(id) } }
        }
        startNtfy()   // nach dem Hintergrund ist die offene Verbindung meist tot
    }

    private func wake(_ id: String) async {
        guard await resolve(id) else { return }
        await readPage(id)
        if working == nil { _ = await fetch(from: id, quiet: true) }
    }
}
