import AVFoundation
import CoreMedia
import CoreVideo
import XCTest
@testable import WavesPay

@MainActor
final class WavesPayGlassesTests: XCTestCase {
    func testSpokenBriefIncludesGateAndGarageCodesVerbatim() {
        let spoken = GlassesGuardrails.spokenBrief(
            customerName: "Pat Sample",
            serviceType: "General Pest",
            accessLines: ["Gate code is 4829#", "Garage pin: 1122", "Friendly dog in backyard"],
            lastTreatmentLines: ["Side lockbox combo 7741"]
        )
        XCTAssertTrue(spoken.contains("4829#"), "Owner ruling 2026-12-18: gate codes must be spoken aloud.")
        XCTAssertTrue(spoken.contains("1122"), "Garage PIN must remain spoken aloud.")
        XCTAssertTrue(spoken.contains("7741"), "Lockbox combo must remain spoken aloud.")
        XCTAssertTrue(spoken.contains("Friendly dog in backyard"))
    }

    func testDrivingLockAndDurationClamps() {
        XCTAssertFalse(GlassesGuardrails.isVisualLocked(speedMps: 0))
        XCTAssertFalse(GlassesGuardrails.isVisualLocked(speedMps: 2.0))
        XCTAssertTrue(GlassesGuardrails.isVisualLocked(speedMps: 5.0))
        XCTAssertEqual(GlassesGuardrails.clampedVoiceSeconds(120), 45)
        XCTAssertEqual(GlassesGuardrails.clampedVoiceSeconds(-3), 0)
        XCTAssertEqual(GlassesGuardrails.clampedClipSeconds(nil), 15)
        XCTAssertEqual(GlassesGuardrails.clampedClipSeconds(120), 120)
        XCTAssertEqual(GlassesGuardrails.clampedClipSeconds(999), 180)
    }

    func testSilentVideoClipWriterHasZeroAudioTracks() async throws {
        let outURL = FileManager.default.temporaryDirectory.appendingPathComponent("test-silent-\(UUID().uuidString).mp4")
        defer { try? FileManager.default.removeItem(at: outURL) }
        let writer = try SilentVideoClipWriter(outputURL: outURL, width: 160, height: 160, maxSeconds: 5)
        for i in 0..<4 {
            let sb = try makeDummyVideoBuffer(ptsSeconds: Double(i) * 0.2, width: 160, height: 160)
            XCTAssertTrue(writer.append(sb))
        }
        let (url, durationMs) = try await writer.finish()
        XCTAssertGreaterThanOrEqual(durationMs, 500)
        let asset = AVURLAsset(url: url)
        let audioTracks = try await asset.loadTracks(withMediaType: .audio)
        let videoTracks = try await asset.loadTracks(withMediaType: .video)
        XCTAssertTrue(audioTracks.isEmpty, "Exterior glasses clip must contain ZERO audio tracks.")
        XCTAssertEqual(videoTracks.count, 1)
        XCTAssertEqual(GlassesBridge.clipStreamCodec, .raw, "Decoded .raw frames must feed AVAssetWriter H.264 encoder.")
        XCTAssertEqual(GlassesBridge.clipStreamWidth, 504)
        XCTAssertEqual(GlassesBridge.clipStreamHeight, 896)
    }

    func testStopSilentClipAlwaysStopsCameraSessionForBatterySafety() async throws {
        let bridge = GlassesBridge()
        let outURL = FileManager.default.temporaryDirectory.appendingPathComponent("test-battery-\(UUID().uuidString).mp4")
        defer { try? FileManager.default.removeItem(at: outURL) }
        let writer = try SilentVideoClipWriter(outputURL: outURL, width: 160, height: 160, maxSeconds: 5)
        XCTAssertTrue(writer.append(try makeDummyVideoBuffer(ptsSeconds: 0.0, width: 160, height: 160)))
        XCTAssertTrue(writer.append(try makeDummyVideoBuffer(ptsSeconds: 0.6, width: 160, height: 160)))
        bridge.beginSilentClipForTesting(writer: writer)
        let stopsBefore = bridge.cameraStopCount
        XCTAssertTrue(bridge.isCameraActive)
        let clip = try await bridge.stopSilentClip()
        XCTAssertFalse(clip.data.isEmpty)
        XCTAssertFalse(bridge.isCameraActive, "Camera stream must stop immediately after clip capture.")
        XCTAssertFalse(bridge.isRecordingClip)
        XCTAssertEqual(bridge.cameraStopCount, stopsBefore + 1)
    }

    func testDrivingLockBlocksNewCapturesAndSignOutCleansState() async throws {
        let bridge = GlassesBridge()
        bridge.applySpeed(8.0)
        XCTAssertTrue(bridge.isVisualLocked)
        do {
            _ = try await bridge.capturePhoto()
            XCTFail("Expected capturePhoto to refuse while driving >5 mph.")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("driving"))
        }
        XCTAssertFalse(bridge.isCameraActive)
        bridge.applySpeed(0)
        XCTAssertTrue(bridge.speak("Gate code 4829"))
        XCTAssertEqual(bridge.lastSpokenText, "Gate code 4829")
        bridge.signOut()
        XCTAssertFalse(bridge.isCameraActive)
        XCTAssertFalse(bridge.isRecordingClip)
        XCTAssertFalse(bridge.isRecordingVoice)
        XCTAssertFalse(bridge.isTrackingSpeed)
        XCTAssertEqual(bridge.speedMps, 0)
    }

    func testHandoffLockBlocksGlassesSpeechAndBridgePreservesCoreMessages() {
        let bridge = GlassesBridge()
        HandoffLock.shared.start()
        defer { HandoffLock.shared.clear() }
        XCTAssertFalse(bridge.speak("Should be blocked during customer hand-off"))
        XCTAssertTrue(NativeBridge.messageTypes.contains("capabilities"))
        XCTAssertTrue(NativeBridge.messageTypes.contains("handoffOpen"))
        XCTAssertTrue(NativeBridge.messageTypes.contains("glassesCapturePhoto"))
        XCTAssertTrue(NativeBridge.messageTypes.contains("glassesSpeak"))
        XCTAssertTrue(GlassesBridge.isMetaCallback(URL(string: "wavespay://meta-dat?metaWearablesAction=register")!))
        XCTAssertTrue(GlassesBridge.isMetaCallback(URL(string: "wavespay://?metaWearablesAction=register")!))
        XCTAssertFalse(GlassesBridge.isMetaCallback(URL(string: "wavespay://collect?t=abc")!))
        XCTAssertFalse(GlassesBridge.isMetaCallback(URL(string: "wavespay://google-signin?result=abc")!))
        XCTAssertFalse(GlassesBridge.isMetaCallback(URL(string: "wavespay://save-card?t=abc")!))
    }

    func testEntitlementsKeepTapToPayAndIncludeWiFiAware() throws {
        let entitlementsURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Resources/WavesPay.entitlements")
        let data = try Data(contentsOf: entitlementsURL)
        let plist = try XCTUnwrap(PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any])
        XCTAssertEqual(plist["com.apple.developer.proximity-reader.payment.acceptance"] as? Bool, true)
        XCTAssertEqual(plist["com.apple.developer.networking.HotspotConfiguration"] as? Bool, true)
        XCTAssertEqual(plist["com.apple.developer.networking.wifi-info"] as? Bool, true)
        XCTAssertEqual(plist["com.apple.developer.wifi-aware"] as? [String], ["Subscribe"])
    }

    func testVoiceRecordingBlocksSpeechAndDeactivatesAudioSessionOnStopAndHandoff() {
        let bridge = GlassesBridge()
        bridge.setRecordingVoiceForTesting(true)
        XCTAssertFalse(bridge.speak("Must not bleed into active mic"), "TTS must not speak while recording voice.")
        let countBefore = bridge.audioSessionDeactivateCount
        bridge.pauseForHandoff()
        XCTAssertFalse(bridge.isRecordingVoice)
        XCTAssertEqual(bridge.audioSessionDeactivateCount, countBefore + 1, "Handoff must deactivate AVAudioSession so Bluetooth/WKWebView mic is released.")
        XCTAssertTrue(bridge.speak("Gate code 4829"), "TTS should resume after recording stops.")
        // Duplicate/idle stopSoloVoice() must NOT deactivate the shared audio session again.
        XCTAssertThrowsError(try bridge.stopSoloVoice())
        XCTAssertEqual(bridge.audioSessionDeactivateCount, countBefore + 1, "Idle stopSoloVoice must not interrupt other audio sessions.")
        // Handoff during permission prep (before setActive(true)) must NOT deactivate a session we never owned.
        bridge.setPreparingVoiceForTesting(true)
        XCTAssertFalse(bridge.speak("Blocked while preparing voice"))
        bridge.pauseForHandoff()
        XCTAssertEqual(bridge.audioSessionDeactivateCount, countBefore + 1, "Handoff before audio activation must not deactivate another audio session.")
    }

    private func makeDummyVideoBuffer(ptsSeconds: Double, width: Int, height: Int) throws -> CMSampleBuffer {
        var pb: CVPixelBuffer?
        CVPixelBufferCreate(kCFAllocatorDefault, width, height, kCVPixelFormatType_32BGRA, nil, &pb)
        let pixelBuffer = try XCTUnwrap(pb)
        var fmt: CMVideoFormatDescription?
        CMVideoFormatDescriptionCreateForImageBuffer(allocator: kCFAllocatorDefault, imageBuffer: pixelBuffer, formatDescriptionOut: &fmt)
        var timing = CMSampleTimingInfo(
            duration: CMTime(seconds: 0.2, preferredTimescale: 600),
            presentationTimeStamp: CMTime(seconds: ptsSeconds, preferredTimescale: 600),
            decodeTimeStamp: .invalid
        )
        var sb: CMSampleBuffer?
        CMSampleBufferCreateReadyWithImageBuffer(
            allocator: kCFAllocatorDefault, imageBuffer: pixelBuffer,
            formatDescription: try XCTUnwrap(fmt), sampleTiming: &timing, sampleBufferOut: &sb
        )
        return try XCTUnwrap(sb)
    }
}
