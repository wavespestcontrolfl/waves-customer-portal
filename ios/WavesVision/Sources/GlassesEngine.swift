import AVFoundation
import CoreLocation
import Foundation
import LocalAuthentication
import MWDATCamera
import MWDATCore
import MWDATDisplay
import MWDATMockDevice
import UIKit

enum VisionVoiceMode { case closeout, intelligenceBar }

private final class ClipWriterBox: @unchecked Sendable {
    private let lock = NSLock()
    private var writer: SilentVideoClipWriter?
    func set(_ w: SilentVideoClipWriter?) { lock.withLock { writer = w } }
    func take() -> SilentVideoClipWriter? { lock.withLock { defer { writer = nil }; return writer } }
    func append(_ sb: CMSampleBuffer) { lock.withLock { _ = writer?.append(sb) } }
}

// Bridges Meta DAT SDK v1.2.0 (Oakley Meta HSTN, Oakley Meta Vanguard, Meta Ray-Ban Display)
// with Waves live endpoints, GPS driving lock, silent video/photo capture, solo voice, and IB.
@MainActor
final class GlassesEngine: NSObject, ObservableObject, CLLocationManagerDelegate {
    @Published var user: VisionUser?
    @Published var stops: [VisionStop] = []
    @Published var activeStopIndex: Int = 0
    @Published var deviceName: String = "No glasses paired"
    @Published var isSDKConfigured: Bool = false
    @Published var isConnected: Bool = false
    @Published var hasDisplay: Bool = false
    @Published var batteryPercent: Int?
    @Published var thermalStatus: String = "Normal"
    @Published var speedMps: Double = 0
    @Published var statusLine: String = "Ready"
    @Published var visualGateCodes: [String] = []
    @Published var morningMixLines: [String] = []
    @Published var draftNote: String = ""
    @Published var draftProducts: [String] = []
    @Published var ibReply: String = ""
    @Published var pendingText: PendingTextConfirm?
    @Published var activeVoiceMode: VisionVoiceMode?
    @Published var isRecordingClip: Bool = false
    @Published var lastFaceIDAt: Date?

    let api = WavesAPI()
    var isRecordingVoice: Bool { activeVoiceMode != nil }
    var isVisualLocked: Bool { SafetyGuardrails.isVisualLocked(speedMps: speedMps) }
    var activeStop: VisionStop? { stops.indices.contains(activeStopIndex) ? stops[activeStopIndex] : nil }
    var ownerIBUnlocked: Bool { SafetyGuardrails.ownerIBAllowed(role: user?.role, lastFaceIDAt: lastFaceIDAt) }

    private let locationManager = CLLocationManager()
    private let speaker = AVSpeechSynthesizer()
    private var recorder: AVAudioRecorder?
    private var voiceTimer: Timer?
    private var voiceStartAt: Date?
    private var clipTimer: Timer?
    private var activeSession: DeviceSession?
    private var activeCamera: Camera?
    private var activeDisplay: Display?
    nonisolated private let clipWriterBox = ClipWriterBox()
    private let tokens = ListenerTokenBag()
    private var pendingPhotoContinuation: CheckedContinuation<Data, Error>?
    private var photoTimeoutTask: Task<Void, Never>?
    private var devicesTask: Task<Void, Never>?

    override init() {
        super.init()
        configureSDK()
        locationManager.delegate = self
        locationManager.desiredAccuracy = kCLLocationAccuracyBest
        locationManager.requestWhenInUseAuthorization()
        locationManager.startUpdatingLocation()
        if isSDKConfigured { observeDevices() }
    }

    @discardableResult
    func configureSDK() -> Bool {
        do { try Wearables.configure(); isSDKConfigured = true }
        catch WearablesError.alreadyConfigured { isSDKConfigured = true }
        catch { isSDKConfigured = false; statusLine = "Meta SDK phone-only mode: \(error.localizedDescription)" }
        return isSDKConfigured
    }

    func handleIncomingURL(_ url: URL) {
        guard isSDKConfigured else { return }
        Task { _ = try? await Wearables.shared.handleUrl(url) }
    }

    func startMetaRegistration() {
        guard isSDKConfigured else { statusLine = "Meta SDK not configured in this build."; return }
        Task {
            do { try await Wearables.shared.startRegistration(); statusLine = "Meta registration opened." }
            catch { statusLine = "Meta registration: \(error.localizedDescription)" }
        }
    }

    func startMockPair(model: GlassesModel) {
        guard isSDKConfigured || configureSDK() else { return }
        let kit = MockDeviceKit.shared
        kit.enable(config: MockDeviceKitConfig(initiallyRegistered: true, initialPermissionsGranted: true))
        do {
            let pair = try kit.pairGlasses(model: model)
            pair.powerOn(); pair.unfold(); pair.don()
            hasDisplay = (model == .metaRayBanDisplay)
            deviceName = model == .metaRayBanDisplay ? "Mock Meta Ray-Ban Display"
                : model == .oakleyMetaVanguard ? "Mock Oakley Meta Vanguard" : "Mock Oakley Meta HSTN"
            isConnected = true; batteryPercent = 92
            statusLine = "Simulated \(deviceName) ready."
        } catch { statusLine = "Mock device error: \(error.localizedDescription)" }
    }

    private func observeDevices() {
        guard isSDKConfigured else { return }
        devicesTask = Task {
            for await ids in Wearables.shared.devicesStream() {
                let devices = ids.compactMap { Wearables.shared.deviceForIdentifier($0) }
                guard let chosen = devices.first(where: { $0.linkState == .connected }) ?? devices.first else {
                    isConnected = false; deviceName = "No glasses paired"; continue
                }
                deviceName = chosen.name.isEmpty ? "Meta glasses" : chosen.name
                isConnected = chosen.linkState == .connected
                hasDisplay = chosen.supportsDisplay()
                batteryPercent = chosen.batteryLevel.flatMap { $0 > 0 ? $0 : nil }
                thermalStatus = String(describing: chosen.thermalLevel)
            }
        }
    }

    func attachSession() throws {
        guard isSDKConfigured, let id = Wearables.shared.devices.first else {
            throw NSError(domain: "WavesVision", code: 10, userInfo: [NSLocalizedDescriptionKey: "Pair glasses or start mock device first."])
        }
        let session = try Wearables.shared.createSession(deviceSelector: SpecificDeviceSelector(device: id))
        let config = StreamConfiguration(videoCodec: .hvc1, audioCodec: nil, resolution: .medium, frameRate: 24)
        guard let camera = try session.addCamera(config: config) else {
            throw NSError(domain: "WavesVision", code: 11, userInfo: [NSLocalizedDescriptionKey: "Camera unavailable on paired glasses."])
        }
        let writerBox = clipWriterBox
        camera.stream.videoFramePublisher.listen { writerBox.append($0.sampleBuffer) }.store(in: tokens)
        camera.photo.photoDataPublisher.listen { [weak self] photo in
            Task { @MainActor in self?.completePendingPhoto(.success(photo.imageData)) }
        }.store(in: tokens)
        camera.photo.errorPublisher.listen { [weak self] err in
            Task { @MainActor in
                self?.completePendingPhoto(.failure(NSError(domain: "WavesVision", code: 12, userInfo: [NSLocalizedDescriptionKey: "\(err)"])))
            }
        }.store(in: tokens)
        if hasDisplay, let display = try? session.addDisplay() { activeDisplay = display }
        try session.start()
        camera.stream.start(); camera.photo.start()
        activeSession = session; activeCamera = camera
    }

    private func completePendingPhoto(_ result: Result<Data, Error>) {
        photoTimeoutTask?.cancel(); photoTimeoutTask = nil
        guard let cont = pendingPhotoContinuation else { return }
        pendingPhotoContinuation = nil
        cont.resume(with: result)
    }

    func applySpeed(_ spd: Double) {
        guard spd.isFinite && spd >= 0 else { return }
        speedMps = spd
        if isVisualLocked && !visualGateCodes.isEmpty { visualGateCodes = [] }
    }

    func signOut() {
        voiceTimer?.invalidate(); voiceTimer = nil
        clipTimer?.invalidate(); clipTimer = nil
        recorder?.stop(); recorder = nil; activeVoiceMode = nil
        isRecordingClip = false; _ = clipWriterBox.take()
        completePendingPhoto(.failure(NSError(domain: "WavesVision", code: 13, userInfo: [NSLocalizedDescriptionKey: "Signed out."])))
        api.token = nil; user = nil; stops = []; activeStopIndex = 0
        visualGateCodes = []; morningMixLines = []; draftNote = ""; draftProducts = []; ibReply = ""
        pendingText = nil; lastFaceIDAt = nil; statusLine = "Signed out."
    }

    func refreshRoute() async {
        let fmt = DateFormatter()
        fmt.timeZone = TimeZone(identifier: "America/New_York"); fmt.dateFormat = "yyyy-MM-dd"
        do {
            stops = try await api.fetchTodayStops(etDate: fmt.string(from: Date()))
            activeStopIndex = 0
            morningMixLines = (try? await api.fetchMorningMixSummary()) ?? []
            statusLine = "Loaded \(stops.count) stop(s) for today."
        } catch { statusLine = error.localizedDescription }
    }

    func speakDrivewayBrief() async {
        guard let stop = activeStop else { statusLine = "No open stop loaded."; return }
        let access = (try? await api.fetchInstantAnswer(kind: "access_notes")) ?? []
        let lastTx = (try? await api.fetchInstantAnswer(kind: "last_treatment")) ?? []
        speak(SafetyGuardrails.spokenBrief(customerName: stop.customerName, serviceType: stop.serviceType, accessLines: access, lastTreatmentLines: lastTx))
        await pushDisplayCard(title: stop.customerName, subtitle: stop.serviceType, lines: access + lastTx)
    }

    func revealVisualGateCodes() async {
        guard !isVisualLocked else { visualGateCodes = []; statusLine = "Visual codes locked while driving."; return }
        guard let stop = activeStop else { return }
        do {
            let codes = try await api.fetchVisualAccessCodes(visitId: stop.id)
            visualGateCodes = codes.isEmpty ? ["No gate code on file."] : codes
            await pushDisplayCard(title: "Gate Codes (Visual Only)", subtitle: stop.customerName, lines: visualGateCodes)
        } catch { statusLine = error.localizedDescription }
    }

    func launchNextStopGPS() {
        let nextIndex = activeStopIndex + 1 < stops.count ? activeStopIndex + 1 : activeStopIndex
        guard stops.indices.contains(nextIndex) else { statusLine = "No next stop."; return }
        let stop = stops[nextIndex]
        let addr = stop.address.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !addr.isEmpty, let q = addr.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed),
              let url = URL(string: "https://maps.apple.com/?daddr=\(q)&dirflg=d") else {
            statusLine = "Stop has no street address."; return
        }
        activeStopIndex = nextIndex
        UIApplication.shared.open(url)
        speak("Navigating to \(stop.customerName) at \(stop.streetLabel).")
    }

    func callActiveCustomer() async {
        guard let stop = activeStop else { return }
        do { statusLine = try await api.placeCustomerCall(serviceId: stop.id) }
        catch { statusLine = error.localizedDescription }
    }

    func stageSetText(kind: String, previewBody: String) {
        guard let stop = activeStop else { return }
        pendingText = PendingTextConfirm(serviceId: stop.id, customerName: stop.customerName, street: stop.streetLabel, kind: kind, body: previewBody, confirmed: false)
        speak("Ready to text \(stop.customerName) on \(stop.streetLabel). Tap confirm to send.")
    }

    func confirmAndSendPendingText() async {
        guard let pending = pendingText else { return }
        do { statusLine = try await api.sendConfirmedText(pending.withConfirm()); pendingText = nil }
        catch { statusLine = error.localizedDescription }
    }

    func captureRecapPhoto(role: String = "pest") async {
        guard !isVisualLocked else { statusLine = "Capture locked while driving."; return }
        guard pendingPhotoContinuation == nil else { statusLine = "Photo capture already in progress."; return }
        guard let stop = activeStop else { statusLine = "Select a stop first."; return }
        do {
            if activeCamera == nil { try attachSession() }
            guard let camera = activeCamera else { return }
            let jpg = try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Data, Error>) in
                pendingPhotoContinuation = cont
                photoTimeoutTask = Task { @MainActor [weak self] in
                    try? await Task.sleep(nanoseconds: 15_000_000_000)
                    self?.completePendingPhoto(.failure(NSError(domain: "WavesVision", code: 14, userInfo: [NSLocalizedDescriptionKey: "Photo capture timed out."])))
                }
                camera.photo.capturePhoto(resolution: .medium, quality: .medium)
            }
            _ = try await api.uploadRecapMedia(serviceId: stop.id, role: role, mediaType: "image", contentType: "image/jpeg", fileData: jpg, durationMs: nil)
            statusLine = "Glasses photo attached to visit report."
        } catch { statusLine = "Photo failed: \(error.localizedDescription)" }
    }

    func toggleSilentRecapClip(role: String = "perimeter") async {
        guard !isVisualLocked else { statusLine = "Capture locked while driving."; return }
        guard let stop = activeStop else { statusLine = "Select a stop first."; return }
        if isRecordingClip {
            clipTimer?.invalidate(); clipTimer = nil; isRecordingClip = false
            guard let writer = clipWriterBox.take() else { return }
            do {
                let (url, durationMs) = try await writer.finish()
                defer { try? FileManager.default.removeItem(at: url) }
                let data = try Data(contentsOf: url)
                _ = try await api.uploadRecapMedia(serviceId: stop.id, role: role, mediaType: "video", contentType: "video/mp4", fileData: data, durationMs: durationMs)
                statusLine = "Silent \(durationMs / 1000)s recap clip uploaded to report."
            } catch { statusLine = "Clip upload failed: \(error.localizedDescription)" }
            return
        }
        do {
            if activeCamera == nil { try attachSession() }
            let outURL = FileManager.default.temporaryDirectory.appendingPathComponent("waves-silent-\(UUID().uuidString).mp4")
            clipWriterBox.set(try SilentVideoClipWriter(outputURL: outURL))
            isRecordingClip = true
            statusLine = "Recording silent exterior clip (15s max)..."
            clipTimer = Timer.scheduledTimer(withTimeInterval: SafetyGuardrails.maxSilentClipSeconds, repeats: false) { [weak self] _ in
                Task { @MainActor in if self?.isRecordingClip == true { await self?.toggleSilentRecapClip(role: role) } }
            }
        } catch { statusLine = error.localizedDescription }
    }

    func stageYardFinding(serviceType: String = "lawn_care") async {
        guard let stop = activeStop else { statusLine = "Select a stop first."; return }
        let note = draftNote.isEmpty ? "Observed opportunity on site via Waves Vision." : draftNote
        do { statusLine = try await api.stageFieldFindingLead(customerId: stop.customerId, serviceId: stop.id, serviceType: serviceType, notes: note) }
        catch { statusLine = error.localizedDescription }
    }

    // Press-to-talk solo dictation (hard 45s auto-shutoff) -> Complete Service draft or IB.
    func toggleSoloVoice(mode: VisionVoiceMode) async {
        if let active = activeVoiceMode {
            voiceTimer?.invalidate(); voiceTimer = nil
            let recURL = recorder?.url; recorder?.stop(); recorder = nil; activeVoiceMode = nil
            guard let url = recURL, let stop = activeStop else { return }
            defer { try? FileManager.default.removeItem(at: url) }
            guard let data = try? Data(contentsOf: url) else { return }
            let elapsed = Int(SafetyGuardrails.clampedVoiceSeconds(Date().timeIntervalSince(voiceStartAt ?? Date())))
            do {
                let text = try await api.transcribeSoloNote(serviceId: stop.id, customerId: stop.customerId, audioData: data, durationSeconds: max(1, elapsed))
                if active == .intelligenceBar {
                    let answer = try await api.queryIntelligenceBar(prompt: text, ownerMode: ownerIBUnlocked)
                    ibReply = answer; speak(answer)
                    await pushDisplayCard(title: "Intelligence Bar", subtitle: ownerIBUnlocked ? "Owner" : "Route", lines: [answer])
                } else {
                    draftNote = text
                    draftProducts = (try? await api.extractVoiceFillProducts(serviceId: stop.id, note: text)) ?? []
                    statusLine = "Draft ready (\(draftProducts.count) product match(es)). Review before sending."
                    await pushDisplayCard(title: "Closeout Draft", subtitle: stop.customerName, lines: [text] + draftProducts)
                }
            } catch { statusLine = error.localizedDescription }
            return
        }
        do {
            let av = AVAudioSession.sharedInstance()
            try av.setCategory(.playAndRecord, mode: .voiceChat, options: [.allowBluetoothHFP, .defaultToSpeaker])
            try av.setActive(true)
            let url = FileManager.default.temporaryDirectory.appendingPathComponent("solo-\(UUID().uuidString).m4a")
            let rec = try AVAudioRecorder(url: url, settings: [AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 16000, AVNumberOfChannelsKey: 1])
            rec.record(); recorder = rec; voiceStartAt = Date(); activeVoiceMode = mode
            statusLine = mode == .intelligenceBar ? "Listening for IB (45s max)..." : "Solo closeout voice active (45s max)..."
            voiceTimer = Timer.scheduledTimer(withTimeInterval: SafetyGuardrails.maxVoiceDurationSeconds, repeats: false) { [weak self] _ in
                Task { @MainActor in if let m = self?.activeVoiceMode { await self?.toggleSoloVoice(mode: m) } }
            }
        } catch { statusLine = "Mic error: \(error.localizedDescription)" }
    }

    func unlockOwnerIBWithFaceID() async {
        do {
            let ok = try await LAContext().evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "Unlock Waves Owner Intelligence Bar for 15 minutes.")
            if ok { lastFaceIDAt = Date(); statusLine = "Owner IB unlocked for 15 minutes." }
        } catch { statusLine = "Face ID required for Owner IB." }
    }

    private func pushDisplayCard(title: String, subtitle: String, lines: [String]) async {
        guard hasDisplay, !isVisualLocked, let display = activeDisplay else { return }
        let card = FlexBox(direction: .column, spacing: 8) {
            MWDATDisplay.Text(title, style: .heading)
            MWDATDisplay.Text(subtitle, style: .meta, color: .secondary)
            MWDATDisplay.Text(lines.prefix(4).joined(separator: "\n"), style: .body)
        }.padding(14)
        try? await display.send(card)
    }

    private func speak(_ text: String) {
        speaker.stopSpeaking(at: .immediate)
        let u = AVSpeechUtterance(string: text); u.rate = 0.52; speaker.speak(u)
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let spd = locations.last?.speed, spd >= 0 else { return }
        Task { @MainActor in self.applySpeed(spd) }
    }
}
