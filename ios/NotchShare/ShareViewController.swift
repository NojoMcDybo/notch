import UIKit
import UniformTypeIdentifiers

/// Teilen-Menue: „Notch“ in der App-Reihe. Schickt Fotos, Videos, Dateien, Links und Text an den PC,
/// mit der Kopplung aus der App (gemeinsame Gruppe, siehe PairingStore).
final class ShareViewController: UIViewController {
    private let label = UILabel()
    private let bar = UIProgressView(progressViewStyle: .default)
    private let spinner = UIActivityIndicatorView(style: .medium)
    private let buttons = UIStackView()

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor.black.withAlphaComponent(0.35)
        let box = UIView()
        box.backgroundColor = .secondarySystemBackground
        box.layer.cornerRadius = 16
        box.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(box)

        label.font = .preferredFont(forTextStyle: .headline)
        label.textAlignment = .center
        label.numberOfLines = 0
        label.text = "Notch"
        spinner.startAnimating()
        bar.isHidden = true
        let stack = UIStackView(arrangedSubviews: [label, spinner, bar, buttons])
        buttons.axis = .vertical
        buttons.spacing = 8
        stack.axis = .vertical
        stack.spacing = 14
        stack.translatesAutoresizingMaskIntoConstraints = false
        box.addSubview(stack)

        NSLayoutConstraint.activate([
            box.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            box.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            box.widthAnchor.constraint(equalToConstant: 280),
            stack.topAnchor.constraint(equalTo: box.topAnchor, constant: 22),
            stack.bottomAnchor.constraint(equalTo: box.bottomAnchor, constant: -22),
            stack.leadingAnchor.constraint(equalTo: box.leadingAnchor, constant: 20),
            stack.trailingAnchor.constraint(equalTo: box.trailingAnchor, constant: -20),
        ])
        Task { await run() }
    }

    private func run() async {
        let pairings = PairingStore.load()
        guard !pairings.isEmpty else {
            return finish("Erst die Notch-App öffnen und mit dem PC koppeln.", ok: false)
        }
        label.text = "Verbinde …"
        // alle zugleich fragen, wer antwortet; ein ausgeschalteter PC haelt so nicht auf
        let tries = pairings.map { p in Task { (p.name, await NotchNet.resolve(p, preferred: nil)) } }
        var up: [(name: String, base: String)] = []
        var detail = ""
        for t in tries {
            let (name, r) = await t.value
            if let b = r.base { up.append((name, b)) } else { detail += r.detail }
        }
        guard !up.isEmpty else { return finish("PC nicht erreichbar.\n\(detail)", ok: false) }
        guard let to = await choose(up) else {
            extensionContext?.cancelRequest(withError: CocoaError(.userCancelled))
            return
        }
        let providers = (extensionContext?.inputItems as? [NSExtensionItem])?.flatMap { $0.attachments ?? [] } ?? []
        guard !providers.isEmpty else { return finish("Nichts zu senden.", ok: false) }

        var sent = 0
        var lastError = ""
        for (i, p) in providers.enumerated() {
            label.text = providers.count > 1 ? "Sende \(i + 1) von \(providers.count) …" : "Sende …"
            bar.progress = 0
            do {
                for t in to { try await send(p, base: t.base) }
                sent += 1
            } catch {
                lastError = error.localizedDescription
            }
        }
        if sent == providers.count {
            let who = to.count == 1 ? to[0].name : "\(to.count) PCs"
            finish(sent == 1 ? "An \(who) gesendet" : "\(sent) an \(who) gesendet", ok: true)
        } else {
            finish("\(sent) von \(providers.count) gesendet.\n\(lastError)", ok: false)
        }
    }

    /// Mehrere PCs verbunden: ein Knopf je PC, dazu „An beide“ bzw. „An alle“
    private func choose(_ up: [(name: String, base: String)]) async -> [(name: String, base: String)]? {
        if up.count == 1 { return up }
        label.text = "Wohin damit?"
        spinner.isHidden = true
        let picked: [(name: String, base: String)]? = await withCheckedContinuation { c in
            // nur der erste Tipp zaehlt: danach sind die Knoepfe weg
            let answer: ([(name: String, base: String)]?) -> Void = { [buttons] to in
                guard !buttons.isHidden else { return }
                buttons.isHidden = true
                c.resume(returning: to)
            }
            let options: [(String, [(name: String, base: String)])] = up.map { ($0.name, [$0]) } + [(up.count == 2 ? "An beide" : "An alle", up)]
            for (title, to) in options {
                var look = UIButton.Configuration.gray()
                look.title = title
                buttons.addArrangedSubview(UIButton(configuration: look, primaryAction: UIAction { _ in answer(to) }))
            }
            var plain = UIButton.Configuration.plain()
            plain.title = "Abbrechen"
            buttons.addArrangedSubview(UIButton(configuration: plain, primaryAction: UIAction { _ in answer(nil) }))
        }
        spinner.isHidden = false
        return picked
    }

    private func send(_ p: NSItemProvider, base: String) async throws {
        let ids = p.registeredTypeIdentifiers
        func id(_ t: UTType) -> String? { ids.first { UTType($0)?.conforms(to: t) == true } }

        if let t = id(.movie) ?? id(.image) {
            return try await upload(copyOut(p, type: t), base: base)
        }
        if p.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier),
           let url = try await p.loadItem(forTypeIdentifier: UTType.fileURL.identifier) as? URL {
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            return try await upload(url, base: base, cleanup: false)
        }
        if p.hasItemConformingToTypeIdentifier(UTType.url.identifier),
           let url = try await p.loadItem(forTypeIdentifier: UTType.url.identifier) as? URL {
            return try await NotchNet.upload(text: url.absoluteString, clip: false, base: base)
        }
        if p.hasItemConformingToTypeIdentifier(UTType.plainText.identifier),
           let text = try await p.loadItem(forTypeIdentifier: UTType.plainText.identifier) as? String {
            return try await NotchNet.upload(text: text, clip: false, base: base)
        }
        if let t = id(.data) {
            return try await upload(copyOut(p, type: t), base: base)
        }
        throw NotchError.status(0, "Dieser Inhalt lässt sich nicht senden")
    }

    private func upload(_ file: URL, base: String, cleanup: Bool = true) async throws {
        defer { if cleanup { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) } }
        bar.isHidden = false
        try await NotchNet.upload(file: file, name: file.lastPathComponent, base: base) { [weak self] p in
            Task { @MainActor in self?.bar.progress = Float(p) }
        }
    }

    /// Die Datei, die das System nur waehrend des Aufrufs bereithaelt, in den Temp-Ordner kopieren
    private func copyOut(_ p: NSItemProvider, type: String) async throws -> URL {
        try await withCheckedThrowingContinuation { cont in
            p.loadFileRepresentation(forTypeIdentifier: type) { url, err in
                guard let url else {
                    cont.resume(throwing: err ?? NotchError.status(0, "Datei nicht lesbar"))
                    return
                }
                do {
                    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
                    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                    let dest = dir.appendingPathComponent(url.lastPathComponent)
                    try FileManager.default.copyItem(at: url, to: dest)
                    cont.resume(returning: dest)
                } catch {
                    cont.resume(throwing: error)
                }
            }
        }
    }

    private func finish(_ text: String, ok: Bool) {
        spinner.stopAnimating()
        bar.isHidden = true
        label.text = (ok ? "✓ " : "⚠︎ ") + text
        DispatchQueue.main.asyncAfter(deadline: .now() + (ok ? 0.9 : 3)) { [weak self] in
            if ok {
                self?.extensionContext?.completeRequest(returningItems: nil)
            } else {
                self?.extensionContext?.cancelRequest(withError: NotchError.status(0, text))
            }
        }
    }
}
