import Foundation
import MWDATCore
import MWDATSpeech

// A note about a home by voice: hold the button on the glasses, let go, talk. The glasses themselves turn the words into
// text: no sound is recorded, and the iPhone's microphone and the camera's sound track are not used. Waves says the words
// back. The note waits on this iPhone with the visit's id until the Waves Admin page is open and puts it in that home's
// note (client glasses-house-notes.js): with the phone locked the app has no sign-in to save it with.

@MainActor
protocol GlassesHearing: AnyObject {
    var isListening: Bool { get }
    // The glasses reported an error, so words can be missing.
    var failed: Bool { get }
    // Returns when the glasses listen, or throws. `onWords` gets the sentence so far, and whether it is complete.
    func start(onWords: @escaping @MainActor (String, Bool) -> Void) async throws
    func stop() async
}

@MainActor
final class MetaHearing: GlassesHearing {
    private let session: () async throws -> DeviceSession
    private var open: (session: DeviceSession, speech: Speech, tokens: [any AnyListenerToken])?
    private var state: SpeechState?
    private(set) var failed = false

    init(session: @escaping () async throws -> DeviceSession) { self.session = session }

    var isListening: Bool { state == .started && !failed }

    func start(onWords: @escaping @MainActor (String, Bool) -> Void) async throws {
        let session = try await session()
        guard let speech = try session.addSpeech() else { throw SpeechError.unavailable }
        let tokens: [any AnyListenerToken] = [
            speech.statePublisher.listen { [weak self] state in Task { @MainActor in self?.state = state } },
            speech.errorPublisher.listen { [weak self] _ in Task { @MainActor in self?.failed = true } },
            speech.transcriptionPublisher.listen { result in Task { @MainActor in onWords(result.text, result.isFinal) } },
        ]
        open = (session, speech, tokens)
        speech.start()
        for _ in 0..<50 where state != .started && !failed { try? await Task.sleep(nanoseconds: 100_000_000) }
        guard isListening else {
            await stop()
            throw SpeechError.startFailed
        }
    }

    func stop() async {
        guard let (session, speech, tokens) = open else { return }
        open = nil
        speech.stop()
        // The last sentence can still be on its way.
        try? await Task.sleep(nanoseconds: 700_000_000)
        for token in tokens { await token.cancel() }
        try? session.removeSpeech()
    }
}

// The words of one note. The glasses send a sentence again and again while it grows, then once more when it is complete.
struct NoteWords {
    private var complete: [String] = []
    private(set) var growing = ""
    private var startedAt: Date?
    private(set) var changedAt: Date?

    mutating func take(_ text: String, isFinal: Bool, now: Date = Date()) {
        let text = text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        guard !text.isEmpty else { return }
        if startedAt == nil { startedAt = now }
        if text != growing { changedAt = now }
        if isFinal { complete.append(text) }
        growing = isFinal ? "" : text
    }

    // The glasses can hear Waves' own "Go ahead." as the first words.
    func text(cueEndedAt: Date) -> String {
        let all = (complete + [growing]).filter { !$0.isEmpty }.joined(separator: " ")
        let isCue = startedAt.map { $0.timeIntervalSince(cueEndedAt) < 1 } ?? false
        let words = isCue ? all.replacingOccurrences(of: #"^go ahead\b[.,!]?\s*"#, with: "", options: [.regularExpression, .caseInsensitive]) : all
        return String(words.prefix(HouseNotes.maxCharacters))
    }
}

@MainActor
final class HouseNotes {
    // "Note, the dog is in the back yard": the first word only says that it is a note.
    private static let noteWord = #"^((house|home) )?note\b[\s,.:;-]*"#
    // The glasses can hear "Note" as "No". Before one of these words it says nothing, so it goes: "No the dog is in the back
    // yard". "No dogs in the yard" stays as it is.
    private static let noForNote = #"^no\b[\s,.:;-]*(?=(the|there|they|he|she|it|his|her|their|a|an)\b)"#
    static func startsLikeANote(_ words: String) -> Bool { words.range(of: noForNote, options: [.regularExpression, .caseInsensitive]) != nil }
    // Said alone, right after a note: the last note is thrown away. "Scratch this stop" is a command.
    static func throwsAway(_ words: String) -> Bool {
        words.range(of: #"^(no|oh|oops|wait|um|uh)?[\s,.]*(scratch|delete|erase|undo) (that|it|that note|the (last )?note|my last note)[\s.!]*$"#, options: [.regularExpression, .caseInsensitive]) != nil
    }
    // With commands on, only a plain "Note, ..." is for the open visit. "House note for Jane Doe" and "note for Jane Doe"
    // can be another home: Waves finds it and asks him.
    static func isForTheOpenVisit(_ words: String) -> Bool {
        words.range(of: #"^note\b(?! (?:for|on|about)\b)"#, options: [.regularExpression, .caseInsensitive]) != nil
    }
    static func noteText(_ words: String) -> String {
        let text = [noteWord, noForNote].reduce(words) { $0.replacingOccurrences(of: $1, with: "", options: [.regularExpression, .caseInsensitive]) }
        return text.prefix(1).uppercased() + text.dropFirst()
    }

    static let kind = "house_note"
    // Takes a note out again: its words, and in `note` the id it had in the queue. The page does it, because the page may have
    // saved the note already (glasses-house-notes.js).
    static let scratchKind = "house_note_scratch"
    static let maxCharacters = 1000 // The server's limit (home-note.js).
    var firstWordWithin: TimeInterval = 6
    var silenceEnds: TimeInterval = 2.5
    var longest: TimeInterval = 45

    enum Failure: String, Error {
        case notAllowed = "Allow the microphone first. Open Waves Admin, tap the glasses, then Allow notes by voice."
        case away = "You are away from the open visit. Start this visit, then hold the button again."
        case notSignedIn = "Open Waves Admin on your phone, then hold the button again."
        case notListening = "The glasses are not listening. Hold the button and try again."
        case brokeOff = "The glasses stopped listening, so the note was not kept. Hold the button and say it again."
        case noSound = "The glasses had no sound, so no note was taken."
        case droveOff = "You drove off, so the note was not kept. Hold the button again at the visit."
        case nothingHeard = "I heard nothing. Hold the button and try again."
        case notSaved = "The note could not be saved on the phone. Open Waves Admin with a signal."
    }

    // The same failures when he may have said a command (GlassesCommands): there was no note yet.
    static func nothingRan(_ failure: Failure) -> String {
        switch failure {
        case .noSound: return "The glasses had no sound, so nothing was heard."
        case .brokeOff: return "The glasses stopped listening, so nothing was done. Hold the button and say it again."
        default: return failure.rawValue
        }
    }

    var makeHearing: () -> any GlassesHearing
    let microphone: NoteMicrophone

    init(microphone: NoteMicrophone? = nil, makeHearing: @escaping () -> any GlassesHearing) {
        self.microphone = microphone ?? NoteMicrophone()
        self.makeHearing = makeHearing
    }

    // The words as he said them, or why there are none. nil = it no longer counts (hand-off, sign-out). `say` answers whether the
    // words were said to the end.
    func listen(say: (String) async -> Bool, stillCounts: @escaping @MainActor () -> Bool) async -> Result<String, Failure>? {
        if microphone.state == .denied { await microphone.check() }
        guard microphone.state != .denied else { return .failure(.notAllowed) }
        var words = NoteWords()
        var cueEndedAt: Date?
        let hearing = makeHearing()
        do {
            try await hearing.start { text, isFinal in
                if cueEndedAt != nil { words.take(text, isFinal: isFinal) }
            }
        } catch {
            await microphone.check()
            return .failure(microphone.state == .denied ? .notAllowed : .notListening)
        }
        guard stillCounts(), await say(WavesLine.goAhead) else {
            await hearing.stop()
            return stillCounts() ? .failure(.noSound) : nil
        }
        let start = Date()
        cueEndedAt = start
        while stillCounts(), hearing.isListening, Date().timeIntervalSince(start) < longest {
            let quiet = Date().timeIntervalSince(words.changedAt ?? start)
            if quiet >= (words.changedAt == nil ? firstWordWithin : silenceEnds) { break }
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
        let brokeOff = hearing.failed
        await hearing.stop()
        guard stillCounts() else { return nil }
        // Half a sentence can say the opposite of the whole one.
        // While the glasses stop, an error only counts when the last sentence never came to its end.
        guard !brokeOff, !(hearing.failed && !words.growing.isEmpty) else { return .failure(.brokeOff) }
        let text = words.text(cueEndedAt: start)
        return text.isEmpty ? .failure(.nothingHeard) : .success(text)
    }
}

// Meta's own permission for the glasses' microphone. The question opens the Meta AI app, and iOS can close this app
// meanwhile, so the answer is read again after every connect and never waited for.
@MainActor
final class NoteMicrophone {
    enum State: String { case unknown, granted, denied }

    private let store: UserDefaults
    private static let key = "waves.glasses.noteMicrophone"
    var status: () async throws -> PermissionStatus = { try await Wearables.shared.checkPermissionStatus(.microphone) }
    var request: () async throws -> Void = { _ = try await Wearables.shared.requestPermission(.microphone) }
    var onChange: (() -> Void)?
    private var checking: Task<Void, Never>?

    init(store: UserDefaults = .standard) { self.store = store }

    private(set) var state: State {
        get { store.string(forKey: Self.key).flatMap(State.init) ?? .unknown }
        set {
            guard newValue != state else { return }
            store.set(newValue.rawValue, forKey: Self.key)
            onChange?()
        }
    }

    // Right after a connect the glasses can take a few seconds to answer.
    func checkAfterConnect() {
        guard checking == nil else { return }
        checking = Task {
            for attempt in 1...6 {
                if await check() || Task.isCancelled { break }
                if attempt < 6 { try? await Task.sleep(nanoseconds: 2_000_000_000) }
            }
            checking = nil
        }
    }

    // True when the glasses answered.
    @discardableResult
    func check() async -> Bool {
        guard let answer = try? await status() else { return false }
        state = answer == .granted ? .granted : .denied
        return true
    }

    func ask() {
        checking?.cancel()
        checking = Task {
            Task { try? await request() }
            for _ in 0..<60 where state != .granted && !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 2_000_000_000)
                await check()
            }
            checking = nil
        }
    }
}
