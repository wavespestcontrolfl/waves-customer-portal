import AVFoundation
import FluidAudio
import XCTest
@testable import WavesPay

@MainActor
final class KokoroSpeakerTests: XCTestCase {
    private var home: URL!
    override func setUp() async throws {
        home = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    }
    override func tearDown() async throws { try? FileManager.default.removeItem(at: home) }

    // A crash in the model library closes the app that takes card payments, so it may happen once and not again.
    func testACrashWhileSpeakingTurnsTheVoiceOffUntilTheNextAppVersion() throws {
        XCTAssertNil(VoiceFuse(folder: home, build: "16").blownReason)
        try VoiceFuse(folder: home, build: "16").begin(.speaking)
        XCTAssertNotNil(VoiceFuse(folder: home, build: "16").blownReason)
        XCTAssertNotNil(VoiceFuse(folder: home, build: "16").blownReason, "Still off at the start after that.")
        XCTAssertNil(VoiceFuse(folder: home, build: "17").blownReason)
    }

    // The package logs words it cannot pronounce: a name or an address.
    func testThePackageLogsNothingItIsAskedToSay() {
        AppLogger.minimumLevel = .debug
        AppLogger.mirrorsToConsole = true
        _ = KokoroSpeaker(home: home)
        XCTAssertEqual(AppLogger.minimumLevel, .fault)
        XCTAssertFalse(AppLogger.mirrorsToConsole)
    }

    func testFinishedWorkLeavesNoMark() throws {
        let fuse = VoiceFuse(folder: home, build: "16")
        try fuse.begin(.loading); try fuse.begin(.speaking); fuse.end(.speaking); fuse.end(.loading)
        XCTAssertNil(VoiceFuse(folder: home, build: "16").blownReason)
    }

    func testWithoutASavedMarkNothingStarts() throws {
        let fuse = VoiceFuse(folder: home, build: "16")
        try FileManager.default.removeItem(at: home)
        XCTAssertThrowsError(try fuse.begin(.speaking))
    }

    func testOneCutOffLoadIsForgivenAndTwoInARowAreNot() throws {
        try VoiceFuse(folder: home, build: "16").begin(.loading)
        let second = VoiceFuse(folder: home, build: "16")
        XCTAssertNil(second.blownReason)
        try second.begin(.loading)
        XCTAssertNotNil(VoiceFuse(folder: home, build: "16").blownReason)
    }

    func testAnOffOrUnpreparedVoiceLetsAppleSayTheWholeMessage() async throws {
        let unprepared = KokoroSpeaker(home: home)
        let answer = await unprepared.prepare([WavesLine.noteKept, "The dog is in the back yard."], within: 2)
        XCTAssertFalse(answer, "One ready-made line is not enough: never two voices in one message.")
        try VoiceFuse(folder: home).begin(.speaking)
        let off = KokoroSpeaker(home: home)
        let loaded = await off.load(mayPrepare: true)
        XCTAssertFalse(loaded)
        XCTAssertTrue(off.label.hasPrefix("Apple"))
    }

    func testTheShortLinesAreReadyWithoutTheModel() async {
        let speaker = KokoroSpeaker(home: home)
        for line in KokoroSpeaker.fixedLines {
            let ready = await speaker.prepare([line], within: 2)
            XCTAssertTrue(ready, line)
        }
        speaker.stop()
    }

    func testASentenceItCannotMakeEndsTheMessageAndTheOneBeforeCountsAsSaid() async {
        let speaker = KokoroSpeaker(home: home)
        speaker.volume = 0
        let ready = await speaker.prepare([WavesLine.photoSaved, WavesLine.goAhead], within: 5)
        XCTAssertTrue(ready)
        speaker.clips[1] = Task { nil }
        var asked = 0
        let all = await speaker.play { asked += 1; return true }
        XCTAssertFalse(all)
        XCTAssertEqual(asked, 2, "WavesVoice counts one less than asked: the first sentence was said.")
    }

    // The real files in the app, no network: a missing or wrong file shows here and not on the phone.
    func testTheShippedModelMakesSound() async throws {
        guard #available(iOS 18, *) else { throw XCTSkip("needs iOS 18") }
        let speaker = KokoroSpeaker(home: home)
        let loaded = await speaker.load(mayPrepare: true)
        XCTAssertTrue(loaded)
        // It must not be put away between two sentences, however short the wait.
        speaker.keepFor = 0.05
        let ready = await speaker.prepare(["The dog is in the back yard.", "Please use the left side of the house."], within: 30)
        XCTAssertTrue(ready)
        speaker.volume = 0
        var asked = 0
        let all = await speaker.play { asked += 1; return true }
        XCTAssertTrue(all)
        XCTAssertEqual(asked, 2, "Asked once before each sentence: the receipts count on it.")
        await speaker.unloadNow()
        XCTAssertNil(VoiceFuse(folder: home).blownReason, "Good work leaves no mark.")
    }

    func testShortFormsBecomeWords() {
        for (text, words) in [
            ("Gate at 805 Oak St., unit #12.", "Gate at 805 Oak St., unit number 12."),
            ("You are at 1207 53rd Ave E, Bradenton.", "You are at 1207 53rd Ave East, Bradenton."),
            ("Blvd W and 9th St. N, then Palm Dr S.", "Boulevard West and 9th St. North, then Palm Dr South."),
            ("Turn on Shakedown St. The dog is loose.", "Turn on Shakedown Street. The dog is loose."),
            ("St. Pete is far.", "St. Pete is far."),
            ("Be there at 9:30 AM on Tue.", "Be there at 9:30 A M on Tuesday."),
            ("The HOA wants the PM visit.", "The HOA wants the PM visit."),
            ("r u here tmrw?", "are you here tomorrow?"),
            ("Gate code is 0412.", "Gate code is 0, 4, 1, 2."),
            ("Gate code is #0412.", "Gate code is pound, 0, 4, 1, 2."),
            ("The code to the lock box is: 5521# and ring twice.", "The code to the lock box is: 5, 5, 2, 1, pound and ring twice."),
            ("Garage PIN: #0412", "Garage PIN: pound, 0, 4, 1, 2"),
            ("Gate code:#0412", "Gate code: pound, 0, 4, 1, 2"),
            ("Lockbox combo 5521.", "Lockbox combo 5, 5, 2, 1."),
            ("Code *1234*", "Code star, 1, 2, 3, 4, star"),
        ] { XCTAssertEqual(SpokenText.words(text), words) }
    }

    // Long pieces come out garbled at the start on the newest chips, and digits take the longest to say.
    func testLongNumbersAreMadeInShortPieces() {
        let numbers = "Call " + Array(repeating: "9415550123", count: 10).joined(separator: " or ") + " today"
        let pieces = SpokenText.pieces(numbers)
        XCTAssertEqual(pieces.joined(separator: " "), numbers, "Nothing is lost.")
        for piece in pieces { XCTAssertLessThanOrEqual(piece.filter(\.isNumber).count, 10, piece) }
        let short = "The gate code is on the note and the dog is in the back yard."
        XCTAssertEqual(SpokenText.pieces(short), [short])
    }

    func testSilenceAndTheClickAfterTheWordsAreCut() {
        let rate = KokoroSpeaker.rate
        func tone(_ seconds: Double, _ level: Float) -> [Float] { (0..<Int(seconds * Double(rate))).map { level * sin(Float($0) * 0.2) } }
        func quiet(_ seconds: Double) -> [Float] { [Float](repeating: 0, count: Int(seconds * Double(rate))) }
        let out = KokoroSpeaker.trimmed(quiet(0.4) + tone(1, 0.5) + quiet(0.3) + tone(0.1, 0.05) + quiet(0.2))
        XCTAssertEqual(Double(out.count) / Double(rate), 1.3, accuracy: 0.05)
        // A quiet last word is no click.
        let word = KokoroSpeaker.trimmed(tone(1, 0.5) + quiet(0.3) + tone(0.4, 0.1))
        XCTAssertEqual(Double(word.count) / Double(rate), 1.9, accuracy: 0.05)
    }
}
