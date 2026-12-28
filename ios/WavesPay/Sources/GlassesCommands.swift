import UIKit
import UserNotifications

// Commands by voice with the iPhone locked (owner 2026-12-21, app 1.15). Hold the button, let go, wait for "Go ahead",
// say it. The words go to Waves, and Waves answers with one line to say and how it ends. This file knows no command: what
// can be done is the Intelligence Bar's list on the server, and so are the rules.
//
// The locked app has no staff sign-in. The open Waves Admin page fetches a pass for this iPhone and hands it over
// (glassesSetPass); it opens only these doors. Without a pass a hold is a house note, as in 1.14.
//
// No word he said and no word of an answer goes to the iPhone's log or a notification. Words with no signal wait in one
// protected file until they are sent (KeptCommands, app 1.17).
@MainActor
final class GlassesCommands {
    struct Answer: Decodable {
        let say: String
        var ends: String? // nil, "phone" or "press"
        var cardId: String?
        var cardHash: String?
        var keep: Bool?  // the iPhone may keep words that have no signal
        var again: Bool? // nothing ran: these were his own words, to say once more
    }
    private struct Yes { let cardId: String, cardHash: String }
    enum Trouble: Error { case noSignal, noAnswer, refused(status: Int, say: String?) }

    static let keychainKey = "glassesPass"
    static let answerPage = "/admin/schedule?ask=latest"
    var answerWithin: TimeInterval = 25
    var yesWithin: TimeInterval = 5
    var momentAfter: TimeInterval = 4
    var yesCounts: TimeInterval = 15

    var isOnCall: () -> Bool = { SpokenAlerts.shared.isOnCall() }
    lazy var send: (String, [String: Any], TimeInterval) async throws -> Data = { [unowned self] in
        try await post(GlassesCommands.door($0), JSONSerialization.data(withJSONObject: $1), type: "application/json", within: $2)
    }
    var showOnPhone: () -> Void = GlassesCommands.notify
    var showSos: (String) -> Void = GlassesCommands.notifySos
    private unowned let bridge: GlassesBridge

    // Grows with every new hold, yes, hand-off and sign-out. What was asked for before it says nothing more.
    private var turn = 0
    private var yes: Yes?
    // From the words until the answer was said, or its yes came or ran out. No alert starts in between.
    private(set) var isBusy = false

    // Words that wait for signal, and those that are on their way now.
    var kept = KeptCommands()
    private var onTheirWay: Set<String> = []
    private var ranOut: Set<String> = [] // kept words whose time ran out while Waves worked on them
    private var keptRun: Task<Void, Never>?
    var keptEvery: TimeInterval = 30

    init(bridge: GlassesBridge) { self.bridge = bridge }

    private var pass: String? { Keychain.read(key: Self.keychainKey) }
    var isOn: Bool { pass != nil }

    func setPass(_ pass: String?) {
        guard let pass, !pass.isEmpty else {
            end()
            kept.erase()
            return Keychain.delete(key: Self.keychainKey)
        }
        Keychain.write(key: Self.keychainKey, value: pass)
        sendKept()
    }

    // Silent while the truck moves, in a call and in a hand-off.
    var mayTalk: Bool { bridge.mayAnswer && !bridge.isMovingForAudio && !isOnCall() }

    func end() {
        turn += 1
        yes = nil
        isBusy = false
    }

    // A photo ends a waiting yes: the next double press is not for the card. "That photo" is not the one before it either.
    func photoPressed() {
        yes = nil
        lastPhoto = nil
    }

    // The photo that "that photo is ..." means (app 1.17): sent as its time, the same one its upload carries.
    private var lastPhoto: (visitId: String, takenAt: String)?
    func photoSaved(_ photo: GlassesQueuedCapture) { lastPhoto = photo.stopId.map { ($0, photo.createdAtISO) } }

    // MARK: - Which visit he is at

    // The page sleeps in his pocket and cannot say that he is at the next visit (owner 2026-12-28, app 1.17). So Waves is
    // asked at each press. His position is not sent: the home's place comes back, and the distance is checked here.
    struct Here: Decodable {
        struct Visit: Decodable {
            let id, staffId, customerId, customerName: String
            var lat: Double?, lng: Double?
        }
        let at: String // "visit", "none", or "unsure" with two homes on site at once
        var visit: Visit?
    }
    var hereWithin: TimeInterval = 3
    var asksWhere: Bool { isOn && !pageIsOpen() }

    // nil = no answer, or Waves is not sure: what the page said last stands.
    func whereIsHe(_ known: String?) async -> Here? {
        var body: [String: Any] = [:]
        if let known { body["visitId"] = known }
        guard asksWhere, case .success(let here) = await request(Here.self, "here", body, within: hereWithin), asksWhere else { return nil }
        return here.at == "none" || (here.at == "visit" && here.visit != nil) ? here : nil
    }

    // MARK: - Photos

    // A locked iPhone sends the photos of the button itself (owner 2026-12-28, app 1.17). The open page has its own way
    // (glasses-stop-photos.js). What did not go waits in the queue for the next photo, the next command or the page.
    lazy var sendPhoto: (Data, URL) async throws -> Void = { [unowned self] in
        _ = try await post($1, $0, type: "image/jpeg", within: photoWithin)
    }
    var pageIsOpen: () -> Bool = { UIApplication.shared.applicationState == .active }
    var photoWithin: TimeInterval = 25
    private var photoRun: Task<Void, Never>?
    private var morePhotos = false

    func sendPhotos() {
        sendKept()
        guard photoRun == nil else { return morePhotos = true }
        guard isOn, !pageIsOpen() else { return }
        var time = UIBackgroundTaskIdentifier.invalid
        let giveBack = {
            UIApplication.shared.endBackgroundTask(time)
            time = .invalid
        }
        time = UIApplication.shared.beginBackgroundTask(withName: "waves.glasses.photo") { [self] in
            photoRun?.cancel()
            giveBack()
        }
        photoRun = Task { [bridge] in // holds the bridge until the photos are through
            repeat {
                morePhotos = false
                await sendWaitingPhotos()
            } while morePhotos && !Task.isCancelled
            photoRun = nil
            giveBack()
            _ = bridge
        }
    }

    private func sendWaitingPhotos() async {
        let queue = bridge.offlineQueue
        for item in queue.list() where item.kind == "service_photo" && item.status == "saved_local" {
            guard let door = Self.photoDoor(item), let photo = try? queue.readData(id: item.id).data else { continue }
            guard isOn, !pageIsOpen(), !Task.isCancelled else { return }
            do {
                try await sendPhoto(photo, door)
                queue.remove(id: item.id)
                bridge.notifyQueueChanged()
            } catch Trouble.refused(let status, _) where [400, 409, 413].contains(status) {
                // Not sent again from here: the page tries it once more and shows it. The next one may go.
                queue.markStatus(id: item.id, status: "failed", errorMessage: "Waves did not take this photo.")
                bridge.notifyQueueChanged()
            } catch { return }
        }
    }

    static func photoDoor(_ item: GlassesQueuedCapture) -> URL? {
        guard let visit = item.stopId, !visit.isEmpty else { return nil }
        var parts = URLComponents(url: door("photo"), resolvingAgainstBaseURL: false)
        parts?.queryItems = [URLQueryItem(name: "visitId", value: visit), URLQueryItem(name: "takenAt", value: item.createdAtISO)]
        return parts?.url
    }

    // MARK: - A command

    // Kept before it is sent, so that iOS stopping the app in between does not lose it either.
    func ask(_ words: String, visitId: String?) {
        let said = KeptCommand(id: UUID().uuidString.lowercased(), words: words, at: Int(Date().timeIntervalSince1970 * 1000), visitId: visitId,
                               photoAt: visitId != nil && lastPhoto?.visitId == visitId ? lastPhoto?.takenAt : nil,
                               place: SpokenSos.read(words) == .help ? bridge.lastPlace : nil)
        let sos = SpokenSos.read(words), isKept = sos == nil && kept.add(said) // an SOS, or its end, is for now or never
        onTheirWay.insert(said.id) // from here on, so that the loop for kept words never takes it as well
        sendPhotos() // and what waits for signal, this one included
        take(outOfTime: { [self] in
            outOfTime(said, sos: sos, isKept: isKept)
        }) { [self] mine in await answer(said, late: false, mine) }
    }

    // Kept words are not shown yet: they go again, or their answer still comes and is shown then.
    func outOfTime(_ said: KeptCommand, sos: SpokenSos?, isKept: Bool) {
        if sos == .help { showSos(WavesLine.sosNotSure) } else if isKept { ranOut.insert(said.id) } else { showOnPhone() }
    }

    // MARK: - Words that had no signal

    // One after the other, oldest first, while nothing else is going on and he can hear what comes of it. They go with the
    // time, the visit and the id of the moment he said them: the server decides what may still run (glasses-late-words.js)
    // and runs one id once. What it answers is said like any other answer, with its own two presses. A press is never kept.
    // iOS stops a locked app that does nothing: then they go with the next press or when the app is opened.
    func sendKept() {
        guard keptRun == nil, isOn, !kept.list.isEmpty else { return }
        keptRun = Task { [weak bridge] in
            while !Task.isCancelled, let commands = bridge?.commands, commands.isOn, !commands.kept.list.isEmpty {
                let went = await commands.sendOldest()
                try? await Task.sleep(nanoseconds: UInt64((went ? 0.5 : commands.keptEvery) * 1_000_000_000))
            }
            bridge?.commands.keptRun = nil
        }
    }

    // True when it is through, and the next one may go.
    private func sendOldest() async -> Bool {
        kept.dropOld()
        guard mayTalk, !bridge.isBusyForAlerts, !bridge.isSpeaking, let said = kept.list.first(where: { !onTheirWay.contains($0.id) }) else { return false }
        take(outOfTime: {}) { [self] mine in await answer(said, late: true, mine) }
        while isBusy { try? await Task.sleep(nanoseconds: 100_000_000) }
        return !kept.holds(said.id)
    }

    // The phone never reached Waves, or cannot know. For words sent again also: Waves is busy or in trouble, or the pass
    // has to be renewed by opening the app.
    private static func isWorthKeeping(_ trouble: Trouble, late: Bool) -> Bool {
        switch trouble {
        case .noSignal, .noAnswer: return true
        case .refused(let status, _): return late && (status == 401 || status == 429 || status >= 500)
        }
    }

    // iOS gives a locked app only seconds after a press; this asks for the time of one answer.
    private func take(outOfTime: (() -> Void)? = nil, _ work: @escaping @MainActor (Int) async -> Void) {
        end()
        isBusy = true
        let mine = turn
        // Out of time: iOS closes an app that does not give it back. The rest waits on the phone.
        var time = UIBackgroundTaskIdentifier.invalid
        let giveBack = {
            UIApplication.shared.endBackgroundTask(time)
            time = .invalid
        }
        time = UIApplication.shared.beginBackgroundTask(withName: "waves.glasses.command") { [self] in
            if mine == turn {
                end()
                (outOfTime ?? showOnPhone)()
            }
            giveBack()
        }
        Task { [bridge] in // holds the bridge until the answer is through
            await work(mine)
            if mine == turn { isBusy = false }
            giveBack()
            _ = bridge
        }
    }

    private func answer(_ said: KeptCommand, late: Bool, _ mine: Int) async {
        let moment = late ? nil : Task {
            try await Task.sleep(nanoseconds: UInt64(momentAfter * 1_000_000_000))
            _ = await say(WavesLine.oneMoment, mine)
        }
        onTheirWay.insert(said.id)
        let result = await request(Answer.self, "command", said.body(late: late), within: answerWithin)
        onTheirWay.remove(said.id)
        moment?.cancel()
        _ = try? await moment?.value
        switch result {
        case .failure(let trouble):
            if !Self.isWorthKeeping(trouble, late: late) { kept.remove(said.id) }
            await tell(trouble, of: said, late: late, mine)
        case .success(let answer):
            kept.mayKeep = answer.keep == true
            kept.remove(said.id)
            await tell(answer, of: said, late: late, mine)
        }
    }

    private func tell(_ trouble: Trouble, of said: KeptCommand, late: Bool, _ mine: Int) async {
        if SpokenSos.read(said.words) == .help { return await tellSos(trouble, mine) }
        guard kept.holds(said.id) else { return await tell(trouble, unknown: WavesLine.noAnswer, mine) }
        guard !late else { return } // he knows that it waits
        if case .noSignal = trouble { _ = await say(WavesLine.keptNoSignal, mine) } else { _ = await say(WavesLine.keptNoAnswer, mine) }
    }

    // Our own sentence, whatever the server said about the command. Not heard: it is on the phone, with a sound.
    private func tellSos(_ trouble: Trouble, _ mine: Int) async {
        let words: String
        switch trouble {
        case .noSignal: words = WavesLine.sosNoSignal
        case .noAnswer: words = WavesLine.sosNotSure
        case .refused(let status, _):
            if status == 404 { switchedOff() }
            words = status >= 500 ? WavesLine.sosNotSure : WavesLine.sosNotSent
        }
        if !(await say(words, mine)) { showSos(words) }
    }

    private func tell(_ answer: Answer, of said: KeptCommand, late: Bool, _ mine: Int) async {
        // What he asked for since then goes first. Only words he believes to be waiting, or that ran out of time, are still shown.
        let isOwed = ranOut.remove(said.id) != nil || late
        guard mine == turn || isOwed else { return }
        let heard = await say(answer.say, mine)
        guard mine == turn || isOwed, isOn else { return }
        if !heard, answer.again == true { return kept.addAgain(said) }
        if heard, mine == turn, answer.ends == "press", let cardId = answer.cardId, let cardHash = answer.cardHash {
            return await waitForYes(Yes(cardId: cardId, cardHash: cardHash), mine)
        }
        if !heard || answer.ends != nil { showOnPhone() }
    }

    // MARK: - Pressing twice

    private func waitForYes(_ card: Yes, _ mine: Int) async {
        yes = card
        let until = Date().addingTimeInterval(yesCounts)
        while mine == turn, yes != nil, mayTalk, Date() < until { try? await Task.sleep(nanoseconds: 100_000_000) }
        guard mine == turn else { return }
        yes = nil
        showOnPhone()
    }

    // True when the double press was the yes to the card he just heard. One try: a late yes is worse than none.
    func takeYes() -> Bool {
        guard let card = yes, mayTalk else { return false }
        take { [self] mine in
            let result = await request(Pressed.self, "press", ["cardId": card.cardId, "cardHash": card.cardHash], within: yesWithin)
            guard mine == turn else { return }
            switch result {
            case .failure(let trouble):
                await tell(trouble, unknown: WavesLine.notChecked, mine)
                showOnPhone()
            case .success(let pressed): if !(await say(pressed.say, mine)) || !pressed.done { showOnPhone() }
            }
        }
        return true
    }
    private struct Pressed: Decodable { let done: Bool, say: String }

    // MARK: - Saying it

    // Out of the glasses only: the words can hold a customer's name. True when all of it was said.
    private func say(_ words: String, _ mine: Int) async -> Bool {
        guard mine == turn, mayTalk else { return false }
        let sentences = WavesVoice.sentences(words)
        return await bridge.sayToGlasses(sentences) { [self] in mine == turn && mayTalk } == sentences.count
    }

    private func tell(_ trouble: Trouble, unknown: String, _ mine: Int) async {
        let words: String
        switch trouble {
        case .noSignal: words = WavesLine.noSignal
        case .noAnswer: words = unknown
        case .refused(let status, let said):
            // Switched off in Waves: from now on a hold is a house note again.
            if status == 404 { switchedOff() }
            words = said ?? (status == 404 ? WavesLine.commandsOff : unknown)
        }
        _ = await say(words, mine)
    }

    private func switchedOff() {
        Keychain.delete(key: Self.keychainKey)
        kept.erase()
    }

    static func notifySos(_ words: String) {
        let content = UNMutableNotificationContent()
        content.title = "SOS"
        content.body = words
        content.sound = .default
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "waves.glasses.sos", content: content, trigger: nil))
    }

    static func notify() {
        guard !HandoffLock.shared.isActive else { return }
        let content = UNMutableNotificationContent()
        content.title = "Waves"
        content.body = "Your answer is ready."
        content.userInfo = ["url": answerPage]
        content.interruptionLevel = .passive
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "waves.glasses.answer", content: content, trigger: nil))
    }

    // MARK: - The doors

    private static func door(_ name: String) -> URL { API.portalOrigin.appendingPathComponent("api/glasses/\(name)") }

    private func request<T: Decodable>(_: T.Type, _ door: String, _ body: [String: Any], within: TimeInterval) async -> Result<T, Trouble> {
        do { return .success(try JSONDecoder().decode(T.self, from: try await send(door, body, within))) }
        catch let trouble as Trouble { return .failure(trouble) }
        catch { return .failure(.noAnswer) }
    }

    // Nothing is stored here, and nothing is tried again: that is for the words alone (sendKept).
    private func post(_ door: URL, _ body: Data, type: String, within: TimeInterval) async throws -> Data {
        guard let pass else { throw Trouble.refused(status: 401, say: nil) }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = within
        configuration.timeoutIntervalForResource = within
        let session = URLSession(configuration: configuration)
        defer { session.finishTasksAndInvalidate() }
        var request = URLRequest(url: door)
        request.httpMethod = "POST"
        request.setValue(type, forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(pass)", forHTTPHeaderField: "Authorization")
        request.httpBody = body
        do {
            let (data, response) = try await session.data(for: request)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard status == 200 else {
                throw Trouble.refused(status: status, say: (try? JSONDecoder().decode(Refusal.self, from: data))?.say)
            }
            return data
        } catch let error as URLError {
            throw Self.neverSent.contains(error.code) ? Trouble.noSignal : Trouble.noAnswer
        }
    }
    private struct Refusal: Decodable { let say: String? }
    private static let neverSent: Set<URLError.Code> = [.notConnectedToInternet, .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed, .dataNotAllowed, .internationalRoamingOff]
}

// MARK: - A call for help

// The same phrases as readSos in server/services/glasses-sos.js: change both. After "SOS" the rest is what happened; the
// other words count only alone, for "Emergency visit for Smith" is a booking and "911 Palm Street" an address.
enum SpokenSos {
    case help, standDown

    private static let callsForHelp = [
        #"^(?:(?:send|raise|trigger|call) )?(?:an? |the )?sos\b"#,
        #"^(?:emergency ?)+(?:(?:alert|help|help me|now|please) ?)*$"#,
        #"^(?:this is|its|it s|i have|i ve got|send|raise) an emergency(?: alert)?(?: now| please)?$"#,
        #"^(?:please )?(?:call )?(?:911|9 1 1|nine one one)(?: now| please)?$"#,
        #"^(?:please )?call an ambulance(?: now| please)?$"#,
        #"^(?:mayday ?)+$"#,
    ]
    private static let standsDown = [
        #"^(?:cancel|stop|close|clear|stand down) (?:the |my |that )?(?:sos|emergency|emergency alert|sos alert)(?: please)?$"#,
        #"^(?:(?:sos|it was|that was|its|it s) )?(?:a )?false alarm$"#,
        #"^sos (?:cancel|stand down|never mind|nevermind|(?:was )?(?:a |by )?mistake)$"#,
        #"^stand down$"#,
    ]

    static func read(_ words: String) -> SpokenSos? {
        let said = [(#"[^a-z0-9]+"#, " "), (#"^ | $"#, ""), (#"^(?:hey |ok |okay )?waves "#, ""), (#"\bs o s\b"#, "sos")]
            .reduce(words.lowercased()) { $0.replacingOccurrences(of: $1.0, with: $1.1, options: .regularExpression) }
        let fits: (String) -> Bool = { said.range(of: $0, options: .regularExpression) != nil }
        if standsDown.contains(where: fits) { return .standDown }
        return callsForHelp.contains(where: fits) ? .help : nil
    }
}

// MARK: - What waits for signal

// One command as he said it: its id, time, visit and photo never change, however late it goes.
struct KeptCommand: Codable, Equatable {
    var id: String
    let words: String
    let at: Int
    let visitId: String?
    let photoAt: String?
    var place: Place? // only with a call for help, which is never kept

    struct Place: Codable, Equatable {
        let lat, lng, accuracy: Double
        let at: Int
    }

    func body(late: Bool) -> [String: Any] {
        var body: [String: Any] = ["id": id, "words": words, "at": at]
        if let visitId { body["visitId"] = visitId }
        if let photoAt { body["photoAt"] = photoAt }
        if let place { body["place"] = ["lat": place.lat, "lng": place.lng, "accuracy": place.accuracy, "at": place.at] as [String: Any] }
        if late { body["late"] = true }
        return body
    }
}

// The words that had no signal, in one file that iOS protects and does not back up. Not in the photo queue: the page lists
// that one. Nothing is kept before Waves said that it may be (`keep` in its newest answer); a sign-out erases all.
@MainActor
final class KeptCommands {
    static let most = 5
    static let days = 7 // the server takes none that is older
    private static let mayKeepKey = "wavesGlassesMayKeepCommands"
    private let file: URL
    private let store: UserDefaults
    private(set) var list: [KeptCommand] = []

    init(file: URL? = nil, store: UserDefaults = .standard) {
        let home = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first ?? FileManager.default.temporaryDirectory
        self.file = file ?? home.appendingPathComponent("WavesKeptCommands.json")
        self.store = store
        if let data = try? Data(contentsOf: self.file) { list = (try? JSONDecoder().decode([KeptCommand].self, from: data)) ?? [] }
    }

    var mayKeep: Bool {
        get { store.bool(forKey: Self.mayKeepKey) }
        set { store.set(newValue, forKey: Self.mayKeepKey) }
    }

    func holds(_ id: String) -> Bool { list.contains { $0.id == id } }

    // False when it is not kept: not allowed, no room, or not written.
    func add(_ said: KeptCommand) -> Bool {
        guard mayKeep, list.count < Self.most else { return false }
        return write(list + [said])
    }

    // Nothing ran and he did not hear it: once more, as a new command, for the server took this id.
    func addAgain(_ said: KeptCommand) {
        var next = said
        next.id = UUID().uuidString.lowercased()
        _ = write(list + [next])
    }

    // Gone from here even when the file cannot be written: the server runs an id once.
    func remove(_ id: String) { keepOnly { $0.id != id } }
    func dropOld(now: Date = Date()) { keepOnly { now.timeIntervalSince1970 - Double($0.at) / 1000 < Double(Self.days * 86_400) } }
    private func keepOnly(_ stays: (KeptCommand) -> Bool) {
        let rest = list.filter(stays)
        guard rest != list else { return }
        list = rest
        _ = write(rest)
    }

    func erase() {
        list = []
        mayKeep = false
        try? FileManager.default.removeItem(at: file)
    }

    private func write(_ next: [KeptCommand]) -> Bool {
        do {
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try JSONEncoder().encode(next).write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            var url = file, values = URLResourceValues()
            values.isExcludedFromBackup = true
            try? url.setResourceValues(values)
        } catch { return false }
        list = next
        return true
    }
}
