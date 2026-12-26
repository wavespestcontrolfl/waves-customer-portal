import MWDATCore
import XCTest
@testable import WavesPay

@MainActor
private final class FakeHearing: GlassesHearing {
    var isListening = false
    var fails = false, failed = false, failsAtStop = false
    var starts = 0, stops = 0
    // The words arrive after "Go ahead." was said, one line at a time.
    var lines: [(String, Bool)] = []
    var beforeCue: [String] = []
    private var onWords: ((String, Bool) -> Void)?
    func start(onWords: @escaping @MainActor (String, Bool) -> Void) async throws {
        starts += 1
        if fails { throw NSError(domain: "test", code: 1) }
        isListening = true
        self.onWords = onWords
        beforeCue.forEach { onWords($0, true) }
    }
    func talk() { lines.forEach { onWords?($0.0, $0.1) } }
    func stop() async { stops += 1; isListening = false; if failsAtStop { failed = true } }
}

@MainActor
private final class NoteVoice: WavesSpeaker {
    let label = "Test voice"
    var said: [String] = [], onGoAhead: (() -> Void)?
    private var queue: [String] = [], run = 0
    func prepare(_ sentences: [String], within seconds: TimeInterval) async -> Bool { run += 1; queue = sentences; return true }
    func play(mayContinue: @escaping @MainActor () -> Bool) async -> Bool {
        let mine = run
        for sentence in queue {
            guard mine == run, mayContinue() else { return false }
            said.append(sentence)
            if sentence == WavesLine.goAhead { Task { try? await Task.sleep(nanoseconds: 50_000_000); self.onGoAhead?() } }
        }
        return true
    }
    func stop() { run += 1 }
}

@MainActor
final class HouseNotesTests: XCTestCase {
    private struct Rig { let bridge: GlassesBridge, hearing: FakeHearing, voice: NoteVoice, log: Log }
    private final class Log { var events: [[String: Any]] = [], failures: [String] = [] }

    private func rig(stop: String? = "svc-1") -> Rig {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("waves-notes-\(UUID().uuidString)", isDirectory: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let bridge = GlassesBridge(offlineQueue: GlassesOfflineQueue(directoryURL: dir))
        let hearing = FakeHearing(), voice = NoteVoice(), log = Log()
        voice.onGoAhead = { hearing.talk() }
        bridge.resumePassiveListenersIfConnected()
        bridge.voice.speakers = [voice]
        bridge.glassesHaveSound = { true }
        bridge.onHardwareEvent = { log.events.append($0) }
        bridge.sayPressResult = { log.failures.append($0) }
        let name = "waves-notes-\(UUID().uuidString)", store = UserDefaults(suiteName: name)!
        addTeardownBlock { store.removePersistentDomain(forName: name) }
        bridge.houseNotes = HouseNotes(microphone: NoteMicrophone(store: store)) { hearing }
        bridge.houseNotes.microphone.status = { .granted }
        bridge.houseNotes.firstWordWithin = 0.6
        bridge.houseNotes.silenceEnds = 0.3
        bridge.setActiveStop(id: stop, label: stop.map { _ in "Test Home" }, staffId: "staff-1", customerId: "home-1")
        return Rig(bridge: bridge, hearing: hearing, voice: voice, log: log)
    }

    private func hold(_ rig: Rig) async {
        rig.bridge.handleCapturePress("hold")
        await settle(rig)
    }

    private func settle(_ rig: Rig) async {
        for _ in 0..<1500 where rig.bridge.pendingPresses > 0 { try? await Task.sleep(nanoseconds: 10_000_000) }
    }

    private func notes(_ rig: Rig) -> [String] {
        rig.bridge.offlineQueue.list().compactMap { try? String(decoding: rig.bridge.offlineQueue.readData(id: $0.id).data, as: UTF8.self) }
    }

    func testAHoldKeepsTheWordsWithTheVisitAndSaysThemBack() async {
        let rig = rig()
        rig.hearing.beforeCue = ["Go ahead."]
        rig.hearing.lines = [("the dog", false), ("The dog is in the back yard.", false), ("The dog is in the back yard.", true), ("", false), ("Use the side", false)]
        await hold(rig)
        XCTAssertEqual(notes(rig), ["The dog is in the back yard. Use the side"], "Also the last words, when the glasses never complete them.")
        let item = rig.bridge.offlineQueue.list().first
        XCTAssertEqual(item?.kind, "house_note")
        XCTAssertEqual(item?.stopId, "svc-1")
        XCTAssertEqual(item?.note, "Test Home")
        XCTAssertEqual(item?.toPayload()["takenBy"] as? String, "staff-1")
        XCTAssertEqual(item?.toPayload()["customerId"] as? String, "home-1")
        XCTAssertEqual(rig.voice.said, ["Go ahead.", "Note kept.", "The dog is in the back yard.", "Use the side"])
        XCTAssertEqual(rig.hearing.stops, 1)
        XCTAssertFalse(rig.bridge.isTakingNote)
        XCTAssertEqual(rig.log.events.last { $0["event"] as? String == "houseNote" }?["status"] as? String, "ok")
        for event in rig.log.events { XCTAssertFalse("\(event)".contains("dog"), "The page reads the words from the queue only.") }
    }

    func testAnErrorInTheMiddleKeepsNoHalfNote() async {
        let rig = rig()
        rig.hearing.lines = [("Do not use the", false)]
        rig.voice.onGoAhead = { rig.hearing.talk(); rig.hearing.failed = true; rig.hearing.isListening = false }
        await hold(rig)
        XCTAssertEqual(notes(rig), [])
        XCTAssertEqual(rig.log.failures, [HouseNotes.Failure.brokeOff.rawValue])
    }

    func testAnErrorWhileTheGlassesStopOnlyCountsInTheMiddleOfASentence() async {
        let half = rig()
        half.hearing.lines = [("Do not use the", false)]
        half.hearing.failsAtStop = true
        await hold(half)
        XCTAssertEqual(notes(half), [])
        XCTAssertEqual(half.log.failures, [HouseNotes.Failure.brokeOff.rawValue])
        let whole = rig()
        whole.hearing.lines = [("Do not use the side gate.", true)]
        whole.hearing.failsAtStop = true
        await hold(whole)
        XCTAssertEqual(notes(whole), ["Do not use the side gate."])
    }

    func testAVisitThatEndedWhileThePressWaitedTakesNoNote() async {
        let rig = rig()
        rig.bridge.handleCapturePress("hold")
        rig.bridge.setActiveStop(id: "svc-2", label: "Next Home", staffId: "staff-1", customerId: "home-2")
        await settle(rig)
        XCTAssertEqual(rig.hearing.starts, 0)
        XCTAssertEqual(rig.log.failures, [HouseNotes.Failure.away.rawValue])
    }

    func testWithoutASignedInPersonNothingListens() async {
        let rig = rig()
        rig.bridge.setActiveStop(id: "svc-1", label: "Test Home", staffId: nil, customerId: "home-1")
        await hold(rig)
        XCTAssertEqual(notes(rig), [])
        XCTAssertEqual(rig.log.failures, [HouseNotes.Failure.notSignedIn.rawValue])
    }

    func testWithoutAVisitOrAwayFromItNothingListens() async {
        let none = rig(stop: nil)
        await hold(none)
        XCTAssertEqual(none.hearing.starts, 0)
        XCTAssertTrue(none.log.failures.last?.contains("No visit is started") == true)
        let signedOut = rig()
        signedOut.bridge.signOut()
        await hold(signedOut)
        XCTAssertEqual(signedOut.hearing.starts, 0)
        let driving = rig()
        driving.bridge.applySpeed(12)
        await hold(driving)
        XCTAssertEqual(driving.hearing.starts, 0)
    }

    func testNoCueMeansNoNote() async {
        let rig = rig()
        rig.bridge.glassesHaveSound = { false }
        rig.hearing.lines = [("Talking to the customer", true)]
        await hold(rig)
        XCTAssertEqual(notes(rig), [])
        XCTAssertEqual(rig.hearing.stops, 1, "The glasses stop listening.")
        XCTAssertEqual(rig.log.failures, [HouseNotes.Failure.noSound.rawValue])
    }

    func testSilenceAndDeafGlassesSaySo() async {
        let silent = rig()
        await hold(silent)
        XCTAssertEqual(silent.log.failures, [HouseNotes.Failure.nothingHeard.rawValue])
        let deaf = rig()
        deaf.hearing.fails = true
        await hold(deaf)
        XCTAssertEqual(deaf.log.failures, [HouseNotes.Failure.notListening.rawValue])
        deaf.bridge.houseNotes.microphone.status = { .denied }
        await hold(deaf)
        XCTAssertEqual(deaf.log.failures.last, HouseNotes.Failure.notAllowed.rawValue)
        XCTAssertEqual(deaf.bridge.statusPayload()["noteMicrophone"] as? String, "denied")
        for rig in [silent, deaf] { XCTAssertEqual(notes(rig), []) }
    }

    func testAHandOffInTheMiddleKeepsNothing() async {
        let rig = rig()
        rig.voice.onGoAhead = { rig.hearing.lines = [("Half a note", false)]; rig.hearing.talk(); rig.bridge.pauseForHandoff() }
        await hold(rig)
        XCTAssertEqual(notes(rig), [])
        XCTAssertEqual(rig.hearing.stops, 1)
        XCTAssertEqual(rig.voice.said, ["Go ahead."])
        XCTAssertEqual(rig.log.failures, [])
    }

    func testDrivingOffInTheMiddleKeepsNothingAndSaysSoOnTheScreen() async {
        let rig = rig()
        rig.voice.onGoAhead = { rig.hearing.lines = [("Half a note", false)]; rig.hearing.talk(); rig.bridge.applySpeed(12) }
        await hold(rig)
        XCTAssertEqual(notes(rig), [])
        XCTAssertEqual(rig.hearing.stops, 1)
        XCTAssertEqual(rig.voice.said, ["Go ahead."], "Nothing is said while he drives.")
        XCTAssertEqual(rig.log.failures, [HouseNotes.Failure.droveOff.rawValue])
    }

    func testAlertsAndPhotosWaitForTheNote() async {
        let rig = rig()
        rig.hearing.lines = [("Key is under the mat.", true)]
        var shotDuringNote: Bool?
        rig.bridge.capturePressPhoto = { _ in shotDuringNote = rig.hearing.isListening; return Data([0xFF, 0xD8]) }
        rig.bridge.handleCapturePress("hold")
        XCTAssertTrue(rig.bridge.isBusyForAlerts)
        rig.bridge.handleCapturePress("hold")
        rig.bridge.handleCapturePress("shortPress")
        await settle(rig)
        XCTAssertEqual(shotDuringNote, false)
        XCTAssertEqual(rig.hearing.starts, 1, "A second hold during a note is ignored.")
        XCTAssertEqual(rig.bridge.offlineQueue.list().map(\.kind), ["house_note", "service_photo"])
        XCTAssertFalse(rig.bridge.isBusyForAlerts)
    }

    func testItsOwnGoAheadIsCutOffOnlyRightAfterTheCue() {
        let cue = Date()
        var echo = NoteWords()
        echo.take("Go ahead. The gate sticks.", isFinal: true, now: cue.addingTimeInterval(0.4))
        XCTAssertEqual(echo.text(cueEndedAt: cue), "The gate sticks.")
        var his = NoteWords()
        his.take("Go ahead and use the side gate", isFinal: true, now: cue.addingTimeInterval(1.5))
        XCTAssertEqual(his.text(cueEndedAt: cue), "Go ahead and use the side gate")
        var long = NoteWords()
        long.take(String(repeating: "a", count: 1200), isFinal: true, now: cue)
        XCTAssertEqual(long.text(cueEndedAt: cue).count, HouseNotes.maxCharacters)
    }

    func testScratchThatThrowsTheLastNoteOfThisVisitAwayOnce() async {
        let rig = rig()
        rig.hearing.lines = [("The bathy dog.", true)]
        await hold(rig)
        let note = rig.bridge.offlineQueue.list()[0]
        rig.hearing.lines = [("Scratch that.", true)]
        await hold(rig)
        let scratch = rig.bridge.offlineQueue.list().last
        XCTAssertEqual(scratch?.kind, "house_note_scratch")
        XCTAssertEqual(scratch?.note, note.id)
        XCTAssertEqual(scratch?.stopId, "svc-1")
        XCTAssertEqual(scratch?.customerId, "home-1")
        XCTAssertEqual(notes(rig), ["The bathy dog.", "The bathy dog."], "The page takes both off the phone.")
        XCTAssertEqual(rig.voice.said.last, "Scratched.")
        await hold(rig)
        XCTAssertEqual(rig.bridge.offlineQueue.list().count, 2)
        XCTAssertEqual(rig.log.failures, [WavesLine.nothingToScratch])
    }

    func testScratchThatNeverReachesTheNoteOfAnotherVisit() async {
        let rig = rig()
        rig.hearing.lines = [("The bathy dog.", true)]
        await hold(rig)
        rig.bridge.setActiveStop(id: "svc-2", label: "Next Home", staffId: "staff-1", customerId: "home-2")
        rig.hearing.lines = [("Scratch that", true)]
        await hold(rig)
        XCTAssertEqual(rig.bridge.offlineQueue.list().map(\.kind), ["house_note"])
        for words in ["Scratch this stop", "Scratch that stop", "Undo the gate latch before you go in", "Delete"] { XCTAssertFalse(HouseNotes.throwsAway(words), words) }
        for words in ["Scratch that.", "Oh, scratch that", "delete my last note"] { XCTAssertTrue(HouseNotes.throwsAway(words), words) }
    }

    func testTheWordNoteIsLeftOut() async {
        for (said, kept) in [("Note, the dog is in the back yard.", "The dog is in the back yard."), ("house note: use the side gate", "Use the side gate"),
                             ("Home note the key is under the mat", "The key is under the mat"), ("Notes are in the shed", "Notes are in the shed"),
                             ("Leave a note on the door", "Leave a note on the door"),
                             ("No the dog is in the backyard", "The dog is in the backyard"), ("No, there is a wasp nest", "There is a wasp nest"),
                             ("No dogs in the yard", "No dogs in the yard"), ("No access on Mondays", "No access on Mondays")] {
            XCTAssertEqual(HouseNotes.noteText(said), kept)
        }
        let rig = rig()
        rig.hearing.lines = [("Note.", true)]
        await hold(rig)
        XCTAssertEqual(notes(rig), [])
        XCTAssertEqual(rig.log.failures, [HouseNotes.Failure.nothingHeard.rawValue])
        rig.hearing.lines = [("Note, the dog is out back.", true)]
        await hold(rig)
        XCTAssertEqual(notes(rig), ["The dog is out back."])
        XCTAssertEqual(rig.voice.said.suffix(2), ["Note kept.", "The dog is out back."])
    }

    func testTheMicrophoneAnswerSurvivesARestart() async {
        let name = "waves-notemic-\(UUID().uuidString)", store = UserDefaults(suiteName: name)!
        addTeardownBlock { store.removePersistentDomain(forName: name) }
        let microphone = NoteMicrophone(store: store)
        XCTAssertEqual(microphone.state, .unknown)
        microphone.status = { throw NSError(domain: "test", code: 1) }
        let answered = await microphone.check()
        XCTAssertFalse(answered)
        XCTAssertEqual(microphone.state, .unknown, "No answer is not a no.")
        microphone.status = { .granted }
        await microphone.check()
        XCTAssertEqual(NoteMicrophone(store: store).state, .granted)
    }
}
