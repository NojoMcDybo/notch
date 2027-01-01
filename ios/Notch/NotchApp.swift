import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

@main
struct NotchApp: App {
    @StateObject private var notch = NotchModel.shared
    @Environment(\.scenePhase) private var phase

    init() {
        NtfyBackground.register()
        HealthSync.shared.observe(NotchModel.shared)
    }

    var body: some Scene {
        WindowGroup {
            ContentView()
                .environmentObject(notch)
                .task(id: phase) {
                    notch.appActive = phase == .active
                    if phase == .background {
                        NtfyBackground.schedule()
                        UsbLink.shared.stop()
                    }
                    if phase == .active {
                        UsbLink.shared.start()
                        await notch.onActive()
                        await HealthSync.shared.auto(notch)
                    }
                }
                .onAppear { LiveManager.shared.endOrphans() }
        }
    }
}

struct ContentView: View {
    @EnvironmentObject var n: NotchModel
    @State private var scanning = false
    @State private var picks: [PhotosPickerItem] = []
    @State private var importing = false
    @StateObject private var quick = QuickModel()
    @State private var standby = false
    @State private var webcam = false
    @AppStorage("standby.auto") private var autoStandby = true
    @State private var docked = false
    /// Suche nach (weiteren) PCs offen
    @State private var finding = false

    var body: some View {
        ZStack {
            menu
            if finding || n.pcs.isEmpty {
                FindView(scan: { scanning = true }, close: { finding = false })
                    // bleibt stehen, bis der Haken zu sehen war, auch wenn der erste PC schon da ist
                    .onAppear { finding = true }
                    .transition(.opacity).zIndex(1)
            }
            if let a = n.ask { TargetView(ask: a).transition(.opacity).zIndex(2) }
        }
        .animation(.easeOut(duration: 0.22), value: finding)
        .animation(.easeOut(duration: 0.18), value: n.ask == nil)
    }

    private var menu: some View {
        NavigationStack {
            List { connectedSections }
            .navigationTitle("Notch")
            .sheet(isPresented: $scanning) {
                ZStack(alignment: .topTrailing) {
                    QRScanner { code in
                        scanning = false
                        Task { if await n.pair(code) { finding = false } }
                    }
                    .ignoresSafeArea()
                    Button("Abbrechen") { scanning = false }
                        .padding(12)
                        .background(.ultraThinMaterial, in: Capsule())
                        .padding()
                }
            }
            .fileImporter(isPresented: $importing, allowedContentTypes: [.item], allowsMultipleSelection: true) { r in
                if case .success(let urls) = r {
                    quick.remember(urls)
                    Task { await n.send(files: urls) }
                }
            }
            .fullScreenCover(isPresented: $standby) { StandbyView() }
            .fullScreenCover(isPresented: $webcam) { CameraView() }
            // quer und am Strom: Standby von selbst (wie bei Apple)
            .onReceive(NotificationCenter.default.publisher(for: UIDevice.orientationDidChangeNotification)) { _ in dockCheck() }
            .onReceive(NotificationCenter.default.publisher(for: UIDevice.batteryStateDidChangeNotification)) { _ in dockCheck() }
            .onAppear {
                UIDevice.current.isBatteryMonitoringEnabled = true
                dockCheck()
            }
            .onChange(of: picks) { items in
                guard !items.isEmpty else { return }
                picks = []
                Task { await n.send(items) }
            }
        }
    }

    private func dockCheck() {
        let d = UIDevice.current
        let charging = d.batteryState == .charging || d.batteryState == .full
        // flach liegend zaehlt nicht als Wechsel; nur beim Uebergang oeffnen, damit Beenden per langem Druck haelt
        guard d.orientation.isLandscape || d.orientation.isPortrait || !charging else { return }
        let now = charging && d.orientation.isLandscape
        if now, !docked, autoStandby, !n.pcs.isEmpty, !finding, !webcam { standby = true }
        docked = now
    }

    // MARK: Gekoppelt

    @ViewBuilder private var connectedSections: some View {
        Section { pcTiles }
            .listRowInsets(EdgeInsets()).listRowBackground(Color.clear)

        Section {
            LazyVGrid(columns: [GridItem(.flexible(), spacing: 12), GridItem(.flexible(), spacing: 12)], spacing: 12) {
                NavigationLink { SendView(quick: quick, picks: $picks, importing: $importing) } label: { MenuTile(icon: "paperplane.fill", title: "Senden", tint: .blue) }
                Button { Task { await n.fetch() } } label: { MenuTile(icon: "arrow.down.circle.fill", title: "Abholen", tint: .green) }
                    .disabled(n.working != nil)
                Button { standby = true } label: { MenuTile(icon: "clock.fill", title: "Standby", tint: .orange) }
                NavigationLink { HealthView() } label: { MenuTile(icon: "heart.fill", title: "Health", tint: .pink) }
                Button { Task { if await n.chooseCam() { webcam = true } } } label: { MenuTile(icon: "video.fill", title: "Webcam", tint: .purple) }
                NavigationLink { LolView() } label: { MenuTile(icon: "gamecontroller.fill", title: "League", tint: Hex.gold) }
            }
            .buttonStyle(.plain)
        }
        .listRowInsets(EdgeInsets()).listRowBackground(Color.clear)

        Section {
            NavigationLink { HistoryView() } label: { Label("Verlauf", systemImage: "clock.arrow.circlepath") }
            NavigationLink { Form { NotifySection() }.navigationTitle("Mitteilungen") } label: { Label("Mitteilungen", systemImage: "bell.badge") }
            NavigationLink { ThisPhoneView() } label: { Label("Dieses iPhone", systemImage: "iphone") }
        } footer: {
            Text(versionLine)
        }
    }

    /// Je verbundenem PC eine Kachel (antippen prueft), dazu „+ PC“
    private var pcTiles: some View {
        VStack(spacing: 12) {
            LazyVGrid(columns: [GridItem(.flexible(), spacing: 12), GridItem(.flexible(), spacing: 12)], spacing: 12) {
                ForEach(n.pcs) { p in
                    Button { Task { await n.check(p.id) } } label: { tile(p) }
                        .disabled(n.working != nil)
                        .contextMenu { Button("Trennen", role: .destructive) { n.unpair(p.id) } }
                }
                Button { finding = true } label: {
                    Label("PC", systemImage: "plus").font(.headline).foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, minHeight: 68)
                        .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(Color.secondary.opacity(0.4), style: StrokeStyle(lineWidth: 1.5, dash: [5, 5])))
                        .contentShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
                }
                .accessibilityLabel("Weiteren PC verbinden")
            }
            .buttonStyle(.plain)
            if let w = n.working {
                HStack(spacing: 10) {
                    if let p = n.progress { ProgressView(value: p) } else { ProgressView() }
                    Text(workLine(w)).font(.caption).foregroundStyle(.secondary).fixedSize()
                }
            }
        }
    }

    private func tile(_ p: PC) -> some View {
        HStack(spacing: 10) {
            Image(systemName: p.viaCable ? "cable.connector" : p.link.laptop == true ? "laptopcomputer" : "desktopcomputer")
                .font(.title3).frame(width: 28)
            VStack(alignment: .leading, spacing: 2) {
                Text(p.name).font(.headline).lineLimit(1)
                Text(p.online ? (p.viaCable ? "Per Kabel" : "Verbunden") : "Nicht erreichbar")
                    .font(.caption).foregroundStyle(p.online ? Color.green : Color.orange).lineLimit(1)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 14)
        .frame(maxWidth: .infinity, minHeight: 68)
        .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .contentShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
    }

    private func workLine(_ w: String) -> String {
        guard let p = n.progress, p > 0, p < 1 else { return w }
        return w + " \(Int(p * 100)) %"
    }

    private var versionLine: String {
        let v = Bundle.main.infoDictionary
        let short = v?["CFBundleShortVersionString"] as? String ?? "?"
        let build = v?["CFBundleVersion"] as? String ?? "?"
        return "Version \(short) (Build \(build))"
    }
}

/// Rolle dieses iPhones: Haupt-iPhone (unterwegs) oder Dock (fest am PC, Display bleibt an)
struct DeviceSection: View {
    @EnvironmentObject var n: NotchModel
    @ObservedObject private var usb = UsbLink.shared
    @AppStorage("role") private var role = "haupt"

    var body: some View {
        Section {
            Picker("Rolle", selection: $role) {
                Text("Haupt-iPhone").tag("haupt")
                Text("Dock am PC").tag("dock")
            }
            HStack {
                Label("Kabel zum PC", systemImage: "cable.connector")
                Spacer()
                Text(usb.linked ? "verbunden" : "nicht verbunden").foregroundStyle(.secondary)
            }
        } header: {
            Text("Dieses iPhone")
        } footer: {
            Text(role == "dock"
                 ? "Dock: Das Display bleibt an, solange die App offen ist. Was am PC für das iPhone bereitliegt, holt das Haupt-iPhone."
                 : "Steckt das iPhone per Kabel am PC, läuft alles darüber (schneller, ohne WLAN). Sonst über das WLAN.")
        }
        .onAppear { dockAwake() }
        .onChange(of: role) { _ in
            dockAwake()
            Task { await n.resolveAll() }   // den PCs die neue Rolle melden
        }
    }

    private func dockAwake() {
        UIApplication.shared.isIdleTimerDisabled = role == "dock"
    }
}

/// Grosse Kachel im Menue
struct MenuTile: View {
    let icon: String
    let title: String
    let tint: Color

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            Image(systemName: icon).font(.title2).foregroundStyle(tint)
            Text(title).font(.headline).foregroundStyle(.primary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .contentShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
    }
}

/// Senden: Schnell senden, Fotos, Dateien, Text, Bildschirm
struct SendView: View {
    @EnvironmentObject var n: NotchModel
    @ObservedObject var quick: QuickModel
    @Binding var picks: [PhotosPickerItem]
    @Binding var importing: Bool
    @State private var text = ""
    @State private var screen = false

    var body: some View {
        List {
            QuickSendSections(quick: quick)
            Section("Mehr senden") {
                PhotosPicker(selection: $picks, matching: .any(of: [.images, .videos])) {
                    Label("Alle Fotos und Videos …", systemImage: "photo.on.rectangle")
                }
                Button { importing = true } label: { Label("Dateien …", systemImage: "folder") }
                HStack {
                    TextField("Text oder Link", text: $text)
                    Button("Senden") {
                        let t = text
                        text = ""
                        // abgebrochen oder gescheitert: der Text steht wieder da
                        Task { if !(await n.sendText(t, clip: false)), text.isEmpty { text = t } }
                    }
                    .buttonStyle(.borderless)
                    .disabled(text.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
            .disabled(n.working != nil)
            Section {
                Button { Task { if await n.chooseCam() { screen = true } } } label: { Label("Bildschirm mit Ton streamen", systemImage: "rectangle.on.rectangle") }
            } footer: {
                Text("Was du am PC auf „iPhone“ ablegst, holt die App beim Öffnen von selbst. Fotos und Videos landen in Fotos, anderes in Dateien › Notch.")
            }
        }
        .navigationTitle("Senden")
        .navigationDestination(isPresented: $screen) { ScreenView() }
    }
}

struct HistoryView: View {
    @EnvironmentObject var n: NotchModel
    var body: some View {
        List {
            if n.history.isEmpty { Text("Noch nichts gesendet oder abgeholt.").foregroundStyle(.secondary) } else { HistoryList() }
        }
        .navigationTitle("Verlauf")
    }
}

struct HistoryList: View {
    @EnvironmentObject var n: NotchModel
    var body: some View {
            Section {
                ForEach(n.history) { item in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Image(systemName: item.ok ? "checkmark.circle" : "exclamationmark.triangle")
                                .foregroundStyle(item.ok ? Color.secondary : Color.orange)
                            Text(item.text).font(.callout)
                        }
                        Text(item.date.formatted(date: .abbreviated, time: .shortened)).font(.caption2).foregroundStyle(.secondary)
                        if item.retry != nil {
                            Button("Erneut senden") { Task { await n.retry(item) } }
                                .buttonStyle(.borderless).font(.callout).disabled(n.working != nil)
                        }
                    }
                }
                Button("Verlauf löschen", role: .destructive) { n.clearHistory() }
            } header: {
                Text("Verlauf")
            }
    }
}

/// Dieses iPhone: Rolle, Kabel, Standby, Gaze-Test, Kopplung
struct ThisPhoneView: View {
    @EnvironmentObject var n: NotchModel
    @AppStorage("standby.auto") private var autoStandby = true
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        Form {
            DeviceSection()
            Section {
                Toggle("Standby quer am Strom", isOn: $autoStandby)
                NavigationLink { GazeTestView() } label: { Label("Hinschauen (Test)", systemImage: "eye") }
            } header: {
                Text("Standby")
            } footer: {
                Text("Liegt das iPhone quer am Ladekabel, zeigt die App Uhr, Musik, Glukose, Fokus und League vom PC. Lange drücken beendet den Standby.")
            }
            Section {
                Button("Health: alles neu senden", role: .destructive) { HealthSync.shared.reset() }
                ForEach(n.pcs) { p in
                    Button("„\(p.name)“ trennen", role: .destructive) {
                        n.unpair(p.id)
                        if n.pcs.isEmpty { dismiss() }
                    }
                }
            }
        }
        .navigationTitle("Dieses iPhone")
    }
}
