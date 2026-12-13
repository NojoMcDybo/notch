import SwiftUI
import UIKit

/// Zeigt das gesendete Bild (dasselbe, was der PC sieht). Der Streamer setzt `layer.contents` selbst,
/// damit 30 Bilder pro Sekunde nicht jedes Mal die SwiftUI-Oberflaeche neu aufbauen.
struct CameraPreview: UIViewRepresentable {
    let cam: CameraStreamer

    func makeUIView(context: Context) -> UIView {
        let v = UIView()
        v.backgroundColor = .black
        v.layer.contentsGravity = .resizeAspect
        cam.previewView = v
        return v
    }

    func updateUIView(_ v: UIView, context: Context) {}
}

/// Liquid Glass ab iOS 26, darunter Material
extension View {
    @ViewBuilder func glass<S: Shape>(_ shape: S) -> some View {
        #if compiler(>=6.2)   // iOS-26-SDK (Xcode 26); der unsignierte Testbau laeuft mit aelterem Xcode
        if #available(iOS 26.0, *) {
            self.glassEffect(.regular, in: shape)
        } else {
            self.background(.ultraThinMaterial, in: shape)
        }
        #else
        self.background(.ultraThinMaterial, in: shape)
        #endif
    }
}

/// Webcam bildschirmfuellend; alle Knoepfe liegen als Glas darueber, Tippen aufs Bild blendet sie aus und ein.
struct CameraView: View {
    @EnvironmentObject var n: NotchModel
    @StateObject private var cam = CameraStreamer()
    @Environment(\.dismiss) private var dismiss
    @State private var chrome = true
    @State private var settings = false

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            CameraPreview(cam: cam).ignoresSafeArea()
                .contentShape(Rectangle())
                .onTapGesture { withAnimation(.easeInOut(duration: 0.2)) { chrome.toggle() } }
            if !cam.hasFrame {
                VStack(spacing: 8) {
                    Image(systemName: cam.running ? "video" : "video.slash").font(.system(size: 34))
                    Text(cam.running ? "Kamera startet …" : "Kamera aus").font(.footnote)
                }
                .foregroundStyle(Color.white.opacity(0.7))
                .allowsHitTesting(false)
            }
            if chrome { overlay.transition(.opacity) }
        }
        .statusBarHidden(!chrome)
        .preferredColorScheme(.dark)
        .sheet(isPresented: $settings) { settingsSheet }
        .task {
            await n.refreshCam()
            if let u = n.camURL, !cam.running { cam.start(u) }
        }
        .onDisappear { cam.stop() }
    }

    // MARK: Glas-Bedienung

    private var overlay: some View {
        VStack(spacing: 12) {
            HStack(alignment: .top) {
                statusPill
                Spacer()
                round("xmark") { dismiss() }
            }
            notice
            Spacer()
            HStack {
                Spacer()
                exposureSlider
            }
            Spacer()
            bottomBar
        }
        .padding(.horizontal, 16).padding(.vertical, 8)
    }

    private var statusPill: some View {
        HStack(spacing: 6) {
            // live: in der Kamera „Notch iPhone“ zu sehen; sonst nur Vorschau in der Notch (dort umschaltbar)
            Circle().fill(!cam.running ? Color.gray : cam.fps == 0 ? Color.orange : cam.isLive ? Color.red : Color.gray).frame(width: 8, height: 8)
            Text(pillText).font(.footnote.bold()).monospacedDigit()
        }
        .foregroundStyle(.white)
        .padding(.horizontal, 12).padding(.vertical, 8)
        .glass(Capsule())
    }

    private var pillText: String {
        guard cam.running else { return "Aus" }
        if cam.fps == 0 { return "Keine Verbindung" }
        let q = ["Niedrig", "Normal", "Hoch"][min(max(cam.quality, 0), 2)]
        return (cam.isLive ? "Live am PC" : "Vorschau") + " · \(q) · \(cam.fps)"
    }

    private var exposureSlider: some View {
        VStack(spacing: 10) {
            Image(systemName: "sun.max.fill").font(.footnote)
            Slider(value: $cam.exposure, in: -2...2)
                .frame(width: 150)
                .rotationEffect(.degrees(-90))
                .frame(width: 30, height: 150)
            Image(systemName: "sun.min").font(.footnote)
        }
        .foregroundStyle(.white)
        .padding(.vertical, 12).padding(.horizontal, 6)
        .glass(Capsule())
        .onTapGesture(count: 2) { cam.exposure = 0 }
    }

    private var bottomBar: some View {
        HStack(spacing: 14) {
            round("camera.rotate") { cam.front.toggle() }
            if !cam.front && cam.lenses.count > 1 {
                HStack(spacing: 2) {
                    ForEach(cam.lenses) { l in
                        Button { cam.lens = l } label: {
                            Text(lensLabel(l)).font(.footnote.bold()).monospacedDigit()
                                .frame(width: 38, height: 38)
                                .background(cam.lens == l ? Color.white.opacity(0.25) : .clear, in: Circle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(3)
                .glass(Capsule())
            }
            round(cam.torch ? "flashlight.on.fill" : "flashlight.off.fill", on: cam.torch) { cam.torch.toggle() }
                .disabled(cam.front || !cam.hasTorch).opacity(cam.front || !cam.hasTorch ? 0.4 : 1)
            round("gearshape") { settings = true }
            Button {
                if cam.running {
                    cam.stop()
                } else {
                    Task {
                        await n.refreshCam()   // vielleicht gerade erst am PC eingeschaltet
                        if let u = n.camURL { cam.start(u) }
                    }
                }
            } label: {
                Image(systemName: cam.running ? "stop.fill" : "play.fill").font(.title3)
                    .frame(width: 52, height: 52)
                    .foregroundStyle(.white)
                    .background(cam.running ? Color.red : Color.accentColor, in: Circle())
            }
            .buttonStyle(.plain)
        }
        .foregroundStyle(.white)
        .padding(8)
        .glass(Capsule())
    }

    private func lensLabel(_ l: Lens) -> String {
        switch l {
        case .ultra: return ".5"
        case .wide: return "1×"
        case .tele: return "2"
        }
    }

    private func round(_ icon: String, on: Bool = false, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon).font(.body.weight(.semibold))
                .frame(width: 44, height: 44)
                .foregroundStyle(on ? Color.yellow : .white)
                .glass(Circle())
        }
        .buttonStyle(.plain)
    }

    /// Hinweis oder Fehler oben unter der Statuspille
    @ViewBuilder private var notice: some View {
        if let e = cam.error {
            banner(e, icon: "exclamationmark.triangle.fill", color: .red)
        } else if cam.running && cam.fps > 0 && !cam.isLive {
            banner("Am PC ist gerade ein anderes Gerät live. Umschalten am PC in der aufgeklappten Notch: auf die Vorschau dieses Geräts klicken.", icon: "rectangle.on.rectangle", color: .orange)
        } else if n.camURL == nil && !cam.running {
            banner("Am PC ist die Kamera aus: Notch › Einstellungen › iPhone › Kamera einschalten.", icon: "info.circle.fill", color: .orange)
        }
    }

    private func banner(_ text: String, icon: String, color: Color) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: icon).foregroundStyle(color)
            Text(text).font(.footnote).foregroundStyle(.white)
            Spacer(minLength: 0)
        }
        .padding(12)
        .glass(RoundedRectangle(cornerRadius: 16, style: .continuous))
    }

    // MARK: seltene Einstellungen

    private var settingsSheet: some View {
        NavigationStack {
            Form {
                Section {
                    Toggle("Spiegeln", isOn: $cam.mirror)
                    VStack(alignment: .leading) {
                        Text("Zoom " + String(format: "%.1f", cam.zoom) + "×").monospacedDigit()
                        Slider(value: $cam.zoom, in: 1...cam.maxZoom)
                    }
                }
                Section("Übertragung") {
                    Picker("Qualität", selection: $cam.quality) {
                        Text("Niedrig").tag(0)
                        Text("Normal").tag(1)
                        Text("Hoch").tag(2)
                    }
                    Picker("Bildrate", selection: $cam.rate) {
                        Text("15").tag(15)
                        Text("30").tag(30)
                        // nur auf iPhones, deren Kamera 60 Bilder/s bei 720p oder mehr kann
                        if cam.maxRate >= 60 { Text("60").tag(60) }
                    }
                }
                Section {
                } footer: {
                    Text("Das Bild folgt der Haltung des iPhones, quer ist für Videoanrufe am besten. Die App offen lassen; am PC erscheint die Kamera „Notch iPhone“ in Teams, Zoom und Chrome.")
                }
            }
            .navigationTitle("Webcam")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Fertig") { settings = false } }
        }
        .presentationDetents([.medium])
    }
}
