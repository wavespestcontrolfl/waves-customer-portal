import AVFoundation
import XCTest
@testable import WavesPay

@MainActor
private final class FakeMotion: MotionSensing {
    var answer: ParkedCheck.Motion? { didSet { if running { take() } } }
    var running = false
    private(set) var readings = ParkedCheck.Readings()
    init(_ answer: ParkedCheck.Motion?) { self.answer = answer }
    func start() { running = true; readings = .init(); take() }
    func stop() { running = false }
    private func take() { if let answer { readings.take(answer) } }
}

@MainActor
final class SpokenAlertsTests: XCTestCase {
    private struct Rig { let alerts: SpokenAlerts, bridge: GlassesBridge, voice: FakeSpeaker, motion: FakeMotion, store: UserDefaults }

    private func rig(motion answer: ParkedCheck.Motion? = .still) -> Rig {
        let name = "waves-spoken-\(UUID().uuidString)", store = UserDefaults(suiteName: name)!
        addTeardownBlock { store.removePersistentDomain(forName: name) }
        let bridge = GlassesBridge(), voice = FakeSpeaker(), motion = FakeMotion(answer)
        bridge.voice.speakers = [voice]
        bridge.glassesHaveSound = { true }
        let alerts = SpokenAlerts(bridge: bridge, motion: motion, store: store)
        alerts.isOnCall = { false }
        alerts.motionWithin = 0.3
        alerts.pressWithin = 0.6
        alerts.speakWithin = 8 // The simulator's first sound of a run can take seconds.
        alerts.signIn()
        return Rig(alerts: alerts, bridge: bridge, voice: voice, motion: motion, store: store)
    }

    private func push(_ id: String = "row-1", items: [[String: Any]] = [["ids": ["text:1"], "say": "Jane texted about the gate.", "more": "Jane wrote: The gate is open."]],
                      validFor: TimeInterval = 90, atStop: Bool = false, offAgo: TimeInterval? = nil) -> [String: Any] {
        let now = Date().timeIntervalSince1970
        var speak: [String: Any] = ["v": 1, "id": id, "sentAt": NSNumber(value: (now - 1) * 1000), "exp": NSNumber(value: now + validFor), "atStop": atStop, "items": items]
        if let offAgo { speak["offAt"] = NSNumber(value: now - offAgo) }
        return speak
    }

    private func outcomes(_ rig: Rig) -> [SpokenAlerts.Outcome] { rig.alerts.receipts.map(\.outcome) }

    // MARK: - Driving

    func testDrivingWinsOverStandingStillAndAnUnclearAnswerIsNoYes() {
        XCTAssertEqual(ParkedCheck.motion(automotive: true, stationary: true, walking: false, confidence: .high), .driving, "A red light.")
        XCTAssertEqual(ParkedCheck.motion(automotive: false, stationary: true, walking: false, confidence: .medium), .still)
        XCTAssertEqual(ParkedCheck.motion(automotive: false, stationary: false, walking: true, confidence: .high), .still)
        XCTAssertEqual(ParkedCheck.motion(automotive: false, stationary: true, walking: false, confidence: .low), .unsure)
        XCTAssertEqual(ParkedCheck.motion(automotive: false, stationary: false, walking: false, confidence: .high), .unsure)
    }

    func testAFreshSpeedDecidesThenTheTruckThenTheMotionSensor() {
        let now = Date()
        func ago(_ seconds: TimeInterval) -> Date { now.addingTimeInterval(-seconds) }
        func decide(_ speed: Double?, _ at: Date?, off: Date? = nil, _ motion: ParkedCheck.Motion?) -> ParkedCheck {
            var readings = ParkedCheck.Readings()
            if let motion { readings.take(motion) }
            return ParkedCheck.decide(speed: speed, speedAt: at, engineOffAt: off, motion: readings, now: now)
        }
        XCTAssertEqual(decide(9, ago(5), off: ago(5), .still), .driving, "The speed wins over the truck and the sensor.")
        XCTAssertEqual(decide(0, ago(5), .driving), .parked)
        XCTAssertEqual(decide(0, ago(21), .driving), .driving, "An old speed decides nothing.")
        XCTAssertEqual(decide(20, ago(3600), .still), .parked, "Nor does an old drive.")
        XCTAssertEqual(decide(nil, nil, off: ago(20), .driving), .parked, "Just parked: the phone still reports the drive.")
        XCTAssertEqual(decide(nil, nil, off: ago(25), .driving), .driving)
        XCTAssertEqual(decide(nil, nil, .unsure), .unsure)
        XCTAssertEqual(decide(nil, nil, nil), .waiting)
    }

    func testSilentWithoutAYesAndTheReceiptSaysWhy() async {
        for (answer, outcome) in [(nil, SpokenAlerts.Outcome.no_motion), (.unsure, .no_motion), (.driving, .driving)] as [(ParkedCheck.Motion?, SpokenAlerts.Outcome)] {
            let rig = rig(motion: answer)
            await rig.alerts.received(push(), appStarted: true)
            XCTAssertEqual(rig.voice.said, [])
            XCTAssertEqual(rig.alerts.receipts, [.init(id: "row-1", outcome: outcome, heard: [], seconds: nil, appStarted: true)])
        }
    }

    func testTheTruckIsTrustedOnlyAtAStop() async {
        let atStop = rig(motion: .driving)
        await atStop.alerts.received(push(atStop: true, offAgo: 6), appStarted: false)
        XCTAssertEqual(outcomes(atStop), [.spoken])
        let elsewhere = rig(motion: .driving)
        await elsewhere.alerts.received(push(atStop: false, offAgo: 6), appStarted: false)
        XCTAssertEqual(outcomes(elsewhere), [.driving])
    }

    func testTheTrucksWordCountsOnlyWhileItIsFreshAndUntilTheSensorCaughtUp() async {
        let two: [[String: Any]] = [["ids": ["text:1"], "say": "Jane texted."], ["ids": ["text:2"], "say": "Bob texted."]]
        let old = rig(motion: .driving)
        old.voice.sentenceSeconds = 5
        await old.alerts.received(push(items: two, atStop: true, offAgo: 20), appStarted: false)
        XCTAssertEqual(old.voice.said, ["Jane texted."])
        let caughtUp = rig(motion: .still)
        caughtUp.voice.duringSentence = { _ in caughtUp.motion.answer = .driving }
        await caughtUp.alerts.received(push(items: two, atStop: true, offAgo: 6), appStarted: false)
        XCTAssertEqual(caughtUp.voice.said, ["Jane texted."])
        let lagging = rig(motion: .driving)
        await lagging.alerts.received(push(items: two, atStop: true, offAgo: 6), appStarted: false)
        XCTAssertEqual(lagging.voice.said, ["Jane texted.", "Bob texted."])
    }

    func testADriveThatStartsWhileItWaitsForTheGlassesIsNotTheOldOne() async {
        let rig = rig(motion: .still)
        rig.bridge.glassesHaveSound = { false }
        let task = Task { await rig.alerts.received(push(atStop: true, offAgo: 6), appStarted: false) }
        try? await Task.sleep(nanoseconds: 700_000_000)
        rig.motion.answer = .driving
        rig.bridge.glassesHaveSound = { true }
        await task.value
        XCTAssertEqual(rig.voice.said, [])
        XCTAssertEqual(outcomes(rig), [.driving])
    }

    func testDrivingOffEndsTheMessageAndOnlyWhatWasSaidIsHeard() async {
        let rig = rig()
        rig.voice.duringSentence = { if $0 == 1 { rig.bridge.applySpeed(12) } }
        await rig.alerts.received(push(items: [["ids": ["text:1"], "say": "Jane texted."], ["ids": ["house:pet:1"], "say": "Pets: 2 dogs."]]), appStarted: false)
        XCTAssertEqual(rig.voice.said, ["Jane texted."])
        XCTAssertEqual(rig.alerts.receipts.first?.outcome, .spoken)
        XCTAssertEqual(rig.alerts.receipts.first?.heard, ["text:1"])
    }

    // MARK: - The glasses, and only the glasses

    func testWaitsForTheGlassesToGetTheSoundAndNoLongerThanTheLimit() async {
        let late = rig(), from = Date()
        late.bridge.glassesHaveSound = { Date().timeIntervalSince(from) > 0.7 }
        await late.alerts.received(push(), appStarted: false)
        XCTAssertEqual(outcomes(late), [.spoken])

        let never = rig()
        never.bridge.glassesHaveSound = { false }
        never.alerts.speakWithin = 1.5
        await never.alerts.received(push(), appStarted: false)
        XCTAssertEqual(never.voice.said, [])
        XCTAssertEqual(outcomes(never), [.no_glasses])
    }

    func testTheSoundMovingAwayStopsTheWordsAtOnce() async {
        let rig = rig()
        var glasses = true
        rig.bridge.glassesHaveSound = { glasses }
        rig.voice.sentenceSeconds = 0.5
        let task = Task { await rig.alerts.received(push(), appStarted: false) }
        try? await Task.sleep(nanoseconds: 200_000_000)
        XCTAssertTrue(rig.bridge.isSpeaking)
        glasses = false
        rig.bridge.handleAudioRouteChange(outputPorts: [.bluetoothA2DP], inputUID: nil, reason: .newDeviceAvailable)
        XCTAssertFalse(rig.bridge.isSpeaking)
        await task.value
        XCTAssertEqual(rig.voice.said, [])
        XCTAssertEqual(outcomes(rig), [.no_glasses])
        XCTAssertEqual(rig.alerts.receipts.first?.heard, [])
    }

    // MARK: - When not

    func testSilentOnACallWhileRecordingAndWhenTooLate() async {
        let call = rig()
        call.alerts.isOnCall = { true }
        await call.alerts.received(push(), appStarted: false)
        XCTAssertEqual(outcomes(call), [.busy])

        let recording = rig()
        recording.bridge.setRecordingVoiceForTesting(true, ownsSession: false)
        await recording.alerts.received(push(), appStarted: false)
        XCTAssertEqual(outcomes(recording), [.busy])

        let late = rig()
        await late.alerts.received(push(validFor: -1), appStarted: false)
        XCTAssertEqual(outcomes(late), [.expired])

        for rig in [call, recording, late] { XCTAssertEqual(rig.voice.said, []) }
    }

    func testSignedOutSaysAndKeepsNothing() async {
        let rig = rig()
        await rig.alerts.received(push(), appStarted: false)
        rig.alerts.signOut()
        XCTAssertEqual(rig.alerts.receipts, [])
        await rig.alerts.received(push("row-2"), appStarted: false)
        await rig.alerts.readLast()
        XCTAssertEqual(rig.voice.said, ["Jane texted about the gate."])
        XCTAssertEqual(rig.alerts.receipts, [])
    }

    func testASignOutInTheMiddleKeepsNothing() async {
        let rig = rig()
        rig.voice.duringSentence = { if $0 == 1 { rig.alerts.signOut() } }
        await rig.alerts.received(push(items: [["ids": ["text:1"], "say": "Jane texted."], ["ids": ["house:pet:1"], "say": "Pets: 2 dogs."]]), appStarted: false)
        XCTAssertEqual(rig.alerts.receipts, [])
        rig.alerts.signIn()
        await rig.alerts.received(push(items: [["ids": ["text:1"], "say": "Jane texted."]]), appStarted: false)
        XCTAssertEqual(outcomes(rig), [.spoken], "The next person's phone remembers nothing of it.")
    }

    func testASignOutEndsWhatWaitsAndWhatIsBeingSaidAlsoWhenSomebodySignsInAgain() async {
        let rig = rig()
        rig.voice.sentenceSeconds = 0.2
        rig.voice.duringSentence = { if $0 == 0 { rig.alerts.signOut(); rig.alerts.signIn() } }
        let first = Task { await rig.alerts.received(push(items: [["ids": ["text:1"], "say": "Jane texted."], ["ids": ["house:pet:1"], "say": "Pets: 2 dogs."]]), appStarted: false) }
        await Task.yield()
        let second = Task { await rig.alerts.received(push("row-2", items: [["ids": ["text:2"], "say": "Bob texted."]]), appStarted: false) }
        await first.value
        await second.value
        XCTAssertEqual(rig.voice.said, ["Jane texted."])
        XCTAssertEqual(rig.alerts.receipts, [])
        rig.voice.said = []
        rig.voice.duringSentence = nil
        await rig.alerts.readLast()
        XCTAssertEqual(rig.voice.said, [WavesLine.nothingToRead], "The next person hears nothing of it.")
    }

    func testAnUnknownFormSaysNothing() async {
        let rig = rig()
        var other = push(); other["v"] = 2
        for payload in [other, push(items: []), push(items: [["ids": [String](), "say": "Hello."]])] { await rig.alerts.received(payload, appStarted: false) }
        await rig.alerts.received(nil, appStarted: false)
        XCTAssertEqual(rig.voice.said, [])
    }

    // MARK: - Once, and one after the other

    func testWhatWasHeardIsNotSaidAgainAndTheReceiptStillNamesIt() async {
        let rig = rig()
        await rig.alerts.received(push(), appStarted: false)
        await rig.alerts.received(push("row-2"), appStarted: false)
        await rig.alerts.received(push("row-3", items: [["ids": ["text:1"], "say": "Jane texted about the gate."], ["ids": ["call:9"], "say": "You missed a call from Bob."]]), appStarted: false)
        XCTAssertEqual(rig.voice.said, ["Jane texted about the gate.", "You missed a call from Bob."])
        XCTAssertEqual(outcomes(rig), [.spoken, .repeat, .spoken])
        XCTAssertEqual(rig.alerts.receipts.map(\.heard), [["text:1"], ["text:1"], ["text:1", "call:9"]])
        let seconds = rig.alerts.receipts[0].seconds ?? -1
        XCTAssertTrue((1...3).contains(seconds), "From sending to the first word: \(seconds)")
        // No word of what was said is kept.
        let kept = "\(rig.store.dictionaryRepresentation().filter { $0.key.hasPrefix("spokenAlerts") })" + String(data: rig.store.data(forKey: "spokenAlerts.receipts")!, encoding: .utf8)!
        XCTAssertFalse(kept.contains("Jane") || kept.contains("gate"))
        rig.alerts.forgetReceipts(ids: ["row-1", "row-3"])
        XCTAssertEqual(rig.alerts.receiptDetails.map { $0["id"] as? String }, ["row-2"])
    }

    func testTwoAlertsAtOnceAreSaidOneAfterTheOther() async {
        let rig = rig()
        rig.voice.sentenceSeconds = 0.2
        async let first: Void = rig.alerts.received(push(), appStarted: false)
        async let second: Void = rig.alerts.received(push("row-2", items: [["ids": ["text:2"], "say": "Bob texted."]]), appStarted: false)
        _ = await (first, second)
        XCTAssertEqual(rig.voice.said.sorted(), ["Bob texted.", "Jane texted about the gate."])
        XCTAssertEqual(outcomes(rig), [.spoken, .spoken])
    }

    // MARK: - Pressing twice

    func testPressingTwiceReadsTheWholeTextAndTakesNoPhoto() async {
        let rig = rig()
        var presses = 0, shots = 0
        rig.bridge.resumePassiveListenersIfConnected()
        rig.bridge.setActiveStop(id: "svc-1", label: nil)
        rig.bridge.capturePressPhoto = { _ in shots += 1; return Data() }
        rig.bridge.onDoublePress = { presses += 1 }
        rig.bridge.handleCapturePress("doublePress")
        XCTAssertEqual([presses, shots, rig.bridge.pendingPresses], [1, 0, 0])

        await rig.alerts.readLast()
        XCTAssertEqual(rig.voice.said, [WavesLine.nothingToRead])
        await rig.alerts.received(push(items: [["ids": ["text:1"], "say": "Jane texted.", "more": "Jane wrote: The gate is open. Please close it."], ["ids": ["house:pet:1"], "say": "Pets: 2 dogs."]], atStop: true, offAgo: 6), appStarted: false)
        rig.voice.said = []
        rig.motion.answer = .driving // The sensor lags right after he parked; the truck proves the stop.
        await rig.alerts.readLast()
        XCTAssertEqual(rig.voice.said, ["Jane wrote: The gate is open.", "Please close it."])
        rig.voice.said = []
        rig.motion.answer = .still
        rig.voice.duringSentence = { _ in rig.motion.answer = .driving }
        await rig.alerts.readLast()
        XCTAssertEqual(rig.voice.said, ["Jane wrote: The gate is open."], "He drives off while it is read out.")
        rig.voice.duringSentence = nil
        rig.motion.answer = .still
        await rig.alerts.received(push("row-2", items: [["ids": ["text:2"], "say": "Bob texted.", "more": "Bob wrote: Hello."], ["ids": ["text:3"], "say": "Ann texted.", "more": "Ann wrote: Bye."]]), appStarted: false)
        rig.voice.said = []
        await rig.alerts.readLast()
        XCTAssertEqual(rig.voice.said, ["Bob wrote: Hello.", "Ann wrote: Bye."], "Both, in order.")
        rig.voice.said = []
        rig.bridge.applySpeed(12)
        await rig.alerts.readLast()
        XCTAssertEqual(rig.voice.said, [], "Never while driving.")
    }
    func testTheFirstWordNeedsAClearParked() async {
        let rig = rig(motion: .still)
        rig.voice.whilePreparing = { rig.motion.answer = .unsure }
        await rig.alerts.received(push(), appStarted: false)
        XCTAssertEqual(rig.voice.said, [])
        XCTAssertEqual(outcomes(rig), [.no_motion])
    }

    // Seen on the owner's iPhone, 2026-12-25: the sensor's first word is "unsure", also with the phone flat on a table.
    func testUnsureAtFirstWaitsForStill() async {
        let rig = rig(motion: .unsure)
        rig.alerts.motionWithin = 3
        rig.alerts.pressWithin = 3
        func stillSoon() { Task { @MainActor in try? await Task.sleep(nanoseconds: 300_000_000); rig.motion.answer = .still } }
        stillSoon()
        await rig.alerts.received(push(), appStarted: true)
        XCTAssertEqual(outcomes(rig), [.spoken])
        rig.voice.said = []
        rig.motion.answer = .unsure
        stillSoon()
        await rig.alerts.readLast()
        XCTAssertEqual(rig.voice.said, ["Jane wrote: The gate is open."])
    }

    func testAPressThatStaysUnsureOrTurnsToDrivingIsSilent() async {
        for end in [ParkedCheck.Motion.unsure, .driving] {
            let rig = rig(motion: .still)
            await rig.alerts.received(push(), appStarted: false)
            rig.voice.said = []
            rig.motion.answer = .unsure
            Task { @MainActor in try? await Task.sleep(nanoseconds: 200_000_000); rig.motion.answer = end }
            await rig.alerts.readLast()
            XCTAssertEqual(rig.voice.said, [])
        }
    }

    func testDrivingOffBetweenTheAlertAndThePressStaysSilent() async {
        let rig = rig(motion: .still)
        await rig.alerts.received(push(), appStarted: false)
        rig.voice.said = []
        rig.motion.answer = .driving
        await rig.alerts.readLast()
        XCTAssertEqual(rig.voice.said, [])
    }
}
