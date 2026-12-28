import AVFoundation
import CoreLocation
import Foundation
import MWDATCamera
import MWDATCore
import MWDATInputs
import MWDATMockDevice
import UIKit

// Pure guardrails for Meta AI glasses inside Waves Admin.
enum GlassesGuardrails {
    // 5 mph in m/s: photo/clip capture and glasses audio lock above walking speed (FL driving law).
    static let drivingLockSpeedMps: Double = 2.2352
    // Freshness window for a stationary GPS reading before failing closed.
    static let stationaryMaxAgeSeconds: TimeInterval = 45
    // Grace window after moving where missing/invalid GPS still fails closed for audio.
    static let postMovingAudioLockSeconds: TimeInterval = 60
    // Hard cap on solo push-to-talk dictation clips (FL solo-dictation guardrail).
    static let maxVoiceDurationSeconds: TimeInterval = 45
    // Default 15s recap clip; up to 180s for lawn/T&S walkthrough bench tests.
    static let defaultClipSeconds: TimeInterval = 15
    static let maxClipSeconds: TimeInterval = 180
    // Tier 1 phone-first / Siri voice command allowlist (never En Route, SMS, or gate codes).
    static let allowedVoiceCommands: Set<String> = [
        "close_stop", "what_remains", "what_did_we_promise", "need_office_help", "next_stop",
    ]

    static func isVisualLocked(speedMps: Double) -> Bool {
        !speedMps.isFinite || speedMps < 0 || speedMps > drivingLockSpeedMps
    }

    static func isVisualLocked(speedMps: Double?, lastUpdatedAt: Date?, now: Date = Date()) -> Bool {
        guard let speedMps, !isVisualLocked(speedMps: speedMps), let lastUpdatedAt else { return true }
        let age = now.timeIntervalSince(lastUpdatedAt)
        return age > stationaryMaxAgeSeconds || age < -5
    }

    static func isMovingForAudio(speedMps: Double?, lastUpdatedAt: Date?, lastMovingAt: Date?, now: Date = Date()) -> Bool {
        if let speedMps, speedMps.isFinite, speedMps > drivingLockSpeedMps { return true }
        if !isVisualLocked(speedMps: speedMps, lastUpdatedAt: lastUpdatedAt, now: now) { return false }
        if let lastMovingAt, now.timeIntervalSince(lastMovingAt) <= postMovingAudioLockSeconds { return true }
        return false
    }

    static func sanitizedVoiceCommand(_ raw: String?) -> String? {
        guard let clean = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              allowedVoiceCommands.contains(clean) else { return nil }
        return clean
    }

    // A stop stays active this long without word from the staff page.
    static let activeStopMaxSeconds: TimeInterval = 4 * 3600
    // A press this far from where the visit opened belongs to another property.
    static let activeStopRadiusMeters: Double = 500

    // Waves says he is on site there. A fresh, good position far from that home says that he is not. No place known, or no
    // such position: Waves is believed.
    static func isFar(from visit: GlassesCommands.Here.Visit, spot: CLLocation?, now: Date = Date()) -> Bool {
        guard let lat = visit.lat, let lng = visit.lng, let spot, now.timeIntervalSince(spot.timestamp) < 120,
              spot.horizontalAccuracy >= 0, spot.horizontalAccuracy <= 100 else { return false }
        return spot.distance(from: CLLocation(latitude: lat, longitude: lng)) > activeStopRadiusMeters
    }

    // Keep the connected pair; else the first connected one; else the pair in use.
    static func preferredDevice(connected: [Bool], current: Int?) -> Int? {
        if let current, connected.indices.contains(current), connected[current] { return current }
        if let live = connected.firstIndex(of: true) { return live }
        if let current, connected.indices.contains(current) { return current }
        return connected.isEmpty ? nil : 0
    }

    // Our own refusals (GPS, driving, heat, hand-off, permission, busy) never improve with a new session.
    static func mayRetryWithNewSession(_ error: Error) -> Bool {
        let e = error as NSError
        return e.domain != "WavesAdminGlasses" || ![10, 11, 12, 13, 15, 20, 26, 27, 28, 31, 32].contains(e.code)
    }

    // What the glasses say when a press gives no photo. SDK text is never spoken.
    static func spokenPhotoError(_ error: Error) -> String {
        let e = error as NSError
        if e.domain == "WavesAdminGlassesQueue" { return "The photo could not be saved on the phone. Open Waves Admin with a signal." }
        guard e.domain == "WavesAdminGlasses" else { return "No photo was saved. Press again." }
        switch e.code {
        case 10: return "The glasses are not connected. No photo was saved."
        case 12: return "No parked GPS reading yet. Wait a few seconds, then press again."
        case 13, 26: return "The glasses camera is busy. Press again."
        case 20: return "Allow the camera for Waves in the Meta A.I. app."
        case 28: return "The glasses are too hot. Let them cool, then press again."
        case 30: return "The glasses camera is stuck. Turn the glasses off and on, then press again."
        case 31: return "The visit changed. Press again."
        case 32: return "You are away from the open visit. Start this visit, then press again."
        default: return "No photo was saved. Press again."
        }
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

// Pure audio-route safety checks: prevents private speech from leaking onto truck CarPlay
// or shared speakers, prefers Meta glasses Bluetooth HFP mic, and chooses enhanced local voices.
enum GlassesAudioRouteGuard {
    static let privateOutputPorts: Set<AVAudioSession.Port> = [
        .bluetoothHFP, .bluetoothA2DP, .bluetoothLE, .headphones, .builtInReceiver,
    ]
    static let sharedOutputPorts: Set<AVAudioSession.Port> = [
        .carAudio, .airPlay, .HDMI, .lineOut, .usbAudio,
    ]

    struct RouteDecision: Equatable {
        let allowed: Bool
        let reason: String?
    }

    static let bluetoothOutputPorts: Set<AVAudioSession.Port> = [.bluetoothHFP, .bluetoothA2DP, .bluetoothLE]

    static func evaluatePrivateSpeechRoute(
        outputPorts: [AVAudioSession.Port], glassesConnected: Bool, privateOnly: Bool,
        outputPortNames: [String]? = nil, deviceName: String? = nil
    ) -> RouteDecision {
        guard privateOnly else { return RouteDecision(allowed: true, reason: nil) }
        if outputPorts.contains(where: { sharedOutputPorts.contains($0) }) {
            return RouteDecision(allowed: false, reason: "Private audio paused while connected to truck CarPlay or external speakers.")
        }
        if let names = outputPortNames, names.count == outputPorts.count,
           let bad = zip(outputPorts, names).first(where: { bluetoothOutputPorts.contains($0.0) && !matchesGlassesPortName($0.1, deviceName: deviceName) }) {
            return RouteDecision(allowed: false, reason: "Private audio paused on external Bluetooth speaker (\(bad.1)).")
        }
        if glassesConnected {
            let hasPrivateEar = outputPorts.contains(where: { privateOutputPorts.contains($0) })
            if !hasPrivateEar {
                return RouteDecision(allowed: false, reason: "Glasses audio output is not active; connect glasses audio to hear private briefs.")
            }
        }
        return RouteDecision(allowed: true, reason: nil)
    }

    static let glassesBrandTokens = ["meta", "ray-ban", "rayban", "oakley", "hstn", "vanguard", "adventurer", "wayfarer"]

    static func matchesGlassesPortName(_ portName: String, deviceName: String?) -> Bool {
        let port = portName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !port.isEmpty else { return false }
        if let name = deviceName?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           !name.isEmpty, name != "no glasses paired",
           (port.contains(name) || name.contains(port)) {
            return true
        }
        return glassesBrandTokens.contains(where: { port.contains($0) })
    }

    static func preferredGlassesInput(
        from inputs: [AVAudioSessionPortDescription],
        deviceName: String?
    ) -> AVAudioSessionPortDescription? {
        let hfp = inputs.filter { $0.portType == .bluetoothHFP }
        guard !hfp.isEmpty else { return nil }
        return hfp.first(where: { matchesGlassesPortName($0.portName, deviceName: deviceName) })
    }

    static func isUnexpectedVoiceRouteChange(_ reason: AVAudioSession.RouteChangeReason) -> Bool {
        switch reason {
        case .oldDeviceUnavailable, .newDeviceAvailable, .override, .routeConfigurationChange:
            return true
        default:
            return false
        }
    }

    // A Bluetooth output's id is the device's address plus its mode ("-tacl", "-tsco"). The name can change, the address cannot.
    static func outputAddress(_ uid: String) -> String { String(uid.prefix { $0 != "-" }).uppercased() }

    static func isGlassesOutput(_ outputs: [(port: AVAudioSession.Port, uid: String)], saved: String?) -> Bool {
        guard let saved, !saved.isEmpty, !outputs.isEmpty else { return false }
        return outputs.allSatisfy { bluetoothOutputPorts.contains($0.port) && outputAddress($0.uid) == saved }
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
        // One frame with a repeated or earlier time makes AVAssetWriter fail the whole clip (-11800, under -16364). Skip that frame.
        if let last = lastPTS, CMTimeCompare(pts, last) <= 0 { return true }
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
    private var activeStopOwner: (staffId: String?, customerId: String?) = (nil, nil)
    private(set) var lastValidSpeedMps: Double?
    private(set) var lastSpeedAt: Date?
    private(set) var lastMovingAt: Date?
    var speedMps: Double { lastValidSpeedMps ?? 0 }
    private(set) var isCameraActive = false
    var isRecordingClip: Bool { capturePhase == .recordingClip }
    private(set) var isRecordingVoice = false
    private var isPreparingVoice = false
    private var ownsVoiceAudioSession = false
    private var ownsSpeechAudioSession = false
    private(set) var isTrackingSpeed = false
    private(set) var cameraStopCount = 0
    private(set) var audioSessionDeactivateCount = 0
    private(set) var audioSessionDeactivateFailureCount = 0
    var deactivateAudioSessionHandler: () throws -> Void = {
        try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
    private(set) var lastSpeechBlockReason: String?
    var isStationaryVerified: Bool {
        !GlassesGuardrails.isVisualLocked(speedMps: lastValidSpeedMps, lastUpdatedAt: lastSpeedAt)
    }
    var isVisualLocked: Bool { !isStationaryVerified }
    var isMovingForAudio: Bool {
        GlassesGuardrails.isMovingForAudio(speedMps: lastValidSpeedMps, lastUpdatedAt: lastSpeedAt, lastMovingAt: lastMovingAt)
    }
    var isGlassesMicReady: Bool {
        guard isConnected else { return false }
        let av = AVAudioSession.sharedInstance()
        guard av.category == .playAndRecord else { return true }
        return GlassesAudioRouteGuard.preferredGlassesInput(from: av.availableInputs ?? [], deviceName: deviceName) != nil
    }
    var isPrivateAudioSafe: Bool {
        let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
        return GlassesAudioRouteGuard.evaluatePrivateSpeechRoute(
            outputPorts: outputs.map(\.portType), glassesConnected: isConnected, privateOnly: true,
            outputPortNames: outputs.map(\.portName), deviceName: deviceName
        ).allowed
    }

    // Fires for glasses Action Button, Capture Button, "Hey Meta, open Waves", and live health updates.
    var onHardwareEvent: (([String: Any]) -> Void)?
    var canDeliverLiveVoiceEvent: (() -> Bool)?
    // Surfaces Meta SDK's one-time iOS 26 Wi-Fi Aware pairing code sheet when needed.
    @Published var pendingWiFiAwarePairing: PendingWiFiAwarePairing?

    private let locationManager = CLLocationManager()
    let voice = WavesVoice()
    var isSpeaking: Bool { voice.isSpeaking }
    // Nothing starts to talk by itself while a customer holds the phone or the glasses record.
    var isBusyForAlerts: Bool { HandoffLock.shared.isActive || isRecordingVoice || isPreparingVoice || isRecordingClip || isTakingNote || commands.isBusy }
    var mayAnswer: Bool { isSessionAuthorized && !HandoffLock.shared.isActive }
    private static let glassesOutputKey = "waves.glasses.soundOutput"
    var glassesHaveSound: () -> Bool = {
        GlassesAudioRouteGuard.isGlassesOutput(
            AVAudioSession.sharedInstance().currentRoute.outputs.map { ($0.portType, $0.uid) },
            saved: UserDefaults.standard.string(forKey: GlassesBridge.glassesOutputKey)
        )
    }
    private var speechNeedsGlasses = false
    private var audioInterruptionObserver: NSObjectProtocol?
    // SpokenAlerts: a double press reads out the last alert.
    var onDoublePress: (() -> Void)?
    private let clipWriterBox = ClipWriterBox()
    private let speechOptions: AVAudioSession.CategoryOptions = [.duckOthers, .interruptSpokenAudioAndMixWithOthers]
    private var lastLocation: CLLocation?
    // Goes to the office with a spoken SOS and with nothing else. The server drops one that is too old or too rough.
    var lastPlace: KeptCommand.Place? {
        guard let spot = lastLocation, spot.horizontalAccuracy >= 0 else { return nil }
        return .init(lat: spot.coordinate.latitude, lng: spot.coordinate.longitude, accuracy: spot.horizontalAccuracy, at: Int(spot.timestamp.timeIntervalSince1970 * 1000))
    }
    private var parkedAnchor: CLLocation?
    // Where and when the active stop was opened.
    private var activeStopLocation: CLLocation?
    private var activeStopSetAt: Date?
    private var activeStopIsLast = false
    // Waves said that this visit is over. It stays the active one, so that GPS runs on to the next home.
    private var closedStopId: String?
    private var openStopId: String? { activeStopId == closedStopId ? nil : activeStopId }
    // The staff page's photo window takes a press itself while it is on screen.
    var photoWindowOpen = false
    private var pressChain: Task<Void, Never>?
    // From the hold until the words were said back. No alert starts in between.
    private(set) var isTakingNote = false
    lazy var houseNotes = HouseNotes { [unowned self] in MetaHearing { try await self.ensureStartedSession() } }
    lazy var commands = GlassesCommands(bridge: self)
    private(set) var pendingPresses = 0
    static let maxPendingPresses = 5
    var isAppInFront: () -> Bool = { UIApplication.shared.applicationState == .active }
    // The check runs again right before the shutter: a press can wait for earlier photos and for GPS.
    lazy var capturePressPhoto: (@escaping () throws -> Void) async throws -> Data = { [unowned self] check in try await self.capturePhoto(check: check) }
    var sayPressResult: ((String) -> Void)?
    private var inputsStateToken: (any AnyListenerToken)?
    private var inputsRestoreTask: Task<Void, Never>?
    private var inputsWereActive = false
    private var selectedDeviceId: DeviceIdentifier?
    private var activeSession: DeviceSession?
    private var sessionState: DeviceSessionState = .idle
    private var activeCamera: Camera?
    private var streamState: StreamState = .stopped
    private var activeInputs: Inputs?
    private var voiceInvocations: VoiceInvocationsStream?
    private var deviceStateTokens: [any AnyListenerToken] = []
    private var pairLinkTokens: [any AnyListenerToken] = []
    private var cameraTokens: [any AnyListenerToken] = []
    private var voiceTokens: [any AnyListenerToken] = []
    private var phoneThermalObserver: NSObjectProtocol?
    private var voiceRouteObserver: NSObjectProtocol?
    private var pendingVoiceAutoStop: ((Result<(data: Data, durationSeconds: Int), Error>) -> Void)?
    private var pendingVoiceCommand: String?
    private var activeVoiceInputUID: String?
    private var devicesTask, wifiAwareTask, sessionStartTask, sessionStateTask, sessionErrorTask, sessionStartTimeoutTask, streamReadyTimeoutTask, inputsTask, photoTimeoutTask, disconnectWatchTask: Task<Void, Never>?
    private static let disconnectObservationSeconds: UInt64 = 360
    private var sessionStartWaiters: [CheckedContinuation<Void, Error>] = []
    private var pendingStreamReadyContinuation: CheckedContinuation<Void, Error>?
    private var pendingPhotoContinuation: CheckedContinuation<Data, Error>?
    private var recorder: AVAudioRecorder?
    private var voiceStartAt: Date?
    private var voiceTimer, clipTimer, stationaryCheckTimer: Timer?
    private var lastSpeechPrivateOnly = true
    private var pendingClipCompletion: ((Result<(data: Data, durationMs: Int), Error>) -> Void)?
    private var lastSafetyFlushedItem: GlassesQueuedCapture?
    private(set) var generation = 0

    init(healthMonitor: GlassesHealthMonitor? = nil, offlineQueue: GlassesOfflineQueue? = nil) {
        self.healthMonitor = healthMonitor ?? GlassesHealthMonitor()
        self.offlineQueue = offlineQueue ?? GlassesOfflineQueue()
        super.init()
        configureSDK()
        locationManager.delegate = self
        locationManager.desiredAccuracy = kCLLocationAccuracyBest
        observePhoneThermalState()
        observeAudioInterruptions()
        houseNotes.microphone.onChange = { [weak self] in self?.emitDeviceStatePayload() }
    }

    // `isLastOfDay`: no other visit of this person is open today. nil = nobody said so now, it stays as it was.
    func setActiveStop(id: String?, label: String?, staffId: String? = nil, customerId: String? = nil, isLastOfDay: Bool? = nil) {
        let clean = id?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if clean != activeStopId { activeStopLocation = nil }
        closedStopId = nil
        activeStopId = clean.isEmpty ? nil : clean
        activeStopOwner = clean.isEmpty ? (nil, nil) : (staffId, customerId)
        activeStopLabel = clean.isEmpty ? nil : label?.trimmingCharacters(in: .whitespacesAndNewlines)
        activeStopSetAt = activeStopId == nil ? nil : Date()
        if let isLastOfDay { activeStopIsLast = isLastOfDay }
        syncLastStop()
        if activeStopIsLast, activeStopId != nil { Task { await healthMonitor.renewLeaveReminderIfShown(authorized: isSessionAuthorized) } }
        syncStopLocation()
    }

    // After the last visit is closed its place stays, until he leaves or another visit opens.
    private func syncLastStop() {
        if !activeStopIsLast { healthMonitor.setLastStop(nil) }
        else if activeStopId != nil { healthMonitor.setLastStop(activeStopLocation?.coordinate) }
        healthMonitor.refreshLeaveReminder(authorized: isSessionAuthorized)
    }

    // GPS must run while a stop is active: without a parked reading a press with the phone locked gives no photo.
    private var stopNeedsLocation: Bool { activeStopId != nil && isSessionAuthorized && healthMonitor.hasEnrolledGlasses }
    private var keepsLocation: Bool { isConnected || isCameraActive || isRecordingClip || stopNeedsLocation }

    // iOS stops the app if this is set without the `location` background mode in Info.plist.
    private static let mayTrackInBackground = ((Bundle.main.object(forInfoDictionaryKey: "UIBackgroundModes") as? [String]) ?? []).contains("location")

    private func syncStopLocation() {
        let on = stopNeedsLocation && Self.mayTrackInBackground
        locationManager.allowsBackgroundLocationUpdates = on
        locationManager.pausesLocationUpdatesAutomatically = !on
        guard !HandoffLock.shared.isActive else { return }
        if stopNeedsLocation { startSpeedTracking() }
        else if !keepsLocation && !healthMonitor.needsDisconnectLocationWatch { stopSpeedTracking() }
    }

    // MARK: - One press, one photo for the active stop

    // The page sleeps while the phone is locked, so the app takes the photo. The page takes the press only
    // while its photo window is on screen. `handledByApp` tells the page which of the two it was.
    func handleCapturePress(_ press: String) {
        var event: [String: Any] = ["event": "captureButton", "press": press]
        if press == "shortPress" { commands.photoPressed() } // also when the page takes the photo
        if press == "hold", isSessionAuthorized {
            event["handledByApp"] = true
            onHardwareEvent?(event)
            return commands.isOn ? takeWords() : takeHouseNote()
        }
        // Only a short press takes a photo, and at once: it never waits for a second press.
        guard press == "shortPress", isSessionAuthorized, !(photoWindowOpen && isAppInFront()) else {
            onHardwareEvent?(event)
            if press == "doublePress", isSessionAuthorized, !commands.takeYes() { onDoublePress?() }
            return
        }
        event["handledByApp"] = true
        onHardwareEvent?(event)
        takeStopPhoto()
    }

    // With the page asleep, first which visit this is. The other way round a photo of the next home could be the last one's.
    private func takeStopPhoto() {
        guard commands.asksWhere else { return takeStopPhoto(at: openStopId) }
        let gen = generation
        Task { @MainActor [weak self] in
            await self?.followVisit(gen)
            if let self, gen == generation { takeStopPhoto(at: openStopId) }
        }
    }

    // Takes over the visit that Waves says he is at. Far from that home, or with no visit on site, none is open. The visit
    // the page opened itself keeps its own distance rule (checkStillAtStop).
    private func followVisit(_ gen: Int) async {
        guard let here = await commands.whereIsHe(activeStopId), gen == generation else { return }
        if let id = here.visit?.id, id == activeStopId { return closedStopId = nil }
        guard let visit = here.visit, !GlassesGuardrails.isFar(from: visit, spot: lastLocation) else { return closedStopId = activeStopId }
        setActiveStop(id: visit.id, label: visit.customerName, staffId: visit.staffId, customerId: visit.customerId)
    }

    private func takeStopPhoto(at stopId: String?) {
        guard let stopId else {
            return reportPress(stopId: nil, failure: "No visit is started. Start the visit, then press again.")
        }
        do { try checkStillAtStop(stopId) } catch {
            return reportPress(stopId: stopId, failure: GlassesGuardrails.spokenPhotoError(error))
        }
        guard pendingPresses < Self.maxPendingPresses else {
            return reportPress(stopId: stopId, failure: "Too many presses. Wait for photo saved.")
        }
        inPressOrder { await $0.saveStopPhoto(stopId: stopId, gen: $1) }
    }

    // Photos and notes wait for each other: the glasses do one thing at a time.
    private func inPressOrder(_ work: @escaping @MainActor (GlassesBridge, Int) async -> Void) {
        pendingPresses += 1
        let gen = generation
        let previous = pressChain
        pressChain = Task { @MainActor [weak self] in
            await previous?.value
            if let self { await work(self, gen) }
            self?.pendingPresses -= 1
        }
    }

    // Hold, let go, talk (HouseNotes). The note belongs to the visit that was open at the press.
    private func takeHouseNote() {
        guard !isTakingNote, !isRecordingVoice, !isPreparingVoice, !isRecordingClip else { return }
        guard let stopId = activeStopId else {
            return reportNote(stopId: nil, failure: "No visit is started. Start the visit, then hold the button again.")
        }
        do { try checkStillAtStop(stopId) } catch {
            return reportNote(stopId: stopId, failure: HouseNotes.Failure.away.rawValue)
        }
        guard !isMovingForAudio else { return }
        let home = activeStopLabel, owner = activeStopOwner
        // Without a name on it the page would never show the note.
        guard owner.staffId != nil else { return reportNote(stopId: stopId, failure: HouseNotes.Failure.notSignedIn.rawValue) }
        isTakingNote = true
        inPressOrder { bridge, gen in
            await bridge.takeHouseNote(stopId: stopId, home: home, owner: owner, gen: gen)
            bridge.isTakingNote = false
        }
    }

    private func takeHouseNote(stopId: String, home: String?, owner: (staffId: String?, customerId: String?), gen: Int) async {
        let isHis: @MainActor () -> Bool = { [unowned self] in gen == generation && isSessionAuthorized && !HandoffLock.shared.isActive }
        let stillCounts: @MainActor () -> Bool = { [unowned self] in isHis() && !isMovingForAudio }
        guard isHis() else { return }
        // A photo before it can take a while: the visit can be over by now.
        do { try checkStillAtStop(stopId) } catch { return reportNote(stopId: stopId, failure: HouseNotes.Failure.away.rawValue) }
        let heard = await houseNotes.listen(say: { [unowned self] in await sayForNote($0, stillCounts) }, stillCounts: stillCounts)
        switch heard {
        case nil: if isHis() { reportNote(stopId: stopId, failure: HouseNotes.Failure.droveOff.rawValue) }
        case .failure(let failure): reportNote(stopId: stopId, failure: failure.rawValue)
        case .success(let said): await keepNote(said, stopId: stopId, home: home, owner: owner, stillCounts)
        }
    }

    // For "scratch that". Not kept when the app closes: then he uses Undo on the phone.
    private var lastNote: (id: String, stopId: String, words: String)?
    private var lastCommandAt = Date.distantPast

    private func keepNote(
        _ said: String, stopId: String, home: String?, owner: (staffId: String?, customerId: String?), _ stillCounts: @escaping @MainActor () -> Bool
    ) async {
        if HouseNotes.throwsAway(said) { return await scratchLastNote(stopId: stopId, home: home, owner: owner, stillCounts) }
        let words = HouseNotes.noteText(said)
        guard !words.isEmpty else { return reportNote(stopId: stopId, failure: HouseNotes.Failure.nothingHeard.rawValue) }
        let kept: GlassesQueuedCapture
        do {
            kept = try offlineQueue.enqueue(
                data: Data(words.utf8), kind: HouseNotes.kind, contentType: "text/plain", stopId: stopId, note: home,
                takenBy: owner.staffId, customerId: owner.customerId
            )
        } catch { return reportNote(stopId: stopId, failure: HouseNotes.Failure.notSaved.rawValue) }
        lastNote = (kept.id, stopId, words)
        notifyQueueChanged()
        reportNote(stopId: stopId, failure: nil)
        _ = await sayForNote("\(WavesLine.noteKept) \(words)", stillCounts)
    }

    // "Scratch that": only the last note of this visit, and only once.
    private func scratchLastNote(
        stopId: String, home: String?, owner: (staffId: String?, customerId: String?), _ stillCounts: @escaping @MainActor () -> Bool
    ) async {
        guard let last = lastNote, last.stopId == stopId else { return sayFailure(WavesLine.nothingToScratch, title: "Nothing was scratched") }
        do {
            _ = try offlineQueue.enqueue(
                data: Data(last.words.utf8), kind: HouseNotes.scratchKind, contentType: "text/plain", stopId: stopId, note: last.id,
                takenBy: owner.staffId, customerId: owner.customerId
            )
        } catch { return sayFailure("The note could not be scratched. Open Waves Admin with a signal.", title: "Nothing was scratched") }
        lastNote = nil
        notifyQueueChanged()
        reportNote(stopId: stopId, failure: nil)
        _ = await sayForNote(WavesLine.noteScratched, stillCounts)
    }

    // With commands on (GlassesCommands): "Note, ..." is a note for the open visit, anything else is a command and needs no
    // visit. A hold while Waves works or talks starts over.
    private func takeWords() {
        guard !isTakingNote, !isRecordingVoice, !isPreparingVoice, !isRecordingClip, commands.mayTalk else { return }
        commands.end()
        stopSpeaking()
        let visit = openVisit(), gen = generation
        // Asked while he talks, so that "Go ahead" does not wait for it.
        let asked: Task<Void, Never>? = commands.asksWhere ? Task { @MainActor [weak self] in _ = await self?.followVisit(gen) } : nil
        isTakingNote = true
        inPressOrder { bridge, gen in
            await bridge.takeWords(visit, asked: asked, gen: gen)
            bridge.isTakingNote = false
        }
    }

    private struct OpenVisit {
        let id: String?, home: String?, owner: (staffId: String?, customerId: String?), away: String?
    }
    private func openVisit() -> OpenVisit {
        OpenVisit(id: openStopId, home: activeStopLabel, owner: activeStopOwner, away: whyNoNote(openStopId))
    }

    private func whyNoNote(_ stopId: String?) -> String? {
        guard let stopId else { return "No visit is started. Start the visit, then hold the button again." }
        do { try checkStillAtStop(stopId) } catch { return "You are away from the open visit. Start this visit, then hold the button again." }
        return nil
    }

    private func takeWords(_ atHold: OpenVisit, asked: Task<Void, Never>?, gen: Int) async {
        let stillCounts: @MainActor () -> Bool = { [unowned self] in gen == generation && commands.mayTalk }
        guard stillCounts() else { return }
        switch await houseNotes.listen(say: { [unowned self] in await sayForNote($0, stillCounts) }, stillCounts: stillCounts) {
        case nil: return
        case .failure(let failure): sayFailure(HouseNotes.nothingRan(failure), title: "Waves did not hear you")
        case .success(let said):
            await asked?.value
            guard stillCounts() else { return }
            let visit = asked == nil ? atHold : openVisit()
            let away = visit.away ?? whyNoNote(visit.id) // a photo before it can take a while: the visit can be over by now
            // "Scratch that" and a misheard "No, the ..." belong to the note only while no command came in between: after a question
            // from Waves they can be the answer.
            let isNote = HouseNotes.isForTheOpenVisit(said) || (HouseNotes.throwsAway(said) && lastNote != nil)
                || (HouseNotes.startsLikeANote(said) && Date().timeIntervalSince(lastCommandAt) > 120)
            guard isNote else {
                lastNote = nil
                lastCommandAt = Date()
                return commands.ask(said, visitId: away == nil ? visit.id : nil)
            }
            guard let stopId = visit.id, away == nil else { return reportNote(stopId: visit.id, failure: away) }
            guard visit.owner.staffId != nil else { return reportNote(stopId: stopId, failure: HouseNotes.Failure.notSignedIn.rawValue) }
            await keepNote(said, stopId: stopId, home: visit.home, owner: visit.owner, stillCounts)
        }
    }

    // Out of the glasses only: the words can hold a gate code.
    private func sayForNote(_ words: String, _ stillCounts: @escaping @MainActor () -> Bool) async -> Bool {
        let sentences = WavesVoice.sentences(words)
        let said = await sayToGlasses(sentences) { stillCounts() }
        return said == sentences.count
    }

    private func reportNote(stopId: String?, failure: String?) {
        report("houseNote", stopId: stopId, failure: failure)
        if let failure { sayFailure(failure, title: "No note was taken") }
    }

    private func checkStillAtStop(_ stopId: String) throws {
        guard stopId == openStopId else { throw NSError(domain: "WavesAdminGlasses", code: 31) }
        if let start = activeStopLocation, let now = lastLocation, now.distance(from: start) > GlassesGuardrails.activeStopRadiusMeters {
            throw NSError(domain: "WavesAdminGlasses", code: 32)
        }
    }

    private func saveStopPhoto(stopId: String, gen: Int) async {
        // A photo that the page asked for may still be running.
        for _ in 0..<40 where capturePhase == .preparingPhoto || capturePhase == .capturingPhoto {
            try? await Task.sleep(nanoseconds: 250_000_000)
        }
        // A hand-off, a sign-out or another visit since the press: no photo.
        guard gen == generation else { return }
        do {
            try checkStillAtStop(stopId)
            let jpg = try await capturePressPhoto { [weak self] in try self?.checkStillAtStop(stopId) }
            guard gen == generation else { return }
            commands.photoSaved(try offlineQueue.enqueue(data: jpg, kind: "service_photo", contentType: "image/jpeg", stopId: stopId))
            notifyQueueChanged()
            commands.sendPhotos()
            reportPress(stopId: stopId, failure: nil)
        } catch {
            guard gen == generation else { return }
            reportPress(stopId: stopId, failure: GlassesGuardrails.spokenPhotoError(error))
        }
    }

    private func reportPress(stopId: String?, failure: String?) {
        report("stopPhoto", stopId: stopId, failure: failure)
        if let failure { return sayFailure(failure, title: "Glasses photo not saved") }
        if let sayPressResult { return sayPressResult(WavesLine.photoSaved) }
        speak(WavesLine.photoSaved)
    }

    private func report(_ event: String, stopId: String?, failure: String?) {
        var detail: [String: Any] = ["event": event, "status": failure == nil ? "ok" : "failed"]
        if let stopId { detail["stopId"] = stopId }
        if let failure { detail["message"] = failure }
        onHardwareEvent?(detail)
    }

    private func sayFailure(_ failure: String, title: String) {
        if let sayPressResult { return sayPressResult(failure) }
        if speak(failure) || isMovingForAudio { return }
        // The voice could not play, so a missed press shows on the phone. Never while driving.
        healthMonitor.deliverLocalNotification(GlassesHealthEvent(
            kind: "stopPhotoFailed", severity: "warn", title: title, body: failure,
            shouldSpeak: false, shouldNotify: true, shouldFlushAndStopCamera: false
        ))
    }

    func setInTruckCase(_ inCase: Bool) {
        healthMonitor.setInTruckCase(inCase, stopLabel: activeStopLabel)
        syncDisconnectLocationWatch()
        emitDeviceStatePayload()
    }

    // The settings page reads the switches with this, and turns one with `alert` and `on`. A planned reminder goes or comes at once.
    func alertChoices(turning alert: GlassesAlert? = nil, on: Bool = true) -> [String: Bool] {
        if let alert {
            healthMonitor.setAlert(alert, on: on)
            healthMonitor.refreshLeaveReminder(authorized: isSessionAuthorized)
            healthMonitor.refreshChargeReminder(authorized: isSessionAuthorized)
        }
        return healthMonitor.alertChoices()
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
        if isSDKConfigured && wifiAwareTask == nil && Self.hasWiFiAwareKeys { observeWiFiAwarePairing() }
        return isSDKConfigured
    }

    func statusPayload() -> [String: Any] {
        let outputs = AVAudioSession.sharedInstance().currentRoute.outputs.map { $0.portType.rawValue }
        var out: [String: Any] = [
            "sdkConfigured": isSDKConfigured,
            "connected": isConnected,
            "deviceName": deviceName,
            "deviceModel": deviceModel,
            "thermalStatus": thermalStatus,
            "visualLocked": isVisualLocked,
            "stationaryVerified": isStationaryVerified,
            "movingAudioSilenced": isMovingForAudio,
            "glassesMicReady": isGlassesMicReady,
            "privateAudioSafe": isPrivateAudioSafe,
            "audioRouteOutputs": outputs,
            "cameraActive": isCameraActive,
            "recordingClip": isRecordingClip,
            "recordingVoice": isRecordingVoice,
            "offlineQueuePending": offlineQueue.pendingCount,
            "voiceName": voice.label,
            "noteMicrophone": houseNotes.microphone.state.rawValue,
        ]
        if let b = batteryPercent { out["batteryPercent"] = b }
        for (k, v) in healthMonitor.statusPayload() { out[k] = v }
        return out
    }

    @discardableResult
    func queueVoiceCommand(_ raw: String, source: String = "siriIntent") -> Bool {
        guard !HandoffLock.shared.isActive, let cmd = GlassesGuardrails.sanitizedVoiceCommand(raw) else { return false }
        if canDeliverLiveVoiceEvent?() == true { pendingVoiceCommand = nil; onHardwareEvent?(["event": "voiceCommand", "command": cmd, "source": source]) }
        else { pendingVoiceCommand = cmd }
        return true
    }

    func consumePendingVoiceCommand() -> String? {
        defer { pendingVoiceCommand = nil }
        return pendingVoiceCommand
    }

    func handleIncomingURL(_ url: URL) {
        guard isSDKConfigured else { return }
        Task { _ = try? await Wearables.shared.handleUrl(url) }
    }

    // Answers what to tell him when they were paired before; nil after a new pairing.
    func startRegistration() async throws -> String? {
        guard isSDKConfigured || configureSDK() else {
            throw NSError(domain: "WavesAdminGlasses", code: 10, userInfo: [NSLocalizedDescriptionKey: "Meta glasses toolkit is not configured in this build."])
        }
        healthMonitor.markGlassesEnrolled()
        defer { healthMonitor.refreshLeaveReminder(authorized: isSessionAuthorized) }
        do { try await Wearables.shared.startRegistration() } catch RegistrationError.alreadyRegistered {
            return isConnected ? "The glasses are paired and connected." : "The glasses are already paired. Take them out of the case and put them on."
        }
        return nil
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
        lastValidSpeedMps = nil
        lastSpeedAt = nil
        lastMovingAt = nil
        parkedAnchor = nil
    }

    // iOS can send one position and then nothing for 15 s while the phone lies still. Two positions a few
    // seconds apart prove a stop, so ask again. The lock itself does not change.
    private func refreshParkedReading() async {
        guard !isStationaryVerified, !isMovingForAudio else { return }
        startSpeedTracking()
        // In the background iOS may refuse a restarted request, so only wait for the next position there.
        let mayAskAgain = UIApplication.shared.applicationState != .background
        let end = Date().addingTimeInterval(mayAskAgain ? 9 : 16)
        var asked = Date.distantPast
        while isTrackingSpeed, !isStationaryVerified, !isMovingForAudio, Date() < end {
            if mayAskAgain, Date().timeIntervalSince(asked) > 3.5 {
                asked = Date()
                locationManager.stopUpdatingLocation()
                locationManager.startUpdatingLocation()
            }
            try? await Task.sleep(nanoseconds: 200_000_000)
        }
    }

    func markSpeedUnknown() {
        lastValidSpeedMps = nil
        lastSpeedAt = nil
        enforceVisualDrivingLockIfNeeded()
    }

    func applySpeed(_ spd: Double, at timestamp: Date = Date()) {
        guard spd.isFinite && spd >= 0 else {
            markSpeedUnknown()
            return
        }
        lastValidSpeedMps = spd
        lastSpeedAt = timestamp
        if spd > GlassesGuardrails.drivingLockSpeedMps {
            lastMovingAt = timestamp
            if voice.isSpeaking { stopSpeaking() }
        }
        enforceVisualDrivingLockIfNeeded()
    }

    private func enforceVisualDrivingLockIfNeeded() {
        guard isVisualLocked else { return }
        if isRecordingClip {
            let cb = pendingClipCompletion
            pendingClipCompletion = nil
            stopCameraSession()
            Task { @MainActor [weak self] in
                guard let self else { return }
                do { cb?(.success(try await self.stopSilentClip())) }
                catch { self.stopCameraSession(); cb?(.failure(error)) }
            }
        } else if isCameraActive {
            stopCameraSession()
        }
    }

    // MARK: - Speech

    // Speech needs no microphone, and it stays off the call link (Meta issue 375). A record session cannot
    // start while the phone is locked. From the background iOS starts only a session that mixes, as map apps do.
    @discardableResult
    private func openSpeechAudioSession() -> Bool {
        let av = AVAudioSession.sharedInstance()
        try? av.setCategory(.playback, mode: .spokenAudio, options: speechOptions)
        guard (try? av.setActive(true)) != nil else { return false }
        ownsSpeechAudioSession = true
        return true
    }

    // Words he asked for: a press, a tap on the page, or the glasses' own state.
    @discardableResult
    func speak(_ text: String, privateOnly: Bool = true) -> Bool {
        let sentences = WavesVoice.sentences(text)
        guard !sentences.isEmpty, !HandoffLock.shared.isActive, !isRecordingVoice, !isPreparingVoice else {
            lastSpeechBlockReason = HandoffLock.shared.isActive ? "Glasses are paused during customer hand-off." : nil
            return false
        }
        if isMovingForAudio {
            lastSpeechBlockReason = "Glasses audio is silenced while driving. Park first to hear Waves Voice."
            voice.stop()
            return false
        }
        openSpeechAudioSession()
        let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
        let routeCheck = GlassesAudioRouteGuard.evaluatePrivateSpeechRoute(
            outputPorts: outputs.map(\.portType),
            glassesConnected: isConnected,
            privateOnly: privateOnly,
            outputPortNames: outputs.map(\.portName),
            deviceName: deviceName
        )
        guard routeCheck.allowed else {
            lastSpeechBlockReason = routeCheck.reason
            voice.stop()
            deactivateSpeechAudioSession()
            return false
        }
        lastSpeechBlockReason = nil
        lastSpeechPrivateOnly = privateOnly
        speechNeedsGlasses = false
        installAudioRouteObserver()
        voice.say(sentences) { [weak self] _ in self?.speechEnded() }
        return true
    }

    // Words nobody asked for at this moment (SpokenAlerts): only out of the glasses, known by their saved output. The
    // answer is the number of sentences said in full; nil = the glasses do not have the sound, and nothing was said.
    func sayToGlasses(_ sentences: [String], mayContinue: @escaping @MainActor () -> Bool) async -> Int? {
        let opened = openSpeechAudioSession()
        rememberGlassesOutput()
        guard opened, glassesHaveSound() else {
            if !voice.isSpeaking { deactivateSpeechAudioSession() }
            return nil
        }
        speechNeedsGlasses = true
        installAudioRouteObserver()
        return await withCheckedContinuation { done in
            voice.say(sentences, mayContinue: mayContinue) { [weak self] said in
                self?.speechEnded()
                done.resume(returning: said)
            }
        }
    }

    // While the glasses are linked, their sound output is the one with their name.
    private func rememberGlassesOutput() {
        guard isConnected, let output = AVAudioSession.sharedInstance().currentRoute.outputs.first(where: {
            GlassesAudioRouteGuard.bluetoothOutputPorts.contains($0.portType) && GlassesAudioRouteGuard.matchesGlassesPortName($0.portName, deviceName: deviceName)
        }) else { return }
        UserDefaults.standard.set(GlassesAudioRouteGuard.outputAddress(output.uid), forKey: Self.glassesOutputKey)
    }

    func stopSpeaking() {
        voice.stop()
        if !isRecordingVoice { removeAudioRouteObserver() }
        deactivateSpeechAudioSession()
    }

    private func deactivateSpeechAudioSession() {
        guard ownsSpeechAudioSession else { return }
        ownsSpeechAudioSession = false
        guard !ownsVoiceAudioSession && !isRecordingVoice else { return }
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    // Else the sound session stays open and other sound stays lowered. Words that took over keep it open.
    private func speechEnded() {
        guard !voice.isSpeaking else { return }
        if !isRecordingVoice { removeAudioRouteObserver() }
        deactivateSpeechAudioSession()
        onHardwareEvent?(["event": "speechFinished"])
    }

    // A phone call takes the sound: what was being said ends there.
    private func observeAudioInterruptions() {
        audioInterruptionObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification, object: nil, queue: .main
        ) { [weak self] note in
            guard note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.began.rawValue else { return }
            Task { @MainActor [weak self] in self?.voice.stop() }
        }
    }

    // Stops camera streaming immediately so glasses never idle in high-power Wi-Fi mode.
    func stopCameraSession() {
        let hadActive = isCameraActive || activeCamera != nil || !cameraTokens.isEmpty || pendingPhotoContinuation != nil || pendingStreamReadyContinuation != nil
        stationaryCheckTimer?.invalidate(); stationaryCheckTimer = nil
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
        lastNote = nil
        commands.end()
        voice.stop()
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
        removeAudioRouteObserver()
        stationaryCheckTimer?.invalidate(); stationaryCheckTimer = nil
        pendingVoiceAutoStop = nil
        pendingVoiceCommand = nil
        activeVoiceInputUID = nil
        recorder = nil; isRecordingVoice = false; isPreparingVoice = false; voiceStartAt = nil
        deactivateSpeechAudioSession()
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
        healthMonitor.refreshLeaveReminder(authorized: isSessionAuthorized)
        healthMonitor.refreshChargeReminder(authorized: isSessionAuthorized)
        syncStopLocation()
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
            let msg = isMovingForAudio
                ? "\(label) is locked while driving."
                : "\(label) requires a fresh parked GPS check before capturing."
            throw NSError(domain: "WavesAdminGlasses", code: 12, userInfo: [NSLocalizedDescriptionKey: msg])
        }
        guard !healthMonitor.thermalCooldownRequired else {
            throw NSError(domain: "WavesAdminGlasses", code: 28, userInfo: [NSLocalizedDescriptionKey: "\(label) is paused until glasses and iPhone cool down."])
        }
    }

    // The camera can refuse with "Critical error" (Meta issue 375). A new glasses session gets one more try.
    func capturePhoto(check: @escaping () throws -> Void = {}) async throws -> Data {
        let gen = generation
        do { return try await capturePhotoOnce(gen: gen, check: check) } catch {
            guard isConnected, GlassesGuardrails.mayRetryWithNewSession(error) else { throw error }
            return try await retryInNewSession(after: error, gen: gen) { try await self.capturePhotoOnce(gen: gen, check: check) }
        }
    }

    // `gen` is from before the first try: a sign-out or a hand-off during either wait ends the capture.
    func retryInNewSession(after error: Error, gen: Int, attempt: () async throws -> Data) async throws -> Data {
        guard gen == generation else { throw error }
        tearDownPassiveListeners(); resetDeviceSession()
        try? await Task.sleep(nanoseconds: 2_000_000_000)
        guard gen == generation, !HandoffLock.shared.isActive else { throw error }
        if let id = selectedDeviceId { attachPassiveTriggers(deviceId: id) }
        try? await Task.sleep(nanoseconds: 1_000_000_000)
        guard gen == generation, !HandoffLock.shared.isActive else { throw error }
        do { return try await attempt() } catch let second {
            guard GlassesGuardrails.mayRetryWithNewSession(second) else { throw second }
            throw NSError(domain: "WavesAdminGlasses", code: 30, userInfo: [NSLocalizedDescriptionKey: "The glasses camera is stuck. Restart the glasses, then try again."])
        }
    }

    private func capturePhotoOnce(gen: Int, check: () throws -> Void) async throws -> Data {
        await refreshParkedReading()
        try validateCaptureAllowed(gen: gen, label: "Photo capture")
        guard capturePhase == .idle else {
            throw NSError(domain: "WavesAdminGlasses", code: 13, userInfo: [NSLocalizedDescriptionKey: "Another capture is already running."])
        }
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
        // The glasses stop sending frames of a .raw stream while the app is in the background.
        let stream = try await attachCameraSession(codec: .hvc1)
        try validateCaptureAllowed(gen: gen, label: "Photo capture")
        try check()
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
        // A capture can open a new glasses session. The buttons belong to a session, so add them if they are missing.
        if let id = selectedDeviceId { attachPassiveTriggers(deviceId: id) }
        return data
    }

    func startSilentClip(
        maxSeconds: TimeInterval? = nil,
        resolution: String? = nil,
        backgroundSafeHEVC: Bool = false,
        onAutoFinish: ((Result<(data: Data, durationMs: Int), Error>) -> Void)? = nil
    ) async throws {
        let gen = generation
        await refreshParkedReading()
        try validateCaptureAllowed(gen: gen, label: "Video capture")
        guard capturePhase == .idle else {
            throw NSError(domain: "WavesAdminGlasses", code: 13, userInfo: [NSLocalizedDescriptionKey: "Another capture is already running."])
        }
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
        startStationaryExpiryWatch()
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
        guard !isRecordingVoice, !isPreparingVoice, !isTakingNote else {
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
        try av.setCategory(.playAndRecord, mode: .voiceChat, options: [.allowBluetoothHFP, .allowBluetoothA2DP])
        try av.setActive(true)
        if let btMic = GlassesAudioRouteGuard.preferredGlassesInput(from: av.availableInputs ?? [], deviceName: deviceName) {
            try? av.setPreferredInput(btMic)
        }
        activeVoiceInputUID = av.currentRoute.inputs.first?.uid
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
            activeVoiceInputUID = nil
            deactivateVoiceAudioSession()
            throw NSError(domain: "WavesAdminGlasses", code: 23, userInfo: [NSLocalizedDescriptionKey: "Could not start microphone recording."])
        }
        recorder = rec; voiceStartAt = Date(); isRecordingVoice = true; pendingVoiceAutoStop = onAutoStop
        installAudioRouteObserver()
        voiceTimer?.invalidate()
        voiceTimer = Timer.scheduledTimer(withTimeInterval: GlassesGuardrails.maxVoiceDurationSeconds, repeats: false) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.isRecordingVoice else { return }
                let cb = self.pendingVoiceAutoStop
                self.pendingVoiceAutoStop = nil
                do { cb?(.success(try self.stopSoloVoice())) }
                catch { cb?(.failure(error)) }
            }
        }
    }

    func stopSoloVoice() throws -> (data: Data, durationSeconds: Int) {
        voiceTimer?.invalidate(); voiceTimer = nil
        if !voice.isSpeaking { removeAudioRouteObserver() }
        pendingVoiceAutoStop = nil
        activeVoiceInputUID = nil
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

    private func installAudioRouteObserver() {
        guard voiceRouteObserver == nil else { return }
        voiceRouteObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main
        ) { [weak self] note in
            let rawReason = (note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt) ?? 0
            let reason = AVAudioSession.RouteChangeReason(rawValue: rawReason) ?? .unknown
            Task { @MainActor [weak self] in
                guard let self else { return }
                let route = AVAudioSession.sharedInstance().currentRoute
                self.handleAudioRouteChange(
                    outputPorts: route.outputs.map(\.portType),
                    inputUID: route.inputs.first?.uid,
                    reason: reason
                )
            }
        }
    }

    func handleAudioRouteChange(
        outputPorts: [AVAudioSession.Port],
        inputUID: String?,
        reason: AVAudioSession.RouteChangeReason
    ) {
        if voice.isSpeaking {
            if speechNeedsGlasses && !glassesHaveSound() { return stopSpeaking() }
            let routeOutputs = AVAudioSession.sharedInstance().currentRoute.outputs
            let check = GlassesAudioRouteGuard.evaluatePrivateSpeechRoute(
                outputPorts: outputPorts, glassesConnected: isConnected, privateOnly: lastSpeechPrivateOnly,
                outputPortNames: routeOutputs.count == outputPorts.count ? routeOutputs.map(\.portName) : nil,
                deviceName: deviceName
            )
            if !check.allowed {
                lastSpeechBlockReason = check.reason
                stopSpeaking()
            }
        }
        if isRecordingVoice, GlassesAudioRouteGuard.isUnexpectedVoiceRouteChange(reason) {
            if let expected = activeVoiceInputUID, inputUID == expected { return }
            abortVoiceForRouteChange()
        }
        if !isRecordingVoice && !voice.isSpeaking {
            removeAudioRouteObserver()
        }
    }

    private func removeAudioRouteObserver() {
        if let obs = voiceRouteObserver {
            NotificationCenter.default.removeObserver(obs)
            voiceRouteObserver = nil
        }
    }

    private func abortVoiceForRouteChange() {
        let cb = pendingVoiceAutoStop
        pendingVoiceAutoStop = nil
        voiceTimer?.invalidate(); voiceTimer = nil
        if !voice.isSpeaking { removeAudioRouteObserver() }
        activeVoiceInputUID = nil
        if let rec = recorder {
            let url = rec.url
            rec.stop()
            try? FileManager.default.removeItem(at: url)
        }
        recorder = nil; isRecordingVoice = false; voiceStartAt = nil
        deactivateVoiceAudioSession()
        cb?(.failure(NSError(domain: "WavesAdminGlasses", code: 29, userInfo: [
            NSLocalizedDescriptionKey: "Audio route changed while recording; stopped so your voice stays on the right mic.",
        ])))
        emitDeviceStatePayload()
    }

    private func startStationaryExpiryWatch() {
        stationaryCheckTimer?.invalidate()
        stationaryCheckTimer = Timer.scheduledTimer(withTimeInterval: 5.0, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if !self.isCameraActive && !self.isRecordingClip {
                    self.stationaryCheckTimer?.invalidate()
                    self.stationaryCheckTimer = nil
                    return
                }
                self.enforceVisualDrivingLockIfNeeded()
            }
        }
    }

    func enforceStationaryExpiryNow() {
        enforceVisualDrivingLockIfNeeded()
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
        photoWindowOpen = false
        commands.setPass(nil)
        setActiveStop(id: nil, label: nil, isLastOfDay: false)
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
        let tokens = deviceStateTokens + pairLinkTokens; deviceStateTokens = []; pairLinkTokens = []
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
                if !self.keepsLocation { self.stopSpeedTracking() }
            }
        } else {
            disconnectWatchTask?.cancel(); disconnectWatchTask = nil
            if !keepsLocation { stopSpeedTracking() }
        }
    }

    private func applyHealthSnapshot(_ snap: GlassesHealthSnapshot) {
        isConnected = snap.connected; deviceName = snap.deviceName; batteryPercent = snap.batteryLevel; thermalStatus = snap.thermalLevel
        rememberGlassesOutput()
        let events = healthMonitor.evaluate(snap, location: lastLocation, stopLabel: activeStopLabel, mayAlert: isSessionAuthorized && !HandoffLock.shared.isActive)
        healthMonitor.refreshLeaveReminder(authorized: isSessionAuthorized)
        healthMonitor.refreshChargeReminder(authorized: isSessionAuthorized)
        emitDeviceStatePayload()
        events.forEach { handleHealthEvent($0) }
    }
    private func handleHealthEvent(_ event: GlassesHealthEvent) {
        if event.shouldFlushAndStopCamera { flushActiveClipForSafety() }
        guard isSessionAuthorized, healthMonitor.hasEnrolledGlasses, !HandoffLock.shared.isActive else { return }
        if !healthMonitor.isSilenced(event) {
            if event.shouldSpeak && !isRecordingVoice { _ = speak(event.body) }
            if event.shouldNotify { healthMonitor.deliverLocalNotification(event) }
        }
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
        dropInputs()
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
                self.selectDevice(from: ids.compactMap { Wearables.shared.deviceForIdentifier($0) })
            }
        }
    }

    private func preferredDevice(in devices: [Device]) -> Device? {
        GlassesGuardrails.preferredDevice(
            connected: devices.map { $0.linkState == .connected },
            current: devices.firstIndex { $0.identifier == selectedDeviceId }
        ).map { devices[$0] }
    }

    // The list does not change when another known pair connects, so watch the link of every pair.
    private func watchPairLinks(_ devices: [Device]) {
        let old = pairLinkTokens
        if !old.isEmpty { Task { for t in old { await t.cancel() } } }
        guard devices.count > 1 else { pairLinkTokens = []; return }
        pairLinkTokens = devices.map { device in
            device.addLinkStateListener { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self, let best = self.preferredDevice(in: devices), best.identifier != self.selectedDeviceId else { return }
                    self.selectDevice(from: devices)
                }
            }
        }
    }

    private func selectDevice(from devices: [Device]) {
        guard let chosen = preferredDevice(in: devices) else {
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
            return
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
        watchPairLinks(devices)
        if isConnected && isSessionAuthorized && !HandoffLock.shared.isActive {
            disconnectWatchTask?.cancel(); disconnectWatchTask = nil
            startSpeedTracking()
            syncStopLocation()
            attachPassiveTriggers(deviceId: chosen.identifier)
            if !hadPrevious || changed || houseNotes.microphone.state != .granted { houseNotes.microphone.checkAfterConnect() }
        } else {
            syncDisconnectLocationWatch()
        }
    }

    private func ensureCameraPermission() async throws {
        let status = try await Wearables.shared.checkPermissionStatus(.camera)
        if status == .granted { return }
        // The question opens the Meta AI app, which cannot happen on a locked phone.
        guard UIApplication.shared.applicationState != .background else {
            throw NSError(domain: "WavesAdminGlasses", code: 20, userInfo: [NSLocalizedDescriptionKey: "Camera permission for Meta glasses is missing. Enable it in Meta AI."])
        }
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
                self.inputsStateToken = inputs.statePublisher.listen { [weak self] state in
                    Task { @MainActor [weak self] in
                        guard let self, self.activeInputs === inputs else { return }
                        if state == .active { self.inputsWereActive = true }
                        if state == .inactive && self.inputsWereActive { self.restoreInputs() }
                    }
                }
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

    // Meta's kit stops the buttons when the glasses come off. Add them again once they are worn.
    private func restoreInputs() {
        inputsRestoreTask?.cancel()
        inputsRestoreTask = Task { @MainActor [weak self] in
            while true {
                do { try await Task.sleep(nanoseconds: 2_000_000_000) } catch { return }
                guard let self, let inputs = self.activeInputs, inputs.state == .inactive else { return }
                guard !HandoffLock.shared.isActive, self.capturePhase == .idle, self.isConnected,
                      self.healthMonitor.lastSnapshot.donState == "donned", let id = self.selectedDeviceId else { continue }
                try? self.activeSession?.removeInputs()
                self.dropInputs()
                self.attachPassiveTriggers(deviceId: id)
                return
            }
        }
    }

    private func dropInputs() {
        inputsTask?.cancel(); inputsTask = nil
        if let token = inputsStateToken { inputsStateToken = nil; Task { await token.cancel() } }
        activeInputs = nil
        inputsWereActive = false
    }

    private func tearDownPassiveListeners() {
        inputsRestoreTask?.cancel(); inputsRestoreTask = nil
        sessionStartTask?.cancel(); sessionStartTask = nil
        dropInputs()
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
            handleCapturePress(String(describing: press))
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
    private static let hasWiFiAwareKeys = Bundle.main.object(forInfoDictionaryKey: "WiFiAwareServices") != nil
    // Over Bluetooth the camera starts in 2-3 s. Without the accessory key the glasses use their own Wi-Fi (up to 46 s).
    private static let streamWaitSeconds: UInt64 = Bundle.main.object(forInfoDictionaryKey: "UISupportedExternalAccessoryProtocols") != nil ? 25 : 60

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
                    do { try await Task.sleep(nanoseconds: Self.streamWaitSeconds * 1_000_000_000) } catch { return }
                    guard let self, !Task.isCancelled, self.activeCamera === camera else { return }
                    self.completePendingStreamReady(.failure(NSError(domain: "WavesAdminGlasses", code: 27, userInfo: [NSLocalizedDescriptionKey: "Timed out waiting for glasses camera stream (state: \(String(describing: self.streamState)))."])))
                }
            }
        }
        return camera.stream
    }

    private func completePendingPhoto(_ result: Result<Data, Error>) {
        stationaryCheckTimer?.invalidate(); stationaryCheckTimer = nil
        photoTimeoutTask?.cancel(); photoTimeoutTask = nil
        guard let cont = pendingPhotoContinuation else { return }
        pendingPhotoContinuation = nil
        cont.resume(with: result)
    }

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        Task { @MainActor in
            if self.keepsLocation || self.healthMonitor.needsDisconnectLocationWatch {
                self.startSpeedTracking()
            }
        }
    }

    func applyLocation(_ loc: CLLocation) {
        lastLocation = loc
        let accurate = loc.horizontalAccuracy > 0 && loc.horizontalAccuracy <= 50
        if loc.speed >= 0 && loc.speed.isFinite {
            applySpeed(loc.speed, at: loc.timestamp)
            parkedAnchor = loc
        } else if accurate, let anchor = parkedAnchor {
            // No speed: standing still is a position 3-20 s after the anchor that moved under 1 m/s (under 3 m is GPS
            // noise). While it stands still iOS sends one every 15 s, and a good earlier reading keeps its own time.
            let dt = loc.timestamp.timeIntervalSince(anchor.timestamp), distance = loc.distance(from: anchor)
            let recentlyMoved = lastMovingAt.map { loc.timestamp.timeIntervalSince($0) < 10 } ?? false
            let moved = distance > 15 || (distance >= 3 && distance >= dt)
            if moved { markSpeedUnknown() }
            if moved || dt > 20 {
                parkedAnchor = loc
            } else if dt >= 3 && !recentlyMoved {
                applySpeed(0, at: loc.timestamp)
            }
        } else if accurate {
            parkedAnchor = loc
        } else {
            markSpeedUnknown()
        }
        if activeStopId != nil {
            if accurate, activeStopLocation == nil { activeStopLocation = loc; syncLastStop() }
            // A visit that nobody closed must not keep GPS on all night.
            if let since = activeStopSetAt, Date().timeIntervalSince(since) > GlassesGuardrails.activeStopMaxSeconds { setActiveStop(id: nil, label: nil) }
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let loc = locations.last else { return }
        Task { @MainActor in
            self.applyLocation(loc)
            if let alert = self.healthMonitor.evaluateLocationWhileDisconnected(loc, stopLabel: self.activeStopLabel) {
                self.handleHealthEvent(alert)
            }
            if !self.isConnected && !self.healthMonitor.needsDisconnectLocationWatch {
                self.disconnectWatchTask?.cancel(); self.disconnectWatchTask = nil
                if !self.keepsLocation { self.stopSpeedTracking() }
            }
        }
    }
}
