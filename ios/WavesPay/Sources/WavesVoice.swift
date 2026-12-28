import AVFoundation

// Everything Waves says goes through here: the glasses' short lines, a page's Read aloud, and the spoken alerts. A voice
// makes sound and nothing else. The rules (driving, hand-off, which output) and the sound session belong to GlassesBridge.

// One voice. `prepare` answers true when its first sentence can start now; the voice that does says the whole message.
@MainActor
protocol WavesSpeaker: AnyObject {
    // The name in the glasses panel.
    var label: String { get }
    func prepare(_ sentences: [String], within seconds: TimeInterval) async -> Bool
    // Asks `mayContinue` once, right before each sentence. False, or stop(), ends the message there: the rest is not said.
    // The answer is true when every sentence was said in full.
    func play(mayContinue: @escaping @MainActor () -> Bool) async -> Bool
    func stop()
}

// The short lines Waves says by itself. A voice may keep them ready made, so their words live here only.
enum WavesLine {
    static let photoSaved = "Photo saved."
    static let goAhead = "Go ahead."
    static let noteKept = "Note kept."
    static let noteScratched = "Scratched."
    static let nothingToScratch = "There is no note to scratch."
    static let nothingToRead = "Nothing to read out."
    static let oneMoment = "One moment."
    static let noSignal = "No signal. That was not sent."
    static let keptNoSignal = "No signal. I kept it and will send it later."
    static let keptNoAnswer = "I got no answer. I kept it and will try again."
    static let noAnswer = "I got no answer. Look at your phone."
    static let notChecked = "I could not check that. Look at your phone."
    // After a call for help. Never that it was kept: nobody comes because of a kept one.
    static let sosNoSignal = "No signal. The office was not alerted. If this is an emergency, call 911 yourself now."
    static let sosNotSent = "The office was not alerted. If this is an emergency, call 911 yourself now."
    static let sosNotSure = "I cannot tell if the office was alerted. If this is an emergency, call 911 yourself now."
    static let commandsOff = "Commands are switched off."
}

@MainActor
final class WavesVoice {
    // In order: the first one that is ready speaks.
    var speakers: [any WavesSpeaker] = [KokoroSpeaker.shared, AppleSpeaker()]
    static let prepareSeconds: TimeInterval = 2

    private final class Message {
        var speaker: (any WavesSpeaker)?
        var asked = 0
        let onEnd: (Int) -> Void
        init(onEnd: @escaping (Int) -> Void) { self.onEnd = onEnd }
        // The sentence it was asked for last may have been cut.
        var said: Int { max(0, asked - 1) }
    }
    private var current: Message?
    private var lastLabel: String?

    var isSpeaking: Bool { current != nil }
    // The voice that spoke last, else the one that is first in line.
    var label: String { lastLabel ?? speakers.first?.label ?? "" }

    // Ends what is being said and says this. `onEnd` runs once, with the number of sentences said in full.
    func say(_ sentences: [String], mayContinue: @escaping @MainActor () -> Bool = { true }, onEnd: @escaping (Int) -> Void) {
        let message = Message(onEnd: onEnd)
        let old = current
        current = message
        old?.speaker?.stop()
        old.map { $0.onEnd($0.said) }
        Task {
            for speaker in speakers {
                guard current === message else { return }
                message.speaker = speaker
                guard await speaker.prepare(sentences, within: Self.prepareSeconds) else { continue }
                guard current === message else { return }
                lastLabel = speaker.label
                let all = await speaker.play { [weak self] in
                    guard self?.current === message else { return false }
                    message.asked += 1
                    return mayContinue()
                }
                return end(message, said: all ? sentences.count : message.said)
            }
            end(message, said: 0)
        }
    }

    // Ends the words here and now: iOS can report the stop seconds later.
    func stop() {
        guard let message = current else { return }
        message.speaker?.stop()
        end(message, said: message.said)
    }

    private func end(_ message: Message, said: Int) {
        guard current === message else { return }
        current = nil
        message.onEnd(said)
    }

    static func sentences(_ text: String) -> [String] {
        var out: [String] = []
        text.enumerateSubstrings(in: text.startIndex..., options: [.bySentences, .localized]) { part, _, _, _ in
            if let part = part?.trimmingCharacters(in: .whitespacesAndNewlines), !part.isEmpty { out.append(part) }
        }
        return out
    }
}

// Apple's voice: the best English one on this iPhone, else the one iOS uses for English. Never just any voice of the list.
@MainActor
final class AppleSpeaker: NSObject, WavesSpeaker, AVSpeechSynthesizerDelegate {
    private let synthesizer = AVSpeechSynthesizer()
    private var sentences: [String] = []
    private var voice: AVSpeechSynthesisVoice?
    private var current: (utterance: AVSpeechUtterance, done: CheckedContinuation<Bool, Never>)?

    override init() {
        super.init()
        synthesizer.delegate = self
    }

    var label: String {
        if voice == nil { voice = Self.bestVoice() }
        return voice.map { "Apple \($0.name)" } ?? "Apple"
    }

    static func bestVoice(from voices: [AVSpeechSynthesisVoice] = AVSpeechSynthesisVoice.speechVoices()) -> AVSpeechSynthesisVoice? {
        let english = voices.filter { $0.language.lowercased() == "en-us" }
        return english.first { $0.quality == .premium } ?? english.first { $0.quality == .enhanced } ?? AVSpeechSynthesisVoice(language: "en-US")
    }

    func prepare(_ sentences: [String], within seconds: TimeInterval) async -> Bool {
        stop()
        self.sentences = sentences
        voice = Self.bestVoice()
        return !sentences.isEmpty
    }

    func play(mayContinue: @escaping @MainActor () -> Bool) async -> Bool {
        let queue = sentences
        for sentence in queue {
            guard mayContinue(), await say(sentence) else { return false }
        }
        return true
    }

    private func say(_ sentence: String) async -> Bool {
        let utterance = AVSpeechUtterance(string: sentence)
        utterance.voice = voice
        utterance.rate = 0.50
        return await withCheckedContinuation { done in
            current = (utterance, done)
            synthesizer.speak(utterance)
        }
    }

    func stop() {
        synthesizer.stopSpeaking(at: .immediate)
        finish(said: false, utterance: nil)
    }

    // A late report about an older sentence ends nothing.
    private func finish(said: Bool, utterance: ObjectIdentifier?) {
        guard let now = current, utterance == nil || utterance == ObjectIdentifier(now.utterance) else { return }
        current = nil
        now.done.resume(returning: said)
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        let ended = ObjectIdentifier(utterance)
        Task { @MainActor [weak self] in self?.finish(said: true, utterance: ended) }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        let ended = ObjectIdentifier(utterance)
        Task { @MainActor [weak self] in self?.finish(said: false, utterance: ended) }
    }
}
