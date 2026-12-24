import AVFoundation
import XCTest
@testable import WavesPay

@MainActor
final class FakeSpeaker: WavesSpeaker {
    let label: String
    var ready = true
    var sentenceSeconds = 0.01
    var said: [String] = []
    var duringSentence: ((Int) -> Void)?, whilePreparing: (() -> Void)?
    private var queue: [String] = [], run = 0
    init(_ label: String = "Test voice") { self.label = label }
    func prepare(_ sentences: [String], within seconds: TimeInterval) async -> Bool { run += 1; queue = sentences; whilePreparing?(); return ready }
    func play(mayContinue: @escaping @MainActor () -> Bool) async -> Bool {
        let mine = run
        for (i, sentence) in queue.enumerated() {
            guard mine == run, mayContinue() else { return false }
            duringSentence?(i)
            try? await Task.sleep(nanoseconds: UInt64(sentenceSeconds * 1_000_000_000))
            guard mine == run else { return false }
            said.append(sentence)
        }
        return true
    }
    func stop() { run += 1 }
}

@MainActor
final class WavesVoiceTests: XCTestCase {
    func testOnlyTheSavedGlassesOutputCounts() {
        let saved = GlassesAudioRouteGuard.outputAddress("aa:bb:cc:00:11:22-tacl")
        func check(_ outputs: [(port: AVAudioSession.Port, uid: String)], _ saved: String?) -> Bool { GlassesAudioRouteGuard.isGlassesOutput(outputs, saved: saved) }
        XCTAssertTrue(check([(.bluetoothA2DP, "AA:BB:CC:00:11:22-tacl")], saved))
        XCTAssertTrue(check([(.bluetoothHFP, "AA:BB:CC:00:11:22-tsco")], saved), "The ending is only the mode.")
        XCTAssertFalse(check([(.bluetoothA2DP, "AA:BB:CC:00:11:33-tacl")], saved), "The truck.")
        XCTAssertFalse(check([(.bluetoothA2DP, "AA:BB:CC:00:11:22-tacl"), (.builtInSpeaker, "Speaker")], saved))
        XCTAssertFalse(check([(.builtInSpeaker, "Speaker")], saved), "Never the phone's own speaker.")
        XCTAssertFalse(check([(.bluetoothA2DP, "AA:BB:CC:00:11:22-tacl")], nil))
        XCTAssertFalse(check([], saved))
    }

    func testTheFirstVoiceThatIsReadySaysTheWholeMessage() async {
        let voice = WavesVoice(), own = FakeSpeaker("Waves voice"), apple = FakeSpeaker("Apple")
        voice.speakers = [own, apple]
        own.ready = false
        XCTAssertEqual(voice.label, "Waves voice")
        let said = await withCheckedContinuation { done in voice.say(["One.", "Two."]) { done.resume(returning: $0) } }
        XCTAssertEqual(said, 2)
        XCTAssertEqual(own.said, [])
        XCTAssertEqual(apple.said, ["One.", "Two."])
        XCTAssertEqual(voice.label, "Apple", "The panel names the voice that spoke.")
    }

    func testNewWordsReplaceOldOnesAndEachEndIsToldOnce() async {
        let voice = WavesVoice(), speaker = FakeSpeaker()
        voice.speakers = [speaker]
        speaker.sentenceSeconds = 0.2
        var ends: [Int] = []
        voice.say(["One.", "Two."]) { ends.append($0) }
        try? await Task.sleep(nanoseconds: 300_000_000)
        voice.say(["Three."]) { ends.append($0 + 10) }
        XCTAssertEqual(ends, [1], "One was said, Two was cut.")
        XCTAssertTrue(voice.isSpeaking)
        try? await Task.sleep(nanoseconds: 500_000_000)
        XCTAssertEqual(ends, [1, 11])
        XCTAssertFalse(voice.isSpeaking)
        voice.stop()
        XCTAssertEqual(ends, [1, 11])
    }

    func testApplesVoiceIsNeverJustAnyOneOfTheList() {
        XCTAssertEqual(AppleSpeaker.bestVoice(from: [])?.language, "en-US")
        XCTAssertEqual(AppleSpeaker.bestVoice(from: [])?.identifier, AVSpeechSynthesisVoice(language: "en-US")?.identifier)
        XCTAssertEqual(WavesVoice.sentences(" Dana P. texted.  Press twice to hear it. "), ["Dana P. texted.", "Press twice to hear it."])
    }
}
