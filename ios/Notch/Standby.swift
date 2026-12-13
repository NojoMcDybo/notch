import CoreMotion
import EventKit
import SwiftUI
import UIKit

// Standby: quer am Ladekabel wie Apples StandBy, mit Seiten vom PC (Musik, Glukose, Fokus, League).
// Seitlich wischen = naechste Seite, senkrecht auf einer Kachel = naechste Kachel. Alle Texte englisch.
// Ruhestufen: wach -> gedimmt (nachgebautes Always-On) -> schwarz. Wecken: Antippen, Stoss, PC-Ereignis, Hinschauen (Test).

// MARK: Daten vom PC (GET standby, iphone.rs)

struct StandbyData: Decodable {
    var media: Media?
    var activities: [Act] = []
    var lol: String?

    struct Media: Decodable, Equatable {
        var title: String
        var artist: String
        var album: String
        var playing: Bool
        var position: Double
        var duration: Double
        var key: String
    }
    struct Chart: Decodable { var low: Double; var high: Double; var points: [[Double]] }
    struct Act: Decodable, Identifiable {
        var id: String
        var title: String
        var subtitle: String?
        var value: String?
        var unit: String?
        var trend: String?
        var delta: Double?
        var chart: Chart?
        var alert: Bool?
        var progress: Double?
        var ends_at: Double?
        var pomo: Pomo?
        var expired: Bool?
    }
    struct Pomo: Decodable { var phase: String? }

    var glucose: Act? { activities.first { $0.chart != nil && !($0.chart?.points.isEmpty ?? true) } }
    var focus: Act? { activities.first { $0.pomo != nil || $0.id == "timer" } }
    var leagueLive: Bool { ["Matchmaking", "ReadyCheck", "ChampSelect"].contains(lol ?? "") }
}

// MARK: Lyrics (LRCLIB, frei und ohne Schluessel; geschickt werden nur Titel, Kuenstler, Album, Laenge)

struct LyricLine: Equatable { let t: Double; let text: String }

enum Lyrics {
    static func load(_ m: StandbyData.Media) async -> [LyricLine] {
        struct R: Decodable { var syncedLyrics: String? }
        func get(_ path: String, _ items: [URLQueryItem]) async -> Data? {
            var c = URLComponents(string: "https://lrclib.net/api/" + path)!
            c.queryItems = items
            guard let u = c.url, let (d, r) = try? await URLSession.shared.data(from: u), (r as? HTTPURLResponse)?.statusCode == 200 else { return nil }
            return d
        }
        let base = [URLQueryItem(name: "track_name", value: m.title), URLQueryItem(name: "artist_name", value: m.artist)]
        if m.duration > 0, let d = await get("get", base + [URLQueryItem(name: "album_name", value: m.album), URLQueryItem(name: "duration", value: String(Int(m.duration.rounded())))]),
           let s = (try? JSONDecoder().decode(R.self, from: d))?.syncedLyrics {
            return parse(s)
        }
        // Album oder Laenge passen nicht genau: Suche, erster Treffer mit Zeitmarken
        if let d = await get("search", base), let list = try? JSONDecoder().decode([R].self, from: d),
           let s = list.compactMap(\.syncedLyrics).first {
            return parse(s)
        }
        return []
    }

    /// "[01:12.34] Text" -> (72.34, "Text"); leere Zeilen bleiben als Pause stehen
    static func parse(_ s: String) -> [LyricLine] {
        s.split(separator: "\n").compactMap { raw in
            let line = String(raw)
            guard line.hasPrefix("["), let close = line.firstIndex(of: "]") else { return nil }
            let stamp = line[line.index(after: line.startIndex)..<close].split(separator: ":")
            guard stamp.count == 2, let m = Double(stamp[0]), let sec = Double(stamp[1]) else { return nil }
            return LyricLine(t: m * 60 + sec, text: line[line.index(after: close)...].trimmingCharacters(in: .whitespaces))
        }
    }
}

// MARK: Modell

@MainActor final class StandbyModel: ObservableObject {
    enum Stage { case awake, dim, off }

    @Published var data = StandbyData()
    @Published var cover: UIImage?
    @Published var lyrics: [LyricLine] = []
    @Published var fetchedAt = Date()
    @Published var reachable = true
    @Published var stage: Stage = .awake
    @Published var page = "clock"
    @Published var lastWake = "—"
    @Published var shift = CGSize.zero

    private var coverKey = ""
    private var lastInput = Date()
    private var lastShift = Date()
    private var savedBrightness: CGFloat?
    private var lastLol = ""
    private var lastGlucoseAlarm = ""
    private var alerting = Set<String>()
    private let motion = CMMotionManager()
    private var lowpass = 0.0
    let gaze = GazeDetector()

    static let dimAfter: TimeInterval = 20
    static let offAfter: TimeInterval = 300

    var night: Bool { let h = Calendar.current.component(.hour, from: Date()); return h >= 22 || h < 7 }

    /// geschaetzte Position im Stueck (der PC meldet sie nur alle 1-2 s)
    func position(at now: Date) -> Double {
        guard let m = data.media else { return 0 }
        return m.playing ? m.position + now.timeIntervalSince(fetchedAt) : m.position
    }

    func enter() {
        savedBrightness = UIScreen.main.brightness
        UIApplication.shared.isIdleTimerDisabled = true
        UIDevice.current.isBatteryMonitoringEnabled = true
        wake("Open")
        startMotion()
        if UserDefaults.standard.bool(forKey: "standby.gaze") {
            gaze.onLook = { [weak self] in self?.wake("Gaze") }
            gaze.start()
        }
    }

    func leave() {
        motion.stopAccelerometerUpdates()
        gaze.stop()
        if let b = savedBrightness { UIScreen.main.brightness = b }
        UIApplication.shared.isIdleTimerDisabled = UserDefaults.standard.string(forKey: "role") == "dock"
    }

    func wake(_ reason: String) {
        lastInput = Date()
        lastWake = reason
        guard stage != .awake else { return }
        stage = .awake
        shift = .zero
        UIScreen.main.brightness = savedBrightness ?? 0.6
    }

    /// Antippen oder Wischen haelt wach
    func touched() { wake("Touch") }

    private func tick() {
        let idle = Date().timeIntervalSince(lastInput)
        let want: Stage = idle > Self.offAfter ? .off : idle > Self.dimAfter ? .dim : .awake
        if want != stage {
            stage = want
            UIScreen.main.brightness = want == .awake ? (savedBrightness ?? 0.6) : want == .dim ? 0.08 : 0
        }
        // gegen Einbrennen: gedimmt wandert alles jede Minute ein paar Punkte
        if stage == .dim, Date().timeIntervalSince(lastShift) > 60 {
            lastShift = Date()
            shift = CGSize(width: .random(in: -6...6), height: .random(in: -5...5))
        }
    }

    private func startMotion() {
        guard motion.isAccelerometerAvailable, !motion.isAccelerometerActive else { return }
        motion.accelerometerUpdateInterval = 1.0 / 20
        motion.startAccelerometerUpdates(to: .main) { [weak self] d, _ in
            guard let self, let a = d?.acceleration else { return }
            let mag = (a.x * a.x + a.y * a.y + a.z * a.z).squareRoot()
            let jolt = abs(mag - self.lowpass)
            self.lowpass = self.lowpass == 0 ? mag : self.lowpass * 0.9 + mag * 0.1
            let threshold = UserDefaults.standard.object(forKey: "standby.tap") as? Double ?? 0.035
            if jolt > threshold { self.wake("Tap") }
        }
    }

    /// Fragt den PC ab, solange der Standby offen ist
    func run(_ n: NotchModel) async {
        while !Task.isCancelled {
            if let d = try? await n.api("standby"), let new = try? JSONDecoder().decode(StandbyData.self, from: d) {
                reachable = true
                events(new)
                data = new
                fetchedAt = Date()
                if let m = new.media, m.key != coverKey {
                    coverKey = m.key
                    cover = (try? await n.api("standby/cover")).flatMap(UIImage.init(data:))
                    lyrics = []
                    let track = m
                    Task { let l = await Lyrics.load(track); if self.coverKey == track.key { self.lyrics = l } }
                }
            } else {
                reachable = false
            }
            tick()
            try? await Task.sleep(nanoseconds: 1_500_000_000)
        }
    }

    /// PC-Ereignisse, die das Display wecken und die passende Seite zeigen
    private func events(_ new: StandbyData) {
        let lol = new.lol ?? ""
        if lol != lastLol, ["ReadyCheck", "ChampSelect"].contains(lol) {
            page = "league"
            wake("League")
        }
        lastLol = lol
        // Meldungen, bei denen die Notch aufklappt (fertiger Download, Anruf, Timer …), wecken auch hier
        let now = Set(new.activities.filter { $0.alert == true }.map(\.id))
        if !now.subtracting(alerting).isEmpty { wake("PC") }
        alerting = now
        if let g = new.glucose, let c = g.chart, let v = c.points.last?.last, v < c.low || v > c.high {
            let key = "\(c.points.last?.first ?? 0)"
            if key != lastGlucoseAlarm {
                lastGlucoseAlarm = key
                page = "glucose"
                wake("Glucose")
            }
        }
    }

    func media(_ n: NotchModel, _ action: String) {
        Task { _ = try? await n.api("media/" + action, post: true) }
    }
}

// MARK: Ansicht

struct StandbyView: View {
    @EnvironmentObject var n: NotchModel
    @StateObject private var m = StandbyModel()
    @Environment(\.dismiss) private var dismiss

    private var pages: [String] {
        var p = ["clock"]
        if m.data.media != nil { p.append("music") }
        if m.data.glucose != nil { p.append("glucose") }
        if m.data.focus != nil { p.append("focus") }
        if m.data.leagueLive { p.append("league") }
        return p
    }

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            TabView(selection: $m.page) {
                ForEach(pages, id: \.self) { p in
                    page(p).tag(p)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
            .ignoresSafeArea()
            .offset(m.shift)
            .opacity(m.stage == .off ? 0 : 1)
            .overlay {
                // gedimmt: alles dunkler, nachts rot wie Apples Nachtmodus
                if m.stage == .dim {
                    Color.black.opacity(0.55).ignoresSafeArea().allowsHitTesting(false)
                    if m.night { Color.red.blendMode(.multiply).ignoresSafeArea().allowsHitTesting(false) }
                }
            }
            if !m.reachable {
                Circle().fill(Color.gray).frame(width: 7, height: 7)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topTrailing).padding(14)
            }
        }
        .statusBarHidden(true)
        .persistentSystemOverlays(.hidden)
        .preferredColorScheme(.dark)
        .simultaneousGesture(TapGesture().onEnded { m.touched() })
        .simultaneousGesture(DragGesture(minimumDistance: 5).onChanged { _ in m.touched() })
        .onLongPressGesture(minimumDuration: 1.2) { dismiss() }
        // vom Strom genommen: zurueck ins Menue (wie Apples StandBy)
        .onReceive(NotificationCenter.default.publisher(for: UIDevice.batteryStateDidChangeNotification)) { _ in
            if UIDevice.current.batteryState == .unplugged { dismiss() }
        }
        .onChange(of: pages) { p in if !p.contains(m.page) { m.page = "clock" } }
        .task { await m.run(n) }
        .onAppear { m.enter() }
        .onDisappear { m.leave() }
    }

    @ViewBuilder private func page(_ p: String) -> some View {
        switch p {
        case "music": MusicPage(m: m)
        case "glucose": GlucosePage(act: m.data.glucose, dim: m.stage != .awake)
        case "focus": FocusPage(act: m.data.focus)
        case "league": LeaguePage()
        default: ClockPage(m: m)
        }
    }
}

/// Inhalt im sicheren Bereich des Fensters (Insel, Notch und Ecken je Modell); die Seiten selbst laufen bis an den Rand.
/// Quer liegt die Insel links oder rechts, daher beide Seiten mit dem groesseren Abstand.
struct StandbySafe<C: View>: View {
    @ViewBuilder var content: C
    var body: some View {
        GeometryReader { _ in
            let i = (UIApplication.shared.connectedScenes.first as? UIWindowScene)?.keyWindow?.safeAreaInsets ?? .zero
            let side = max(i.left, i.right, 24)
            content
                .padding(.horizontal, side + 8)
                .padding(.top, max(i.top, 16)).padding(.bottom, max(i.bottom, 16))
        }
    }
}

/// Kachel, die man senkrecht weiterwischt
private struct VerticalPager<C: View>: View {
    let count: Int
    @Binding var index: Int
    @ViewBuilder let content: (Int) -> C

    var body: some View {
        content(min(index, max(count - 1, 0)))
            .id(index)
            .transition(.asymmetric(insertion: .move(edge: .bottom).combined(with: .opacity), removal: .move(edge: .top).combined(with: .opacity)))
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 24).onEnded { g in
                guard count > 1, abs(g.translation.height) > abs(g.translation.width) else { return }
                withAnimation(.spring(response: 0.4, dampingFraction: 0.85)) {
                    index = (index + (g.translation.height < 0 ? 1 : count - 1)) % count
                }
            })
    }
}

// MARK: Uhr + Kachel

struct AnalogClock: View {
    var dim = false
    var tint: Color = .white

    var body: some View {
        TimelineView(.periodic(from: .now, by: dim ? 30 : 1)) { ctx in
            Canvas { g, size in
                let r = min(size.width, size.height) / 2
                let c = CGPoint(x: size.width / 2, y: size.height / 2)
                func pt(_ deg: Double, _ len: CGFloat) -> CGPoint {
                    let a = CGFloat(deg * .pi / 180)
                    return CGPoint(x: c.x + CGFloat(Darwin.sin(Double(a))) * len, y: c.y - CGFloat(Darwin.cos(Double(a))) * len)
                }
                for i in 0..<60 {
                    let big = i % 5 == 0
                    var p = Path()
                    p.move(to: pt(Double(i) * 6, r * 0.97))
                    p.addLine(to: pt(Double(i) * 6, r * (big ? 0.87 : 0.91)))
                    g.stroke(p, with: .color(big ? tint : tint.opacity(0.35)), style: StrokeStyle(lineWidth: big ? 3 : 2, lineCap: .round))
                }
                for h in 1...12 {
                    g.draw(Text("\(h)").font(.system(size: r * 0.26, weight: .semibold, design: .rounded)).foregroundColor(tint), at: pt(Double(h) * 30, r * 0.68))
                }
                let cal = Calendar.current.dateComponents([.hour, .minute, .second, .nanosecond], from: ctx.date)
                let s = Double(cal.second ?? 0)
                let mi = Double(cal.minute ?? 0) + s / 60
                let ho = Double((cal.hour ?? 0) % 12) + mi / 60
                func hand(_ deg: Double, _ len: CGFloat, _ w: CGFloat, _ col: Color) {
                    var p = Path(); p.move(to: c); p.addLine(to: pt(deg, len))
                    g.stroke(p, with: .color(col), style: StrokeStyle(lineWidth: w, lineCap: .round))
                }
                hand(ho * 30, r * 0.5, 7, tint)
                hand(mi * 6, r * 0.8, 5, tint)
                if !dim {
                    hand(s * 6, r * 0.88, 1.6, .orange)
                    g.fill(Path(ellipseIn: CGRect(x: c.x - 5, y: c.y - 5, width: 10, height: 10)), with: .color(.orange))
                }
            }
        }
        .aspectRatio(1, contentMode: .fit)
    }
}

private struct ClockPage: View {
    @ObservedObject var m: StandbyModel
    @State private var tile = 0
    @StateObject private var cal = CalendarSource()

    var body: some View {
        StandbySafe {
            HStack(spacing: 24) {
                AnalogClock(dim: m.stage != .awake, tint: m.stage != .awake && m.night ? Color(red: 1, green: 0.42, blue: 0.37) : .white)
                    .padding(.vertical, 6)
                VerticalPager(count: 3, index: $tile) { i in
                    Group {
                        switch i {
                        case 0: CalendarTile(cal: cal)
                        case 1: BatteryTile()
                        default: GlucoseTile(act: m.data.glucose)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        .task { await cal.load() }
    }
}

@MainActor final class CalendarSource: ObservableObject {
    struct Item: Identifiable { let id: String; let start: Date; let end: Date; let title: String; let color: Color; let allDay: Bool }
    @Published var label = "Today"
    @Published var items: [Item] = []
    @Published var denied = false
    private let store = EKEventStoreBox.store

    func load() async {
        let ok: Bool
        if #available(iOS 17.0, *) {
            ok = (try? await store.requestFullAccessToEvents()) ?? false
        } else {
            ok = (try? await store.requestAccess(to: .event)) ?? false
        }
        guard ok else { denied = true; return }
        let cal = Calendar.current
        let now = Date()
        let endToday = cal.startOfDay(for: now).addingTimeInterval(86400)
        func events(_ from: Date, _ to: Date) -> [EKEvent] {
            store.events(matching: store.predicateForEvents(withStart: from, end: to, calendars: nil))
                .filter { $0.endDate > now }.sorted { $0.startDate < $1.startDate }
        }
        var list = events(now, endToday)
        label = "Today"
        if list.isEmpty { list = events(endToday, endToday.addingTimeInterval(86400)); label = "Tomorrow" }
        items = list.prefix(3).map {
            Item(id: $0.eventIdentifier ?? UUID().uuidString, start: $0.startDate, end: $0.endDate, title: $0.title ?? "",
                 color: Color(cgColor: $0.calendar.cgColor), allDay: $0.isAllDay)
        }
    }
}

enum EKEventStoreBox { static let store = EKEventStore() }

private struct CalendarTile: View {
    @ObservedObject var cal: CalendarSource
    private let fmt: DateFormatter = { let f = DateFormatter(); f.locale = Locale(identifier: "en_GB"); f.dateFormat = "HH:mm"; return f }()

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(cal.label.uppercased()).font(.system(size: 15, weight: .semibold)).foregroundStyle(.secondary)
            if cal.denied {
                Text("Allow calendar access in Settings").font(.system(size: 20, weight: .semibold)).foregroundStyle(.secondary)
            } else if cal.items.isEmpty {
                Text("No events").font(.system(size: 30, weight: .semibold)).foregroundStyle(.secondary)
            }
            ForEach(cal.items) { e in
                HStack(spacing: 8) {
                    RoundedRectangle(cornerRadius: 2).fill(e.color).frame(width: 4)
                    VStack(alignment: .leading, spacing: 0) {
                        Text(e.allDay ? "All day" : "\(fmt.string(from: e.start))–\(fmt.string(from: e.end))")
                            .font(.system(size: 26, weight: .semibold)).monospacedDigit()
                        Text(e.title).font(.system(size: 24, weight: .medium)).lineLimit(1)
                    }
                    .foregroundStyle(e.color)
                }
                .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

private struct BatteryTile: View {
    @State private var level = UIDevice.current.batteryLevel
    @State private var state = UIDevice.current.batteryState

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(state == .full ? "CHARGED" : state == .charging ? "CHARGING" : "BATTERY")
                .font(.system(size: 15, weight: .semibold)).foregroundStyle(.secondary)
            Text(level < 0 ? "–" : "\(Int((level * 100).rounded()))%")
                .font(.system(size: 110, weight: .bold, design: .rounded)).monospacedDigit().minimumScaleFactor(0.5)
            Image(systemName: state == .charging || state == .full ? "bolt.fill" : "battery.75")
                .font(.system(size: 30, weight: .semibold)).foregroundStyle(Color.green)
        }
        .onReceive(NotificationCenter.default.publisher(for: UIDevice.batteryLevelDidChangeNotification)) { _ in level = UIDevice.current.batteryLevel }
        .onReceive(NotificationCenter.default.publisher(for: UIDevice.batteryStateDidChangeNotification)) { _ in state = UIDevice.current.batteryState }
    }
}

private let arrows = ["up2": "⇈", "up": "↑", "up45": "↗", "flat": "→", "down45": "↘", "down": "↓", "down2": "⇊"]
private let bgOK = Color(red: 0.96, green: 0.96, blue: 0.97)
private let bgHigh = Color(red: 0.93, green: 0.74, blue: 0.34)
private let bgLow = Color(red: 1, green: 0.47, blue: 0.44)
private let bgStale = Color(red: 0.56, green: 0.60, blue: 0.61)

private struct GlucoseTile: View {
    let act: StandbyData.Act?
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("GLUCOSE").font(.system(size: 15, weight: .semibold)).foregroundStyle(.secondary)
            if let a = act {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(a.value ?? "–").font(.system(size: 110, weight: .semibold)).monospacedDigit().minimumScaleFactor(0.5)
                    Text(arrows[a.trend ?? ""] ?? "").font(.system(size: 44, weight: .semibold))
                }
                Text(a.unit ?? "mg/dL").font(.system(size: 18, weight: .medium)).foregroundStyle(.secondary)
            } else {
                Text("No data").font(.system(size: 30, weight: .semibold)).foregroundStyle(.secondary)
            }
        }
    }
}

// MARK: Musik

private struct MusicPage: View {
    @ObservedObject var m: StandbyModel
    @EnvironmentObject var n: NotchModel
    @State private var controls = false

    var body: some View {
        GeometryReader { geo in
            ZStack {
                // punktgespiegeltes Cover, stark weichgezeichnet
                if let c = m.cover {
                    Image(uiImage: c).resizable().scaledToFill()
                        .frame(width: geo.size.width, height: geo.size.height)
                        .rotationEffect(.degrees(180))
                        .scaleEffect(1.35)
                        .blur(radius: 60)
                        .saturation(1.4)
                        .brightness(-0.3)
                        .clipped()
                }
                LinearGradient(colors: [.black.opacity(0.1), .black.opacity(0.45)], startPoint: .leading, endPoint: .trailing)
                StandbySafe {
                    HStack(spacing: 28) {
                        coverView.frame(width: min(geo.size.height * 0.72, geo.size.width * 0.36))
                        Group {
                            if controls || m.lyrics.isEmpty { controlView } else { lyricsView }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                        .onTapGesture { if !m.lyrics.isEmpty { withAnimation(.easeInOut(duration: 0.25)) { controls.toggle() } } }
                    }
                }
            }
        }
        .ignoresSafeArea()
    }

    private var coverView: some View {
        Group {
            if let c = m.cover { Image(uiImage: c).resizable().scaledToFill() } else { Color.white.opacity(0.08).overlay(Image(systemName: "music.note").font(.largeTitle).foregroundStyle(.secondary)) }
        }
        .aspectRatio(1, contentMode: .fit)
        .clipShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
        .shadow(color: .black.opacity(0.5), radius: 18, y: 10)
    }

    private var lyricsView: some View {
        TimelineView(.periodic(from: .now, by: 0.25)) { ctx in
            let pos = m.position(at: ctx.date)
            let idx = m.lyrics.lastIndex { $0.t <= pos + 0.2 } ?? -1
            VStack(alignment: .leading, spacing: 8) {
                line(idx - 1, now: false)
                line(idx, now: true)
                line(idx + 1, now: false)
            }
            .animation(.easeInOut(duration: 0.3), value: idx)
        }
    }

    private func line(_ i: Int, now: Bool) -> some View {
        let t = m.lyrics.indices.contains(i) ? m.lyrics[i].text : ""
        return Text(t.isEmpty ? (now ? "♪" : " ") : t)
            .font(.system(size: now ? 34 : 24, weight: .bold))
            .foregroundStyle(.white.opacity(now ? 1 : 0.32))
            .lineLimit(2).minimumScaleFactor(0.7)
    }

    private var controlView: some View {
        let md = m.data.media
        return TimelineView(.periodic(from: .now, by: 1)) { ctx in
            let pos = min(m.position(at: ctx.date), md?.duration ?? 0)
            VStack(alignment: .leading, spacing: 6) {
                Text(md?.title ?? "").font(.system(size: 32, weight: .bold)).lineLimit(1)
                Text(md?.artist ?? "").font(.system(size: 20, weight: .semibold)).foregroundStyle(.white.opacity(0.7)).lineLimit(1)
                if let d = md?.duration, d > 0 {
                    ProgressView(value: pos, total: d).tint(.white.opacity(0.85)).padding(.top, 10)
                    HStack { Text(clock(pos)); Spacer(); Text("−" + clock(d - pos)) }
                        .font(.system(size: 13, weight: .medium)).monospacedDigit().foregroundStyle(.white.opacity(0.6))
                }
                HStack(spacing: 44) {
                    button("backward.fill", "prev")
                    button(md?.playing == true ? "pause.fill" : "play.fill", "toggle", size: 46)
                    button("forward.fill", "next")
                }
                .padding(.top, 8)
            }
        }
    }

    private func button(_ icon: String, _ action: String, size: CGFloat = 34) -> some View {
        Button { m.media(n, action) } label: { Image(systemName: icon).font(.system(size: size)).foregroundStyle(.white) }
            .buttonStyle(.plain)
    }

    private func clock(_ s: Double) -> String { let v = max(0, Int(s)); return String(format: "%d:%02d", v / 60, v % 60) }
}

// MARK: Glukose (wie die Verlaufsansicht der Notch, src/glucose.ts)

private struct GlucosePage: View {
    let act: StandbyData.Act?
    let dim: Bool
    @State private var range = 1
    private let ranges = [3, 6, 12, 24]

    var body: some View {
        StandbySafe {
            if let a = act, let c = a.chart {
                let last = c.points.last
                let v = last?.last ?? 0
                let age = Date().timeIntervalSince1970 * 1000 - (last?.first ?? 0)
                let stale = age > 12 * 60_000 || a.expired == true
                let col = stale ? bgStale : v < c.low ? bgLow : v > c.high ? bgHigh : bgOK
                HStack(spacing: 24) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(v < c.low ? "LOW" : v > c.high ? "HIGH" : "GLUCOSE").font(.system(size: 15, weight: .semibold)).tracking(1)
                            .foregroundStyle(v < c.low || v > c.high ? col : .secondary)
                        HStack(alignment: .firstTextBaseline, spacing: 10) {
                            Text(a.value ?? "\(Int(v))").font(.system(size: 120, weight: .semibold)).monospacedDigit().minimumScaleFactor(0.5)
                            if !stale { Text(arrows[a.trend ?? ""] ?? "").font(.system(size: 50, weight: .semibold)) }
                        }
                        .foregroundStyle(v < c.low || v > c.high || stale ? col : .white)
                        if let d = a.delta, !stale {
                            Text(String(format: "%+.0f %@", d, a.unit ?? "mg/dL")).font(.system(size: 22, weight: .medium)).foregroundStyle(.secondary)
                        }
                        Text(ago(age)).font(.system(size: 16)).foregroundStyle(.secondary)
                    }
                    VerticalPager(count: ranges.count, index: $range) { i in
                        VStack(alignment: .leading, spacing: 8) {
                            HStack(spacing: 3) {
                                ForEach(ranges.indices, id: \.self) { k in
                                    Text("\(ranges[k])h").font(.system(size: 12, weight: .medium))
                                        .padding(.horizontal, 9).padding(.vertical, 4)
                                        .background(k == i ? Color.white.opacity(0.16) : .clear, in: RoundedRectangle(cornerRadius: 7))
                                        .foregroundStyle(k == i ? .white : .secondary)
                                }
                            }
                            .padding(2).background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 9))
                            GlucoseGraph(chart: c, hours: ranges[i], stale: stale)
                        }
                    }
                }
            } else {
                Text("No glucose data").font(.system(size: 30, weight: .semibold)).foregroundStyle(.secondary)
            }
        }
    }

    private func ago(_ ms: Double) -> String {
        let m = Int(ms / 60_000)
        return m < 1 ? "just now" : "\(m) min ago"
    }
}

private struct GlucoseGraph: View {
    let chart: StandbyData.Chart
    let hours: Int
    let stale: Bool

    var body: some View {
        Canvas { g, size in
            let now = Date().timeIntervalSince1970 * 1000
            let from = now - Double(hours) * 3_600_000
            let pts = chart.points.filter { $0.count == 2 && $0[0] >= from }
            let lo = min(40, (pts.map { $0[1] }.min() ?? 40)), hi = max(260, (pts.map { $0[1] }.max() ?? 260))
            let w = size.width - 30, h = size.height - 18
            func x(_ t: Double) -> CGFloat { CGFloat((t - from) / (now - from)) * w }
            func y(_ v: Double) -> CGFloat { h - CGFloat((v - lo) / (hi - lo)) * h }
            // Stundenlinien und Beschriftung
            for k in stride(from: hours, to: 0, by: -max(1, hours / 3)) {
                let t = now - Double(k) * 3_600_000
                var p = Path(); p.move(to: CGPoint(x: x(t), y: 0)); p.addLine(to: CGPoint(x: x(t), y: h))
                g.stroke(p, with: .color(.white.opacity(0.06)), lineWidth: 1)
                g.draw(Text("−\(k)h").font(.system(size: 10)).foregroundColor(.white.opacity(0.45)), at: CGPoint(x: x(t) + 12, y: h + 10))
            }
            for (v, col) in [(chart.high, Color(red: 0.93, green: 0.74, blue: 0.34)), (chart.low, Color(red: 1, green: 0.47, blue: 0.44))] {
                var p = Path(); p.move(to: CGPoint(x: 0, y: y(v))); p.addLine(to: CGPoint(x: w, y: y(v)))
                g.stroke(p, with: .color(col.opacity(0.55)), style: StrokeStyle(lineWidth: 1, dash: [3, 4]))
                g.draw(Text("\(Int(v))").font(.system(size: 10)).foregroundColor(col.opacity(0.85)), at: CGPoint(x: w + 15, y: y(v)))
            }
            for (i, p) in pts.enumerated() {
                let v = p[1]
                let col = v < chart.low ? bgLow : v > chart.high ? bgHigh : bgOK
                let r: CGFloat = i == pts.count - 1 ? 4.5 : 2.6
                g.fill(Path(ellipseIn: CGRect(x: x(p[0]) - r, y: y(v) - r, width: r * 2, height: r * 2)), with: .color(col.opacity(stale ? 0.45 : 1)))
            }
        }
    }
}

// MARK: Fokus (Pomodoro und Timer der Notch)

private struct FocusPage: View {
    let act: StandbyData.Act?

    var body: some View {
        StandbySafe {
            if let a = act {
                TimelineView(.periodic(from: .now, by: 1)) { ctx in
                    let left = a.ends_at.map { max(0, ($0 - ctx.date.timeIntervalSince1970 * 1000) / 1000) }
                    let breakPhase = a.pomo?.phase == "break"
                    let tint = breakPhase ? Color.green : Color.orange
                    HStack(spacing: 30) {
                        ZStack {
                            Circle().stroke(Color.white.opacity(0.12), lineWidth: 14)
                            Circle().trim(from: 0, to: CGFloat(a.progress ?? 0)).stroke(tint, style: StrokeStyle(lineWidth: 14, lineCap: .round)).rotationEffect(.degrees(-90))
                            Text(left.map { String(format: "%d:%02d", Int($0) / 60, Int($0) % 60) } ?? (a.value ?? ""))
                                .font(.system(size: 64, weight: .bold, design: .rounded)).monospacedDigit().minimumScaleFactor(0.5)
                        }
                        .padding(10)
                        .aspectRatio(1, contentMode: .fit)
                        VStack(alignment: .leading, spacing: 8) {
                            Text(a.pomo == nil ? "TIMER" : breakPhase ? "BREAK" : "FOCUS").font(.system(size: 15, weight: .semibold)).tracking(1).foregroundStyle(tint)
                            Text(a.title).font(.system(size: 34, weight: .bold)).lineLimit(2)
                            if let s = a.subtitle, !s.isEmpty { Text(s).font(.system(size: 20, weight: .medium)).foregroundStyle(.secondary).lineLimit(2) }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            }
        }
    }
}
