import SwiftUI

/// Kreise der PCs: der erste tropft aus der Notch des iPhones, weitere ploppen daneben auf. Gebraucht beim Koppeln
/// (FindView) und fuer die Frage „Wohin?“ beim Senden (TargetView). Masse aus der Vorschau, auf 290 Punkte Breite bezogen.
struct Dot: Identifiable, Equatable {
    let id: String
    let name: String
    let laptop: Bool
    /// zweite Zeile, z. B. „neu“; `known` faerbt Ring und Zeile gruen
    var sub = ""
    var known = false
}

struct Circles: View {
    enum Face: Equatable {
        case pick
        /// Kennung des PCs und die Ziffern
        case ask(String, String)
        case done(String)
    }

    let dots: [Dot]
    var face = Face.pick
    /// noch nichts da: drehendes Zeichen (sonst Fragezeichen)
    var searching = true
    /// Wartezeit in ms, bis der zweite und jeder weitere Kreis kommt
    var pace: (first: UInt64, next: UInt64) = (620, 360)
    let tap: (Dot) -> Void

    @State private var shown: [Dot] = []
    @State private var out = false
    @State private var thread: CGFloat = 26
    @Environment(\.accessibilityReduceMotion) private var calm

    private struct Spot: Equatable { var x, y, w, h, r: CGFloat }
    private static let card = Spot(x: 145, y: 146, w: 254, h: 186, r: 34)
    private static let big = Spot(x: 145, y: 142, w: 104, h: 104, r: 52)
    private static let wait = Spot(x: 145, y: 112, w: 62, h: 62, r: 31)

    private static func spot(_ i: Int, of n: Int) -> Spot {
        switch n {
        case ...1: return big
        case 2: return Spot(x: 90 + 110 * CGFloat(i), y: 126, w: 84, h: 84, r: 42)
        default: return Spot(x: 55 + 90 * CGFloat(i % 3), y: 126 + 122 * CGFloat(i / 3), w: 76, h: 76, r: 38)
        }
    }

    /// Punkte je Vorschau-Punkt; quer zaehlt die kurze Seite
    static func scale(_ g: GeometryProxy) -> CGFloat {
        min(g.size.width + g.safeAreaInsets.leading + g.safeAreaInsets.trailing, g.size.height + g.safeAreaInsets.top + g.safeAreaInsets.bottom) / 290
    }

    /// Hoehe, ab der unter den Kreisen Platz ist (auf 290 Punkte bezogen)
    static func bottom(_ n: Int) -> CGFloat { n < 2 ? 246 : 206 + 122 * CGFloat((n - 1) / 3) }

    private var drop: Animation { calm ? .easeOut(duration: 0.2) : .spring(response: 0.44, dampingFraction: 0.68) }
    private var row: Animation { calm ? .easeOut(duration: 0.2) : .spring(response: 0.31, dampingFraction: 0.64) }

    private var chosen: String? {
        switch face {
        case .pick: return nil
        case .ask(let id, _), .done(let id): return id
        }
    }

    private func target(_ i: Int) -> Spot {
        switch face {
        case .ask: return Self.card
        case .done: return Self.big
        case .pick: return Self.spot(i, of: shown.count)
        }
    }

    var body: some View {
        GeometryReader { g in
            let k = Self.scale(g)
            let wide = g.size.width + g.safeAreaInsets.leading + g.safeAreaInsets.trailing, dx = wide / 2 - 145 * k
            let full = g.size.height + g.safeAreaInsets.top + g.safeAreaInsets.bottom
            // Unterkante der Insel bzw. der Notch; ohne beides kommt der Tropfen vom Rand
            let top = g.safeAreaInsets.top, bezel: CGFloat = top >= 51 ? 48 : top >= 40 ? 32 : 0
            let hidden = Spot(x: 145, y: (bezel - 16) / k, w: 44, h: 22, r: 11)
            let away = chosen != nil && chosen != shown.first?.id
            let lead = !out || away ? hidden : shown.isEmpty ? Self.wait : target(0)
            ZStack(alignment: .topLeading) {
                Neck(from: bezel, to: (lead.y - lead.h / 2) * k, x: lead.x * k + dx, width: thread * k)
                    .fill(.black)
                    .animation(shown.count > 1 ? row : drop, value: lead)
                blob(shown.first, lead, k, dx)
                    .opacity(away ? 0 : 1)
                    .animation(shown.count > 1 ? row : drop, value: lead)
                ForEach(Array(shown.enumerated().dropFirst()), id: \.element.id) { i, d in
                    if chosen == nil || chosen == d.id {
                        let t = target(i)
                        Pop(calm: calm, center: UnitPoint(x: (t.x * k + dx) / wide, y: t.y * k / full)) { blob(d, t, k, dx) }
                            .animation(row, value: target(i))
                            .transition(.opacity)
                    }
                }
                names(k, dx)
            }
            .ignoresSafeArea()
        }
        .onAppear {
            out = true
            withAnimation(.easeIn(duration: 0.34)) { thread = 0 }
        }
        .task(id: dots) { await line() }
    }

    /// Neue PCs nacheinander zeigen, verschwundene gleich wegnehmen
    private func line() async {
        shown = shown.compactMap { s in dots.first { $0.id == s.id } }
        for d in dots where !shown.contains(where: { $0.id == d.id }) {
            if !shown.isEmpty {
                try? await Task.sleep(nanoseconds: (shown.count == 1 ? pace.first : pace.next) * 1_000_000)
                if Task.isCancelled { return }
            }
            shown.append(d)
        }
    }

    private func blob(_ d: Dot?, _ s: Spot, _ k: CGFloat, _ dx: CGFloat) -> some View {
        ZStack {
            RoundedRectangle(cornerRadius: s.r * k).fill(.black)
            if let d { content(d, k) } else if searching {
                ProgressView().tint(.white).scaleEffect(1.3)
            } else {
                Image(systemName: "questionmark").font(.system(size: 26 * k, weight: .medium)).foregroundStyle(.secondary)
            }
        }
        .frame(width: s.w * k, height: s.h * k)
        .clipShape(RoundedRectangle(cornerRadius: s.r * k))
        .position(x: s.x * k + dx, y: s.y * k)
    }

    @ViewBuilder private func content(_ d: Dot, _ k: CGFloat) -> some View {
        switch face {
        case .pick:
            Button { tap(d) } label: {
                ZStack {
                    Circle().strokeBorder(d.known ? Color.green : Color.white.opacity(0.16), lineWidth: 3).padding(3)
                    Image(systemName: d.laptop ? "laptopcomputer" : "desktopcomputer")
                        .font(.system(size: (shown.count > 1 ? 26 : 34) * k, weight: .light))
                }
                .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(d.name) \(d.sub)")
            .transition(.opacity)
        case .ask(_, let code):
            VStack(spacing: 14) {
                Text(d.name).font(.headline).lineLimit(1)
                HStack(spacing: 7 * k) {
                    ForEach(Array(code.enumerated()), id: \.offset) { _, c in
                        Text(String(c)).font(.system(size: 25 * k, weight: .semibold)).monospacedDigit()
                            .frame(width: 38 * k, height: 48 * k)
                            .background(Color.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 10 * k))
                    }
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Code " + code.map(String.init).joined(separator: " "))
                Text("Bestätige an diesem PC. Dort müssen dieselben Ziffern stehen.")
                    .font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
            }
            .padding(.horizontal, 18)
            .frame(width: Self.card.w * k, height: Self.card.h * k)
            .transition(.opacity)
        case .done:
            Image(systemName: "checkmark").font(.system(size: 34 * k, weight: .bold)).foregroundStyle(.black)
                .frame(width: 74 * k, height: 74 * k)
                .background(Color.green, in: Circle())
                .accessibilityLabel("Verbunden")
                .transition(.opacity)
        }
    }

    @ViewBuilder private func names(_ k: CGFloat, _ dx: CGFloat) -> some View {
        if chosen == nil {
            ForEach(Array(shown.enumerated()), id: \.element.id) { i, d in
                let s = Self.spot(i, of: shown.count), one = shown.count == 1
                VStack(spacing: 1) {
                    Text(d.name).font(one ? .title3.weight(.semibold) : .footnote.weight(.semibold))
                    Text(d.sub).font(one ? .footnote : .caption2).foregroundStyle(d.known ? Color.green : Color.secondary)
                }
                .lineLimit(1)
                .frame(width: (one ? 250 : shown.count == 2 ? 106 : 86) * k)
                .position(x: s.x * k + dx, y: (s.y + s.h / 2 + (one ? 24 : 20)) * k)
                .animation(row, value: shown.count)
                .transition(.opacity)
                .accessibilityHidden(true)   // steht schon am Kreis
            }
        }
    }
}

/// Aufploppen neben dem ersten Kreis: waechst um seine eigene Mitte
private struct Pop<V: View>: View {
    let calm: Bool
    /// Mitte des Kreises im Bild, 0…1
    let center: UnitPoint
    @ViewBuilder let view: V
    @State private var on = false

    var body: some View {
        view.scaleEffect(on ? 1 : 0.08, anchor: center)
            .opacity(on ? 1 : 0)
            .onAppear { withAnimation(calm ? .easeOut(duration: 0.2) : .spring(response: 0.37, dampingFraction: 0.56)) { on = true } }
    }
}

/// Faden zwischen Notch und Tropfen; wird er duenn genug, reisst er
private struct Neck: Shape {
    let from: CGFloat
    var to: CGFloat
    var x: CGFloat
    var width: CGFloat

    var animatableData: AnimatablePair<CGFloat, AnimatablePair<CGFloat, CGFloat>> {
        get { .init(to, .init(x, width)) }
        set { to = newValue.first; x = newValue.second.first; width = newValue.second.second }
    }

    func path(in _: CGRect) -> Path {
        var p = Path()
        let end = to + 10
        guard width > 2, end > from else { return p }
        let mid = (from + end) / 2, w = width / 2, wide = w + 12
        p.move(to: CGPoint(x: x - wide, y: from - 4))
        p.addQuadCurve(to: CGPoint(x: x - w, y: mid), control: CGPoint(x: x - w, y: from))
        p.addQuadCurve(to: CGPoint(x: x - wide, y: end), control: CGPoint(x: x - w, y: end - 4))
        p.addLine(to: CGPoint(x: x + wide, y: end))
        p.addQuadCurve(to: CGPoint(x: x + w, y: mid), control: CGPoint(x: x + w, y: end - 4))
        p.addQuadCurve(to: CGPoint(x: x + wide, y: from - 4), control: CGPoint(x: x + w, y: from))
        p.closeSubpath()
        return p
    }
}
