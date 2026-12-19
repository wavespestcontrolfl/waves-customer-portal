import AVFoundation
import Foundation

// Pure, fail-closed safety & media guardrails for Waves Vision.
enum SafetyGuardrails {
    // 5 mph in m/s: visual HUD & capture controls lock above walking speed (FL F.S. 316.303/316.305).
    static let drivingLockSpeedMps: Double = 2.2352
    // Hard cap on solo push-to-talk dictation clips (FL F.S. 934.03 solo-only guardrail).
    static let maxVoiceDurationSeconds: TimeInterval = 45
    // Maximum duration of a silent exterior recap video clip (server cap is 20s).
    static let maxSilentClipSeconds: TimeInterval = 15
    // Owner Intelligence Bar requires fresh Face ID within 15 minutes.
    static let ownerFaceIDWindowSeconds: TimeInterval = 900

    static func isVisualLocked(speedMps: Double) -> Bool {
        speedMps.isFinite && speedMps > drivingLockSpeedMps
    }

    static func clampedVoiceSeconds(_ requested: TimeInterval) -> TimeInterval {
        guard requested.isFinite && requested > 0 else { return 0 }
        return min(requested, maxVoiceDurationSeconds)
    }

    static func ownerIBAllowed(role: String?, lastFaceIDAt: Date?, now: Date = Date()) -> Bool {
        guard role?.lowercased() == "admin", let verifiedAt = lastFaceIDAt else { return false }
        let age = now.timeIntervalSince(verifiedAt)
        return age >= 0 && age <= ownerFaceIDWindowSeconds
    }

    // Fail-closed redaction so numeric, spaced, alphabetic, or pass-URL credentials never reach TTS.
    static func redactAccessCredentials(_ text: String) -> String {
        let labeled = #"(?i)\b(?:(?:gate|garage|door|lockbox|keypad|entry|alarm|side|back|front)\s+)*(?:passcode|password|combination|combo|pin|code|visitor\s+pass|gate\s+pass)\b(?:\s*(?:is|are|=|:|#|-)\s*|\s+)(?:https?://\S+|[^\n,;.]|\.(?!\s|$))+"#
        let unlabeled = #"(?i)\b(?:gate|garage|door|lockbox|keypad)\b(?:\s*(?:is|=|:|#|-)\s*|\s+)(?:[*#]*\d[\d*#\- ]*\d[\dA-Za-z*#\- ]*|#[\w*#\-]{2,})"#
        return text
            .replacingOccurrences(of: labeled, with: "code on screen", options: .regularExpression)
            .replacingOccurrences(of: unlabeled, with: "code on screen", options: .regularExpression)
    }

    // Builds the spoken Driveway Brief; gate/garage/lockbox codes are NEVER spoken aloud
    // over open-ear glasses speakers and display visually only on explicit request.
    static func spokenBrief(customerName: String, serviceType: String, accessLines: [String], lastTreatmentLines: [String]) -> String {
        let cleanAccess = accessLines
            .map(redactAccessCredentials)
            .filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        let cleanLast = lastTreatmentLines
            .map(redactAccessCredentials)
            .filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        var parts = ["Stop for \(customerName). Service: \(serviceType)."]
        if !cleanAccess.isEmpty { parts.append(cleanAccess.joined(separator: ". ")) }
        if !cleanLast.isEmpty { parts.append(cleanLast.joined(separator: ". ")) }
        return parts.joined(separator: " ")
    }
}

struct PendingTextConfirm: Equatable, Sendable {
    let serviceId: String
    let customerName: String
    let street: String
    let kind: String?
    let body: String
    let confirmed: Bool

    func withConfirm() -> PendingTextConfirm {
        PendingTextConfirm(serviceId: serviceId, customerName: customerName, street: street, kind: kind, body: body, confirmed: true)
    }
}

// Writes a compact H.264 MP4 from glasses frames with ZERO audio tracks (silent exterior b-roll).
final class SilentVideoClipWriter: @unchecked Sendable {
    private let writer: AVAssetWriter
    private let input: AVAssetWriterInput
    private let outputURL: URL
    private let maxSeconds: TimeInterval
    private var startPTS: CMTime?
    private var lastPTS: CMTime?
    private var finished = false

    init(outputURL: URL, width: Int = 720, height: Int = 1280, maxSeconds: TimeInterval = SafetyGuardrails.maxSilentClipSeconds) throws {
        try? FileManager.default.removeItem(at: outputURL)
        self.outputURL = outputURL
        self.maxSeconds = min(maxSeconds, SafetyGuardrails.maxSilentClipSeconds)
        self.writer = try AVAssetWriter(outputURL: outputURL, fileType: .mp4)
        let settings: [String: Any] = [
            AVVideoCodecKey: AVVideoCodecType.h264,
            AVVideoWidthKey: width,
            AVVideoHeightKey: height,
            AVVideoCompressionPropertiesKey: [
                AVVideoAverageBitRateKey: 2_600_000,
                AVVideoProfileLevelKey: AVVideoProfileLevelH264MainAutoLevel,
            ],
        ]
        // Video-only input: no AVAssetWriterInput for .audio is ever created.
        self.input = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
        self.input.expectsMediaDataInRealTime = true
        guard writer.canAdd(input) else { throw NSError(domain: "WavesVision", code: 1, userInfo: [NSLocalizedDescriptionKey: "Cannot attach silent video input"]) }
        writer.add(input)
        writer.shouldOptimizeForNetworkUse = true
        writer.startWriting()
    }

    @discardableResult
    func append(_ sampleBuffer: CMSampleBuffer) -> Bool {
        guard !finished, CMSampleBufferDataIsReady(sampleBuffer) else { return false }
        let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        if startPTS == nil { startPTS = pts; writer.startSession(atSourceTime: pts) }
        guard let start = startPTS, CMTimeGetSeconds(CMTimeSubtract(pts, start)) <= maxSeconds else { return false }
        guard input.isReadyForMoreMediaData else { return true }
        lastPTS = pts
        return input.append(sampleBuffer)
    }

    func finish() async throws -> (url: URL, durationMs: Int) {
        finished = true
        input.markAsFinished()
        await withCheckedContinuation { cont in writer.finishWriting { cont.resume() } }
        guard writer.status == .completed else {
            throw writer.error ?? NSError(domain: "WavesVision", code: 2, userInfo: [NSLocalizedDescriptionKey: "Silent clip export failed"])
        }
        let durationMs = (startPTS != nil && lastPTS != nil)
            ? max(500, Int(CMTimeGetSeconds(CMTimeSubtract(lastPTS!, startPTS!)) * 1000))
            : 0
        return (outputURL, durationMs)
    }
}
