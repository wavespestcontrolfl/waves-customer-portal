import UIKit
import UserNotifications

// Commands by voice with the iPhone locked (owner 2026-12-21, app 1.15). Hold the button, let go, wait for "Go ahead",
// say it. The words go to Waves, and Waves answers with one line to say and how it ends. This file knows no command: what
// can be done is the Intelligence Bar's list on the server, and so are the rules.
//
// The locked app has no staff sign-in. The open Waves Admin page fetches a pass for this iPhone and hands it over
// (glassesSetPass); it opens only these doors. Without a pass a hold is a house note, as in 1.14.
//
// No word he said and no word of an answer goes to the iPhone's log or a notification.
@MainActor
final class GlassesCommands {
    struct Answer: Decodable {
        let say: String
        var ends: String? // nil, "phone" or "press"
        var cardId: String?
        var cardHash: String?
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
    private unowned let bridge: GlassesBridge

    // Grows with every new hold, yes, hand-off and sign-out. What was asked for before it says nothing more.
    private var turn = 0
    private var yes: Yes?
    // From the words until the answer was said, or its yes came or ran out. No alert starts in between.
    private(set) var isBusy = false

    init(bridge: GlassesBridge) { self.bridge = bridge }

    private var pass: String? { Keychain.read(key: Self.keychainKey) }
    var isOn: Bool { pass != nil }

    func setPass(_ pass: String?) {
        guard let pass, !pass.isEmpty else {
            end()
            return Keychain.delete(key: Self.keychainKey)
        }
        Keychain.write(key: Self.keychainKey, value: pass)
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

    func ask(_ words: String, visitId: String?) {
        var body: [String: Any] = ["id": UUID().uuidString.lowercased(), "words": words, "at": Int(Date().timeIntervalSince1970 * 1000)]
        if let visitId { body["visitId"] = visitId }
        if let lastPhoto, lastPhoto.visitId == visitId { body["photoAt"] = lastPhoto.takenAt }
        sendPhotos()
        take { [self] mine in await answer(body, mine) }
    }

    // iOS gives a locked app only seconds after a press; this asks for the time of one answer.
    private func take(_ work: @escaping @MainActor (Int) async -> Void) {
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
                showOnPhone()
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

    private func answer(_ body: [String: Any], _ mine: Int) async {
        let moment = Task {
            try await Task.sleep(nanoseconds: UInt64(momentAfter * 1_000_000_000))
            _ = await say(WavesLine.oneMoment, mine)
        }
        let result = await request(Answer.self, "command", body, within: answerWithin)
        moment.cancel()
        _ = try? await moment.value
        guard mine == turn else { return }
        switch result {
        case .failure(let trouble): await tell(trouble, unknown: WavesLine.noAnswer, mine)
        case .success(let answer):
            let heard = await say(answer.say, mine)
            guard mine == turn else { return }
            if heard, answer.ends == "press", let cardId = answer.cardId, let cardHash = answer.cardHash {
                return await waitForYes(Yes(cardId: cardId, cardHash: cardHash), mine)
            }
            if !heard || answer.ends != nil { showOnPhone() }
        }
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
            if status == 404 { Keychain.delete(key: Self.keychainKey) }
            words = said ?? (status == 404 ? WavesLine.commandsOff : unknown)
        }
        _ = await say(words, mine)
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

    // Nothing is stored here, and nothing is tried again. The words are gone when this returns.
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
