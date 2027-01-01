import SwiftUI

/// Dunkler Grund fuer die Kreise: sie sind schwarz wie die Notch, aus der sie kommen
private struct Stage<V: View>: View {
    @ViewBuilder let view: V
    var body: some View {
        ZStack { Color(white: 0.11).ignoresSafeArea(); view }
            .environment(\.colorScheme, .dark)
            .foregroundStyle(.white)
    }
}

/// PC suchen und koppeln. Ohne PC ist das die Startansicht, spaeter kommt sie ueber „+ PC“.
struct FindView: View {
    @EnvironmentObject var n: NotchModel
    @StateObject private var finder = Finder()
    @Environment(\.scenePhase) private var phase
    let scan: () -> Void
    let close: () -> Void

    /// verbundene PCs nicht noch einmal anbieten; antwortet einer nicht mehr, darf man ihn neu koppeln
    private var offers: [Finder.Found] {
        // der angefragte PC bleibt stehen, auch wenn er kurz aus der Suche faellt oder schon verbunden ist
        var held: Finder.Found?
        switch finder.phase {
        case .search: break
        case .ask(let f, _), .done(let f): held = f
        }
        var list = finder.found.filter { f in f.id == held?.id || !n.pcs.contains { $0.online && $0.link.pcID == f.id } }
        if let held, !list.contains(where: { $0.id == held.id }) { list.append(held) }
        return list
    }

    private var face: Circles.Face {
        switch finder.phase {
        case .search: return .pick
        case .ask(let f, let code): return .ask(f.id, code)
        case .done(let f): return .done(f.id)
        }
    }

    private var none: Bool { offers.isEmpty && (finder.waited || finder.denied) }

    var body: some View {
        Stage {
            GeometryReader { g in
                let k = Circles.scale(g)
                let count = finder.phase == .search ? offers.count : 1
                Circles(dots: offers.map { Dot(id: $0.id, name: $0.name, laptop: $0.laptop, sub: offers.count == 1 ? "Zum Verbinden antippen" : "neu") },
                        face: face, searching: !none) { d in
                    if let f = finder.found.first(where: { $0.id == d.id }) { ask(f) }
                }
                VStack(spacing: 0) {
                    if offers.isEmpty { status.padding(.top, 158 * k - g.safeAreaInsets.top) } else { Color.clear.frame(height: Circles.bottom(count) * k - g.safeAreaInsets.top).allowsHitTesting(false) }
                    if offers.count > 1, finder.phase == .search { Text("Welcher soll es sein?").font(.footnote).foregroundStyle(.secondary).padding(.top, 14) }
                    if !finder.message.isEmpty { Text(finder.message).font(.footnote).foregroundStyle(.orange).padding(.top, 14).multilineTextAlignment(.center) }
                    Spacer(minLength: 20)
                    if case .ask = finder.phase { Button("Abbrechen") { finder.cancel() }.padding(.bottom, 30) } else { fallback }
                }
                .frame(maxWidth: .infinity)
                .padding(.horizontal, 20)
            }
            .overlay(alignment: .topTrailing) {
                if !n.pcs.isEmpty, finder.phase == .search {
                    Button(action: close) { Image(systemName: "xmark").font(.body.weight(.semibold)).padding(10).background(Color.white.opacity(0.12), in: Circle()) }
                        .accessibilityLabel("Schließen")
                        .padding(.trailing, 16)
                }
            }
        }
        .onAppear { finder.start() }
        .onDisappear { finder.stop() }
        .onChange(of: phase) { p in
            // im Hintergrund haelt iOS die Suche an
            if p == .active, finder.phase == .search { finder.start() }
        }
    }

    private func ask(_ f: Finder.Found) {
        finder.ask(f) { p in
            Task {
                await n.add(p)
                try? await Task.sleep(nanoseconds: 900_000_000)   // der Haken darf kurz stehen
                close()
            }
        }
    }

    private var status: some View {
        VStack(spacing: 6) {
            Text(none ? (n.pcs.isEmpty ? "Kein PC gefunden" : "Kein weiterer PC gefunden") : "Suche nach deinem PC …").font(none ? .title3.weight(.semibold) : .footnote)
            if none {
                Text(finder.denied ? "Einstellungen › Notch › Lokales Netzwerk einschalten." : "Gleiches WLAN? Notch an und in Einstellungen › iPhone eingeschaltet? Manche Uni- und Gäste-Netze lassen Geräte nicht miteinander reden, dann hilft der QR-Code.")
                    .font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
                Button(finder.denied ? "Einstellungen öffnen" : "Nochmal suchen") {
                    if finder.denied, let u = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(u) } else { finder.start() }
                }
                .buttonStyle(.bordered).tint(.white).padding(.top, 6)
            }
        }
    }

    private var fallback: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Geht es nicht?").font(.footnote).foregroundStyle(.secondary).padding(.leading, 14)
            VStack(spacing: 0) {
                row("QR-Code scannen", "qrcode.viewfinder", scan)
                Divider().padding(.leading, 52)
                row("Adresse einfügen", "doc.on.clipboard") {
                    guard let s = UIPasteboard.general.string else { return }
                    Task { if await n.pair(s) { close() } }
                }
            }
            .background(Color.white.opacity(0.07), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            // Ergebnis von QR-Code und Adresse
            if let h = n.history.first, !h.ok, h.date.timeIntervalSinceNow > -20 { Text(h.text).font(.footnote).foregroundStyle(.orange).padding(.horizontal, 14) }
        }
        .padding(.bottom, 16)
    }

    private func row(_ title: String, _ icon: String, _ act: @escaping () -> Void) -> some View {
        Button(action: act) {
            HStack(spacing: 14) {
                Image(systemName: icon).font(.title3).frame(width: 24)
                Text(title)
                Spacer()
            }
            .padding(14)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

/// „Wohin?“ bei mehreren verbundenen PCs; daneben tippen bricht ab
struct TargetView: View {
    @EnvironmentObject var n: NotchModel
    let ask: TargetAsk

    var body: some View {
        Stage {
            GeometryReader { g in
                let k = Circles.scale(g)
                Color.clear.contentShape(Rectangle()).onTapGesture { n.reply(nil) }.accessibilityHidden(true)
                Circles(dots: ask.pcs.map { Dot(id: $0.id, name: $0.name, laptop: $0.link.laptop ?? false, sub: "verbunden", known: true) }, pace: (160, 130)) { n.reply([$0.id]) }
                VStack(spacing: 16) {
                    Color.clear.frame(height: Circles.bottom(ask.pcs.count) * k - g.safeAreaInsets.top).allowsHitTesting(false)
                    Text(ask.title).font(.footnote).foregroundStyle(.secondary)
                    if !ask.single {
                        Button { n.reply(ask.pcs.map(\.id)) } label: {
                            Text(ask.pcs.count == 2 ? "An beide" : "An alle").fontWeight(.semibold).padding(.horizontal, 24).padding(.vertical, 11)
                                .background(Color.white.opacity(0.18), in: Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                    Button("Abbrechen") { n.reply(nil) }.font(.footnote)
                }
                .frame(maxWidth: .infinity)
            }
        }
        .accessibilityAddTraits(.isModal)
    }
}
