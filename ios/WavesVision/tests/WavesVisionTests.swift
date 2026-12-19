import AVFoundation
import MWDATCore
import XCTest
@testable import WavesVision

private final class StubURLProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var handler: ((URLRequest) throws -> (HTTPURLResponse, Data))?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let handler = Self.handler else {
            client?.urlProtocol(self, didFailWithError: NSError(domain: "Stub", code: 0))
            return
        }
        do {
            let (resp, data) = try handler(request)
            client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

final class WavesVisionTests: XCTestCase {
    private func makeStubAPI(_ handler: @escaping (URLRequest) throws -> (Int, [String: Any])) -> WavesAPI {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [StubURLProtocol.self]
        StubURLProtocol.handler = { req in
            let (code, obj) = try handler(req)
            let data = try JSONSerialization.data(withJSONObject: obj)
            let resp = HTTPURLResponse(url: req.url!, statusCode: code, httpVersion: nil, headerFields: nil)!
            return (resp, data)
        }
        return WavesAPI(baseURL: URL(string: "https://portal.example.test/api")!, session: URLSession(configuration: cfg), token: "test-jwt")
    }

    func testDrivingSpeedAboveFiveMphLocksVisualControls() {
        XCTAssertFalse(SafetyGuardrails.isVisualLocked(speedMps: 0.0))
        XCTAssertFalse(SafetyGuardrails.isVisualLocked(speedMps: 1.4))
        XCTAssertFalse(SafetyGuardrails.isVisualLocked(speedMps: 2.2))
        XCTAssertTrue(SafetyGuardrails.isVisualLocked(speedMps: 2.3))
        XCTAssertTrue(SafetyGuardrails.isVisualLocked(speedMps: 15.0))
    }

    func testSpokenDrivewayBriefNeverSpeaksGateCodes() {
        let spoken = SafetyGuardrails.spokenBrief(
            customerName: "Sample Home",
            serviceType: "Quarterly Pest",
            accessLines: [
                "Dog in backyard",
                "Back gate is locked",
                "Gate code: #4829",
                "Gate code: 12 34",
                "Garage pin 1234",
                "Garage code: OPEN",
                "Lockbox 98 76",
                "Visitor pass: https://gate.test/secret99",
            ],
            lastTreatmentLines: [
                "Used gate code 55 66, treated Taurus SC exterior",
                "Garage code: SESAME. Knocked down eaves.",
            ]
        )
        for secret in ["4829", "12", "34", "1234", "OPEN", "98", "76", "secret99", "55", "66", "SESAME"] {
            XCTAssertFalse(spoken.contains(secret), "Credential '\(secret)' leaked into spoken brief: \(spoken)")
        }
        XCTAssertTrue(spoken.contains("Dog in backyard"))
        XCTAssertTrue(spoken.contains("Back gate is locked"))
        XCTAssertTrue(spoken.contains("Taurus SC"))
        XCTAssertTrue(spoken.contains("Knocked down eaves"))
    }

    func testSoloVoiceDurationHardCappedAt45Seconds() {
        XCTAssertEqual(SafetyGuardrails.clampedVoiceSeconds(12), 12)
        XCTAssertEqual(SafetyGuardrails.clampedVoiceSeconds(45), 45)
        XCTAssertEqual(SafetyGuardrails.clampedVoiceSeconds(180), 45)
        XCTAssertEqual(SafetyGuardrails.clampedVoiceSeconds(-5), 0)
    }

    func testOwnerIBRequiresAdminRoleAndFreshFaceID() {
        let now = Date()
        let fresh = now.addingTimeInterval(-300)
        let stale = now.addingTimeInterval(-1200)
        XCTAssertTrue(SafetyGuardrails.ownerIBAllowed(role: "admin", lastFaceIDAt: fresh, now: now))
        XCTAssertFalse(SafetyGuardrails.ownerIBAllowed(role: "admin", lastFaceIDAt: stale, now: now))
        XCTAssertFalse(SafetyGuardrails.ownerIBAllowed(role: "admin", lastFaceIDAt: nil, now: now))
        XCTAssertFalse(SafetyGuardrails.ownerIBAllowed(role: "technician", lastFaceIDAt: fresh, now: now))
    }

    func testUnconfirmedCustomerTextRefusedBeforeNetwork() async {
        var networkCalled = false
        let api = makeStubAPI { _ in networkCalled = true; return (200, [:]) }
        let unconfirmed = PendingTextConfirm(
            serviceId: "svc-1", customerName: "Sample", street: "100 Main St",
            kind: "gate_locked", body: "Gate locked", confirmed: false
        )
        do {
            _ = try await api.sendConfirmedText(unconfirmed)
            XCTFail("Expected unconfirmed text to throw")
        } catch let err as VisionAPIError {
            guard case .unconfirmedSend = err else { return XCTFail("Expected .unconfirmedSend, got \(err)") }
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
        XCTAssertFalse(networkCalled, "Unconfirmed text must NEVER trigger an HTTP request")
    }

    func testAPIContractsMatchLiveWavesRoutes() async throws {
        var seenPaths: [String] = []
        var ibContexts: [String] = []
        let api = makeStubAPI { req in
            let path = req.url?.path ?? ""
            seenPaths.append(path)
            if path.hasSuffix("/tech/answers/access_notes") {
                return (200, ["lines": ["Dog in yard"], "visitId": "v1"])
            }
            if path.hasSuffix("/admin/access-codes/visits/v1") {
                return (200, ["accessCodes": [["kind": "gate", "code": "#4829", "instructions": "Left lane"]]])
            }
            if path.hasSuffix("/admin/dispatch/2026-12-18") {
                return (200, ["services": [[
                    "id": "v1", "customerId": "c1", "customerName": "Sample Home",
                    "address": "100 Oak St, Sarasota, FL 34236", "city": "Sarasota",
                    "serviceType": "Pest Control", "status": "scheduled",
                ]]])
            }
            if path.hasSuffix("/admin/intelligence-bar/query") {
                if let stream = req.httpBodyStream {
                    stream.open(); defer { stream.close() }
                    var buf = [UInt8](repeating: 0, count: 4096)
                    let n = stream.read(&buf, maxLength: buf.count)
                    if n > 0, let obj = try? JSONSerialization.jsonObject(with: Data(buf.prefix(n))) as? [String: Any],
                       let ctx = obj["context"] as? String { ibContexts.append(ctx) }
                } else if let data = req.httpBody, let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                          let ctx = obj["context"] as? String { ibContexts.append(ctx) }
                return (200, ["response": "3 open stops left."])
            }
            return (200, ["ok": true])
        }

        let answers = try await api.fetchInstantAnswer(kind: "access_notes")
        XCTAssertEqual(answers.lines, ["Dog in yard"])
        XCTAssertEqual(answers.visitId, "v1")

        let codes = try await api.fetchVisualAccessCodes(visitId: "v1")
        XCTAssertEqual(codes, ["Gate: #4829 (Left lane)"])

        let stops = try await api.fetchTodayStops(etDate: "2026-12-18")
        XCTAssertEqual(stops.count, 1)
        XCTAssertEqual(stops[0].customerName, "Sample Home")

        let techReply = try await api.queryIntelligenceBar(prompt: "Next stop?", ownerMode: false)
        let ownerReply = try await api.queryIntelligenceBar(prompt: "Today revenue?", ownerMode: true)
        XCTAssertEqual(techReply, "3 open stops left.")
        XCTAssertEqual(ownerReply, "3 open stops left.")
        XCTAssertEqual(ibContexts, ["tech", "dashboard"])
        XCTAssertTrue(seenPaths.contains("/api/tech/answers/access_notes"))
    }

    func testSilentVideoClipWriterNeverAddsAudioTrack() async throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("test-silent-\(UUID().uuidString).mp4")
        defer { try? FileManager.default.removeItem(at: url) }

        let writer = try SilentVideoClipWriter(outputURL: url, width: 320, height: 240, maxSeconds: 5)
        var pb: CVPixelBuffer?
        CVPixelBufferCreate(kCFAllocatorDefault, 320, 240, kCVPixelFormatType_32BGRA, nil, &pb)
        let pixelBuffer = try XCTUnwrap(pb)
        var formatDesc: CMVideoFormatDescription?
        CMVideoFormatDescriptionCreateForImageBuffer(allocator: kCFAllocatorDefault, imageBuffer: pixelBuffer, formatDescriptionOut: &formatDesc)
        let desc = try XCTUnwrap(formatDesc)

        for frameIdx in 0..<6 {
            var timing = CMSampleTimingInfo(
                duration: CMTime(value: 1, timescale: 24),
                presentationTimeStamp: CMTime(value: CMTimeValue(frameIdx), timescale: 24),
                decodeTimeStamp: .invalid
            )
            var sampleBuffer: CMSampleBuffer?
            CMSampleBufferCreateReadyWithImageBuffer(
                allocator: kCFAllocatorDefault, imageBuffer: pixelBuffer, formatDescription: desc,
                sampleTiming: &timing, sampleBufferOut: &sampleBuffer
            )
            if let sb = sampleBuffer { _ = writer.append(sb) }
        }

        let result = try await writer.finish()
        let asset = AVURLAsset(url: result.url)
        let videoTracks = try await asset.loadTracks(withMediaType: .video)
        let audioTracks = try await asset.loadTracks(withMediaType: .audio)
        XCTAssertEqual(videoTracks.count, 1, "Expected 1 silent video track")
        XCTAssertTrue(audioTracks.isEmpty, "Customer recap clips must NEVER contain an audio track")
    }

    func testMetaWearablesSDKConfiguresCleanly() {
        do {
            try Wearables.configure()
        } catch WearablesError.alreadyConfigured {
            // Host app already configured the SDK cleanly at launch.
        } catch {
            XCTFail("Expected Wearables.configure() to succeed, got: \(error)")
        }
    }

    @MainActor
    func testGlassesEngineMockPairsAllThreeMetaModels() {
        let engine = GlassesEngine()
        XCTAssertTrue(engine.isSDKConfigured, "Expected SDK configured: \(engine.statusLine)")
        engine.startMockPair(model: .oakleyMetaHSTN)
        XCTAssertTrue(engine.isConnected); XCTAssertFalse(engine.hasDisplay)
        engine.startMockPair(model: .oakleyMetaVanguard)
        XCTAssertTrue(engine.isConnected); XCTAssertFalse(engine.hasDisplay)
        engine.startMockPair(model: .metaRayBanDisplay)
        XCTAssertTrue(engine.isConnected); XCTAssertTrue(engine.hasDisplay)
    }

    @MainActor
    func testDrivingLockClearsVisualGateCodesAndDisplayAndSignOutWipesSession() {
        let engine = GlassesEngine()
        engine.visualGateCodes = ["Gate: #4829"]
        let beforeClear = engine.displayClearCount
        engine.applySpeed(5.0) // ~11 mph
        XCTAssertTrue(engine.isVisualLocked)
        XCTAssertTrue(engine.visualGateCodes.isEmpty, "Visual gate codes must vanish once driving speed is reached")
        XCTAssertGreaterThan(engine.displayClearCount, beforeClear, "Glasses HUD must be cleared when driving lock engages")

        engine.user = VisionUser(id: "u1", name: "Admin", role: "admin")
        engine.lastFaceIDAt = Date()
        engine.draftNote = "Draft note"
        engine.ibReply = "IB reply"
        engine.signOut()
        XCTAssertNil(engine.user)
        XCTAssertNil(engine.lastFaceIDAt)
        XCTAssertFalse(engine.ownerIBUnlocked)
        XCTAssertTrue(engine.draftNote.isEmpty)
        XCTAssertTrue(engine.ibReply.isEmpty)
    }

    @MainActor
    func testDrivewayBriefDropsInstantAnswersForDifferentVisit() async {
        let api = makeStubAPI { req in
            let path = req.url?.path ?? ""
            if path.hasSuffix("/tech/answers/access_notes") {
                return (200, ["visitId": "other-stop", "lines": ["Other home dog warning"]])
            }
            return (200, ["visitId": "other-stop", "lines": ["Other home treatment"]])
        }
        let engine = GlassesEngine(api: api)
        engine.stops = [VisionStop(id: "stop-a", customerId: "c1", customerName: "Stop A", address: "100 Main St", city: "Sarasota", serviceType: "Pest", status: "scheduled")]
        await engine.speakDrivewayBrief()
        XCTAssertTrue(engine.lastSpokenText.contains("Stop A"))
        XCTAssertFalse(engine.lastSpokenText.contains("Other home"), "Cross-visit notes leaked: \(engine.lastSpokenText)")
    }

    @MainActor
    func testActiveClipPreservesOriginStopAndFinishesWhileDrivingLocked() async throws {
        var uploadedPaths: [String] = []
        let api = makeStubAPI { req in
            let path = req.url?.path ?? ""
            uploadedPaths.append(path)
            if path.hasSuffix("/recap-media/presign") {
                return (200, ["mediaId": "m1", "uploadUrl": "https://upload.example.test/clip.mp4"])
            }
            return (200, ["ok": true])
        }
        let engine = GlassesEngine(api: api)
        engine.stops = [
            VisionStop(id: "stop-a", customerId: "c1", customerName: "Stop A", address: "100 Main St", city: "Sarasota", serviceType: "Pest", status: "scheduled"),
            VisionStop(id: "stop-b", customerId: "c2", customerName: "Stop B", address: "200 Oak Ave", city: "Sarasota", serviceType: "Pest", status: "scheduled"),
        ]
        let outURL = FileManager.default.temporaryDirectory.appendingPathComponent("clip-origin-\(UUID().uuidString).mp4")
        let writer = try SilentVideoClipWriter(outputURL: outURL, width: 160, height: 120, maxSeconds: 5)
        var pb: CVPixelBuffer?
        CVPixelBufferCreate(kCFAllocatorDefault, 160, 120, kCVPixelFormatType_32BGRA, nil, &pb)
        var desc: CMVideoFormatDescription?
        CMVideoFormatDescriptionCreateForImageBuffer(allocator: kCFAllocatorDefault, imageBuffer: try XCTUnwrap(pb), formatDescriptionOut: &desc)
        var timing = CMSampleTimingInfo(duration: CMTime(value: 1, timescale: 24), presentationTimeStamp: .zero, decodeTimeStamp: .invalid)
        var sb: CMSampleBuffer?
        CMSampleBufferCreateReadyWithImageBuffer(allocator: kCFAllocatorDefault, imageBuffer: try XCTUnwrap(pb), formatDescription: try XCTUnwrap(desc), sampleTiming: &timing, sampleBufferOut: &sb)
        if let sb { _ = writer.append(sb) }

        engine.beginSilentClipForTesting(writer: writer, stopId: "stop-a")
        engine.activeStopIndex = 1 // Operator advanced to Stop B
        engine.applySpeed(8.0)     // Driving lock engaged mid-clip
        await engine.toggleSilentRecapClip()

        XCTAssertFalse(engine.isRecordingClip, "Active clip must finalize even while driving-locked")
        XCTAssertTrue(uploadedPaths.contains("/api/tech/services/stop-a/recap-media/presign"), "Clip must upload to originating stop-a: \(uploadedPaths)")
        XCTAssertFalse(uploadedPaths.contains("/api/tech/services/stop-b/recap-media/presign"), "Clip must NEVER upload to stop-b")
    }

    @MainActor
    func testRestoreSessionLoadsAdminProfileAndSignOutDropsInFlightRoute() async {
        let api = makeStubAPI { req in
            let path = req.url?.path ?? ""
            if path.hasSuffix("/admin/auth/me") {
                return (200, ["id": "u-admin", "name": "Owner", "role": "admin"])
            }
            if path.hasSuffix("/admin/dispatch/") || path.contains("/admin/dispatch/") {
                return (200, ["services": [[
                    "id": "v1", "customerId": "c1", "customerName": "Sample Home",
                    "address": "100 Oak St", "city": "Sarasota", "serviceType": "Pest", "status": "scheduled",
                ]]])
            }
            return (200, [:])
        }
        let engine = GlassesEngine(api: api)
        await engine.restoreSession()
        XCTAssertEqual(engine.user?.role, "admin")
        XCTAssertEqual(engine.stops.count, 1)

        // Start a refresh and sign out before awaiting its completion.
        let task = Task { await engine.refreshRoute() }
        engine.signOut()
        await task.value
        XCTAssertTrue(engine.stops.isEmpty, "In-flight refresh must not repopulate stops after signOut()")
    }

    @MainActor
    func testYardFindingIgnoresOtherStopDraftAndStopSwitchClearsGateCodes() async {
        var sentLeadNote: String?
        let api = makeStubAPI { req in
            if (req.url?.path ?? "").hasSuffix("/tech/field-lead") {
                if let stream = req.httpBodyStream {
                    stream.open(); defer { stream.close() }
                    var buf = [UInt8](repeating: 0, count: 4096)
                    let n = stream.read(&buf, maxLength: buf.count)
                    if n > 0, let obj = try? JSONSerialization.jsonObject(with: Data(buf.prefix(n))) as? [String: Any] {
                        sentLeadNote = obj["notes"] as? String
                    }
                } else if let data = req.httpBody, let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                    sentLeadNote = obj["notes"] as? String
                }
                return (200, ["success": true])
            }
            return (200, ["accessCodes": [["kind": "gate", "code": "#1111"]]])
        }
        let engine = GlassesEngine(api: api)
        engine.stops = [
            VisionStop(id: "stop-a", customerId: "c1", customerName: "Stop A", address: "100 Main St", city: "Sarasota", serviceType: "Pest", status: "scheduled"),
            VisionStop(id: "stop-b", customerId: "c2", customerName: "Stop B", address: "200 Oak Ave", city: "Sarasota", serviceType: "Pest", status: "scheduled"),
        ]
        engine.setDraftNoteForTesting("Stop A severe chinch bugs", stopId: "stop-a")
        engine.visualGateCodes = ["Gate: #1111"]
        let beforeClear = engine.displayClearCount
        engine.launchNextStopGPS()

        XCTAssertEqual(engine.activeStopIndex, 1)
        XCTAssertTrue(engine.visualGateCodes.isEmpty, "Gate codes from stop A must clear on advancing to stop B")
        XCTAssertGreaterThan(engine.displayClearCount, beforeClear, "HUD must clear when advancing stops")

        await engine.stageYardFinding()
        XCTAssertNotEqual(sentLeadNote, "Stop A severe chinch bugs", "Stop A draft note must never leak into Stop B field lead")
    }
}
