import ARKit
import AVFoundation
import SwiftUI
import Vision

// Hinschauen als Weckgrund (Test). Zwei Wege zum Vergleich:
// - Vision: Frontkamera mit 2-5 Bildern/s, Gesicht + Kopfwinkel. Billig, aber nur Kopfrichtung.
// - ARKit: TrueDepth-Gesichtsverfolgung mit echtem Blickpunkt. Genau, aber teuer (60 Bilder/s, IR-Projektor).
// Ausgewertet wird nur auf dem iPhone, nichts geht an den PC.

@MainActor final class GazeDetector: NSObject, ObservableObject {
    enum Mode: String, CaseIterable, Identifiable { case vision, arkit; var id: String { rawValue } }

    @Published var mode: Mode = Mode(rawValue: UserDefaults.standard.string(forKey: "standby.gazeMode") ?? "") ?? .vision {
        didSet { UserDefaults.standard.set(mode.rawValue, forKey: "standby.gazeMode"); if running { stop(); start() } }
    }
    @Published var fps = 3.0 { didSet { if running && mode == .vision { stop(); start() } } }
    @Published private(set) var running = false
    @Published private(set) var face = false
    @Published private(set) var looking = false
    @Published private(set) var latency: Double?
    @Published private(set) var lastLook: Date?
    @Published private(set) var frames = 0
    @Published private(set) var error: String?

    var onLook: (() -> Void)?
    static var arkitSupported: Bool { ARFaceTrackingConfiguration.isSupported }

    private var session: AVCaptureSession?
    private let queue = DispatchQueue(label: "gaze")
    private var ar: ARSession?
    private var faceSince: Date?

    func start() {
        guard !running else { return }
        error = nil
        switch mode {
        case .vision: startVision()
        case .arkit: startARKit()
        }
    }

    func stop() {
        session?.stopRunning(); session = nil
        ar?.pause(); ar = nil
        running = false; face = false; looking = false; faceSince = nil
    }

    private func startVision() {
        guard let dev = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .front),
              let input = try? AVCaptureDeviceInput(device: dev) else { error = "No front camera"; return }
        let s = AVCaptureSession()
        s.sessionPreset = .low
        guard s.canAddInput(input) else { error = "Camera busy"; return }
        s.addInput(input)
        let out = AVCaptureVideoDataOutput()
        out.alwaysDiscardsLateVideoFrames = true
        out.setSampleBufferDelegate(self, queue: queue)
        guard s.canAddOutput(out) else { error = "Camera busy"; return }
        s.addOutput(out)
        // so wenige Bilder wie die Kamera erlaubt: spart Strom, Hinschauen dauert ohnehin > 0,3 s
        if (try? dev.lockForConfiguration()) != nil {
            let lowest = dev.activeFormat.videoSupportedFrameRateRanges.map(\.minFrameRate).min() ?? 1
            let rate = max(fps, lowest)
            dev.activeVideoMinFrameDuration = CMTime(value: 1, timescale: CMTimeScale(rate))
            dev.activeVideoMaxFrameDuration = CMTime(value: 1, timescale: CMTimeScale(rate))
            dev.unlockForConfiguration()
        }
        session = s
        running = true
        queue.async { s.startRunning() }
    }

    private func startARKit() {
        guard Self.arkitSupported else { error = "No TrueDepth camera"; return }
        let s = ARSession()
        s.delegate = self
        let c = ARFaceTrackingConfiguration()
        c.isLightEstimationEnabled = false
        s.run(c)
        ar = s
        running = true
    }

    /// Ergebnis eines Bildes: Gesicht da? Schaut es her?
    fileprivate func report(face f: Bool, looking l: Bool) {
        frames += 1
        if f && !face { faceSince = Date() }
        face = f
        if l && !looking {
            latency = faceSince.map { Date().timeIntervalSince($0) }
            lastLook = Date()
            onLook?()
        }
        looking = l
        if !f { faceSince = nil }
    }
}

extension GazeDetector: AVCaptureVideoDataOutputSampleBufferDelegate {
    nonisolated func captureOutput(_ output: AVCaptureOutput, didOutput sample: CMSampleBuffer, from connection: AVCaptureConnection) {
        guard let px = CMSampleBufferGetImageBuffer(sample) else { return }
        let req = VNDetectFaceRectanglesRequest()
        // Frontkamera quer am Ladekabel: Bild ist um 90 Grad gedreht, Vision bekommt die Lage mitgeteilt
        try? VNImageRequestHandler(cvPixelBuffer: px, orientation: .leftMirrored).perform([req])
        let obs = req.results?.max { $0.boundingBox.width < $1.boundingBox.width }
        let yaw = abs(obs?.yaw?.doubleValue ?? 9)
        let pitch = abs(obs?.pitch?.doubleValue ?? 0)
        // shortcut: Kopfwinkel statt Augen, reicht fuer „schaut ungefaehr her“; genauer ist ARKit
        let look = obs != nil && yaw < 0.35 && pitch < 0.45
        Task { @MainActor in self.report(face: obs != nil, looking: look) }
    }
}

extension GazeDetector: ARSessionDelegate {
    nonisolated func session(_ session: ARSession, didUpdate anchors: [ARAnchor]) {
        guard let a = anchors.compactMap({ $0 as? ARFaceAnchor }).first else { return }
        let p = a.lookAtPoint   // Blickpunkt im Gesichts-Koordinatensystem, Meter
        let look = a.isTracked && abs(p.x) < 0.12 && abs(p.y) < 0.12
        let tracked = a.isTracked
        Task { @MainActor in self.report(face: tracked, looking: look) }
    }
    nonisolated func session(_ session: ARSession, didFailWithError error: Error) {
        Task { @MainActor in self.error = error.localizedDescription }
    }
}

// MARK: Testseite

struct GazeTestView: View {
    @StateObject private var g = GazeDetector()
    @AppStorage("standby.gaze") private var gazeWake = false
    @AppStorage("standby.tap") private var tap = 0.035
    @State private var startLevel: Float?
    @State private var startAt = Date()
    @State private var now = Date()
    private let timer = Timer.publish(every: 2, on: .main, in: .common).autoconnect()

    var body: some View {
        Form {
            Section {
                Picker("Method", selection: $g.mode) {
                    Text("Vision (cheap)").tag(GazeDetector.Mode.vision)
                    Text("ARKit TrueDepth").tag(GazeDetector.Mode.arkit).disabled(!GazeDetector.arkitSupported)
                }
                .pickerStyle(.segmented)
                if g.mode == .vision {
                    Stepper("Frame rate: \(Int(g.fps)) fps", value: $g.fps, in: 2...5)
                }
                Button(g.running ? "Stop" : "Start") {
                    if g.running { g.stop() } else { startLevel = UIDevice.current.batteryLevel; startAt = Date(); g.start() }
                }
                if let e = g.error { Text(e).foregroundStyle(.red) }
            }
            Section("Metrics") {
                row("Face detected", g.face ? "Yes" : "No", g.face ? .green : .secondary)
                row("Looking", g.looking ? "Yes" : "No", g.looking ? .green : .secondary)
                row("Wake latency", g.latency.map { String(format: "%.2f s", $0) } ?? "—")
                row("Frames", "\(g.frames)")
                row("Battery / hour", batteryPerHour)
                row("Thermal", thermal)
                row("Last wake", g.lastLook.map { $0.formatted(date: .omitted, time: .standard) } ?? "—")
            }
            Section {
                VStack(alignment: .leading) {
                    Text("Tap threshold: \(String(format: "%.3f", tap)) g")
                    Slider(value: $tap, in: 0.01...0.2)
                }
                Toggle("Wake standby when looking", isOn: $gazeWake)
            } footer: {
                Text("Test only. Vision uses the front camera at a few frames per second; ARKit uses the TrueDepth camera and costs much more power. Nothing leaves the iPhone.")
            }
        }
        .navigationTitle("Gaze test")
        .onReceive(timer) { now = $0 }
        .onAppear { UIDevice.current.isBatteryMonitoringEnabled = true }
        .onDisappear { g.stop() }
    }

    private var batteryPerHour: String {
        guard g.running, let s = startLevel, s >= 0 else { return "—" }
        let h = now.timeIntervalSince(startAt) / 3600
        guard h > 0.05 else { return "measuring…" }
        if UIDevice.current.batteryState == .charging { return "charging" }
        return String(format: "%.1f %%", Double(s - UIDevice.current.batteryLevel) * 100 / h)
    }

    private var thermal: String {
        switch ProcessInfo.processInfo.thermalState {
        case .nominal: return "Nominal"
        case .fair: return "Fair"
        case .serious: return "Serious"
        case .critical: return "Critical"
        @unknown default: return "?"
        }
    }

    private func row(_ k: String, _ v: String, _ c: Color = .primary) -> some View {
        LabeledContent(k) { Text(v).foregroundStyle(c).monospacedDigit() }
    }
}
