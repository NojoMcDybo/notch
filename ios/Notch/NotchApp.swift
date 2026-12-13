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

    var body: some View {
        NavigationStack {
            List {
                if n.link == nil { pairSection } else { connectedSections }
            }
            .navigationTitle("Notch")
            .sheet(isPresented: $scanning) {
                ZStack(alignment: .topTrailing) {
                    QRScanner { code in
                        scanning = false
                        Task { await n.pair(code) }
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
        if now, !docked, autoStandby, n.link != nil, !webcam { standby = true }
        docked = now
    }

    // MARK: Noch nicht gekoppelt

    @ViewBuilder private var pairSection: some View {
        Section {
            Button { scanning = true } label: { Label("QR-Code scannen", systemImage: "qrcode.viewfinder") }
            Button {
                if let s = UIPasteboard.general.string { Task { await n.pair(s) } }
            } label: { Label("Adresse aus Zwischenablage", systemImage: "doc.on.clipboard") }
        } header: {
            Text("Mit dem PC koppeln")
        } footer: {
            Text("Am PC: Notch › Einstellungen › iPhone › Kurzbefehl. Den QR-Code scannen oder die Adresse kopieren. PC und iPhone im selben WLAN.")
        }
        historySection
    }

    // MARK: Gekoppelt

    @ViewBuilder private var connectedSections: some View {
        Section { statusTile }
            .listRowInsets(EdgeInsets()).listRowBackground(Color.clear)

        Section {
            LazyVGrid(columns: [GridItem(.flexible(), spacing: 12), GridItem(.flexible(), spacing: 12)], spacing: 12) {
                NavigationLink { SendView(quick: quick, picks: $picks, importing: $importing) } label: { MenuTile(icon: "paperplane.fill", title: "Senden", tint: .blue) }
                Button { Task { await n.fetch() } } label: { MenuTile(icon: "arrow.down.circle.fill", title: "Abholen", tint: .green) }
                    .disabled(n.working != nil)
                Button { standby = true } label: { MenuTile(icon: "clock.fill", title: "Standby", tint: .orange) }
                NavigationLink { HealthView() } label: { MenuTile(icon: "heart.fill", title: "Health", tint: .pink) }
                Button { webcam = true } label: { MenuTile(icon: "video.fill", title: "Webcam", tint: .purple) }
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

    private var statusTile: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 12) {
                Image(systemName: n.viaCable ? "cable.connector" : "wifi")
                    .font(.title2).foregroundStyle(n.online ? Color.green : Color.orange)
                    .frame(width: 44, height: 44)
                    .background((n.online ? Color.green : Color.orange).opacity(0.15), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                VStack(alignment: .leading, spacing: 2) {
                    Text(n.link?.pc ?? "PC").font(.headline)
                    Text(statusLine).font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                if let w = n.working {
                    HStack(spacing: 6) {
                        if n.progress == nil { ProgressView() }
                        Text(workLine(w)).font(.caption).foregroundStyle(.secondary)
                    }
                } else {
                    Button("Prüfen") { Task { await n.check() } }.buttonStyle(.bordered).controlSize(.small)
                }
            }
            if let p = n.progress, n.working != nil { ProgressView(value: p) }
        }
        .padding(14)
        .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
    }

    private func workLine(_ w: String) -> String {
        guard let p = n.progress, p > 0, p < 1 else { return w }
        return w + " \(Int(p * 100)) %"
    }

    private var statusLine: String {
        var s = n.online ? (n.viaCable ? "Verbunden per Kabel" : "Verbunden im WLAN") : "Nicht erreichbar"
        if let t = n.lastCheck { s += " · geprüft " + t.formatted(date: .omitted, time: .standard) }
        return s
    }

    private var versionLine: String {
        let v = Bundle.main.infoDictionary
        let short = v?["CFBundleShortVersionString"] as? String ?? "?"
        let build = v?["CFBundleVersion"] as? String ?? "?"
        return "Version \(short) (Build \(build))"
    }

    @ViewBuilder private var historySection: some View {
        if !n.history.isEmpty { HistoryList() }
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
            Task { await n.resolve() }   // dem PC die neue Rolle melden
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
                        Task { await n.sendText(t, clip: false) }
                    }
                    .buttonStyle(.borderless)
                    .disabled(text.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
            .disabled(n.working != nil)
            Section {
                NavigationLink { ScreenView() } label: { Label("Bildschirm mit Ton streamen", systemImage: "rectangle.on.rectangle") }
            } footer: {
                Text("Was du am PC auf „iPhone“ ablegst, holt die App beim Öffnen von selbst. Fotos und Videos landen in Fotos, anderes in Dateien › Notch.")
            }
        }
        .navigationTitle("Senden")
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
                Button("Kopplung lösen", role: .destructive) { n.unpair(); dismiss() }
            }
        }
        .navigationTitle("Dieses iPhone")
    }
}
