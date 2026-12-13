import SwiftUI

// League im Standby: Ready Check und Champion Select in der Bildsprache des Clients.
// Knopf, Ringe, Bann-Symbol und Positionen sind Original-Grafiken aus dem Client (Community Dragon, Assets.xcassets/Lol),
// Champion-Bilder von Data Dragon. Schrift: Beaufort ist nicht frei, daher Serif (New York) als Ersatz.

private enum Rift {
    static let gold = Color(red: 0.784, green: 0.667, blue: 0.431)      // #C8AA6E
    static let goldDark = Color(red: 0.471, green: 0.353, blue: 0.157)  // #785A28
    static let cream = Color(red: 0.941, green: 0.902, blue: 0.824)     // #F0E6D2
    static let teal = Color(red: 0.039, green: 0.784, blue: 0.725)      // #0AC8B9
    static let tealLight = Color(red: 0.804, green: 0.98, blue: 0.98)   // #CDFAFA
    static let bg = Color(red: 0.004, green: 0.039, blue: 0.075)        // #010A13
    static let slate = Color(red: 0.118, green: 0.137, blue: 0.157)     // #1E2328
    static let grey = Color(red: 0.627, green: 0.608, blue: 0.549)      // #A09B8C
    static let dimText = Color(red: 0.357, green: 0.353, blue: 0.337)   // #5B5A56

    static func title(_ size: CGFloat) -> Font { .system(size: size, weight: .bold, design: .serif) }
    static func body(_ size: CGFloat, _ w: Font.Weight = .semibold) -> Font { .system(size: size, weight: w) }
}

struct LeaguePage: View {
    @EnvironmentObject var n: NotchModel
    @StateObject private var model = LolModel()
    @StateObject private var champs: Champs = { let c = Champs(); c.locale = "en_US"; return c }()
    @State private var suggestion = 0

    var body: some View {
        GeometryReader { geo in
            ZStack {
                Rift.bg
                content(geo.size)
            }
        }
        .ignoresSafeArea()
        .task { await champs.load() }
        .task { await model.run(n) }
    }

    @ViewBuilder private func content(_ size: CGSize) -> some View {
        let s = model.state
        switch s.phase {
        case "ReadyCheck": readyCheck(s.ready, size)
        case "ChampSelect":
            if let sel = s.select { champSelect(sel, size) } else { status("Champion select", "Loading…") }
        case "Matchmaking": status("In queue", s.search.map { "\(clock($0.time))" + ($0.estimate > 0 ? "  ·  est. \(clock($0.estimate))" : "") } ?? "")
        default: status("League of Legends", s.phase == "InProgress" ? "Game in progress" : "Waiting for a match")
        }
    }

    private func clock(_ s: Double) -> String { String(format: "%d:%02d", Int(s) / 60, Int(s) % 60) }

    private func status(_ title: String, _ sub: String) -> some View {
        ZStack {
            Image("Lol/blue-background-backlight-bg").resizable().scaledToFill().opacity(0.9)
            VStack(spacing: 10) {
                Text(title.uppercased()).font(Rift.title(26)).tracking(2).foregroundStyle(Rift.cream)
                Text(sub).font(Rift.body(18)).monospacedDigit().foregroundStyle(Rift.grey)
            }
        }
    }

    // MARK: Ready Check

    private func readyCheck(_ r: LolState.Ready?, _ size: CGSize) -> some View {
        let left = max(0, 12 - Int((r?.elapsed ?? 0).rounded()))
        let answered = r.map { $0.response != "None" } ?? false
        let ring = min(size.height * 0.62, 230)
        return ZStack {
            Image("Lol/blue-background-backlight-bg").resizable().scaledToFill()
                .frame(width: size.width * 0.45).frame(maxWidth: .infinity, alignment: .leading).clipped()
            RadialGradient(colors: [.clear, Rift.bg], center: UnitPoint(x: 0.3, y: 0.5), startRadius: ring * 0.4, endRadius: size.width * 0.5)
            StandbySafe {
                HStack(spacing: 30) {
                    VStack(spacing: 10) {
                        ZStack {
                            Image("Lol/ring-splash-dashed").resizable().scaledToFit().opacity(0.8)
                            Circle().stroke(Rift.slate, lineWidth: 3).padding(ring * 0.06)
                            Circle().trim(from: 0, to: CGFloat(left) / 12)
                                .stroke(Rift.gold, style: StrokeStyle(lineWidth: 3, lineCap: .round))
                                .rotationEffect(.degrees(-90)).padding(ring * 0.06)
                                .animation(.linear(duration: 0.6), value: left)
                            VStack(spacing: 6) {
                                Text(answered ? (r?.response == "Accepted" ? "ACCEPTED" : "DECLINED") : "MATCH FOUND")
                                    .font(Rift.title(16)).tracking(1.6).foregroundStyle(Rift.cream)
                                Text(answered ? "…" : "\(left)").font(Rift.title(70)).foregroundStyle(Rift.cream).monospacedDigit()
                            }
                        }
                        .frame(width: ring, height: ring)
                    }
                    .frame(maxWidth: .infinity)
                    VStack(spacing: 18) {
                        if answered {
                            Text(r?.response == "Accepted" ? "Waiting for other players" : "")
                                .font(Rift.body(16)).tracking(1).foregroundStyle(Rift.grey)
                        } else {
                            ClientButton(title: "Accept!", image: "Lol/button-lockin-hover", width: 230) { Task { await model.send(n, "accept") } }
                            Button { Task { await model.send(n, "decline") } } label: {
                                Text("DECLINE").font(Rift.body(15)).tracking(2).foregroundStyle(Rift.grey).padding(10)
                            }.buttonStyle(.plain)
                        }
                    }
                    .frame(maxWidth: .infinity)
                }
            }
        }
    }

    // MARK: Champion Select

    /// Vorschlaege zum senkrechten Durchwischen: zuerst, was ich schon vorgewaehlt habe, dann die waehlbaren nach Namen
    private func suggestions(_ s: LolState.Select) -> [Int] {
        let all = (s.choices ?? []).sorted { (champs.byID[$0]?.name ?? "") < (champs.byID[$1]?.name ?? "") }
        let mine = s.my.first { $0.cell == s.me }
        let first = [s.action?.champ ?? 0, mine?.champ ?? 0, mine?.intent ?? 0].first { $0 > 0 }
        return first.map { f in [f] + all.filter { $0 != f } } ?? all
    }

    private func champSelect(_ s: LolState.Select, _ size: CGSize) -> some View {
        let list = suggestions(s)
        let current = model.chosen ?? list.first ?? 0
        let ban = s.action?.kind == "ban"
        let ring = min(size.height * 0.46, 170)
        return ZStack {
            // Splash des gewaehlten Champions, dunkel und leicht weich, nach rechts abgedunkelt
            AsyncImage(url: champs.splash(current)) { $0.resizable().scaledToFill() } placeholder: { Rift.bg }
                .frame(width: size.width, height: size.height).clipped()
                .blur(radius: 2).brightness(-0.55).saturation(0.9)
            LinearGradient(stops: [.init(color: Rift.bg.opacity(0.2), location: 0), .init(color: Rift.bg.opacity(0.85), location: 0.55), .init(color: Rift.bg, location: 1)],
                           startPoint: .leading, endPoint: .trailing)
            StandbySafe {
                HStack(spacing: 24) {
                    VStack(spacing: 6) {
                        Text(header(s).uppercased()).font(Rift.title(15)).tracking(1.6).foregroundStyle(Rift.cream)
                        Text("\(Int(s.left.rounded()))").font(Rift.body(38, .bold)).monospacedDigit().foregroundStyle(Rift.cream)
                        ChampRing(url: champs.splash(current), size: ring)
                            .gesture(DragGesture(minimumDistance: 20).onEnded { g in
                                guard s.action != nil, list.count > 1, abs(g.translation.height) > abs(g.translation.width) else { return }
                                let i = list.firstIndex(of: current) ?? 0
                                let next = list[(i + (g.translation.height < 0 ? 1 : list.count - 1)) % list.count]
                                model.pick(n, next)
                            })
                        Text(champs.byID[current]?.name ?? "").font(Rift.body(15)).foregroundStyle(Rift.grey)
                        if s.action != nil {
                            ClientButton(title: ban ? "Ban" : "Lock in", image: ban ? "Lol/button-ban" : "Lol/button-lockin", width: 180) { model.lock(n) }
                                .disabled(current == 0 || model.busy)
                        }
                    }
                    .frame(maxWidth: .infinity)
                    team(s)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
    }

    private func header(_ s: LolState.Select) -> String {
        switch (s.action?.kind ?? "", s.timer) {
        case ("ban", _): return "Ban a champion!"
        case ("pick", _): return "Choose your champion!"
        case (_, "PLANNING"): return "Declare your champion!"
        case (_, "FINALIZATION"): return "Finalize your loadout"
        case (_, "GAME_STARTING"): return "Game starting"
        default: return "Waiting for others"
        }
    }

    private func team(_ s: LolState.Select) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 6) {
                ForEach(Array(s.myBans.enumerated()), id: \.offset) { _, id in banTile(id) }
                if s.myBans.isEmpty { ForEach(0..<3, id: \.self) { _ in banTile(0) } }
            }
            .padding(.bottom, 4)
            ForEach(s.my, id: \.cell) { p in
                let me = p.cell == s.me
                let id = p.champ > 0 ? p.champ : p.intent
                HStack(spacing: 10) {
                    AsyncImage(url: champs.icon(id)) { $0.resizable().scaledToFill() } placeholder: { Rift.slate }
                        .frame(width: 38, height: 38).clipShape(Circle())
                        .overlay(Circle().stroke(me ? Rift.gold : Rift.goldDark, lineWidth: 1))
                        .shadow(color: me ? Rift.gold.opacity(0.6) : .clear, radius: 6)
                        .opacity(p.champ > 0 || me ? 1 : 0.6)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(id > 0 ? (champs.byID[id]?.name ?? "…") : (me ? "Picking…" : "Choosing…"))
                            .font(Rift.body(16)).foregroundStyle(me ? Rift.teal : p.champ > 0 ? Rift.cream : Rift.dimText).lineLimit(1)
                        HStack(spacing: 4) {
                            if !p.pos.isEmpty { Image("Lol/position-\(p.pos)").resizable().frame(width: 12, height: 12).opacity(0.85) }
                            Text(position(p.pos) + (me ? " · You" : "")).font(Rift.body(12, .medium)).foregroundStyle(Rift.grey)
                        }
                    }
                }
                .frame(height: 40)
                .padding(.leading, me ? 8 : 0)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(me ? LinearGradient(colors: [Rift.teal.opacity(0.16), .clear], startPoint: .leading, endPoint: .trailing) : nil)
                .overlay(alignment: .leading) { if me { Rectangle().fill(Rift.teal).frame(width: 2) } }
                .padding(.leading, me ? -8 : 0)
            }
        }
    }

    private func banTile(_ id: Int) -> some View {
        ZStack {
            if id > 0 {
                AsyncImage(url: champs.icon(id)) { $0.resizable().scaledToFill() } placeholder: { Rift.slate }
                    .saturation(0).brightness(-0.35)
                Image("Lol/cs_banicon").resizable().scaledToFit().padding(5)
            } else {
                Rift.slate
            }
        }
        .frame(width: 30, height: 30).clipped()
        .overlay(Rectangle().stroke(Color(red: 0.235, green: 0.235, blue: 0.255), lineWidth: 1))
    }

    private func position(_ p: String) -> String {
        ["top": "Top", "jungle": "Jungle", "middle": "Mid", "bottom": "Bottom", "utility": "Support"][p] ?? ""
    }
}

/// Champion im goldenen Doppelring des Clients (Ringhaelften links, gespiegelt rechts)
private struct ChampRing: View {
    let url: URL?
    let size: CGFloat

    var body: some View {
        ZStack {
            AsyncImage(url: url) { $0.resizable().scaledToFill() } placeholder: { Rift.slate }
                .frame(width: size * 0.84, height: size * 0.84).clipShape(Circle())
            HStack(spacing: 0) {
                Image("Lol/ring-splash-outer-left").resizable().frame(width: size * 0.18)
                Spacer(minLength: 0)
                Image("Lol/ring-splash-outer-left").resizable().frame(width: size * 0.18).scaleEffect(x: -1)
            }
            .padding(.horizontal, -size * 0.03)
            HStack(spacing: 0) {
                Image("Lol/ring-splash-inner-left").resizable().frame(width: size * 0.17)
                Spacer(minLength: 0)
                Image("Lol/ring-splash-inner-left").resizable().frame(width: size * 0.17).scaleEffect(x: -1)
            }
            .padding(.vertical, size * 0.05).padding(.horizontal, size * 0.02)
        }
        .frame(width: size, height: size)
        .animation(.easeInOut(duration: 0.25), value: url)
    }
}

/// Knopf aus der Original-Grafik des Clients mit Beschriftung
private struct ClientButton: View {
    let title: String
    let image: String
    let width: CGFloat
    let action: () -> Void
    @Environment(\.isEnabled) private var enabled

    var body: some View {
        Button(action: action) {
            ZStack {
                Image(image).resizable()
                Text(title.uppercased()).font(Rift.title(width * 0.1)).tracking(1.4).foregroundStyle(Rift.tealLight)
                    .padding(.bottom, width * 0.05)
            }
            .frame(width: width, height: width * 0.33)
            .opacity(enabled ? 1 : 0.45)
        }
        .buttonStyle(.plain)
    }
}
