import AVFoundation
import FluidAudio
import Foundation

/// Voice A: Kokoro-82M, voice `af_heart` (Apache-2.0), made on this iPhone by FluidAudio (Apache-2.0).
/// Nothing leaves the phone and nothing is downloaded: the files come with the app (VoiceKit/fetch-voice.sh).
/// The caller owns the rules, the audio session and the output check. This class only makes and plays sound.
@MainActor
final class KokoroSpeaker: WavesSpeaker {
    static let shared = KokoroSpeaker()

    enum State: Equatable { case off(String), notReady, loading, ready }
    private(set) var state: State = .notReady
    /// Shown in the glasses panel. Naming the makers here is also the license note.
    var label: String {
        if case .off(let why) = state { return "Apple’s voice (Waves voice is \(why))" }
        return "Waves voice (Kokoro-82M and FluidAudio, Apache 2.0)"
    }

    /// Our fixed lines, made ahead: they start at once, also before the model is ready. File name = `fileName(for:)`.
    static let fixedLines = [WavesLine.photoSaved, WavesLine.goAhead, WavesLine.noteKept, WavesLine.nothingToRead]

    private var maker: KokoroAneManager?
    private var loading: Task<Bool, Never>?
    private var unload: Task<Void, Never>?
    var clips: [Task<AVAudioPCMBuffer?, Never>] = []
    private var fixed: [String: AVAudioPCMBuffer] = [:]
    private var run = 0
    private let engine = AVAudioEngine()
    private let node = AVAudioPlayerNode()
    private var attached = false
    private let fuse: VoiceFuse
    private let home: URL
    /// The model stays in memory this long after the last word.
    var keepFor: TimeInterval = 600
    /// 0 = silent, for tests on a computer.
    var volume: Float = 1

    init(home: URL = URL.applicationSupportDirectory.appendingPathComponent("WavesVoice", isDirectory: true)) {
        self.home = home
        // The package logs a word it cannot pronounce. What Waves says never goes into a log.
        AppLogger.minimumLevel = .fault
        AppLogger.mirrorsToConsole = false
        fuse = VoiceFuse(folder: home)
        if let reason = fuse.blownReason { state = .off(reason) }
        for line in Self.fixedLines {
            if let url = Bundle.main.url(forResource: Self.fileName(for: line), withExtension: "caf"),
                let file = try? AVAudioFile(forReading: url),
                let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)),
                (try? file.read(into: buffer)) != nil
            { fixed[line] = buffer }
        }
        // iOS stopped the engine for another output: end the message, or play() would wait forever. A change while the sound
        // goes on is the caller's to judge (it checks the output before every sentence).
        NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { if let self, self.attached, !self.engine.isRunning { self.stop() } }
        }
    }

    nonisolated static func fileName(for line: String) -> String {
        "voice-" + line.lowercased().split(whereSeparator: { !$0.isLetter }).joined(separator: "-")
    }

    // MARK: - Loading

    /// Call when the app comes to the front. The first time after an install or an iOS update the phone prepares the
    /// model, which takes many seconds; that never happens inside an alert's wake.
    func warmUpInForeground() { Task { await load(mayPrepare: true) } }

    @discardableResult
    func load(mayPrepare: Bool) async -> Bool {
        if maker != nil { return true }
        if case .off = state { return false }
        if let loading { return await loading.value }
        guard #available(iOS 18, macOS 15, *) else { state = .off("off before iOS 18"); return false }
        guard mayPrepare || fuse.isPrepared else { return false }
        state = .loading
        let task = Task { () -> Bool in
            do {
                try Self.copyFiles(to: home)
                fuse.begin(.loading)
                defer { fuse.end(.loading) }
                ModelHub.offlineMode = true
                let made = KokoroAneManager(
                    defaultVoice: "af_heart", directory: home.appendingPathComponent("files"), computeUnits: .aneTailCpu,
                    version: .v3, vocoderPrecision: .float16, foldedGenerator: false)
                await made.setEnglishCustomLexicon(SpokenText.sayAs)
                // The warm-up pass is what makes iOS prepare every part; later loads skip it to be quick.
                try await made.initialize(prewarm: fuse.isPrepared ? [] : .stages)
                fuse.markPrepared()
                maker = made
                state = .ready
                scheduleUnload()
                return true
            } catch {
                state = .notReady
                return false
            }
        }
        loading = task
        let ok = await task.value
        loading = nil
        return ok
    }

    /// The package writes small files beside the models, so they need a folder it may write in. A copy on the same
    /// disk takes no extra room on iOS.
    private static func copyFiles(to home: URL) throws {
        let fm = FileManager.default
        guard let shipped = Bundle.main.url(forResource: "WavesVoice", withExtension: nil) else { return }
        let stamp = (try? String(contentsOf: shipped.appendingPathComponent("version.txt"), encoding: .utf8)) ?? ""
        let mark = home.appendingPathComponent("version.txt")
        if !stamp.isEmpty, (try? String(contentsOf: mark, encoding: .utf8)) == stamp { return }
        let files = home.appendingPathComponent("files", isDirectory: true)
        try? fm.removeItem(at: mark)
        try? fm.removeItem(at: files)
        try fm.createDirectory(at: home, withIntermediateDirectories: true)
        try fm.copyItem(at: shipped, to: files)
        var folder = home
        var values = URLResourceValues(); values.isExcludedFromBackup = true
        try? folder.setResourceValues(values)
        try stamp.write(to: mark, atomically: true, encoding: .utf8)
    }

    private func scheduleUnload() {
        unload?.cancel()
        unload = Task { [weak self] in
            guard let wait = self?.keepFor, (try? await Task.sleep(for: .seconds(wait))) != nil, !Task.isCancelled else { return }
            await self?.unloadNow()
        }
    }

    func unloadNow() async {
        let old = maker
        maker = nil
        if state == .ready { state = .notReady }
        await old?.cleanup()
    }

    // MARK: - WavesSpeaker

    func prepare(_ sentences: [String], within seconds: TimeInterval) async -> Bool {
        stop()
        let parts = sentences.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        guard !parts.isEmpty else { return false }
        let mine = run
        let deadline = ContinuousClock.now + .seconds(seconds)
        let needsMaker = parts.contains { fixed[$0] == nil }
        // One voice for the whole message: with even one sentence we cannot make, Apple says all of it.
        let ready = Task { () -> Bool in
            if needsMaker { guard await load(mayPrepare: false) else { return false } }
            guard mine == run else { return false }
            var before: Task<AVAudioPCMBuffer?, Never>?
            clips = parts.map { part in
                let previous = before
                let clip = Task { () -> AVAudioPCMBuffer? in
                    if let buffer = fixed[part] { return buffer }
                    if let previous { guard await previous.value != nil else { return nil } }
                    guard !Task.isCancelled else { return nil }
                    return await make(part)
                }
                before = clip
                return clip
            }
            // Without a running engine there is no sound: Apple says it.
            guard let first = await clips[0].value, mine == run else { return false }
            return start(first.format)
        }
        let ok = await Self.first(of: ready, before: deadline)
        guard ok, mine == run else { if mine == run { stop() }; return false }
        return true
    }

    /// The value of `task`, or false when the time is up. The task itself goes on.
    private static func first(of task: Task<Bool, Never>, before deadline: ContinuousClock.Instant) async -> Bool {
        await withCheckedContinuation { done in
            var open = true
            func finish(_ value: Bool) { if open { open = false; done.resume(returning: value) } }
            let timer = Task { @MainActor in try? await Task.sleep(until: deadline, clock: .continuous); finish(false) }
            Task { @MainActor in let value = await task.value; timer.cancel(); finish(value) }
        }
    }

    func play(mayContinue: @escaping @MainActor () -> Bool) async -> Bool {
        let queue = clips, mine = run
        guard !queue.isEmpty else { return false }
        for clip in queue {
            // Ask even when this sentence could not be made: the count of what was said goes by the asking.
            let buffer = await clip.value
            guard mine == run, mayContinue(), let buffer, start(buffer.format) else {
                if mine == run { stop() }
                return false
            }
            await withCheckedContinuation { done in
                node.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { _ in done.resume() }
                node.play()
            }
            guard mine == run else { return false }
        }
        stop()
        return true
    }

    func stop() {
        run += 1
        clips.forEach { $0.cancel() }
        clips = []
        if attached { node.stop(); engine.stop() }
    }

    private func start(_ format: AVAudioFormat) -> Bool {
        if !attached {
            engine.attach(node)
            engine.connect(node, to: engine.mainMixerNode, format: format)
            attached = true
        }
        engine.mainMixerNode.outputVolume = volume
        if engine.isRunning { return true }
        engine.prepare()
        return (try? engine.start()) != nil
    }

    // MARK: - Making sound

    private func make(_ sentence: String) async -> AVAudioPCMBuffer? {
        // Not while it is working: the wait starts again after the last sentence.
        unload?.cancel()
        defer { scheduleUnload() }
        guard let maker, let samples = await Self.samples(SpokenText.words(sentence), maker: maker, fuse: fuse) else { return nil }
        return Self.buffer(samples)
    }

    nonisolated static func samples(_ words: String, maker: KokoroAneManager, fuse: VoiceFuse?) async -> [Float]? {
        fuse?.begin(.speaking)
        defer { fuse?.end(.speaking) }
        var all: [Float] = []
        for piece in SpokenText.pieces(words) {
            // From 640 frames (16 s) in one go, the small model garbles the first second on the newest chips. `pieces` stays
            // well under that.
            guard let made = try? await maker.synthesizeDetailed(text: piece), made.samples.allSatisfy(\.isFinite),
                made.acousticFrames < KokoroAneVocoderPrecision.float32Frames
            else { return nil }
            // No sound for some words: better no sentence than one with a hole in it.
            let part = trimmed(made.samples)
            guard !part.isEmpty else { return nil }
            all += part
        }
        return all.isEmpty ? nil : all
    }

    nonisolated static let rate = 24_000

    /// Cuts the silence around the words and a click the model sometimes adds after them, then leaves a short pause.
    nonisolated static func trimmed(_ s: [Float]) -> [Float] {
        let step = rate / 100  // 10 ms
        let peaks = stride(from: 0, to: s.count, by: step).map { i in s[i..<min(i + step, s.count)].reduce(Float(0)) { max($0, abs($1)) } }
        guard let top = peaks.max(), top > 0.01, let first = peaks.firstIndex(where: { $0 > top * 0.02 }) else { return [] }
        var last = peaks.lastIndex(where: { $0 > top * 0.02 })!
        // A click: at most 0.2 s, under a third as loud as the words, after at least 0.2 s of silence.
        if let quiet = peaks[first...last].lastIndex(where: { $0 <= top * 0.02 }) {
            var from = quiet
            while from > first, peaks[from - 1] <= top * 0.02 { from -= 1 }
            if last - quiet <= 20, quiet - from >= 19, peaks[quiet...last].max()! < top / 3 { last = max(first, from - 1) }
        }
        let a = max(0, (first - 3) * step), b = min(s.count, (last + 6) * step)
        var out = Array(s[a..<b])
        let fade = min(step, out.count / 2)
        for i in 0..<fade { out[i] *= Float(i) / Float(fade); out[out.count - 1 - i] *= Float(i) / Float(fade) }
        return out + [Float](repeating: 0, count: rate / 5)
    }

    nonisolated static func buffer(_ samples: [Float]) -> AVAudioPCMBuffer? {
        guard let format = AVAudioFormat(standardFormatWithSampleRate: Double(rate), channels: 1),
            let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count))
        else { return nil }
        buffer.frameLength = buffer.frameCapacity
        samples.withUnsafeBufferPointer { buffer.floatChannelData![0].update(from: $0.baseAddress!, count: $0.count) }
        return buffer
    }
}

/// A crash inside Apple's model library cannot be caught, and this app takes card payments. So a mark goes on disk before
/// each use and comes off after it. A mark that is still there at the next start switches voice A off until the next
/// app version; Apple's voice speaks. Loading may be cut short by a swipe, so it gets two chances.
final class VoiceFuse: @unchecked Sendable {
    enum Step: String { case loading, speaking }
    private let folder: URL
    private let build: String
    private let lock = NSLock()
    private var depth = 0
    let blownReason: String?

    init(folder: URL, build: String = VoiceFuse.currentBuild) {
        self.folder = folder
        self.build = build
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        func read(_ name: String) -> String? { try? String(contentsOf: folder.appendingPathComponent(name), encoding: .utf8) }
        func write(_ name: String, _ text: String) { try? text.write(to: folder.appendingPathComponent(name), atomically: true, encoding: .utf8) }
        var strikes = 0
        if let old = read("strikes.txt")?.split(separator: "|"), old.count == 2, old[0] == build { strikes = Int(old[1]) ?? 0 }
        if let left = read("busy.txt")?.split(separator: "|"), left.count == 2, left[0] == build {
            strikes += left[1] == Step.speaking.rawValue ? 2 : 1
            write("strikes.txt", "\(build)|\(strikes)")
        }
        try? FileManager.default.removeItem(at: folder.appendingPathComponent("busy.txt"))
        blownReason = strikes >= 2 ? "off after a crash" : nil
    }

    static var currentBuild: String {
        let app = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "0"
        return app + "/" + ProcessInfo.processInfo.operatingSystemVersionString
    }

    func begin(_ step: Step) {
        lock.lock(); defer { lock.unlock() }
        depth += 1
        try? "\(build)|\(step.rawValue)".write(to: folder.appendingPathComponent("busy.txt"), atomically: true, encoding: .utf8)
    }

    func end(_ step: Step) {
        lock.lock(); defer { lock.unlock() }
        depth -= 1
        if depth <= 0 { depth = 0; try? FileManager.default.removeItem(at: folder.appendingPathComponent("busy.txt")) }
    }

    /// iOS prepares the model once for each app build and iOS version.
    var isPrepared: Bool { (try? String(contentsOf: folder.appendingPathComponent("prepared.txt"), encoding: .utf8)) == build }
    /// A load that worked also forgives an earlier one that was cut short.
    func markPrepared() {
        try? FileManager.default.removeItem(at: folder.appendingPathComponent("strikes.txt"))
        try? build.write(to: folder.appendingPathComponent("prepared.txt"), atomically: true, encoding: .utf8)
    }
}

/// Short forms the voice reads wrong, written out as words. Numbers, prices, times and dates the package does itself.
enum SpokenText {
    /// Names it gets wrong, in the voice's own sound signs.
    static let sayAs = ["Nguyen": "wˈɪn", "nguyen": "wˈɪn", "Thibodeaux": "tˈɪbədˌO", "thibodeaux": "tˈɪbədˌO"]

    private static let rules: [(NSRegularExpression, String)] = [
        (#"#\s*(?=\d)"#, "number "),
        // "Shakedown St." before a new sentence or at the end; "St. Pete" stays a saint.
        (#"(\b[A-Z][a-z]{2,}) St\.(?=$| (?:The|A|An|It|She|He|They|You|Your|Her|His|Their|I|We|Please|Two|One|Park|There)\b)"#, "$1 Street."),
        (#"\bBlvd\b\.?"#, "Boulevard"), (#"\bPkwy\b\.?"#, "Parkway"), (#"\bHwy\b\.?"#, "Highway"), (#"\bCir\b\.?"#, "Circle"),
        (#"\bTer\b\.?"#, "Terrace"), (#"\bTrl\b\.?"#, "Trail"), (#"\bApt\b\.?"#, "Apartment"), (#"\bSte\b\.?"#, "Suite"),
        (#"\b(St|Ave|Avenue|Street|Rd|Dr|Ln|Ct|Blvd|Boulevard|Way|Pl|Ter|Terrace)(\.?) E\b"#, "$1$2 East"),
        (#"\b(St|Ave|Avenue|Street|Rd|Dr|Ln|Ct|Blvd|Boulevard|Way|Pl|Ter|Terrace)(\.?) W\b"#, "$1$2 West"),
        (#"\b(St|Ave|Avenue|Street|Rd|Dr|Ln|Ct|Blvd|Boulevard|Way|Pl|Ter|Terrace)(\.?) N\b"#, "$1$2 North"),
        (#"\b(St|Ave|Avenue|Street|Rd|Dr|Ln|Ct|Blvd|Boulevard|Way|Pl|Ter|Terrace)(\.?) S\b"#, "$1$2 South"),
        (#"(\d)\s*(?:AM|am|a\.m\.)(?!\w)"#, "$1 A M"), (#"(\d)\s*(?:PM|pm|p\.m\.)(?!\w)"#, "$1 P M"),
        (#"\bgal\b\.?"#, "gallon"), (#"\bsq\.? ?ft\b\.?"#, "square feet"), (#"\bappt\b\.?"#, "appointment"),
        (#"(?i)\btmrw\b|\btmr\b|\b2morrow\b"#, "tomorrow"), (#"(?i)\bthx\b"#, "thanks"), (#"(?i)\bpls\b|\bplz\b"#, "please"),
        (#"\bu\b"#, "you"), (#"\br\b"#, "are"), (#"\bur\b"#, "your"), (#"(?i)\bb4\b"#, "before"), (#"(?i)\bmsg\b"#, "message"),
        (#"\bMon\b\.?(?=[ ,.]|$)"#, "Monday"), (#"\bTues?\b\.?"#, "Tuesday"), (#"\bWed\b\.?"#, "Wednesday"),
        (#"\bThu(?:rs?)?\b\.?"#, "Thursday"), (#"\bFri\b\.?"#, "Friday"),
    ].map { (try! NSRegularExpression(pattern: $0.0), $0.1) }
    /// Key by key, with the keys around it: "#0412" is not number 412.
    private static let code = try! NSRegularExpression(pattern: #"\b([Cc]ode(?: is| to [a-z ]+ is)?:? )([#*]?\d{3,8}[#*]?)(?!\w)"#)
    private static func key(_ c: Character) -> String { c == "#" ? "pound" : c == "*" ? "star" : String(c) }

    static func words(_ text: String) -> String {
        let dotted = text.hasSuffix(".")
        var s = text
        for m in code.matches(in: s, range: NSRange(s.startIndex..., in: s)).reversed() {
            guard let r = Range(m.range(at: 2), in: s) else { continue }
            s.replaceSubrange(r, with: s[r].map(key).joined(separator: ", "))
        }
        for (rule, by) in rules { s = rule.stringByReplacingMatches(in: s, range: NSRange(s.startIndex..., in: s), withTemplate: by) }
        return dotted && !s.hasSuffix(".") ? s + "." : s
    }

    /// Above 16 seconds in one breath the small model gets rough, so a very long sentence is made in parts.
    /// The limit is in letters. A digit takes about as long to say as ten: "$12,457.89".
    static func pieces(_ text: String, limit: Int = 180) -> [String] {
        func weight(_ word: Substring) -> Int { word.reduce(1) { $0 + ($1.isNumber ? 10 : 1) } }
        var out: [String] = [], now = "", size = 0
        for word in text.split(separator: " ") {
            let end = now.last.map { ",;:.".contains($0) } ?? false
            if !now.isEmpty, size + weight(word) > limit || (end && size > limit / 2) { out.append(now); now = ""; size = 0 }
            now += (now.isEmpty ? "" : " ") + word
            size += weight(word)
        }
        return now.isEmpty ? out : out + [now]
    }
}
