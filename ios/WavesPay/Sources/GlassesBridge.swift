import AVFoundation
import CoreLocation
import Foundation
import MWDATCamera
import MWDATCore
import MWDATInputs
import MWDATMockDevice

// Pure guardrails for Meta AI glasses inside Waves Admin.
enum GlassesGuardrails {
    // 5 mph in m/s: photo/clip capture locks above walking speed (FL driving law).
    static let drivingLockSpeedMps: Double = 2.2352
    // Hard cap on solo push-to-talk dictation clips (FL solo-dictation guardrail).
    static let maxVoiceDurationSeconds: TimeInterval = 45
    // Default 15s recap clip; up to 180s for lawn/T&S walkthrough bench tests.
    static let defaultClipSeconds: TimeInterval = 15
    static let maxClipSeconds: TimeInterval = 180

    static func isVisualLocked(speedMps: Double) -> Bool {
        speedMps.isFinite && speedMps > drivingLockSpeedMps
    }

    static func clampedVoiceSeconds(_ requested: TimeInterval) -> TimeInterval {
        guard requested.isFinite && requested > 0 else { return 0 }
        return min(requested, maxVoiceDurationSeconds)
    }

    static func clampedClipSeconds(_ requested: TimeInterval?) -> TimeInterval {
        guard let r = requested, r.isFinite, r > 0 else { return defaultClipSeconds }
        return min(max(r, 1), maxClipSeconds)
    }

    // Owner ruling 2026-12-18: gate, garage, and lockbox codes ARE spoken aloud
    // over open-ear glasses speakers during stop briefs (no credential redaction).
    static func spokenBrief(
        customerName: String,
        serviceType: String,
        accessLines: [String],
        lastTreatmentLines: [String]
    ) -> String {
        let cleanAccess = accessLines.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        let cleanLast = lastTreatmentLines.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        var parts = ["Stop for \(customerName). Service: \(serviceType)."]
        if !cleanAccess.isEmpty { parts.append(cleanAccess.joined(separator: ". ")) }
        if !cleanLast.isEmpty { parts.append(cleanLast.joined(separator: ". ")) }
        return parts.joined(separator: " ")
    }
}

// Writes compact H.264 MP4 from glasses video frames with ZERO audio track.
struct PendingWiFiAwarePairing: Identifiable {
    let handle: WiFiAwarePairingHandle
    var id: DeviceIdentifier { handle.deviceIdentifier }
}

final class SilentVideoClipWriter: @unchecked Sendable {
    private let writer: AVAssetWriter
    private var input: AVAssetWriterInput?
    private let passthroughHEVC: Bool
    private let outputURL: URL
    private let maxSeconds: TimeInterval
    private var startPTS: CMTime?
    private var lastPTS: CMTime?
    private var finished = false

    init(outputURL: URL, width: Int = 720, height: Int = 1280, maxSeconds: TimeInterval = GlassesGuardrails.defaultClipSeconds, passthroughHEVC: Bool = false) throws {
        try? FileManager.default.removeItem(at: outputURL)
        self.outputURL = outputURL
        self.maxSeconds = GlassesGuardrails.clampedClipSeconds(maxSeconds)
        self.passthroughHEVC = passthroughHEVC
        self.writer = try AVAssetWriter(outputURL: outputURL, fileType: .mp4)
        writer.shouldOptimizeForNetworkUse = true
        if !passthroughHEVC {
            let settings: [String: Any] = [
                AVVideoCodecKey: AVVideoCodecType.h264,
                AVVideoWidthKey: width,
                AVVideoHeightKey: height,
                AVVideoCompressionPropertiesKey: [
                    AVVideoAverageBitRateKey: width >= 720 ? 3_800_000 : 2_200_000,
                    AVVideoProfileLevelKey: AVVideoProfileLevelH264MainAutoLevel,
                ],
            ]
            let videoInput = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
            videoInput.expectsMediaDataInRealTime = true
            guard writer.canAdd(videoInput) else {
                throw NSError(domain: "WavesAdminGlasses", code: 1, userInfo: [NSLocalizedDescriptionKey: "Cannot attach silent video input."])
            }
            writer.add(videoInput)
            self.input = videoInput
            writer.startWriting()
        }
    }

    @discardableResult
    func append(_ sampleBuffer: CMSampleBuffer) -> Bool {
        guard !finished, CMSampleBufferDataIsReady(sampleBuffer) else { return false }
        if input == nil && passthroughHEVC {
            guard let formatHint = CMSampleBufferGetFormatDescription(sampleBuffer) else { return false }
            let passInput = AVAssetWriterInput(mediaType: .video, outputSettings: nil, sourceFormatHint: formatHint)
            passInput.expectsMediaDataInRealTime = true
            guard writer.canAdd(passInput) else { return false }
            writer.add(passInput)
            input = passInput
            guard writer.startWriting() else { return false }
        }
        guard let input else { return false }
        let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        if startPTS == nil { startPTS = pts; writer.startSession(atSourceTime: pts) }
        guard let start = startPTS, CMTimeGetSeconds(CMTimeSubtract(pts, start)) <= maxSeconds else { return false }
        guard input.isReadyForMoreMediaData else { return true }
        lastPTS = pts
        return input.append(sampleBuffer)
    }

    func finish() async throws -> (url: URL, durationMs: Int) {
        finished = true
        guard let input else {
            writer.cancelWriting()
            try? FileManager.default.removeItem(at: outputURL)
            throw NSError(domain: "WavesAdminGlasses", code: 2, userInfo: [NSLocalizedDescriptionKey: "No video frames received for silent clip."])
        }
        input.markAsFinished()
        await withCheckedContinuation { cont in writer.finishWriting { cont.resume() } }
        guard writer.status == .completed else {
            throw writer.error ?? NSError(domain: "WavesAdminGlasses", code: 2, userInfo: [NSLocalizedDescriptionKey: "Silent clip export failed."])
        }
        let ms = (startPTS != nil && lastPTS != nil)
            ? max(500, Int(CMTimeGetSeconds(CMTimeSubtract(lastPTS!, startPTS!)) * 1000))
            : 0
        return (outputURL, ms)
    }

    func cancelAndCleanup() {
        finished = true
        writer.cancelWriting()
        try? FileManager.default.removeItem(at: outputURL)
    }
}

private final class ClipWriterBox: @unchecked Sendable {
    private let lock = NSLock()
    private var writer: SilentVideoClipWriter?
    func set(_ w: SilentVideoClipWriter?) { lock.withLock { writer = w } }
    func take() -> SilentVideoClipWriter? { lock.withLock { defer { writer = nil }; return writer } }
    func append(_ sb: CMSampleBuffer) { lock.withLock { _ = writer?.append(sb) } }
}

// Isolated Meta AI glasses controller inside Waves Admin (never touches Stripe Terminal).
// Always stops the glasses camera stream immediately after every photo or clip to save battery.
@MainActor
final class GlassesBridge: NSObject, ObservableObject, CLLocationManagerDelegate {
    static let shared = GlassesBridge()
    static let callbackHost = "meta-dat"

    static func isMetaCallback(_ url: URL) -> Bool {
        guard url.scheme == "wavespay" else { return false }
        if url.host == callbackHost { return true }
        guard url.host == nil || url.host?.isEmpty == true,
              let comps = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let items = comps.queryItems else { return false }
        return items.contains { $0.name.lowercased().hasPrefix("metawearables") }
    }

    private enum CapturePhase { case idle, preparingPhoto, capturingPhoto, preparingClip, recordingClip }
    private var capturePhase: CapturePhase = .idle
    private var captureToken = 0
    private var isSessionAuthorized = false

    let healthMonitor: GlassesHealthMonitor
    let offlineQueue: GlassesOfflineQueue

    private(set) var isSDKConfigured = false
    private(set) var isConnected = false
    private(set) var deviceName = "No glasses paired"
    private(set) var deviceModel = "none"
    private(set) var batteryPercent: Int?
    private(set) var thermalStatus = "normal"
    private(set) var activeStopLabel: String?
    private(set) var activeStopId: String?
    private(set) var speedMps: Double = 0
    private(set) var isCameraActive = false
    var isRecordingClip: Bool { capturePhase == .recordingClip }
    private(set) var isRecordingVoice = false
    private var isPreparingVoice = false
    private var ownsVoiceAudioSession = false
    private(set) var isTrackingSpeed = false
    private(set) var cameraStopCount = 0
    private(set) var audioSessionDeactivateCount = 0
    private(set) var audioSessionDeactivateFailureCount = 0
    var deactivateAudioSessionHandler: () throws -> Void = {
        try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
    private(set) var lastSpokenText = ""
    var isVisualLocked: Bool { GlassesGuardrails.isVisualLocked(speedMps: speedMps) }

    // Fires for glasses Action Button, Capture Button, "Hey Meta, open Waves", and live health updates.
    var onHardwareEvent: (([String: Any]) -> Void)?
    // Surfaces Meta SDK's one-time iOS 26 Wi-Fi Aware pairing code sheet when needed.
    @Published var pendingWiFiAwarePairing: PendingWiFiAwarePairing?

    private let locationManager = CLLocationManager()
    private let speaker = AVSpeechSynthesizer()
    private let clipWriterBox = ClipWriterBox()
    private var lastLocation: CLLocation?
    private var selectedDeviceId: DeviceIdentifier?
    private var activeSession: DeviceSession?
    private var sessionState: DeviceSessionState = .idle
    private var activeCamera: Camera?
    private var streamState: StreamState = .stopped
    private var activeInputs: Inputs?
    private var voiceInvocations: VoiceInvocationsStream?
    private var deviceStateTokens: [any AnyListenerToken] = []
    private var cameraTokens: [any AnyListenerToken] = []
    private var voiceTokens: [any AnyListenerToken] = []
    private var phoneThermalObserver: NSObjectProtocol?
    private var devicesTask, wifiAwareTask, sessionStartTask, sessionStateTask, sessionErrorTask, sessionStartTimeoutTask, streamReadyTimeoutTask, inputsTask, photoTimeoutTask, disconnectWatchTask: Task<Void, Never>?
    private static let disconnectObservationSeconds: UInt64 = 360
    private var sessionStartWaiters: [CheckedContinuation<Void, Error>] = []
    private var pendingStreamReadyContinuation: CheckedContinuation<Void, Error>?
    private var pendingPhotoContinuation: CheckedContinuation<Data, Error>?
    private var recorder: AVAudioRecorder?
    private var voiceStartAt: Date?
    private var voiceTimer, clipTimer: Timer?
    private var pendingClipCompletion: ((Result<(data: Data, durationMs: Int), Error>) -> Void)?
    private var lastSafetyFlushedItem: GlassesQueuedCapture?
    private var generation = 0

    init(healthMonitor: GlassesHealthMonitor? = nil, offlineQueue: GlassesOfflineQueue? = nil) {
        self.healthMonitor = healthMonitor ?? GlassesHealthMonitor()
        self.offlineQueue = offlineQueue ?? GlassesOfflineQueue()
        super.init()
        configureSDK()
        locationManager.delegate = self
        locationManager.desiredAccuracy = kCLLocationAccuracyBest
        observePhoneThermalState()
    }

    func setActiveStop(id: String?, label: String?) {
        activeStopId = id?.trimmingCharacters(in: .whitespacesAndNewlines)
        activeStopLabel = label?.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    func setInTruckCase(_ inCase: Bool) {
        healthMonitor.setInTruckCase(inCase, stopLabel: activeStopLabel)
        syncDisconnectLocationWatch()
        emitDeviceStatePayload()
    }

    func setDriveAwayAlarmEnabled(_ enabled: Bool) {
        healthMonitor.setDriveAwayAlarmEnabled(enabled)
        emitDeviceStatePayload()
    }

    func clearLastSeenPin() {
        healthMonitor.clearLastSeenPin()
        emitDeviceStatePayload()
    }

    @discardableResult
    func configureSDK() -> Bool {
        do { try Wearables.configure(); isSDKConfigured = true }
        catch WearablesError.alreadyConfigured { isSDKConfigured = true }
        catch { isSDKConfigured = false }
        if isSDKConfigured && devicesTask == nil { observeDevices() }
        if isSDKConfigured && wifiAwareTask == nil { observeWiFiAwarePairing() }
        return isSDKConfigured
    }

    func statusPayload() -> [String: Any] {
        var out: [String: Any] = [
            "sdkConfigured": isSDKConfigured,
            "connected": isConnected,
            "deviceName": deviceName,
            "deviceModel": deviceModel,
            "thermalStatus": thermalStatus,
            "visualLocked": isVisualLocked,
            "cameraActive": isCameraActive,
            "recordingClip": isRecordingClip,
            "recordingVoice": isRecordingVoice,
            "offlineQueuePending": offlineQueue.pendingCount,
        ]
        if let b = batteryPercent { out["batteryPercent"] = b }
        for (k, v) in healthMonitor.statusPayload() { out[k] = v }
        return out
    }

    func handleIncomingURL(_ url: URL) {
        guard isSDKConfigured else { return }
        Task { _ = try? await Wearables.shared.handleUrl(url) }
    }

    func startRegistration() async throws {
        guard isSDKConfigured || configureSDK() else {
            throw NSError(domain: "WavesAdminGlasses", code: 10, userInfo: [NSLocalizedDescriptionKey: "Meta glasses toolkit is not configured in this build."])
        }
        healthMonitor.markGlassesEnrolled()
        try await Wearables.shared.startRegistration()
        healthMonitor.refreshNightlyChargeReminder(authorized: isSessionAuthorized)
    }

    #if DEBUG
    func mockPair(modelName: String) throws -> [String: Any] {
        guard isSDKConfigured || configureSDK() else {
            throw NSError(domain: "WavesAdminGlasses", code: 10, userInfo: [NSLocalizedDescriptionKey: "Meta SDK unavailable."])
        }
        let model: GlassesModel = switch modelName.lowercased() {
        case "vanguard", "oakleymetavanguard": .oakleyMetaVanguard
        case "hstn", "oakleymetahstn": .oakleyMetaHSTN
        case "display", "metaraybandisplay": .metaRayBanDisplay
        case "rayban", "raybanmeta": .rayBanMeta
        default: .metaGlasses
        }
        let kit = MockDeviceKit.shared
        kit.enable(config: MockDeviceKitConfig(initiallyRegistered: true, initialPermissionsGranted: true))
        let pair = try kit.pairGlasses(model: model)
        pair.powerOn(); pair.unfold(); pair.don()
        selectedDeviceId = Wearables.shared.devices.last
        isConnected = true
        deviceModel = model.rawValue
        deviceName = "Mock \(model.rawValue)"
        batteryPercent = 94
        return statusPayload()
    }
    #endif

    func startSpeedTracking() {
        switch locationManager.authorizationStatus {
        case .authorizedWhenInUse, .authorizedAlways:
            guard !isTrackingSpeed else { return }
            locationManager.startUpdatingLocation()
            isTrackingSpeed = true
        case .notDetermined:
            locationManager.requestWhenInUseAuthorization()
        default:
            break
        }
    }

    func stopSpeedTracking() {
        if isTrackingSpeed {
            locationManager.stopUpdatingLocation()
            isTrackingSpeed = false
        }
        speedMps = 0
    }

    func applySpeed(_ spd: Double) {
        guard spd.isFinite && spd >= 0 else { return }
        speedMps = spd
        guard isVisualLocked else { return }
        if isRecordingClip {
            let cb = pendingClipCompletion
            pendingClipCompletion = nil
            Task { @MainActor [weak self] in
                guard let self else { return }
                do { cb?(.success(try await self.stopSilentClip())) }
                catch { self.stopCameraSession(); cb?(.failure(error)) }
            }
        } else if isCameraActive {
            stopCameraSession()
        }
    }

    @discardableResult
    func speak(_ text: String) -> Bool {
        let cleaned = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty, !HandoffLock.shared.isActive, !isRecordingVoice, !isPreparingVoice else { return false }
        lastSpokenText = cleaned
        speaker.stopSpeaking(at: .immediate)
        let u = AVSpeechUtterance(string: cleaned)
        u.rate = 0.52
        speaker.speak(u)
        return true
    }

    func stopSpeaking() {
        speaker.stopSpeaking(at: .immediate)
    }

    // Stops camera streaming immediately so glasses never idle in high-power Wi-Fi mode.
    func stopCameraSession() {
        let hadActive = isCameraActive || activeCamera != nil || !cameraTokens.isEmpty || pendingPhotoContinuation != nil || pendingStreamReadyContinuation != nil
        photoTimeoutTask?.cancel(); photoTimeoutTask = nil
        streamReadyTimeoutTask?.cancel(); streamReadyTimeoutTask = nil
        let tokensToCancel = cameraTokens; cameraTokens = []
        if !tokensToCancel.isEmpty {
            Task { for t in tokensToCancel { await t.cancel() } }
        }
        activeCamera?.stream.stop()
        activeCamera?.stop()
        activeCamera = nil
        streamState = .stopped
        isCameraActive = false
        if hadActive { cameraStopCount += 1 }
        completePendingStreamReady(.failure(NSError(domain: "WavesAdminGlasses", code: 15, userInfo: [NSLocalizedDescriptionKey: "Camera stopped."])))
        completePendingPhoto(.failure(NSError(domain: "WavesAdminGlasses", code: 15, userInfo: [NSLocalizedDescriptionKey: "Camera stopped."])))
    }

    func pauseForHandoff() {
        generation += 1
        speaker.stopSpeaking(at: .immediate)
        voiceTimer?.invalidate(); voiceTimer = nil
        clipTimer?.invalidate(); clipTimer = nil
        if let pending = pendingWiFiAwarePairing {
            pending.handle.cancel()
            pendingWiFiAwarePairing = nil
        }
        if let rec = recorder {
            let url = rec.url
            rec.stop()
            try? FileManager.default.removeItem(at: url)
        }
        recorder = nil; isRecordingVoice = false; isPreparingVoice = false; voiceStartAt = nil
        deactivateVoiceAudioSession()
        capturePhase = .idle; pendingClipCompletion = nil; clipWriterBox.take()?.cancelAndCleanup()
        disconnectWatchTask?.cancel(); disconnectWatchTask = nil
        healthMonitor.cancelPendingReminders()
        stopCameraSession()
        stopSpeedTracking()
    }

    func resumePassiveListenersIfConnected() {
        isSessionAuthorized = true
        guard !HandoffLock.shared.isActive else { return }
        healthMonitor.refreshNightlyChargeReminder(authorized: isSessionAuthorized)
        if isSDKConfigured && devicesTask == nil { observeDevices() }
        guard isConnected, let id = selectedDeviceId ?? Wearables.shared.devices.first else {
            syncDisconnectLocationWatch()
            return
        }
        disconnectWatchTask?.cancel(); disconnectWatchTask = nil
        startSpeedTracking()
        attachPassiveTriggers(deviceId: id)
    }

    private func validateCaptureAllowed(gen: Int, label: String) throws {
        guard gen == generation else {
            throw NSError(domain: "WavesAdminGlasses", code: 15, userInfo: [NSLocalizedDescriptionKey: "\(label) cancelled."])
        }
        guard !HandoffLock.shared.isActive else {
            throw NSError(domain: "WavesAdminGlasses", code: 11, userInfo: [NSLocalizedDescriptionKey: "Glasses are paused during customer hand-off."])
        }
        guard !isVisualLocked else {
            throw NSError(domain: "WavesAdminGlasses", code: 12, userInfo: [NSLocalizedDescriptionKey: "\(label) is locked while driving."])
        }
        guard !healthMonitor.thermalCooldownRequired else {
            throw NSError(domain: "WavesAdminGlasses", code: 28, userInfo: [NSLocalizedDescriptionKey: "\(label) is paused until glasses and iPhone cool down."])
        }
    }

    func capturePhoto() async throws -> Data {
        guard capturePhase == .idle else {
            throw NSError(domain: "WavesAdminGlasses", code: 13, userInfo: [NSLocalizedDescriptionKey: "Another capture is already running."])
        }
        let gen = generation
        try validateCaptureAllowed(gen: gen, label: "Photo capture")
        captureToken += 1
        let token = captureToken
        capturePhase = .preparingPhoto
        defer {
            if token == captureToken && gen == generation {
                if capturePhase == .preparingPhoto || capturePhase == .capturingPhoto { capturePhase = .idle }
                stopCameraSession()
            }
        }
        startSpeedTracking()
        try await ensureCameraPermission()
        try validateCaptureAllowed(gen: gen, label: "Photo capture")
        let stream = try await attachCameraSession()
        try validateCaptureAllowed(gen: gen, label: "Photo capture")
        capturePhase = .capturingPhoto
        let data = try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Data, Error>) in
            pendingPhotoContinuation = cont
            photoTimeoutTask = Task { @MainActor [weak self] in
                do { try await Task.sleep(nanoseconds: 15_000_000_000) } catch { return }
                guard let self, !Task.isCancelled, self.captureToken == token, self.generation == gen else { return }
                self.completePendingPhoto(.failure(NSError(domain: "WavesAdminGlasses", code: 16, userInfo: [NSLocalizedDescriptionKey: "Photo capture timed out."])))
            }
            guard stream.capturePhoto(format: .jpeg) else {
                completePendingPhoto(.failure(NSError(domain: "WavesAdminGlasses", code: 24, userInfo: [NSLocalizedDescriptionKey: "Glasses camera rejected photo shutter; try again."])))
                return
            }
        }
        guard gen == generation else {
            throw NSError(domain: "WavesAdminGlasses", code: 15, userInfo: [NSLocalizedDescriptionKey: "Session ended during photo capture."])
        }
        return data
    }

    func startSilentClip(
        maxSeconds: TimeInterval? = nil,
        resolution: String? = nil,
        backgroundSafeHEVC: Bool = false,
        onAutoFinish: ((Result<(data: Data, durationMs: Int), Error>) -> Void)? = nil
    ) async throws {
        guard capturePhase == .idle else {
            throw NSError(domain: "WavesAdminGlasses", code: 13, userInfo: [NSLocalizedDescriptionKey: "Another capture is already running."])
        }
        let gen = generation
        try validateCaptureAllowed(gen: gen, label: "Video capture")
        let requestedLimit = GlassesGuardrails.clampedClipSeconds(maxSeconds)
        let capLimit = healthMonitor.shouldThrottleCapture ? min(requestedLimit, TimeInterval(max(5, healthMonitor.recommendedClipMaxSeconds))) : requestedLimit
        let useHigh = (resolution?.lowercased() == "high") && !healthMonitor.shouldThrottleCapture
        let targetResolution: StreamingResolution = useHigh ? .high : .medium
        let targetWidth = useHigh ? Self.highClipStreamWidth : Self.clipStreamWidth
        let targetHeight = useHigh ? Self.highClipStreamHeight : Self.clipStreamHeight
        let targetCodec: VideoCodec = backgroundSafeHEVC ? .hvc1 : Self.clipStreamCodec
        captureToken += 1
        let token = captureToken
        capturePhase = .preparingClip
        var started = false
        defer {
            if !started && token == captureToken && gen == generation {
                if capturePhase == .preparingClip { capturePhase = .idle }
                stopCameraSession()
            }
        }
        startSpeedTracking()
        try await ensureCameraPermission()
        try validateCaptureAllowed(gen: gen, label: "Video capture")
        _ = try await attachCameraSession(resolution: targetResolution, codec: targetCodec)
        try validateCaptureAllowed(gen: gen, label: "Video capture")
        let outURL = FileManager.default.temporaryDirectory.appendingPathComponent("waves-clip-\(UUID().uuidString).mp4")
        clipWriterBox.set(try SilentVideoClipWriter(
            outputURL: outURL,
            width: targetWidth,
            height: targetHeight,
            maxSeconds: capLimit,
            passthroughHEVC: backgroundSafeHEVC
        ))
        capturePhase = .recordingClip
        started = true
        pendingClipCompletion = onAutoFinish
        clipTimer?.invalidate()
        clipTimer = Timer.scheduledTimer(withTimeInterval: capLimit, repeats: false) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.isRecordingClip else { return }
                let cb = self.pendingClipCompletion
                self.pendingClipCompletion = nil
                do { cb?(.success(try await self.stopSilentClip())) }
                catch { cb?(.failure(error)) }
            }
        }
    }

    func stopSilentClip() async throws -> (data: Data, durationMs: Int) {
        let gen = generation
        clipTimer?.invalidate(); clipTimer = nil
        if capturePhase == .recordingClip { capturePhase = .idle }
        pendingClipCompletion = nil
        let writer = clipWriterBox.take()
        // Stop the glasses camera stream immediately before file finalization to protect battery.
        stopCameraSession()
        guard let writer else {
            throw NSError(domain: "WavesAdminGlasses", code: 17, userInfo: [NSLocalizedDescriptionKey: "No active clip recording."])
        }
        let (url, durationMs) = try await writer.finish()
        defer { try? FileManager.default.removeItem(at: url) }
        guard gen == generation else {
            throw NSError(domain: "WavesAdminGlasses", code: 15, userInfo: [NSLocalizedDescriptionKey: "Session ended during clip export."])
        }
        return (try Data(contentsOf: url), durationMs)
    }

    func beginSilentClipForTesting(writer: SilentVideoClipWriter) {
        clipWriterBox.set(writer)
        isCameraActive = true
        capturePhase = .recordingClip
    }

    private func ensureMicrophonePermission() async -> Bool {
        switch AVAudioApplication.shared.recordPermission {
        case .granted: return true
        case .denied: return false
        case .undetermined: return await AVAudioApplication.requestRecordPermission()
        @unknown default: return false
        }
    }

    func startSoloVoice(onAutoStop: ((Result<(data: Data, durationSeconds: Int), Error>) -> Void)? = nil) async throws {
        guard !HandoffLock.shared.isActive else {
            throw NSError(domain: "WavesAdminGlasses", code: 11, userInfo: [NSLocalizedDescriptionKey: "Glasses are paused during customer hand-off."])
        }
        guard !isRecordingVoice, !isPreparingVoice else {
            throw NSError(domain: "WavesAdminGlasses", code: 13, userInfo: [NSLocalizedDescriptionKey: "Voice recording is already active."])
        }
        let gen = generation
        isPreparingVoice = true
        defer { if gen == generation { isPreparingVoice = false } }
        guard await ensureMicrophonePermission() else {
            throw NSError(domain: "WavesAdminGlasses", code: 22, userInfo: [NSLocalizedDescriptionKey: "Microphone access is required for glasses voice notes. Enable it in iPhone Settings."])
        }
        guard gen == generation, !HandoffLock.shared.isActive else {
            throw NSError(domain: "WavesAdminGlasses", code: 15, userInfo: [NSLocalizedDescriptionKey: "Voice recording cancelled."])
        }
        stopSpeaking()
        let av = AVAudioSession.sharedInstance()
        try av.setCategory(.playAndRecord, mode: .voiceChat, options: [.allowBluetoothHFP, .defaultToSpeaker])
        try av.setActive(true)
        ownsVoiceAudioSession = true
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("waves-voice-\(UUID().uuidString).m4a")
        let rec: AVAudioRecorder
        do {
            rec = try AVAudioRecorder(url: url, settings: [
                AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 16000, AVNumberOfChannelsKey: 1,
            ])
        } catch {
            deactivateVoiceAudioSession()
            throw error
        }
        guard rec.record() else {
            try? FileManager.default.removeItem(at: url)
            deactivateVoiceAudioSession()
            throw NSError(domain: "WavesAdminGlasses", code: 23, userInfo: [NSLocalizedDescriptionKey: "Could not start microphone recording."])
        }
        recorder = rec; voiceStartAt = Date(); isRecordingVoice = true
        voiceTimer?.invalidate()
        voiceTimer = Timer.scheduledTimer(withTimeInterval: GlassesGuardrails.maxVoiceDurationSeconds, repeats: false) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.isRecordingVoice else { return }
                do { onAutoStop?(.success(try self.stopSoloVoice())) }
                catch { onAutoStop?(.failure(error)) }
            }
        }
    }

    func stopSoloVoice() throws -> (data: Data, durationSeconds: Int) {
        voiceTimer?.invalidate(); voiceTimer = nil
        let url = recorder?.url
        recorder?.stop(); recorder = nil; isRecordingVoice = false
        let elapsed = Int(GlassesGuardrails.clampedVoiceSeconds(Date().timeIntervalSince(voiceStartAt ?? Date())))
        voiceStartAt = nil
        deactivateVoiceAudioSession()
        guard let url else {
            throw NSError(domain: "WavesAdminGlasses", code: 18, userInfo: [NSLocalizedDescriptionKey: "No active voice recording."])
        }
        defer { try? FileManager.default.removeItem(at: url) }
        return (try Data(contentsOf: url), max(1, elapsed))
    }

    private func deactivateVoiceAudioSession() {
        guard ownsVoiceAudioSession else { return }
        do {
            try deactivateAudioSessionHandler()
            ownsVoiceAudioSession = false
            audioSessionDeactivateCount += 1
        } catch {
            audioSessionDeactivateFailureCount += 1
            if (error as NSError).code == AVAudioSession.ErrorCode.isBusy.rawValue {
                ownsVoiceAudioSession = false
            }
        }
    }

    func setRecordingVoiceForTesting(_ active: Bool, ownsSession: Bool? = nil) {
        isRecordingVoice = active
        ownsVoiceAudioSession = ownsSession ?? active
    }

    func setPreparingVoiceForTesting(_ active: Bool) {
        isPreparingVoice = active
    }

    func signOut() {
        isSessionAuthorized = false
        pauseForHandoff()
        cancelDeviceStateTokens()
        tearDownPassiveListeners()
        resetDeviceSession()
    }

    // MARK: - Private Meta DAT wiring

    private func observePhoneThermalState() {
        phoneThermalObserver = NotificationCenter.default.addObserver(forName: ProcessInfo.thermalStateDidChangeNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                var snap = self.healthMonitor.lastSnapshot
                snap.phoneThermalLevel = GlassesHealthSnapshot.phoneThermalName(ProcessInfo.processInfo.thermalState)
                self.applyHealthSnapshot(snap)
            }
        }
    }
    private func cancelDeviceStateTokens() {
        let tokens = deviceStateTokens; deviceStateTokens = []
        if !tokens.isEmpty { Task { for t in tokens { await t.cancel() } } }
    }
    private func emitDeviceStatePayload() { var p = statusPayload(); p["event"] = "deviceState"; onHardwareEvent?(p) }
    private func syncDisconnectLocationWatch() {
        if healthMonitor.needsDisconnectLocationWatch && isSessionAuthorized && !HandoffLock.shared.isActive {
            startSpeedTracking()
            guard disconnectWatchTask == nil else { return }
            disconnectWatchTask = Task { @MainActor [weak self] in
                do { try await Task.sleep(nanoseconds: Self.disconnectObservationSeconds * 1_000_000_000) }
                catch { return }
                guard let self, !Task.isCancelled else { return }
                self.disconnectWatchTask = nil
                if !self.isConnected && !self.isCameraActive && !self.isRecordingClip {
                    self.stopSpeedTracking()
                }
            }
        } else {
            disconnectWatchTask?.cancel(); disconnectWatchTask = nil
            if !isConnected && !isCameraActive && !isRecordingClip { stopSpeedTracking() }
        }
    }

    private func applyHealthSnapshot(_ snap: GlassesHealthSnapshot) {
        isConnected = snap.connected; deviceName = snap.deviceName; batteryPercent = snap.batteryLevel; thermalStatus = snap.thermalLevel
        let events = healthMonitor.evaluate(snap, location: lastLocation, stopLabel: activeStopLabel)
        healthMonitor.refreshNightlyChargeReminder(authorized: isSessionAuthorized)
        emitDeviceStatePayload()
        events.forEach { handleHealthEvent($0) }
    }
    private func handleHealthEvent(_ event: GlassesHealthEvent) {
        if event.shouldFlushAndStopCamera { flushActiveClipForSafety() }
        guard isSessionAuthorized, healthMonitor.hasEnrolledGlasses, !HandoffLock.shared.isActive else { return }
        if event.shouldSpeak && !isRecordingVoice { _ = speak(event.body) }
        if event.shouldNotify { healthMonitor.deliverLocalNotification(event) }
        onHardwareEvent?(event.toPayload())
    }
    func notifyQueueChanged() { emitDeviceStatePayload() }
    func consumeLastSafetyFlushedItem() -> GlassesQueuedCapture? {
        defer { lastSafetyFlushedItem = nil }
        return lastSafetyFlushedItem
    }

    private func flushActiveClipForSafety() {
        guard isRecordingClip else { if isCameraActive { stopCameraSession() }; return }
        let cb = pendingClipCompletion; pendingClipCompletion = nil
        Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                let clip = try await self.stopSilentClip()
                let saved = try? self.offlineQueue.enqueue(
                    data: clip.data, kind: "safety_flush_clip", contentType: "video/mp4",
                    durationMs: clip.durationMs, stopId: self.activeStopId,
                    note: "Auto-saved on thermal or low-battery pause"
                )
                self.lastSafetyFlushedItem = saved
                self.emitDeviceStatePayload()
                cb?(.success(clip))
            } catch { self.stopCameraSession(); cb?(.failure(error)) }
        }
    }
    private func snapshot(from device: Device, state st: DeviceState? = nil, link: LinkState? = nil, compat: Compatibility? = nil) -> GlassesHealthSnapshot {
        GlassesHealthSnapshot(
            connected: (link ?? st?.linkState ?? device.linkState) == .connected,
            deviceName: device.name.isEmpty ? "Meta glasses" : device.name,
            batteryLevel: GlassesHealthSnapshot.normalizedBattery(st?.batteryLevel ?? device.batteryLevel),
            chargingState: String(describing: st?.chargingState ?? device.chargingState),
            donState: String(describing: st?.donState ?? device.donState),
            hingeState: String(describing: st?.hingeState ?? device.hingeState),
            thermalLevel: String(describing: st?.thermalLevel ?? device.thermalLevel),
            phoneThermalLevel: GlassesHealthSnapshot.phoneThermalName(ProcessInfo.processInfo.thermalState),
            compatibility: String(describing: compat ?? st?.compatibility ?? device.compatibility())
        )
    }
    private func attachDeviceStateListeners(for device: Device) {
        cancelDeviceStateTokens()
        let devId = device.identifier
        let push: (DeviceState?, LinkState?, Compatibility?) -> Void = { [weak self] st, link, compat in
            Task { @MainActor [weak self] in
                guard let self, self.selectedDeviceId == devId else { return }
                let snap = self.snapshot(from: device, state: st, link: link, compat: compat)
                if snap != self.healthMonitor.lastSnapshot { self.applyHealthSnapshot(snap) }
            }
        }
        deviceStateTokens = [
            device.addDeviceStateListener { push($0, nil, nil) },
            device.addLinkStateListener { push(nil, $0, nil) },
            device.addCompatibilityListener { push(nil, nil, $0) },
        ]
    }

    private func observeWiFiAwarePairing() {
        let updates = Wearables.shared.wiFiAwarePairingUpdates
        wifiAwareTask = Task { @MainActor [weak self] in
            for await state in updates {
                guard let self else { break }
                switch state {
                case let .awaitingConfirmation(handle):
                    if HandoffLock.shared.isActive {
                        handle.cancel()
                    } else {
                        self.pendingWiFiAwarePairing = PendingWiFiAwarePairing(handle: handle)
                    }
                case .finished:
                    self.pendingWiFiAwarePairing = nil
                @unknown default:
                    break
                }
            }
        }
    }

    private func resetDeviceSession() {
        sessionStateTask?.cancel(); sessionStateTask = nil
        sessionErrorTask?.cancel(); sessionErrorTask = nil
        sessionStartTimeoutTask?.cancel(); sessionStartTimeoutTask = nil
        stopCameraSession()
        activeSession?.stop()
        activeSession = nil
        sessionState = .idle
        completeSessionStartWaiters(.failure(NSError(domain: "WavesAdminGlasses", code: 21, userInfo: [NSLocalizedDescriptionKey: "Meta glasses session reset."])))
    }

    private func completeSessionStartWaiters(_ result: Result<Void, Error>) {
        sessionStartTimeoutTask?.cancel(); sessionStartTimeoutTask = nil
        let waiters = sessionStartWaiters
        sessionStartWaiters = []
        for cont in waiters { cont.resume(with: result) }
    }

    private func completePendingStreamReady(_ result: Result<Void, Error>) {
        streamReadyTimeoutTask?.cancel(); streamReadyTimeoutTask = nil
        guard let cont = pendingStreamReadyContinuation else { return }
        pendingStreamReadyContinuation = nil
        cont.resume(with: result)
    }

    private func observeDevices() {
        devicesTask = Task { [weak self] in
            for await ids in Wearables.shared.devicesStream() {
                guard let self else { return }
                let devices = ids.compactMap { Wearables.shared.deviceForIdentifier($0) }
                guard let chosen = devices.first(where: { $0.linkState == .connected }) ?? devices.first else {
                    let hadDevice = isConnected || selectedDeviceId != nil
                    cancelDeviceStateTokens()
                    selectedDeviceId = nil
                    deviceModel = "none"
                    applyHealthSnapshot(GlassesHealthSnapshot(
                        connected: false,
                        deviceName: "No glasses paired",
                        phoneThermalLevel: GlassesHealthSnapshot.phoneThermalName(ProcessInfo.processInfo.thermalState)
                    ))
                    if hadDevice {
                        tearDownPassiveListeners(); resetDeviceSession()
                    }
                    syncDisconnectLocationWatch()
                    continue
                }
                let hadPrevious = selectedDeviceId != nil
                let changed = selectedDeviceId != chosen.identifier
                selectedDeviceId = chosen.identifier
                deviceModel = chosen.deviceType().rawValue
                applyHealthSnapshot(snapshot(from: chosen))
                if hadPrevious && changed { tearDownPassiveListeners(); resetDeviceSession() }
                if changed || deviceStateTokens.isEmpty {
                    attachDeviceStateListeners(for: chosen)
                }
                if isConnected && isSessionAuthorized && !HandoffLock.shared.isActive {
                    disconnectWatchTask?.cancel(); disconnectWatchTask = nil
                    startSpeedTracking()
                    attachPassiveTriggers(deviceId: chosen.identifier)
                } else {
                    syncDisconnectLocationWatch()
                }
            }
        }
    }

    private func ensureCameraPermission() async throws {
        let status = try await Wearables.shared.checkPermissionStatus(.camera)
        if status == .granted { return }
        let requested = try await Wearables.shared.requestPermission(.camera)
        guard requested == .granted else {
            throw NSError(domain: "WavesAdminGlasses", code: 20, userInfo: [NSLocalizedDescriptionKey: "Camera permission for Meta glasses was denied. Enable it in Meta AI."])
        }
    }

    private func ensureStartedSession() async throws -> DeviceSession {
        if let existing = activeSession, sessionState == .started || existing.state == .started {
            sessionState = .started
            return existing
        }
        if let existing = activeSession, sessionState == .stopped || sessionState == .stopping || existing.state == .stopped {
            resetDeviceSession()
        }
        if activeSession == nil {
            guard isSDKConfigured, let id = selectedDeviceId ?? Wearables.shared.devices.first else {
                throw NSError(domain: "WavesAdminGlasses", code: 10, userInfo: [NSLocalizedDescriptionKey: "Pair Meta glasses first."])
            }
            let created = try Wearables.shared.createSession(deviceSelector: SpecificDeviceSelector(device: id))
            let states = created.stateStream()
            let errors = created.errorStream()
            activeSession = created
            sessionState = .starting
            sessionStateTask = Task { @MainActor [weak self] in
                for await state in states {
                    guard let self, self.activeSession === created else { break }
                    self.sessionState = state
                    if state == .started {
                        self.completeSessionStartWaiters(.success(()))
                    } else if state == .stopped {
                        self.completeSessionStartWaiters(.failure(NSError(domain: "WavesAdminGlasses", code: 21, userInfo: [NSLocalizedDescriptionKey: "Meta glasses session stopped before ready."])))
                    }
                }
            }
            sessionErrorTask = Task { @MainActor [weak self] in
                for await err in errors {
                    guard let self, self.activeSession === created else { break }
                    if err == .datAppOnTheGlassesUpdateRequired {
                        try? await Wearables.shared.openDATGlassesAppUpdate()
                    } else if err == .thermalCritical || err == .thermalEmergency {
                        self.handleHealthEvent(self.healthMonitor.handleStreamOrSessionError(kind: "thermalHot", message: "Waves Vision overheated. Camera paused to cool down."))
                    } else if err == .batteryCritical || err == .peakPowerShutdown {
                        self.handleHealthEvent(self.healthMonitor.handleStreamOrSessionError(kind: "batteryCritical", message: "Waves Vision battery is critical. Camera paused."))
                    } else if err == .deviceNotWorn {
                        self.handleHealthEvent(self.healthMonitor.handleStreamOrSessionError(kind: "deviceNotWorn", message: "Put glasses on with arms open before capturing."))
                    }
                    let msg = err.errorDescription ?? err.description
                    let nsErr = NSError(domain: "WavesAdminGlasses", code: 25, userInfo: [NSLocalizedDescriptionKey: msg])
                    self.completeSessionStartWaiters(.failure(nsErr))
                    self.completePendingStreamReady(.failure(nsErr))
                }
            }
            do {
                try created.start()
            } catch {
                if let dsErr = error as? DeviceSessionError, dsErr == .datAppOnTheGlassesUpdateRequired {
                    try? await Wearables.shared.openDATGlassesAppUpdate()
                }
                resetDeviceSession()
                throw error
            }
        } else if let existing = activeSession, existing.state == .paused {
            existing.resume()
        }
        if let existing = activeSession, sessionState == .started || existing.state == .started {
            sessionState = .started
            return existing
        }
        let targetSession = activeSession
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            sessionStartWaiters.append(cont)
            if sessionStartTimeoutTask == nil {
                sessionStartTimeoutTask = Task { @MainActor [weak self] in
                    do { try await Task.sleep(nanoseconds: 12_000_000_000) } catch { return }
                    guard let self, !Task.isCancelled, self.activeSession === targetSession else { return }
                    self.completeSessionStartWaiters(.failure(NSError(domain: "WavesAdminGlasses", code: 21, userInfo: [NSLocalizedDescriptionKey: "Timed out waiting for Meta glasses session (wear glasses unfolded)."])))
                }
            }
        }
        guard let started = activeSession, sessionState == .started || started.state == .started else {
            throw NSError(domain: "WavesAdminGlasses", code: 21, userInfo: [NSLocalizedDescriptionKey: "Meta glasses session did not start."])
        }
        return started
    }

    private func attachPassiveTriggers(deviceId: DeviceIdentifier) {
        if activeInputs == nil && sessionStartTask == nil {
            let gen = generation
            sessionStartTask = Task { @MainActor [weak self] in
                defer { self?.sessionStartTask = nil }
                guard let self, let session = try? await self.ensureStartedSession(),
                      gen == self.generation, self.activeInputs == nil else { return }
                let cfg = InputsConfiguration(sources: [.actionButton, .captureButton, .captouch, .neuralBand], consumeBack: false)
                guard let inputs = try? session.addInputs(configuration: cfg) else { return }
                self.activeInputs = inputs
                self.inputsTask = Task { [weak self] in
                    for await ev in inputs.events {
                        await MainActor.run { self?.forwardInputEvent(ev) }
                    }
                }
            }
        }
        if voiceInvocations == nil, let stream = try? VoiceInvocationsStream(wearables: Wearables.shared) {
            let token = stream.invocationsPublisher.listen { [weak self] inv in
                Task { @MainActor in
                    guard let self, !HandoffLock.shared.isActive else { return }
                    if let launch = inv as? LaunchApp {
                        _ = await launch.responseHandle.sendSuccess(actionOutput: "Waves Admin ready.")
                        self.onHardwareEvent?(["event": "voiceLaunch", "source": "heyMeta"])
                    }
                }
            }
            if (try? stream.start(deviceIdentifier: deviceId)) != nil {
                voiceInvocations = stream
                voiceTokens.append(token)
            } else {
                Task { await token.cancel() }
            }
        }
    }

    private func tearDownPassiveListeners() {
        sessionStartTask?.cancel(); sessionStartTask = nil
        inputsTask?.cancel(); inputsTask = nil
        activeInputs = nil
        let tokensToCancel = voiceTokens; voiceTokens = []
        if !tokensToCancel.isEmpty {
            Task { for t in tokensToCancel { await t.cancel() } }
        }
        voiceInvocations?.stop(); voiceInvocations = nil
    }

    private func forwardInputEvent(_ ev: InputEvent) {
        guard !HandoffLock.shared.isActive else { return }
        switch ev {
        case .button(.action, _, _):
            onHardwareEvent?(["event": "actionButton", "source": "glasses"])
        case .capture(let press, _, _):
            onHardwareEvent?(["event": "captureButton", "press": String(describing: press)])
        default:
            break
        }
    }

    // Decoded raw frames (.medium = 504x896; .high = 720x1280) feed AVAssetWriter H.264 silent clips
    // and production stream.capturePhoto(format: .jpeg). Optional .hvc1 enables background-safe clips.
    static let clipStreamCodec: VideoCodec = .raw
    static let clipStreamWidth = 504
    static let clipStreamHeight = 896
    static let highClipStreamWidth = 720
    static let highClipStreamHeight = 1280

    private func attachCameraSession(resolution: StreamingResolution = .medium, codec: VideoCodec = GlassesBridge.clipStreamCodec) async throws -> MWDATCamera.Stream {
        let session = try await ensureStartedSession()
        if activeCamera == nil {
            let cfg = StreamConfiguration(videoCodec: codec, audioCodec: nil, resolution: resolution, frameRate: 24)
            guard let camera = try session.addCamera(config: cfg) else {
                throw NSError(domain: "WavesAdminGlasses", code: 14, userInfo: [NSLocalizedDescriptionKey: "Camera unavailable on paired glasses."])
            }
            let writerBox = clipWriterBox
            cameraTokens.append(camera.stream.videoFramePublisher.listen { writerBox.append($0.sampleBuffer) })
            cameraTokens.append(camera.stream.photoDataPublisher.listen { [weak self] p in
                Task { @MainActor in
                    guard let self, self.activeCamera === camera else { return }
                    self.completePendingPhoto(.success(p.data))
                }
            })
            cameraTokens.append(camera.stream.errorPublisher.listen { [weak self] err in
                Task { @MainActor in
                    guard let self, self.activeCamera === camera else { return }
                    if err == .thermalHot {
                        self.handleHealthEvent(self.healthMonitor.handleStreamOrSessionError(kind: "thermalHot", message: "Waves Vision is too hot. Camera paused to cool down."))
                    } else if err == .batteryLow || err == .peakPowerLimit {
                        self.handleHealthEvent(self.healthMonitor.handleStreamOrSessionError(kind: "batteryCritical", message: "Waves Vision battery too low for video. Saved clip and stopped camera."))
                    } else if err == .hingesClosed {
                        self.handleHealthEvent(self.healthMonitor.handleStreamOrSessionError(kind: "hingesClosed", message: "Glasses arms closed — video stopped."))
                    }
                    let msg = err.errorDescription ?? err.description
                    let nsErr = NSError(domain: "WavesAdminGlasses", code: 19, userInfo: [NSLocalizedDescriptionKey: msg])
                    self.completePendingStreamReady(.failure(nsErr))
                    self.completePendingPhoto(.failure(nsErr))
                }
            })
            cameraTokens.append(camera.stream.statePublisher.listen { [weak self] state in
                Task { @MainActor in
                    guard let self, self.activeCamera === camera else { return }
                    self.streamState = state
                    if state == .streaming { self.completePendingStreamReady(.success(())) }
                }
            })
            activeCamera = camera
            streamState = camera.stream.state
            isCameraActive = true
            camera.stream.start()
        }
        guard let camera = activeCamera else {
            throw NSError(domain: "WavesAdminGlasses", code: 14, userInfo: [NSLocalizedDescriptionKey: "Camera unavailable on paired glasses."])
        }
        if streamState != .streaming && camera.stream.state != .streaming {
            guard pendingStreamReadyContinuation == nil else {
                throw NSError(domain: "WavesAdminGlasses", code: 26, userInfo: [NSLocalizedDescriptionKey: "Camera stream startup already in progress."])
            }
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                pendingStreamReadyContinuation = cont
                streamReadyTimeoutTask = Task { @MainActor [weak self] in
                    do { try await Task.sleep(nanoseconds: 60_000_000_000) } catch { return }
                    guard let self, !Task.isCancelled, self.activeCamera === camera else { return }
                    self.completePendingStreamReady(.failure(NSError(domain: "WavesAdminGlasses", code: 27, userInfo: [NSLocalizedDescriptionKey: "Timed out waiting for glasses camera stream (state: \(String(describing: self.streamState)))."])))
                }
            }
        }
        return camera.stream
    }

    private func completePendingPhoto(_ result: Result<Data, Error>) {
        photoTimeoutTask?.cancel(); photoTimeoutTask = nil
        guard let cont = pendingPhotoContinuation else { return }
        pendingPhotoContinuation = nil
        cont.resume(with: result)
    }

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        Task { @MainActor in
            if self.isConnected || self.isCameraActive || self.isRecordingClip || self.healthMonitor.needsDisconnectLocationWatch {
                self.startSpeedTracking()
            }
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let loc = locations.last else { return }
        Task { @MainActor in
            self.lastLocation = loc
            if loc.speed >= 0 { self.applySpeed(loc.speed) }
            if let alert = self.healthMonitor.evaluateLocationWhileDisconnected(loc, stopLabel: self.activeStopLabel) {
                self.handleHealthEvent(alert)
            }
            if !self.isConnected && !self.healthMonitor.needsDisconnectLocationWatch {
                self.disconnectWatchTask?.cancel(); self.disconnectWatchTask = nil
                if !self.isCameraActive && !self.isRecordingClip { self.stopSpeedTracking() }
            }
        }
    }
}
