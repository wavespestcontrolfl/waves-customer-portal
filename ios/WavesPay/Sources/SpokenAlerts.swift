import CallKit
import CoreMotion
import UIKit

// Spoken alerts in the glasses (server spoken-alerts.js). The server decides what is worth saying and sends it in the
// `speak` part of a quiet push. This iPhone decides whether it may be said at this moment: never while driving, only out
// of the glasses, not during a call, a recording or a hand-off, and within 20 seconds of the push or not at all. What was
// not said stays on the screen, and the server sends it again the next time the engine goes off.
//
// Every push gets a receipt: spoken, or why not. The Waves Admin page takes the receipts to the server when it is open.
// Receipts and saved ids hold no word of what was said.

struct SpokenMessage {
    struct Item { let ids: [String]; let say: String; let more: String? }
    let id: String
    let sentAt: Date
    let expiresAt: Date
    // The truck was seen at the house with its engine off, at this time.
    let atStop: Bool
    let engineOffAt: Date?
    var provenEngineOff: Date? { atStop ? engineOffAt : nil }
    let items: [Item]

    init?(_ payload: Any?) {
        func date(_ value: Any?, per second: Double = 1) -> Date? {
            (value as? NSNumber).map { Date(timeIntervalSince1970: $0.doubleValue / second) }
        }
        guard let payload = payload as? [String: Any], (payload["v"] as? NSNumber)?.intValue == 1, let id = payload["id"] as? String,
              let sentAt = date(payload["sentAt"], per: 1000), let expiresAt = date(payload["exp"]) else { return nil }
        self.id = id
        self.sentAt = sentAt
        self.expiresAt = expiresAt
        atStop = payload["atStop"] as? Bool ?? false
        engineOffAt = date(payload["offAt"])
        items = (payload["items"] as? [[String: Any]] ?? []).compactMap { item in
            guard let ids = item["ids"] as? [String], !ids.isEmpty, let say = item["say"] as? String, !say.isEmpty else { return nil }
            return Item(ids: ids, say: say, more: item["more"] as? String)
        }
        if items.isEmpty { return nil }
    }
}

// Is he parked? Speech that starts by itself needs a yes.
enum ParkedCheck: Equatable {
    case parked, driving, unsure, waiting
    enum Motion { case driving, still, unsure }

    static let speedMaxAge: TimeInterval = 20
    // Right after the engine goes off at a stop the phone can still report the drive. In 30 days no truck drove on
    // within 24 seconds (0 of 304).
    static let truckTrust: TimeInterval = 24
    private static let clockSkew: TimeInterval = 5

    // At a red light the phone reports driving and standing still together, so driving wins.
    static func motion(automotive: Bool, stationary: Bool, walking: Bool, confidence: CMMotionActivityConfidence) -> Motion {
        if automotive { return .driving }
        return (stationary || walking) && confidence != .low ? .still : .unsure
    }

    static func isFresh(_ at: Date?, maxAge: TimeInterval, now: Date) -> Bool {
        at.map { (-clockSkew...maxAge).contains(now.timeIntervalSince($0)) } ?? false
    }

    // What the motion sensor said since it was started. Once it has said anything but driving, driving is a new drive.
    struct Readings {
        private(set) var latest: Motion?
        private(set) var sawTheStop = false
        mutating func take(_ reading: Motion) {
            latest = reading
            if reading != .driving { sawTheStop = true }
        }
    }

    // A fresh speed decides. Else the truck, for the first seconds at a stop, unless the sensor saw him stop and drive on.
    // Else the sensor.
    static func decide(speed: Double?, speedAt: Date?, engineOffAt: Date?, motion: Readings, now: Date = Date()) -> ParkedCheck {
        if let speed, speed.isFinite, speed >= 0, isFresh(speedAt, maxAge: speedMaxAge, now: now) {
            return speed > GlassesGuardrails.drivingLockSpeedMps ? .driving : .parked
        }
        let droveOn = motion.latest == .driving && motion.sawTheStop
        if isFresh(engineOffAt, maxAge: truckTrust, now: now), !droveOn { return .parked }
        switch motion.latest {
        case .still: return .parked
        case .driving: return .driving
        case .unsure: return .unsure
        case nil: return .waiting
        }
    }
}

@MainActor
protocol MotionSensing: AnyObject {
    // Empty after a start, until the sensor has answered.
    var readings: ParkedCheck.Readings { get }
    func start()
    func stop()
}

@MainActor
final class PhoneMotion: MotionSensing {
    private let manager = CMMotionActivityManager()
    private(set) var readings = ParkedCheck.Readings()

    func start() {
        readings = .init()
        // Only askOnce may raise the question: here the phone can be in a pocket.
        guard CMMotionActivityManager.isActivityAvailable(), CMMotionActivityManager.authorizationStatus() == .authorized else {
            return readings.take(.unsure)
        }
        listen()
    }

    func stop() {
        manager.stopActivityUpdates()
    }

    func askOnce() {
        guard CMMotionActivityManager.isActivityAvailable(), CMMotionActivityManager.authorizationStatus() == .notDetermined else { return }
        listen()
    }

    private func listen() {
        manager.startActivityUpdates(to: .main) { [weak self] activity in
            guard let activity else { return }
            let answer = ParkedCheck.motion(
                automotive: activity.automotive, stationary: activity.stationary, walking: activity.walking, confidence: activity.confidence
            )
            MainActor.assumeIsolated { self?.readings.take(answer) }
        }
    }
}

@MainActor
final class SpokenAlerts {
    static let shared = SpokenAlerts()

    enum Outcome: String, Codable { case spoken, `repeat`, expired, driving, no_motion, no_glasses, busy }
    struct Receipt: Codable, Equatable {
        let id: String
        let outcome: Outcome
        let heard: [String]
        let seconds: Double?
        let appStarted: Bool
    }

    // iOS gives a push about 30 seconds.
    var speakWithin: TimeInterval = 20
    var motionWithin: TimeInterval = 3
    var pressWithin: TimeInterval = 8 // He asked for it and waits: the sensor may take longer to say "still".
    private static let receiptsMax = 50

    private let bridge: GlassesBridge
    private let motion: any MotionSensing
    private let store: UserDefaults
    private let calls = CXCallObserver()
    lazy var isOnCall: () -> Bool = { [calls] in calls.calls.contains { !$0.hasEnded } }
    private var queue: Task<Void, Never>?
    // Grows at every sign-out. What was asked for before it neither starts nor goes on, also when somebody signs in again.
    private var signOuts = 0
    // What pressing twice reads out. In memory only: it holds a customer's words.
    private var last: (words: String, engineOffAt: Date?)?

    init(bridge: GlassesBridge? = nil, motion: (any MotionSensing)? = nil, store: UserDefaults = .standard) {
        self.bridge = bridge ?? .shared
        self.motion = motion ?? PhoneMotion()
        self.store = store
    }

    // MARK: - Sign-in

    private var isSignedIn: Bool {
        get { store.bool(forKey: "spokenAlerts.signedIn") }
        set { store.set(newValue, forKey: "spokenAlerts.signedIn") }
    }

    // A staff page signed in. The motion question comes now, on the screen, and only to somebody with glasses.
    func signIn() {
        isSignedIn = true
        if bridge.healthMonitor.hasEnrolledGlasses, bridge.isAppInFront() { (motion as? PhoneMotion)?.askOnce() }
    }

    func signOut() {
        isSignedIn = false
        signOuts += 1
        last = nil
        receipts = []
        store.removeObject(forKey: "spokenAlerts.heard")
    }

    // MARK: - A push

    // Returns when the message was said or dropped, so iOS keeps the app awake that long.
    func received(_ payload: Any?, appStarted: Bool, arrived: Date = Date()) async {
        guard isSignedIn, let message = SpokenMessage(payload) else { return }
        await inTurn { await self.handle(message, appStarted: appStarted, arrived: arrived) }
    }

    private func inTurn(_ work: @escaping @MainActor () async -> Void) async {
        let before = queue, asked = signOuts
        let mine = Task { @MainActor in
            await before?.value
            if asked == signOuts { await work() }
        }
        queue = mine
        await mine.value
    }

    private func handle(_ message: SpokenMessage, appStarted: Bool, arrived: Date) async {
        let asked = signOuts
        let new = message.items.filter { !heardToday.isSuperset(of: $0.ids) }
        var outcome = Outcome.repeat
        var startedAt: Date?
        if !new.isEmpty {
            let parts = new.map { WavesVoice.sentences($0.say) }
            let result = await speak(parts.flatMap { $0 }, message: message, deadline: min(message.expiresAt, arrived.addingTimeInterval(speakWithin)))
            var end = 0
            let heard = zip(new, parts).filter { _, sentences in end += sentences.count; return end <= result.said }.map(\.0)
            outcome = heard.isEmpty ? result.stoppedBy : .spoken
            startedAt = heard.isEmpty ? nil : result.startedAt
            // Signed out in the middle of it: nothing is kept.
            guard asked == signOuts else { return }
            markHeard(heard.flatMap(\.ids))
            // Every text he heard about, in the same order: each one said that pressing twice reads it.
            let whole = heard.compactMap(\.more)
            if let said = heard.last?.say { last = (whole.isEmpty ? said : whole.joined(separator: " "), message.provenEngineOff) }
        }
        let known = heardToday
        receipts.append(Receipt(
            id: message.id, outcome: outcome, heard: message.items.flatMap(\.ids).filter(known.contains),
            seconds: startedAt.map { max(0, $0.timeIntervalSince(message.sentAt)) }, appStarted: appStarted
        ))
    }

    private var isBusy: Bool { bridge.isBusyForAlerts || isOnCall() }

    private func check(engineOffAt: Date?) -> ParkedCheck {
        ParkedCheck.decide(speed: bridge.lastValidSpeedMps, speedAt: bridge.lastSpeedAt, engineOffAt: engineOffAt, motion: motion.readings)
    }

    // Waits for the glasses to have the sound (the truck can hold it until he opens the door), then says it.
    // `said` counts whole sentences; `stoppedBy` is why the rest was not said.
    private func speak(_ sentences: [String], message: SpokenMessage, deadline: Date) async -> (said: Int, startedAt: Date?, stoppedBy: Outcome) {
        motion.start()
        defer { motion.stop() }
        let motionBy = Date().addingTimeInterval(motionWithin), asked = signOuts
        let engineOffAt = message.provenEngineOff
        var reason = Outcome.expired
        var triedSound = false
        while Date() < deadline, asked == signOuts {
            if isBusy { return (0, nil, .busy) }
            switch check(engineOffAt: engineOffAt) {
            case .driving: return (0, nil, .driving)
            // The sensor often starts with "unsure" and says "still" a moment later.
            case .unsure, .waiting:
                if Date() >= motionBy { return (0, nil, .no_motion) }
                reason = .no_motion
                await nap(0.1)
                continue
            case .parked: break
            }
            if bridge.isSpeaking {
                reason = .busy
                await nap(0.25)
                continue
            }
            // Trying for the sound lowers the truck's music, so after the first try only when the glasses have it.
            if !triedSound || bridge.glassesHaveSound() {
                triedSound = true
                var startedAt: Date?
                var refused: Outcome?
                let said = await bridge.sayToGlasses(sentences) { [self] in
                    if startedAt == nil {
                        guard Date() < deadline else { refused = .expired; return false }
                    }
                    guard asked == signOuts else { return false }
                    refused = stopReason(engineOffAt: engineOffAt, isFirst: startedAt == nil)
                    if refused == nil, startedAt == nil { startedAt = Date() }
                    return refused == nil
                }
                if let said { return (said, startedAt, refused ?? stopReason(engineOffAt: engineOffAt) ?? .busy) }
            }
            reason = .no_glasses
            await nap(0.5)
        }
        return (0, nil, reason)
    }

    // Asked before every sentence. The first one needs a clear "parked"; after it only a sign of driving stops the rest.
    private func stopReason(engineOffAt: Date?, isFirst: Bool = false) -> Outcome? {
        if isBusy { return .busy }
        let answer = check(engineOffAt: engineOffAt)
        if answer == .driving { return .driving }
        if isFirst, answer != .parked { return .no_motion }
        return bridge.glassesHaveSound() ? nil : .no_glasses
    }

    private func nap(_ seconds: Double) async { try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000)) }

    // MARK: - Pressing twice

    // The whole text behind the last alert, or the alert again when there is no more to it.
    func readLast() async {
        await inTurn { await self.sayLast() }
    }

    private func sayLast() async {
        guard isSignedIn, !isBusy else { return }
        // The alert's own proof, for as long as it counts. An alert he heard says nothing about now: he can have driven off.
        let engineOffAt = last?.engineOffAt, asked = signOuts
        motion.start()
        defer { motion.stop() }
        let motionBy = Date().addingTimeInterval(pressWithin)
        let words = last?.words ?? WavesLine.nothingToRead
        var isFirst = true
        // "Unsure" can come back while the voice gets ready: then nothing was said yet, and it waits for "still" again.
        repeat {
            guard await mayReadLast(engineOffAt: engineOffAt, by: motionBy), asked == signOuts, !isBusy else { return }
            let said = await bridge.sayToGlasses(WavesVoice.sentences(words)) { [self] in
                guard asked == signOuts, stopReason(engineOffAt: engineOffAt, isFirst: isFirst) == nil else { return false }
                isFirst = false
                return true
            }
            if said == nil { return }
        } while isFirst && Date() < motionBy && asked == signOuts
    }

    private func mayReadLast(engineOffAt: Date?, by motionBy: Date) async -> Bool {
        while true {
            switch check(engineOffAt: engineOffAt) {
            case .parked: return true
            case .driving: return false
            case .unsure, .waiting:
                guard Date() < motionBy else { return false }
                await nap(0.1)
            }
        }
    }

    // MARK: - What this iPhone remembers

    // The ids heard today, on this phone. A note about a house comes back on another day.
    private var heardToday: Set<String> {
        let saved = store.dictionary(forKey: "spokenAlerts.heard") as? [String: Date] ?? [:]
        return Set(saved.filter { Calendar.current.isDateInToday($0.value) }.keys)
    }

    private func markHeard(_ ids: [String]) {
        guard !ids.isEmpty else { return }
        store.set(Dictionary(uniqueKeysWithValues: heardToday.union(ids).map { ($0, Date()) }), forKey: "spokenAlerts.heard")
    }

    private(set) var receipts: [Receipt] {
        get { store.data(forKey: "spokenAlerts.receipts").flatMap { try? JSONDecoder().decode([Receipt].self, from: $0) } ?? [] }
        set { store.set(try? JSONEncoder().encode(Array(newValue.suffix(Self.receiptsMax))), forKey: "spokenAlerts.receipts") }
    }

    // For the page: the receipts in its own form, and the ones the server has.
    var receiptDetails: [[String: Any]] {
        receipts.map { receipt in
            var detail: [String: Any] = ["id": receipt.id, "outcome": receipt.outcome.rawValue, "heard": receipt.heard, "appStarted": receipt.appStarted]
            if let seconds = receipt.seconds { detail["seconds"] = seconds }
            return detail
        }
    }

    func forgetReceipts(ids: [String]) {
        receipts = receipts.filter { !ids.contains($0.id) }
    }
}
