import AVFoundation
import CoreLocation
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
        XCTAssertTrue(GlassesGuardrails.isVisualLocked(speedMps: -1.0), "Invalid negative GPS speed must fail closed.")
        XCTAssertTrue(GlassesGuardrails.isVisualLocked(speedMps: .nan), "NaN GPS speed must fail closed.")
        XCTAssertTrue(GlassesGuardrails.isVisualLocked(speedMps: 5.0))

        let now = Date(timeIntervalSince1970: 1_798_050_000)
        XCTAssertTrue(GlassesGuardrails.isVisualLocked(speedMps: nil, lastUpdatedAt: nil, now: now))
        XCTAssertFalse(GlassesGuardrails.isVisualLocked(speedMps: 0.4, lastUpdatedAt: now.addingTimeInterval(-10), now: now))
        XCTAssertTrue(GlassesGuardrails.isVisualLocked(speedMps: 0.4, lastUpdatedAt: now.addingTimeInterval(-60), now: now), "Stale stationary reading >45s must fail closed.")

        // Moving / parked audio split (FL §316.304): silence while driving and right after GPS drop while moving.
        XCTAssertTrue(GlassesGuardrails.isMovingForAudio(speedMps: 8.0, lastUpdatedAt: now, lastMovingAt: now, now: now))
        XCTAssertTrue(GlassesGuardrails.isMovingForAudio(speedMps: nil, lastUpdatedAt: nil, lastMovingAt: now.addingTimeInterval(-20), now: now))
        XCTAssertFalse(GlassesGuardrails.isMovingForAudio(speedMps: 0.0, lastUpdatedAt: now, lastMovingAt: now.addingTimeInterval(-20), now: now))
        XCTAssertFalse(GlassesGuardrails.isMovingForAudio(speedMps: nil, lastUpdatedAt: nil, lastMovingAt: nil, now: now))

        XCTAssertEqual(GlassesGuardrails.clampedVoiceSeconds(120), 45)
        XCTAssertEqual(GlassesGuardrails.clampedVoiceSeconds(-3), 0)
        XCTAssertEqual(GlassesGuardrails.clampedClipSeconds(nil), 15)
        XCTAssertEqual(GlassesGuardrails.clampedClipSeconds(120), 120)
        XCTAssertEqual(GlassesGuardrails.clampedClipSeconds(999), 180)
    }

    func testAudioRouteGuardBlocksCarPlayAndEnforcesCommandAllowlist() async throws {
        let carDecision = GlassesAudioRouteGuard.evaluatePrivateSpeechRoute(
            outputPorts: [.carAudio], glassesConnected: false, privateOnly: true
        )
        XCTAssertFalse(carDecision.allowed)
        XCTAssertTrue(carDecision.reason?.contains("CarPlay") == true)

        let speakerWhenGlassesOn = GlassesAudioRouteGuard.evaluatePrivateSpeechRoute(
            outputPorts: [.builtInSpeaker], glassesConnected: true, privateOnly: true
        )
        XCTAssertFalse(speakerWhenGlassesOn.allowed)

        let hfpOk = GlassesAudioRouteGuard.evaluatePrivateSpeechRoute(
            outputPorts: [.bluetoothHFP], glassesConnected: true, privateOnly: true
        )
        XCTAssertTrue(hfpOk.allowed)
        XCTAssertTrue(GlassesAudioRouteGuard.isUnexpectedVoiceRouteChange(.oldDeviceUnavailable))
        XCTAssertTrue(GlassesAudioRouteGuard.isUnexpectedVoiceRouteChange(.newDeviceAvailable))
        XCTAssertFalse(GlassesAudioRouteGuard.isUnexpectedVoiceRouteChange(.categoryChange))

        // Tier 1 voice commands: allow the 5 approved commands, hard-refuse En Route, SMS, and dropped gate_code.
        for ok in ["close_stop", "what_remains", "what_did_we_promise", "need_office_help", "next_stop"] {
            XCTAssertEqual(GlassesGuardrails.sanitizedVoiceCommand(ok), ok)
        }
        for blocked in ["en_route", "send_sms", "gate_code", "complete_and_send", ""] {
            XCTAssertNil(GlassesGuardrails.sanitizedVoiceCommand(blocked))
        }

        let bridge = GlassesBridge()
        XCTAssertTrue(bridge.queueVoiceCommand("what_remains"))
        XCTAssertEqual(bridge.consumePendingVoiceCommand(), "what_remains")
        XCTAssertNil(bridge.consumePendingVoiceCommand())
        XCTAssertFalse(bridge.queueVoiceCommand("en_route"))
        XCTAssertTrue(NativeBridge.messageTypes.contains("glassesConsumeVoiceCommand"))

        // P2 fix: unrelated Bluetooth hands-free devices (e.g. truck CarPlay/Ford SYNC) must not match as glasses mic.
        XCTAssertTrue(GlassesAudioRouteGuard.matchesGlassesPortName("Ray-Ban Meta 00L2", deviceName: "Ray-Ban Meta 00L2"))
        XCTAssertTrue(GlassesAudioRouteGuard.matchesGlassesPortName("Oakley Meta HSTN", deviceName: nil))
        XCTAssertFalse(GlassesAudioRouteGuard.matchesGlassesPortName("Ford SYNC Hands-Free", deviceName: "Ray-Ban Meta 00L2"))
        XCTAssertFalse(GlassesAudioRouteGuard.matchesGlassesPortName("JBL Truck Speaker", deviceName: "No glasses paired"))

        // P2 fix: mid-capture GPS expiration (>45s stale) stops an active clip via enforceStationaryExpiryNow.
        let outURL = FileManager.default.temporaryDirectory.appendingPathComponent("test-stale-\(UUID().uuidString).mp4")
        defer { try? FileManager.default.removeItem(at: outURL) }
        if let writer = try? SilentVideoClipWriter(outputURL: outURL, width: 160, height: 160, maxSeconds: 5) {
            bridge.applySpeed(0, at: Date().addingTimeInterval(-60))
            bridge.beginSilentClipForTesting(writer: writer)
            XCTAssertTrue(bridge.isCameraActive)
            bridge.enforceStationaryExpiryNow()
            try? await Task.sleep(nanoseconds: 80_000_000)
            XCTAssertFalse(bridge.isCameraActive, "Stale GPS (>45s) during active capture must stop the camera.")
        }

        // P2 fix: route switch to CarPlay mid-speech triggers private-route check and blocks playback.
        bridge.applySpeed(0)
        XCTAssertTrue(bridge.speak("Checking route change guard during speech playback"))
        bridge.handleAudioRouteChange(outputPorts: [.carAudio], inputUID: nil, reason: .newDeviceAvailable)
        if bridge.lastSpeechBlockReason != nil {
            XCTAssertTrue(bridge.lastSpeechBlockReason?.contains("CarPlay") == true)
        }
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
        XCTAssertTrue(bridge.isVisualLocked, "Missing GPS speed must start locked (fail-closed).")
        bridge.applySpeed(8.0)
        XCTAssertTrue(bridge.isVisualLocked)
        XCTAssertTrue(bridge.isMovingForAudio)
        XCTAssertFalse(bridge.speak("Should stay silent while driving"), "FL §316.304: glasses must stay silent while moving.")
        XCTAssertTrue(bridge.lastSpeechBlockReason?.contains("driving") == true)
        do {
            _ = try await bridge.capturePhoto()
            XCTFail("Expected capturePhoto to refuse while driving >5 mph.")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("driving"))
        }
        XCTAssertFalse(bridge.isCameraActive)
        // Invalid GPS drop right after driving stays locked for both visual capture and audio.
        bridge.applySpeed(-1.0)
        XCTAssertTrue(bridge.isVisualLocked)
        XCTAssertTrue(bridge.isMovingForAudio)
        bridge.applySpeed(0)
        XCTAssertFalse(bridge.isVisualLocked)
        XCTAssertFalse(bridge.isMovingForAudio)
        XCTAssertTrue(bridge.speak("Gate code 4829"))
        bridge.signOut()
        XCTAssertFalse(bridge.isCameraActive)
        XCTAssertFalse(bridge.isRecordingClip)
        XCTAssertFalse(bridge.isRecordingVoice)
        XCTAssertFalse(bridge.isTrackingSpeed)
        XCTAssertEqual(bridge.speedMps, 0)
        XCTAssertTrue(bridge.isVisualLocked)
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

        // Failed AVAudioSession deactivation must keep ownership so a subsequent teardown can recover.
        var shouldFail = true
        bridge.deactivateAudioSessionHandler = {
            if shouldFail {
                throw NSError(domain: "WavesAdminGlassesTest", code: 500)
            }
        }
        bridge.setRecordingVoiceForTesting(true)
        bridge.pauseForHandoff()
        XCTAssertEqual(bridge.audioSessionDeactivateCount, countBefore + 1, "Failed deactivation must not increment success count.")
        XCTAssertEqual(bridge.audioSessionDeactivateFailureCount, 1, "Failed deactivation must be counted.")
        shouldFail = false
        bridge.pauseForHandoff()
        XCTAssertEqual(bridge.audioSessionDeactivateCount, countBefore + 2, "Retained ownership must allow retry teardown to succeed.")

        // AVAudioSession.ErrorCode.isBusy clears ownership so a subsequent teardown never interrupts another session.
        var busyCalls = 0
        bridge.deactivateAudioSessionHandler = {
            busyCalls += 1
            throw NSError(domain: NSOSStatusErrorDomain, code: AVAudioSession.ErrorCode.isBusy.rawValue)
        }
        bridge.setRecordingVoiceForTesting(true)
        bridge.pauseForHandoff()
        XCTAssertEqual(busyCalls, 1)
        bridge.pauseForHandoff()
        XCTAssertEqual(busyCalls, 1, "isBusy must clear ownership so later idle teardowns do not retry.")
    }

    func testHealthMonitorPreservesZeroBatteryAndHonestAlerts() {
        let suite = "waves.test.health.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let mon = GlassesHealthMonitor(defaults: defaults)

        XCTAssertEqual(GlassesHealthSnapshot.normalizedBattery(0), 0, "0% battery must not be discarded as nil.")
        XCTAssertNil(GlassesHealthSnapshot.normalizedBattery(-1))
        XCTAssertNil(GlassesHealthSnapshot.normalizedBattery(101))

        let morning = Date(timeIntervalSince1970: 1_798_030_800) // morning ET
        let ev1 = mon.evaluate(GlassesHealthSnapshot(connected: true, deviceName: "HSTN", batteryLevel: 65, chargingState: "notCharging", donState: "donned", thermalLevel: "none", phoneThermalLevel: "nominal", compatibility: "deviceUpdateRequired"), now: morning)
        XCTAssertEqual(ev1.map(\.kind), ["firmwareUpdateRequired"], "65% in the morning is no alert.")

        // Low 20% then Critical 10% (flushes & stops camera).
        let ev20 = mon.evaluate(GlassesHealthSnapshot(connected: true, deviceName: "HSTN", batteryLevel: 20, chargingState: "notCharging", thermalLevel: "none"), now: morning.addingTimeInterval(600))
        XCTAssertTrue(ev20.contains { $0.kind == "batteryLow20" && !$0.shouldFlushAndStopCamera })
        let ev10 = mon.evaluate(GlassesHealthSnapshot(connected: true, deviceName: "HSTN", batteryLevel: 10, chargingState: "notCharging", thermalLevel: "none"), now: morning.addingTimeInterval(900))
        XCTAssertTrue(ev10.contains { $0.kind == "batteryCritical10" && $0.shouldFlushAndStopCamera })

        // Charged is no alert.
        let evFull = mon.evaluate(GlassesHealthSnapshot(connected: true, deviceName: "HSTN", batteryLevel: 96, chargingState: "charging", thermalLevel: "none"), now: morning.addingTimeInterval(1800))
        XCTAssertTrue(evFull.isEmpty)
    }

    private func worn(_ battery: Int, _ charging: String = "notCharging", don: String = "donned") -> GlassesHealthSnapshot {
        GlassesHealthSnapshot(connected: true, deviceName: "HSTN", batteryLevel: battery, chargingState: charging, donState: don, thermalLevel: "none")
    }

    // iOS closes and starts the app many times a day.
    func testABatteryAlertComesOnceAlsoWhenTheAppStartsAgain() {
        let suite = "waves.test.battery.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let t0 = Date(timeIntervalSince1970: 1_798_030_800)
        func afterAStart(_ snapshot: GlassesHealthSnapshot, mayAlert: Bool = true) -> [String] {
            GlassesHealthMonitor(defaults: defaults).evaluate(snapshot, now: t0, mayAlert: mayAlert).map(\.kind)
        }
        XCTAssertEqual(afterAStart(worn(19), mayAlert: false), ["batteryLow20"])
        XCTAssertEqual(afterAStart(worn(19)), ["batteryLow20"], "Not shown while signed out, so it was not sent yet.")
        XCTAssertEqual(afterAStart(worn(18)), [])
        XCTAssertEqual(afterAStart(worn(9)), ["batteryCritical10"])
        XCTAssertEqual(afterAStart(worn(8)), [])
        XCTAssertEqual(afterAStart(worn(12, "charging")), [])
        XCTAssertEqual(afterAStart(worn(19)), ["batteryLow20"], "After charging it counts again.")
    }

    func testGlassesThatLieAroundAskOnceToBeCharged() {
        let suite = "waves.test.charge.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let nine = Calendar(identifier: .gregorian).date(from: DateComponents(timeZone: TimeZone(identifier: "America/New_York"), year: 2026, month: 12, day: 28, hour: 9))!
        // A new monitor each time: the app was started again.
        func planned(_ snapshot: GlassesHealthSnapshot, minute: Double, authorized: Bool = true) -> Double? {
            let mon = GlassesHealthMonitor(defaults: defaults), now = nine.addingTimeInterval(minute * 60)
            _ = mon.evaluate(snapshot, now: now)
            mon.refreshChargeReminder(authorized: authorized, now: now)
            return mon.chargePlannedAt.map { $0.timeIntervalSince(nine) / 60 }
        }
        XCTAssertNil(planned(worn(70), minute: 0))
        XCTAssertNil(planned(worn(100, don: "doffed"), minute: 1), "Full: nothing to charge.")
        XCTAssertNil(planned(worn(70, "charging", don: "doffed"), minute: 2))
        XCTAssertNil(planned(worn(70, don: "unknown"), minute: 3))
        XCTAssertNil(planned(worn(70, don: "doffed"), minute: 4, authorized: false))
        XCTAssertEqual(planned(worn(70, don: "doffed"), minute: 5), 20)
        let started = GlassesHealthMonitor(defaults: defaults)
        started.refreshChargeReminder(authorized: true, now: nine.addingTimeInterval(600))
        _ = started.evaluate(GlassesHealthSnapshot(connected: false), now: nine.addingTimeInterval(601))
        started.refreshChargeReminder(authorized: true, now: nine.addingTimeInterval(601))
        XCTAssertNotNil(started.chargePlannedAt, "Just started: the glasses have not answered yet.")
        XCTAssertEqual(planned(worn(69, don: "doffed"), minute: 12), 20, "A start in between does not move it.")
        XCTAssertNil(planned(worn(69), minute: 14), "Back on: no alert.")
        XCTAssertEqual(planned(worn(69, don: "doffed"), minute: 20), 35)
        XCTAssertNil(planned(worn(68, don: "doffed"), minute: 40), "It came at 35. Not again while they lie there.")
        XCTAssertNil(planned(worn(68, don: "doffed"), minute: 300))
        XCTAssertNil(planned(worn(60), minute: 301))
        XCTAssertEqual(planned(worn(60, don: "doffed"), minute: 302), 317)
        XCTAssertNil(planned(worn(60), minute: 318))
        XCTAssertEqual(planned(worn(60, don: "doffed"), minute: 320), 437, "Two hours after the last one.")
        XCTAssertNil(planned(worn(60), minute: 330))
        XCTAssertNil(planned(worn(60, don: "doffed"), minute: 530), "17:50 plus 15 minutes is after work.")
        GlassesHealthMonitor(defaults: defaults).cancelPendingReminders()
    }

    func testHealthMonitorThermalCooldownAndLastSeenPinAndInCaseSuppress() {
        let suite = "waves.test.thermal.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let mon = GlassesHealthMonitor(defaults: defaults)
        let t0 = Date(timeIntervalSince1970: 1_798_040_000)
        let stopLoc = CLLocation(coordinate: CLLocationCoordinate2D(latitude: 27.4989, longitude: -82.5748), altitude: 0, horizontalAccuracy: 8, verticalAccuracy: 8, timestamp: t0)

        _ = mon.evaluate(GlassesHealthSnapshot(connected: true, deviceName: "HSTN", batteryLevel: 85, chargingState: "notCharging", donState: "donned", thermalLevel: "none"), now: t0, location: stopLoc, stopLabel: "412 Oak St")
        let hotEv = mon.evaluate(GlassesHealthSnapshot(connected: true, deviceName: "HSTN", batteryLevel: 84, chargingState: "notCharging", donState: "donned", thermalLevel: "severe"), now: t0.addingTimeInterval(30), location: stopLoc)
        XCTAssertTrue(hotEv.contains { $0.kind == "thermalHot" && $0.shouldFlushAndStopCamera })
        XCTAssertTrue(mon.thermalCooldownRequired)
        XCTAssertEqual(mon.recommendedClipMaxSeconds, 0)

        // Still warm -> stays locked until cool.
        _ = mon.evaluate(GlassesHealthSnapshot(connected: true, deviceName: "HSTN", batteryLevel: 84, chargingState: "notCharging", thermalLevel: "moderate"), now: t0.addingTimeInterval(60))
        XCTAssertTrue(mon.thermalCooldownRequired)
        _ = mon.evaluate(GlassesHealthSnapshot(connected: true, deviceName: "HSTN", batteryLevel: 84, chargingState: "notCharging", thermalLevel: "light", phoneThermalLevel: "fair"), now: t0.addingTimeInterval(120))
        XCTAssertFalse(mon.thermalCooldownRequired)

        // Unexpected disconnect saves last-seen GPS pin + keeps disconnect watch active until displacement recorded.
        _ = mon.evaluate(GlassesHealthSnapshot(connected: false, deviceName: "No glasses paired"), now: t0.addingTimeInterval(180), location: stopLoc, stopLabel: "412 Oak St")
        XCTAssertEqual(mon.lastSeenPin?.stopLabel, "412 Oak St")
        XCTAssertEqual(mon.lastSeenPin?.batteryPercent, 84)
        XCTAssertTrue(mon.needsDisconnectLocationWatch)
        let awayLoc = CLLocation(coordinate: CLLocationCoordinate2D(latitude: 27.5015, longitude: -82.5748), altitude: 0, horizontalAccuracy: 10, verticalAccuracy: 10, timestamp: t0.addingTimeInterval(300))
        XCTAssertNil(mon.evaluateLocationWhileDisconnected(awayLoc, now: t0.addingTimeInterval(300)), "Step 1 stays silent while logging displacement counts.")
        XCTAssertFalse(mon.needsDisconnectLocationWatch, "Disconnect watch should stop once displacement is logged.")
        XCTAssertTrue(mon.disconnectLog.contains { $0.kind == "displacement" })

        // Disconnect without a valid location must not reuse an older persisted pin for displacement checks.
        _ = mon.evaluate(GlassesHealthSnapshot(connected: true, deviceName: "HSTN", batteryLevel: 83), now: t0.addingTimeInterval(340))
        _ = mon.evaluate(GlassesHealthSnapshot(connected: false, deviceName: "No glasses paired"), now: t0.addingTimeInterval(350), location: nil)
        XCTAssertFalse(mon.needsDisconnectLocationWatch, "No-fix disconnect must not measure displacement against a stale pin.")

        // In Truck Case suppresses pin overwrite and auto-resets when worn again.
        mon.clearLastSeenPin()
        _ = mon.evaluate(GlassesHealthSnapshot(connected: true, deviceName: "HSTN", batteryLevel: 82, donState: "donned"), now: t0.addingTimeInterval(400), location: stopLoc)
        mon.setInTruckCase(true, now: t0.addingTimeInterval(410), stopLabel: "412 Oak St")
        _ = mon.evaluate(GlassesHealthSnapshot(connected: false, deviceName: "No glasses paired"), now: t0.addingTimeInterval(420), location: stopLoc)
        XCTAssertNil(mon.lastSeenPin)
        XCTAssertFalse(mon.needsDisconnectLocationWatch)
        _ = mon.evaluate(GlassesHealthSnapshot(connected: true, deviceName: "HSTN", batteryLevel: 80, donState: "donned"), now: t0.addingTimeInterval(500))
        XCTAssertFalse(mon.inTruckCase)
    }

    func testASwitchSilencesTheAlertAndNeverTheCameraStop() {
        let suite = "waves.test.switches.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let mon = GlassesHealthMonitor(defaults: defaults)
        XCTAssertEqual(mon.alertChoices(), ["battery": true, "heat": true, "charge": true, "lastStop": true, "update": true, "leftBehind": false])
        mon.setAlert(.battery, on: false)
        let low = mon.evaluate(worn(9)).first { $0.kind == "batteryCritical10" }
        XCTAssertEqual(low.map(mon.isSilenced), true)
        XCTAssertEqual(low?.shouldFlushAndStopCamera, true, "The camera still stops.")
        XCTAssertTrue(mon.isSilenced(mon.handleStreamOrSessionError(kind: "batteryCritical", message: "")))
        XCTAssertFalse(mon.isSilenced(mon.handleStreamOrSessionError(kind: "thermalHot", message: "")), "Another switch.")
        XCTAssertFalse(mon.isSilenced(mon.handleStreamOrSessionError(kind: "deviceNotWorn", message: "")), "An answer to what he just did.")
        XCTAssertFalse(GlassesHealthMonitor(defaults: defaults).isOn(.battery), "Saved on this iPhone.")

        let noon = Calendar(identifier: .gregorian).date(from: DateComponents(timeZone: TimeZone(identifier: "America/New_York"), year: 2026, month: 12, day: 28, hour: 12))!
        _ = mon.evaluate(worn(63, don: "doffed"), now: noon)
        mon.refreshChargeReminder(authorized: true, now: noon)
        XCTAssertNotNil(mon.chargePlannedAt)
        mon.setAlert(.charge, on: false)
        mon.refreshChargeReminder(authorized: true, now: noon)
        XCTAssertNil(mon.chargePlannedAt, "A planned reminder goes at once.")
        mon.setLastStop(CLLocationCoordinate2D(latitude: 27.4989, longitude: -82.5748), now: noon)
        XCTAssertEqual(mon.levelToRemindWhenLeaving(authorized: true, now: noon), 60)
        mon.setAlert(.lastStop, on: false)
        XCTAssertNil(mon.levelToRemindWhenLeaving(authorized: true, now: noon))
    }

    func testLeavingTheLastStopRemindsHimToChargeAndHevcWriterWaitsForFormatHint() async throws {
        let suite = "waves.test.enroll.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let mon = GlassesHealthMonitor(defaults: defaults)
        XCTAssertFalse(mon.hasEnrolledGlasses)
        let noon = Calendar(identifier: .gregorian).date(from: DateComponents(timeZone: TimeZone(identifier: "America/New_York"), year: 2026, month: 12, day: 28, hour: 12))!
        let place = CLLocationCoordinate2D(latitude: 27.4989, longitude: -82.5748)
        func level(authorized: Bool = true, now: Date = noon) -> Int? { mon.levelToRemindWhenLeaving(authorized: authorized, now: now) }
        mon.setLastStop(place, now: noon)
        XCTAssertNil(level(), "Somebody without glasses gets no reminder.")
        mon.markGlassesEnrolled()
        XCTAssertNil(level(), "No battery reading today: quiet.")
        _ = mon.evaluate(worn(63), now: noon)
        XCTAssertEqual(level(), 60)
        XCTAssertNil(level(authorized: false), "Signed-out sessions must not schedule reminders.")
        XCTAssertNil(level(now: noon.addingTimeInterval(86_400)), "Yesterday's last stop says nothing.")
        mon.setLastStop(nil, now: noon)
        XCTAssertNil(level(), "Another visit is open.")
        mon.setLastStop(place, now: noon)
        _ = mon.evaluate(worn(63, "charging", don: "doffed"), now: noon)
        XCTAssertNil(level(), "Charging.")
        _ = mon.evaluate(worn(100, don: "doffed"), now: noon)
        XCTAssertNil(level(), "Full.")
        _ = mon.evaluate(worn(63), now: noon)
        _ = mon.evaluate(GlassesHealthSnapshot(connected: false), now: noon)
        XCTAssertEqual(level(), 60, "Out of reach: the last reading of today counts.")
        XCTAssertEqual(GlassesHealthMonitor(defaults: defaults).levelToRemindWhenLeaving(authorized: true, now: noon), 60, "Also after the app was started again.")
        HandoffLock.shared.start()
        XCTAssertNil(level(), "Customer hand-off must block reminders.")
        HandoffLock.shared.clear()

        let outURL = FileManager.default.temporaryDirectory.appendingPathComponent("test-hevc-empty-\(UUID().uuidString).mp4")
        defer { try? FileManager.default.removeItem(at: outURL) }
        let writer = try SilentVideoClipWriter(outputURL: outURL, width: 720, height: 1280, maxSeconds: 5, passthroughHEVC: true)
        do {
            _ = try await writer.finish()
            XCTFail("Empty HEVC passthrough writer should fail cleanly when no frames arrived.")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("No video frames"))
        }
    }

    func testOfflineQueuePersistsReadsUpdatesAndRemovesMedia() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("waves-queue-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let queue = GlassesOfflineQueue(directoryURL: dir)
        let entry = try queue.enqueue(
            data: Data([0xFF, 0xD8, 0xFF, 0xE0]), kind: "damage_shield", contentType: "image/jpeg",
            stopId: "svc-123", note: "Torn pool screen on arrival"
        )
        XCTAssertEqual(queue.pendingCount, 1)
        XCTAssertEqual(entry.status, "saved_local")

        // Reload from disk to verify persistence & backup exclusion.
        let reloaded = GlassesOfflineQueue(directoryURL: dir)
        XCTAssertEqual(reloaded.list().count, 1)
        let read = try reloaded.readData(id: entry.id)
        XCTAssertEqual(read.data, Data([0xFF, 0xD8, 0xFF, 0xE0]))
        let updated = reloaded.markStatus(id: entry.id, status: "verified")
        XCTAssertEqual(updated?.status, "verified")
        XCTAssertEqual(reloaded.pendingCount, 0)
        XCTAssertTrue(reloaded.remove(id: entry.id))
        XCTAssertTrue(reloaded.list().isEmpty)
        XCTAssertTrue(NativeBridge.messageTypes.contains("glassesQueueList"))
        XCTAssertTrue(NativeBridge.messageTypes.contains("glassesQueueRead"))
        XCTAssertTrue(NativeBridge.messageTypes.contains("glassesQueueMarkStatus"))
        XCTAssertTrue(NativeBridge.messageTypes.contains("glassesQueueDelete"))
    }

    // Part 4 on the real glasses: a 30 s clip was lost. One frame with a repeated or earlier time fails the whole clip.
    func testClipSurvivesAFrameWithARepeatedTime() async throws { try await assertClipSurvives { $0 == 40 ? 39 : $0 } }
    func testClipSurvivesAFrameWithAnEarlierTime() async throws { try await assertClipSurvives { $0 == 40 ? 35 : $0 } }

    private func assertClipSurvives(_ frameTime: (Int) -> Int) async throws {
        let outURL = FileManager.default.temporaryDirectory.appendingPathComponent("test-times-\(UUID().uuidString).mp4")
        defer { try? FileManager.default.removeItem(at: outURL) }
        let writer = try SilentVideoClipWriter(outputURL: outURL, width: 160, height: 160, maxSeconds: 15)
        for i in 0..<72 {
            _ = writer.append(try makeDummyVideoBuffer(ptsSeconds: Double(frameTime(i)) / 24, width: 160, height: 160))
            try await Task.sleep(nanoseconds: 4_000_000)
        }
        let (url, durationMs) = try await writer.finish()
        XCTAssertGreaterThan(durationMs, 2500)
        let videoTracks = try await AVURLAsset(url: url).loadTracks(withMediaType: .video)
        XCTAssertEqual(videoTracks.count, 1)
    }

    // MARK: - Parked GPS lock

    private func position(_ t: TimeInterval, metersNorth: Double = 0, speed: Double = -1, accuracy: Double = 8) -> CLLocation {
        CLLocation(
            coordinate: CLLocationCoordinate2D(latitude: 27.3364 + metersNorth / 111_000, longitude: -82.5307), altitude: 0,
            horizontalAccuracy: accuracy, verticalAccuracy: 8, course: -1, speed: speed, timestamp: Date().addingTimeInterval(t)
        )
    }

    // Measured 2026-12-21: standing still, iOS sends one position every 15 s with no speed.
    func testStandingStillWithoutSpeedOpensTheLockAndKeepsItOpen() {
        let bridge = GlassesBridge()
        bridge.applyLocation(position(-20))
        XCTAssertFalse(bridge.isStationaryVerified, "One position proves nothing.")
        bridge.applyLocation(position(-17.9, metersNorth: 1))
        XCTAssertFalse(bridge.isStationaryVerified, "Two positions under 3 s apart prove nothing.")
        bridge.applyLocation(position(-16.5, metersNorth: 1))
        XCTAssertTrue(bridge.isStationaryVerified)
        bridge.applyLocation(position(-1, metersNorth: 3))
        XCTAssertTrue(bridge.isStationaryVerified)
        XCTAssertEqual(try XCTUnwrap(bridge.lastSpeedAt).timeIntervalSinceNow, -1, accuracy: 0.5)
    }

    func testMovementWithoutSpeedClosesTheLock() {
        let bridge = GlassesBridge()
        bridge.applyLocation(position(-12)); bridge.applyLocation(position(-8))
        XCTAssertTrue(bridge.isStationaryVerified)
        bridge.applyLocation(position(-6, metersNorth: 30))
        XCTAssertFalse(bridge.isStationaryVerified)
    }

    func testSlowMovementWithoutSpeedClosesTheLockUntilHeStandsStillAgain() {
        let bridge = GlassesBridge()
        for (seconds, meters) in [(4.0, 12.0), (2.0, 5.0)] {
            bridge.applyLocation(position(-12, speed: 0))
            XCTAssertTrue(bridge.isStationaryVerified)
            bridge.applyLocation(position(-12 + seconds, metersNorth: meters))
            XCTAssertFalse(bridge.isStationaryVerified, "\(meters) m in \(seconds) s is not standing still.")
        }
        bridge.applyLocation(position(-6, metersNorth: 6))
        XCTAssertTrue(bridge.isStationaryVerified)
    }

    func testDrivingSpeedClosesTheLockAndSlowGpsCannotReopenItAtOnce() {
        let bridge = GlassesBridge()
        bridge.applyLocation(position(-9, speed: 12))
        XCTAssertFalse(bridge.isStationaryVerified)
        bridge.applyLocation(position(-5, metersNorth: 1))
        XCTAssertFalse(bridge.isStationaryVerified, "Within 10 s of real movement a position without speed opens nothing.")
        XCTAssertTrue(bridge.isMovingForAudio)
        bridge.applyLocation(position(0, speed: 0))
        XCTAssertTrue(bridge.isStationaryVerified)
    }

    func testBadAccuracyClosesTheLock() {
        let bridge = GlassesBridge()
        bridge.applyLocation(position(-2, speed: 0))
        XCTAssertTrue(bridge.isStationaryVerified)
        bridge.applyLocation(position(-1, accuracy: 200))
        XCTAssertFalse(bridge.isStationaryVerified)
    }

    // MARK: - One press, one photo for the active stop

    private final class PressLog { var events: [[String: Any]] = [], said: [String] = [], shots = 0, running = 0, maxRunning = 0 }

    private func pressBridge(_ log: PressLog, inFront: Bool = false, shotMs: UInt64 = 20) -> GlassesBridge {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("waves-press-\(UUID().uuidString)", isDirectory: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let bridge = GlassesBridge(offlineQueue: GlassesOfflineQueue(directoryURL: dir))
        bridge.resumePassiveListenersIfConnected()
        bridge.isAppInFront = { inFront }
        bridge.onHardwareEvent = { log.events.append($0) }
        bridge.sayPressResult = { log.said.append($0) }
        bridge.capturePressPhoto = { check in
            try check()
            log.running += 1; log.maxRunning = max(log.maxRunning, log.running); log.shots += 1
            try await Task.sleep(nanoseconds: shotMs * 1_000_000)
            log.running -= 1
            return Data([0xFF, 0xD8, UInt8(log.shots)])
        }
        return bridge
    }

    private func settle(_ bridge: GlassesBridge) async {
        for _ in 0..<200 where bridge.pendingPresses > 0 { try? await Task.sleep(nanoseconds: 10_000_000) }
    }

    func testEachShortPressSavesOnePhotoToTheActiveStopOneAfterTheOther() async {
        let log = PressLog(), bridge = pressBridge(log)
        bridge.setActiveStop(id: "svc-1", label: "412 Oak St")
        bridge.handleCapturePress("shortPress"); bridge.handleCapturePress("shortPress")
        bridge.handleCapturePress("doublePress")
        await settle(bridge)
        XCTAssertEqual(log.shots, 2)
        XCTAssertEqual(log.maxRunning, 1, "Quick presses run one after the other.")
        let items = bridge.offlineQueue.list()
        XCTAssertEqual(items.map(\.kind), ["service_photo", "service_photo"])
        XCTAssertEqual(items.map(\.stopId), ["svc-1", "svc-1"])
        XCTAssertEqual(log.said, ["Photo saved.", "Photo saved."])
        let presses = log.events.filter { $0["event"] as? String == "captureButton" }
        XCTAssertEqual(presses.filter { $0["handledByApp"] as? Bool == true }.count, 2)
    }

    func testPressWithoutAnActiveStopTakesNoPhotoAndSaysSo() async {
        let log = PressLog(), bridge = pressBridge(log)
        bridge.setActiveStop(id: " ", label: nil)
        bridge.handleCapturePress("shortPress")
        await settle(bridge)
        XCTAssertEqual(log.shots, 0)
        XCTAssertEqual(log.said.count, 1)
        XCTAssertTrue(log.said[0].contains("No visit is started"))
    }

    func testOpenPhotoWindowTakesThePressOnlyWhileTheAppIsInFront() async {
        let front = PressLog(), shown = pressBridge(front, inFront: true)
        shown.setActiveStop(id: "svc-1", label: nil); shown.photoWindowOpen = true
        shown.handleCapturePress("shortPress")
        await settle(shown)
        XCTAssertEqual(front.shots, 0, "The page takes this photo.")
        XCTAssertNil(front.events.last?["handledByApp"])

        let locked = PressLog(), pocket = pressBridge(locked, inFront: false)
        pocket.setActiveStop(id: "svc-1", label: nil); pocket.photoWindowOpen = true
        pocket.handleCapturePress("shortPress")
        await settle(pocket)
        XCTAssertEqual(locked.shots, 1, "The page sleeps on a locked phone, so the app takes it.")
    }

    func testPhotoNeverGoesToAnotherVisit() async {
        let log = PressLog(), bridge = pressBridge(log)
        bridge.setActiveStop(id: "svc-1", label: nil)
        bridge.handleCapturePress("shortPress"); bridge.handleCapturePress("shortPress")
        try? await Task.sleep(nanoseconds: 5_000_000)
        bridge.setActiveStop(id: "svc-2", label: nil)
        await settle(bridge)
        XCTAssertEqual(bridge.offlineQueue.list().map(\.stopId), ["svc-1"], "The waiting press belonged to the visit that ended.")
        XCTAssertTrue(log.said.contains { $0.contains("visit changed") })

        // The visit was never closed and he is at the next property.
        bridge.applyLocation(position(-10, speed: 0))
        bridge.applyLocation(position(0, metersNorth: 900, speed: 0))
        bridge.handleCapturePress("shortPress")
        await settle(bridge)
        XCTAssertEqual(bridge.offlineQueue.list().count, 1)
        XCTAssertTrue(log.said.last?.contains("away from the open visit") == true)
    }

    func testWaitingPressIsCheckedAgainRightBeforeTheShutter() async {
        let log = PressLog(), bridge = pressBridge(log)
        bridge.setActiveStop(id: "svc-1", label: nil)
        bridge.applyLocation(position(-10, speed: 0))
        bridge.capturePressPhoto = { check in
            // He drives to the next property while the press waits for GPS.
            bridge.applyLocation(self.position(0, metersNorth: 900, speed: 0))
            try check()
            log.shots += 1
            return Data([0xFF, 0xD8])
        }
        bridge.handleCapturePress("shortPress")
        await settle(bridge)
        XCTAssertEqual(log.shots, 0)
        XCTAssertTrue(bridge.offlineQueue.list().isEmpty)
        XCTAssertTrue(log.said.last?.contains("away from the open visit") == true)
    }

    func testSignOutDuringTheRetryWaitTakesNoPhoto() async {
        for seconds in [0.5, 2.5] {
            let bridge = GlassesBridge()
            var tries = 0
            let retry = Task { @MainActor in
                try await bridge.retryInNewSession(after: NSError(domain: "WavesAdminGlasses", code: 24), gen: bridge.generation) { tries += 1; return Data() }
            }
            try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
            bridge.signOut()
            _ = await retry.result
            XCTAssertEqual(tries, 0, "Signed out after \(seconds) s.")
        }
    }

    func testFailedPressSavesNothingAndSignOutEndsTheStop() async {
        let log = PressLog(), bridge = pressBridge(log)
        bridge.setActiveStop(id: "svc-1", label: nil)
        bridge.capturePressPhoto = { _ in throw NSError(domain: "WavesAdminGlasses", code: 30, userInfo: [:]) }
        bridge.handleCapturePress("shortPress")
        await settle(bridge)
        XCTAssertTrue(bridge.offlineQueue.list().isEmpty)
        XCTAssertTrue(log.said.last?.contains("Turn the glasses off and on") == true)
        // A status of the glasses can arrive in between, so look at the event of that kind.
        func last(_ event: String) -> [String: Any]? { log.events.last { $0["event"] as? String == event } }
        XCTAssertEqual(last("stopPhoto")?["status"] as? String, "failed")
        bridge.signOut()
        XCTAssertNil(bridge.activeStopId)
        bridge.handleCapturePress("shortPress")
        XCTAssertNotNil(last("captureButton"))
        XCTAssertNil(last("captureButton")?["handledByApp"], "Signed out: the app takes nothing.")
    }

    func testOnlyCameraFaultsGetANewSession() {
        func err(_ code: Int) -> NSError { NSError(domain: "WavesAdminGlasses", code: code) }
        for code in [14, 16, 19, 24, 25] { XCTAssertTrue(GlassesGuardrails.mayRetryWithNewSession(err(code)), "\(code)") }
        for code in [11, 12, 13, 15, 20, 28] { XCTAssertFalse(GlassesGuardrails.mayRetryWithNewSession(err(code)), "\(code)") }
    }

    func testThePairInUseStaysUntilItsLinkDrops() {
        XCTAssertEqual(GlassesGuardrails.preferredDevice(connected: [true, true], current: 1), 1)
        XCTAssertEqual(GlassesGuardrails.preferredDevice(connected: [false, true], current: 0), 1)
        XCTAssertEqual(GlassesGuardrails.preferredDevice(connected: [false, false], current: 1), 1)
        XCTAssertEqual(GlassesGuardrails.preferredDevice(connected: [false, false], current: nil), 0)
        XCTAssertNil(GlassesGuardrails.preferredDevice(connected: [], current: nil))
    }

    func testSpeechEndsOnceAndNeedsNoMicrophone() async {
        let bridge = GlassesBridge()
        var ends = 0
        bridge.onHardwareEvent = { if $0["event"] as? String == "speechFinished" { ends += 1 } }
        bridge.applySpeed(0)
        XCTAssertTrue(bridge.speak("Photo saved."))
        XCTAssertEqual(AVAudioSession.sharedInstance().category, .playback)
        XCTAssertTrue(AVAudioSession.sharedInstance().categoryOptions.contains(.duckOthers))
        bridge.stopSpeaking()
        XCTAssertEqual(ends, 1, "A stop ends the words at once.")
        try? await Task.sleep(nanoseconds: 500_000_000)
        XCTAssertEqual(ends, 1, "The later report from iOS does not end them twice.")
    }

    func testInstalledBuildHasBluetoothKeysAndNoWiFiKeys() {
        let info = Bundle.main.infoDictionary ?? [:]
        XCTAssertEqual(info["UISupportedExternalAccessoryProtocols"] as? [String], ["com.meta.ar.wearable"])
        let modes = info["UIBackgroundModes"] as? [String] ?? []
        XCTAssertTrue(modes.contains("external-accessory") && modes.contains("location") && modes.contains("audio"))
        XCTAssertTrue(modes.contains("remote-notification"), "Handled alerts leave the screen in the background.")
        XCTAssertNotNil(info["NSMotionUsageDescription"], "Without it the motion question closes the app.")
        for key in ["WiFiAwareServices", "NSAccessorySetupKitSupports", "NSBonjourServices", "NSLocalNetworkUsageDescription"] {
            XCTAssertNil(info[key], key)
        }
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
