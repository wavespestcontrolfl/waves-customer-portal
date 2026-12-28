import CoreLocation
import MWDATCore
import XCTest
@testable import WavesPay

@MainActor
private final class Ears: GlassesHearing {
    var failed = false, words = "", starts = 0
    private var on = false, talks = false
    // The app asks this for the first time right after "Go ahead" ended: only from then on do words count.
    var isListening: Bool {
        get {
            if on, talks {
                talks = false
                Task { onWords?(words, true) }
            }
            return on
        }
        set { on = newValue }
    }
    private var onWords: ((String, Bool) -> Void)?
    func start(onWords: @escaping @MainActor (String, Bool) -> Void) async throws { starts += 1; isListening = true; self.onWords = onWords }
    func talk() { talks = true }
    func talkNow() { onWords?(words, true) }
    func stop() async { isListening = false }
}

@MainActor
private final class Mouth: WavesSpeaker {
    let label = "Test voice"
    var said: [String] = [], onSentence: ((String) -> Void)?
    private(set) var isTalking = false
    private var queue: [String] = [], run = 0
    func prepare(_ sentences: [String], within seconds: TimeInterval) async -> Bool { run += 1; queue = sentences; return true }
    func play(mayContinue: @escaping @MainActor () -> Bool) async -> Bool {
        let mine = run
        isTalking = true
        defer { isTalking = false }
        for sentence in queue {
            guard mine == run, mayContinue() else { return false }
            said.append(sentence)
            onSentence?(sentence)
            try? await Task.sleep(nanoseconds: 20_000_000)
        }
        return mine == run
    }
    func stop() { run += 1 }
}

// The server of these tests: what it was asked, and what it answers.
@MainActor
private final class Door {
    var asked: [(door: String, body: [String: Any], within: TimeInterval)] = []
    var answers: [String: Any] = [:]
    var trouble: GlassesCommands.Trouble?
    var takes: TimeInterval = 0
    func send(_ door: String, _ body: [String: Any], _ within: TimeInterval) async throws -> Data {
        asked.append((door, body, within))
        let answer = answers[door] ?? [:], trouble = trouble
        try? await Task.sleep(nanoseconds: UInt64(takes * 1_000_000_000))
        if let trouble { throw trouble }
        return try JSONSerialization.data(withJSONObject: answer)
    }
}

@MainActor
final class GlassesCommandsTests: XCTestCase {
    private final class Log { var phone = 0, sos: [String] = [], doublePresses = 0, onCall = false, failures: [String] = [] }
    private struct Rig { let bridge: GlassesBridge, ears: Ears, mouth: Mouth, door: Door, log: Log }
    private static let card: [String: Any] = ["say": "Shakedown Test moves to Tuesday. Press twice to do it.", "ends": "press", "cardId": "card-1", "cardHash": "hash-1"]

    private func rig(stop: String? = nil, pass: String? = "the-pass") -> Rig {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("waves-commands-\(UUID().uuidString)", isDirectory: true)
        let name = "waves-commands-\(UUID().uuidString)", store = UserDefaults(suiteName: name)!
        addTeardownBlock { @MainActor in
            try? FileManager.default.removeItem(at: dir)
            store.removePersistentDomain(forName: name)
            Keychain.delete(key: GlassesCommands.keychainKey)
        }
        let bridge = GlassesBridge(offlineQueue: GlassesOfflineQueue(directoryURL: dir))
        let ears = Ears(), mouth = Mouth(), door = Door(), log = Log()
        mouth.onSentence = { if $0 == WavesLine.goAhead { ears.talk() } }
        bridge.resumePassiveListenersIfConnected()
        bridge.voice.speakers = [mouth]
        bridge.glassesHaveSound = { true }
        bridge.onDoublePress = { log.doublePresses += 1 }
        bridge.sayPressResult = { log.failures.append($0) }
        bridge.houseNotes = HouseNotes(microphone: NoteMicrophone(store: store)) { ears }
        bridge.houseNotes.microphone.status = { .granted }
        bridge.houseNotes.firstWordWithin = 0.4
        bridge.houseNotes.silenceEnds = 0.2
        bridge.commands.kept = KeptCommands(file: dir.appendingPathComponent("kept.json"), store: store)
        bridge.commands.keptEvery = 0.2
        bridge.commands.setPass(pass)
        bridge.commands.isOnCall = { log.onCall }
        bridge.commands.showOnPhone = { log.phone += 1 }
        bridge.commands.showSos = { log.sos.append($0) }
        bridge.commands.send = door.send
        bridge.commands.pageIsOpen = { true }
        bridge.commands.yesCounts = 0.8
        bridge.setActiveStop(id: stop, label: stop.map { _ in "Test Home" }, staffId: "staff-1", customerId: "home-1")
        return Rig(bridge: bridge, ears: ears, mouth: mouth, door: door, log: log)
    }

    private func until(_ seconds: Double = 5, _ done: () -> Bool) async {
        let end = Date().addingTimeInterval(seconds)
        while !done(), Date() < end { try? await Task.sleep(nanoseconds: 10_000_000) }
    }
    private func hold(_ rig: Rig, _ words: String) async {
        rig.ears.words = words
        rig.bridge.handleCapturePress("hold")
        await until { !rig.bridge.isTakingNote }
    }
    private func finished(_ rig: Rig) async { await until { !rig.bridge.commands.isBusy } }
    private func heardTheCard(_ rig: Rig, _ words: String = "Move Shakedown Test to Tuesday") async {
        rig.door.answers = ["command": Self.card, "press": ["done": true, "say": "Done."]]
        await hold(rig, words)
        await until { rig.mouth.said.last == "Press twice to do it." }
        try? await Task.sleep(nanoseconds: 150_000_000)
    }

    // What the photo door of these tests was sent. `refuses` answers like the server for one visit.
    @MainActor
    private final class PhotoDoor {
        var sent: [URL] = [], trouble: GlassesCommands.Trouble?, refuses: String?
        func send(_ photo: Data, _ door: URL) async throws {
            if let refuses, door.query?.contains(refuses) == true { throw GlassesCommands.Trouble.refused(status: 409, say: nil) }
            if let trouble { throw trouble }
            sent.append(door)
        }
    }
    private func photoRig(pass: String? = "the-pass", pageIsOpen: Bool = false) -> (Rig, PhotoDoor) {
        let rig = rig(stop: "svc-1", pass: pass), photos = PhotoDoor()
        rig.bridge.commands.pageIsOpen = { pageIsOpen }
        rig.bridge.commands.sendPhoto = photos.send
        return (rig, photos)
    }
    private func keep(_ rig: Rig, _ stop: String) {
        _ = try? rig.bridge.offlineQueue.enqueue(data: Data([0xFF, 0xD8, 0xFF]), kind: "service_photo", contentType: "image/jpeg", stopId: stop)
    }

    // MARK: - The next visit with the page asleep

    private static func here(_ id: String, lat: Double? = nil, lng: Double? = nil) -> [String: Any] {
        var visit: [String: Any] = ["id": id, "staffId": "staff-1", "customerId": "home-2", "customerName": "Next Home"]
        if let lat, let lng { visit["lat"] = lat; visit["lng"] = lng }
        return ["at": "visit", "visit": visit]
    }

    func testAPhotoAndANoteGoToTheVisitWavesSaysHeIsAt() async {
        let (rig, _) = photoRig()
        rig.bridge.capturePressPhoto = { check in try check(); return Data([0xFF, 0xD8, 0xFF]) }
        rig.door.answers = ["here": Self.here("svc-2")]
        rig.bridge.handleCapturePress("shortPress")
        await until { !rig.bridge.offlineQueue.list().isEmpty || rig.bridge.activeStopId == "svc-2" && !rig.log.failures.isEmpty }
        XCTAssertEqual(rig.bridge.activeStopId, "svc-2")
        XCTAssertEqual(rig.door.asked.first?.body["visitId"] as? String, "svc-1", "Waves hears which visit the app has now.")
        XCTAssertNil(rig.door.asked.first?.body["place"], "His position is not sent.")
        await hold(rig, "Note, the dog is out back.")
        let note = rig.bridge.offlineQueue.list().first { $0.kind == HouseNotes.kind }
        XCTAssertEqual(note?.stopId, "svc-2")
        XCTAssertEqual(note?.toPayload()["customerId"] as? String, "home-2")
    }

    func testAFinishedVisitTakesNoPhotoAndNoNoteAndGoesWithNoCommand() async {
        let (rig, _) = photoRig()
        rig.door.answers = ["here": ["at": "none"], "command": ["say": "Fine."]]
        rig.bridge.handleCapturePress("shortPress")
        await until { !rig.log.failures.isEmpty }
        XCTAssertTrue(rig.log.failures.last?.contains("No visit is started") == true)
        await hold(rig, "Note, the dog is out back.")
        XCTAssertTrue(rig.bridge.offlineQueue.list().isEmpty)
        await hold(rig, "What is my next stop")
        await finished(rig)
        XCTAssertEqual(commandsAsked(rig).count, 1)
        XCTAssertNil(commandsAsked(rig).first?["visitId"])
    }

    func testWithoutAnAnswerOrWithTwoHomesOnSiteTheVisitOfThePageStands() async {
        for answer in [["at": "unsure"], ["at": "visit"], [:]] as [[String: Any]] {
            let (rig, _) = photoRig()
            rig.door.answers = ["here": answer]
            await hold(rig, "Note, the dog is out back.")
            XCTAssertEqual(rig.bridge.offlineQueue.list().map(\.stopId), ["svc-1"])
        }
        let (rig, _) = photoRig()
        rig.door.trouble = .noSignal
        await hold(rig, "Note, the dog is out back.")
        XCTAssertEqual(rig.bridge.offlineQueue.list().map(\.stopId), ["svc-1"])
    }

    func testAnotherHomeFarFromWhereHeIsIsNotTakenOver() {
        let visit = GlassesCommands.Here.Visit(id: "svc-2", staffId: "s", customerId: "c", customerName: "n", lat: 27.40, lng: -82.40)
        func spot(_ lat: Double, accuracy: Double = 10, ago: TimeInterval = 5) -> CLLocation {
            CLLocation(coordinate: .init(latitude: lat, longitude: -82.40), altitude: 0, horizontalAccuracy: accuracy, verticalAccuracy: 10, timestamp: Date().addingTimeInterval(-ago))
        }
        XCTAssertTrue(GlassesGuardrails.isFar(from: visit, spot: spot(27.41)))
        XCTAssertFalse(GlassesGuardrails.isFar(from: visit, spot: spot(27.401)))
        XCTAssertFalse(GlassesGuardrails.isFar(from: visit, spot: spot(27.41, ago: 600)), "An old position says nothing.")
        XCTAssertFalse(GlassesGuardrails.isFar(from: visit, spot: spot(27.41, accuracy: 900)))
        XCTAssertFalse(GlassesGuardrails.isFar(from: visit, spot: nil))
    }

    // MARK: - Words with no signal

    private func commandsAsked(_ rig: Rig) -> [[String: Any]] { rig.door.asked.filter { $0.door == "command" }.map(\.body) }

    func testWordsWithNoSignalAreKeptAndGoLaterAsHeSaidThem() async throws {
        let rig = rig(stop: "svc-1")
        rig.bridge.commands.kept.mayKeep = true
        rig.door.trouble = .noSignal
        await hold(rig, "Move Shakedown Test to Tuesday")
        await until { rig.mouth.said.contains("I kept it and will send it later.") }
        rig.bridge.setActiveStop(id: "svc-2", label: "Another Home", staffId: "staff-1", customerId: "home-2")
        rig.door.answers = ["command": ["say": "From 2:14 PM, with no signal. Press twice to do it.", "ends": "press", "cardId": "card-1", "cardHash": "hash-1", "keep": true], "press": ["done": true, "say": "Done."]]
        rig.door.trouble = nil
        await until { rig.mouth.said.last == "Press twice to do it." }
        let asked = commandsAsked(rig), first = try XCTUnwrap(asked.first), last = try XCTUnwrap(asked.last)
        XCTAssertNil(first["late"])
        XCTAssertEqual(last["late"] as? Bool, true)
        XCTAssertEqual(last["visitId"] as? String, "svc-1", "The visit of the moment he said it.")
        for key in ["id", "words"] { XCTAssertEqual(first[key] as? String, last[key] as? String) }
        XCTAssertEqual(first["at"] as? Int, last["at"] as? Int)
        XCTAssertFalse(rig.door.asked.contains { $0.door == "press" }, "It never says yes by itself.")
        XCTAssertTrue(rig.bridge.commands.kept.list.isEmpty)
        try? await Task.sleep(nanoseconds: 150_000_000) // the card is said to its end, as in heardTheCard
        rig.bridge.handleCapturePress("doublePress")
        await until { rig.mouth.said.last == "Done." }
        XCTAssertEqual(rig.door.asked.last?.door, "press")
    }

    func testKeptWordsWaitUntilWavesHasFinishedSpeaking() async {
        let rig = rig()
        rig.bridge.commands.kept.mayKeep = true
        rig.door.trouble = .noSignal
        await hold(rig, "What did we use last month")
        await until { rig.mouth.said.contains("I kept it and will send it later.") }
        await finished(rig)
        await until { !rig.bridge.isSpeaking }
        let alert = (1...40).map { "Line \($0)." }
        let reading = Task { await rig.bridge.sayToGlasses(alert) { true } }
        await until { rig.bridge.isSpeaking }
        rig.door.trouble = nil
        rig.door.answers = ["command": ["say": "Fixol.", "keep": true]]
        let said = await reading.value
        XCTAssertEqual(said, alert.count, "A kept command cut the alert short.")
        await until { rig.mouth.said.last == "Fixol." }
        XCTAssertTrue(rig.bridge.commands.kept.list.isEmpty)
    }

    func testNothingIsKeptBeforeWavesSaidThatItMayBe() async {
        let rig = rig()
        rig.door.trouble = .noSignal
        await hold(rig, "Move Shakedown Test to Tuesday")
        await finished(rig)
        XCTAssertEqual(rig.mouth.said.suffix(2), ["No signal.", "That was not sent."])
        XCTAssertTrue(rig.bridge.commands.kept.list.isEmpty)
    }

    func testAnAnswerThatComesAfterIOSTookTheTimeIsShownOnThePhone() async throws {
        let rig = rig()
        rig.bridge.commands.kept.mayKeep = true
        rig.door.takes = 0.5
        rig.door.answers = ["command": Self.card.merging(["keep": true]) { $1 }]
        await hold(rig, "Move Shakedown Test to Tuesday")
        let said = try XCTUnwrap(rig.bridge.commands.kept.list.first)
        rig.bridge.commands.end() // what iOS does at the end of the time
        rig.bridge.commands.outOfTime(said, sos: nil, isKept: true)
        XCTAssertEqual(rig.log.phone, 0)
        await until { rig.log.phone == 1 }
        XCTAssertEqual(rig.log.phone, 1)
        XCTAssertTrue(rig.bridge.commands.kept.list.isEmpty)
        XCTAssertEqual(commandsAsked(rig).count, 1)
        XCTAssertEqual(rig.mouth.said, ["Go ahead."])
    }

    func testAPressIsNeverKept() async {
        let rig = rig()
        rig.bridge.commands.kept.mayKeep = true
        await heardTheCard(rig)
        rig.door.trouble = .noSignal
        rig.bridge.handleCapturePress("doublePress")
        await finished(rig)
        rig.door.trouble = nil
        try? await Task.sleep(nanoseconds: 600_000_000)
        XCTAssertEqual(rig.door.asked.filter { $0.door == "press" }.count, 1)
        XCTAssertTrue(rig.bridge.commands.kept.list.isEmpty)
    }

    func testACommandNamesTheLastPhotoOfItsOwnVisitOnly() async throws {
        let rig = rig(stop: "svc-1")
        rig.door.answers = ["command": ["say": "It waits on your phone.", "ends": "phone"]]
        let photo = try rig.bridge.offlineQueue.enqueue(data: Data([0xFF, 0xD8, 0xFF]), kind: "service_photo", contentType: "image/jpeg", stopId: "svc-1")
        rig.bridge.commands.photoSaved(photo)
        await hold(rig, "That photo is termite tubes on the garage wall")
        await finished(rig)
        XCTAssertEqual(commandsAsked(rig).last?["photoAt"] as? String, photo.createdAtISO)
        rig.bridge.setActiveStop(id: "svc-2", label: "Another Home", staffId: "staff-1", customerId: "home-2")
        await hold(rig, "That photo is the gate")
        await finished(rig)
        XCTAssertNil(commandsAsked(rig).last?["photoAt"], "A photo of another visit.")
        rig.bridge.setActiveStop(id: "svc-1", label: "Test Home", staffId: "staff-1", customerId: "home-1")
        rig.bridge.commands.photoPressed()
        await hold(rig, "That photo is the gate")
        await finished(rig)
        XCTAssertNil(commandsAsked(rig).last?["photoAt"], "A new photo was asked for and did not come.")
    }

    // The phrases of server/tests/glasses-sos.test.js.
    func testWhichWordsCallForHelp() {
        for words in ["SOS", "S.O.S.", "s o s", "Waves, SOS!", "Send an SOS", "SOS, I fell off the ladder", "SOS SOS SOS", "Emergency", "Emergency! Emergency!", "Emergency, help me", "This is an emergency.",
                      "It's an emergency", "I have an emergency", "Call 911", "911", "9-1-1", "Call nine one one now", "Call an ambulance", "Mayday, mayday"] {
            XCTAssertEqual(SpokenSos.read(words), .help, words)
        }
        for words in ["Cancel SOS", "Cancel the SOS, please", "SOS false alarm", "False alarm", "Stand down", "SOS was a mistake", "SOS never mind"] {
            XCTAssertEqual(SpokenSos.read(words), .standDown, words)
        }
        for words in ["Emergency visit for Smith", "Book an emergency wasp visit", "Cancel the emergency visit for Smith", "911 Palm Street", "What is at 911 Palm Street", "Call 911 Palm Street back",
                      "It is not an emergency", "Help", "Never mind", "What does SOS mean", ""] {
            XCTAssertNil(SpokenSos.read(words), words)
        }
    }

    func testOnlyACallForHelpTellsWhereThePhoneIs() async {
        let rig = rig()
        await hold(rig, "SOS")
        await until { self.commandsAsked(rig).count == 1 }
        XCTAssertNil(commandsAsked(rig).last?["place"], "No position yet.")
        await finished(rig)
        rig.bridge.applyLocation(CLLocation(coordinate: CLLocationCoordinate2D(latitude: 27.3364, longitude: -82.5307), altitude: 0,
                                            horizontalAccuracy: 8, verticalAccuracy: 8, timestamp: Date()))
        await hold(rig, "SOS, I fell off the ladder")
        await until { self.commandsAsked(rig).count == 2 }
        let place = commandsAsked(rig).last?["place"] as? [String: Any]
        XCTAssertEqual(place?["lat"] as? Double, 27.3364)
        XCTAssertEqual(place?["lng"] as? Double, -82.5307)
        XCTAssertEqual(place?["accuracy"] as? Double, 8)
        XCTAssertNotNil(place?["at"] as? Int)
        await finished(rig)
        for words in ["Cancel the SOS", "What is next"] {
            let before = commandsAsked(rig).count
            await hold(rig, words)
            await until { self.commandsAsked(rig).count == before + 1 }
            XCTAssertNil(commandsAsked(rig).last?["place"], words)
            await finished(rig)
        }
    }

    func testACallForHelpThatDidNotGoOutIsSaidPlainlyAndNeverKept() async {
        let not = "The office was not alerted.", unsure = "I cannot tell if the office was alerted.", call = "If this is an emergency, call 911 yourself now."
        for (trouble, line) in [(GlassesCommands.Trouble.noSignal, not), (.noAnswer, unsure), (.refused(status: 404, say: nil), not), (.refused(status: 409, say: "That came too late. Say it again."), not),
                                (.refused(status: 429, say: "That did not work."), not), (.refused(status: 500, say: nil), unsure)] {
            let rig = rig()
            rig.bridge.commands.kept.mayKeep = true
            rig.door.trouble = trouble
            await hold(rig, "SOS, I fell off the ladder")
            await until { rig.mouth.said.last == call }
            XCTAssertEqual(rig.mouth.said.suffix(2), [line, call])
            XCTAssertTrue(rig.bridge.commands.kept.list.isEmpty)
            try? await Task.sleep(nanoseconds: 500_000_000)
            XCTAssertEqual(commandsAsked(rig).count, 1, "It is not sent again by itself.")
        }
    }

    func testAnUnheardCallForHelpIsShownAndAnOrdinaryEmergencyVisitIsKept() async {
        let rig = rig()
        rig.bridge.commands.kept.mayKeep = true
        rig.door.trouble = .noSignal
        rig.door.takes = 0.3
        await hold(rig, "Call 911")
        rig.log.onCall = true
        await until { !rig.log.sos.isEmpty }
        XCTAssertEqual(rig.log.sos, [WavesLine.sosNoSignal])
        rig.log.onCall = false
        await hold(rig, "Emergency visit for Shakedown Test")
        await until { rig.mouth.said.contains("I kept it and will send it later.") }
        XCTAssertEqual(rig.bridge.commands.kept.list.count, 1)
    }

    func testKeptWordsWaitWhileHeCannotHearAndASignOutErasesThem() async {
        let rig = rig()
        rig.bridge.commands.kept.mayKeep = true
        rig.door.trouble = .noSignal
        await hold(rig, "Move Shakedown Test to Tuesday")
        await until { rig.mouth.said.contains("I kept it and will send it later.") }
        await finished(rig)
        rig.log.onCall = true
        let before = commandsAsked(rig).count
        rig.door.trouble = nil
        try? await Task.sleep(nanoseconds: 600_000_000)
        XCTAssertEqual(commandsAsked(rig).count, before)
        XCTAssertEqual(rig.bridge.commands.kept.list.count, 1)
        rig.bridge.commands.setPass(nil)
        XCTAssertTrue(rig.bridge.commands.kept.list.isEmpty)
        XCTAssertFalse(rig.bridge.commands.kept.mayKeep)
    }

    func testALockedIPhoneSendsItsPhotosToTheirOwnVisitsAndForgetsThem() async {
        let (rig, photos) = photoRig()
        keep(rig, "svc-1")
        keep(rig, "svc-2")
        _ = try? rig.bridge.offlineQueue.enqueue(data: Data("note".utf8), kind: "house_note", contentType: "text/plain", stopId: "svc-1")
        rig.bridge.commands.sendPhotos()
        await until { rig.bridge.offlineQueue.list().count == 1 }
        XCTAssertEqual(rig.bridge.offlineQueue.list().map(\.kind), ["house_note"])
        XCTAssertEqual(photos.sent.map(\.path), ["/api/glasses/photo", "/api/glasses/photo"])
        XCTAssertTrue(photos.sent[0].query?.hasPrefix("visitId=svc-1&takenAt=20") == true)
        XCTAssertTrue(photos.sent[1].query?.hasPrefix("visitId=svc-2&") == true)
    }

    func testAPhotoStaysOnTheIPhoneWithNoSignalAndGoesWithTheNextCommand() async {
        let (rig, photos) = photoRig()
        photos.trouble = .noSignal
        keep(rig, "svc-1")
        rig.bridge.commands.sendPhotos()
        try? await Task.sleep(nanoseconds: 200_000_000)
        XCTAssertEqual(rig.bridge.offlineQueue.list().map(\.status), ["saved_local"])
        photos.trouble = nil
        rig.door.answers = ["command": ["say": "Fine."]]
        await hold(rig, "What is the gate code")
        await finished(rig)
        await until { rig.bridge.offlineQueue.list().isEmpty }
        XCTAssertEqual(photos.sent.count, 1)
    }

    func testARefusedPhotoWaitsForThePageAndTheNextOneGoes() async {
        let (rig, photos) = photoRig()
        photos.refuses = "svc-1"
        keep(rig, "svc-1")
        keep(rig, "svc-2")
        rig.bridge.commands.sendPhotos()
        await until { photos.sent.count == 1 && rig.bridge.offlineQueue.list().count == 1 }
        XCTAssertEqual(rig.bridge.offlineQueue.list().map(\.stopId), ["svc-1"])
        XCTAssertEqual(rig.bridge.offlineQueue.list().map(\.status), ["failed"])
    }

    func testTheOpenPageAndAnIPhoneWithoutAPassSendNothingFromHere() async {
        for (rig, photos) in [photoRig(pageIsOpen: true), photoRig(pass: nil)] {
            keep(rig, "svc-1")
            rig.bridge.commands.sendPhotos()
            try? await Task.sleep(nanoseconds: 150_000_000)
            XCTAssertTrue(photos.sent.isEmpty)
            XCTAssertEqual(rig.bridge.offlineQueue.list().map(\.status), ["saved_local"])
        }
    }

    func testWithoutAPassAHoldIsAHouseNoteAsBefore() async {
        let rig = rig(stop: "svc-1", pass: nil)
        await hold(rig, "Move Shakedown Test to Tuesday")
        XCTAssertTrue(rig.door.asked.isEmpty)
        XCTAssertEqual(rig.bridge.offlineQueue.list().map(\.kind), ["house_note"])
        let none = self.rig(pass: nil)
        await hold(none, "Anything")
        XCTAssertEqual(none.ears.starts, 0, "And it needs an open visit.")
    }

    func testACommandNeedsNoVisitAndTheAnswerIsSaid() async {
        let rig = rig()
        rig.door.answers = ["command": ["say": "It will rain at 3. Dry after 5."]]
        await hold(rig, "Will it rain today")
        XCTAssertTrue(rig.bridge.isBusyForAlerts, "No alert starts before the answer.")
        await finished(rig)
        XCTAssertEqual(rig.mouth.said, ["Go ahead.", "It will rain at 3.", "Dry after 5."])
        let asked = rig.door.asked.first
        XCTAssertEqual(asked?.door, "command")
        XCTAssertEqual(asked?.body["words"] as? String, "Will it rain today")
        XCTAssertNil(asked?.body["visitId"])
        XCTAssertNotNil(UUID(uuidString: asked?.body["id"] as? String ?? ""))
        XCTAssertEqual(Double(asked?.body["at"] as? Int ?? 0) / 1000, Date().timeIntervalSince1970, accuracy: 30)
        XCTAssertEqual(rig.log.phone, 0)
        XCTAssertTrue(rig.bridge.offlineQueue.list().isEmpty)
        XCTAssertFalse(rig.bridge.isBusyForAlerts)
    }

    func testTheWordNoteMakesANoteAndTheOpenVisitGoesAlongWithACommand() async {
        let rig = rig(stop: "svc-1")
        rig.door.answers = ["command": ["say": "Fine."]]
        await hold(rig, "Note, the dog is out back.")
        XCTAssertEqual(rig.bridge.offlineQueue.list().map(\.stopId), ["svc-1"])
        XCTAssertEqual(rig.bridge.offlineQueue.list().first?.toPayload()["takenBy"] as? String, "staff-1")
        XCTAssertTrue(rig.door.asked.isEmpty)
        await hold(rig, "What is the gate code")
        await finished(rig)
        XCTAssertEqual(rig.door.asked.first?.body["visitId"] as? String, "svc-1")
        let away = self.rig()
        await hold(away, "Note, the dog is out back.")
        XCTAssertTrue(away.door.asked.isEmpty)
        XCTAssertTrue(away.log.failures.last?.contains("No visit is started") == true)
    }

    // A hold can wait behind a photo. Here the visit changes before its turn comes.
    func testAVisitThatChangedBeforeTheHoldHadItsTurnGetsNoNoteAndNoCommand() async {
        let rig = rig(stop: "svc-1")
        rig.door.answers = ["command": ["say": "Fine."]]
        for words in ["Note, the dog is out back.", "What is the gate code"] {
            rig.bridge.setActiveStop(id: "svc-1", label: "Test Home", staffId: "staff-1", customerId: "home-1")
            rig.ears.words = words
            rig.bridge.handleCapturePress("hold")
            rig.bridge.setActiveStop(id: "svc-2", label: "Next Home", staffId: "staff-1", customerId: "home-2")
            await until { !rig.bridge.isTakingNote }
            await finished(rig)
        }
        XCTAssertTrue(rig.bridge.offlineQueue.list().isEmpty)
        XCTAssertTrue(rig.log.failures.last?.contains("You are away from the open visit") == true)
        XCTAssertEqual(rig.door.asked.count, 1)
        XCTAssertNil(rig.door.asked.first?.body["visitId"])
    }

    func testANoteForSomebodyGoesToWavesAndNeverToTheOpenVisit() async {
        for words in ["House note for Robert Fielding, the dog bites", "Note for Robert Fielding the dog bites", "home note on Robert Fielding's place, the dog bites"] {
            let rig = rig(stop: "svc-1")
            rig.door.answers = ["command": ["say": "Fine."]]
            await hold(rig, words)
            await finished(rig)
            XCTAssertTrue(rig.bridge.offlineQueue.list().isEmpty, words)
            XCTAssertEqual(rig.door.asked.first?.body["words"] as? String, words)
        }
        for words in ["Note, the dog is out back", "Note the gate sticks", "note. On the left is a wasp nest"] { XCTAssertTrue(HouseNotes.isForTheOpenVisit(words), words) }
        XCTAssertFalse(HouseNotes.isForTheOpenVisit("Notebook"))
    }

    func testScratchThatAndAMisheardNoteAreForTheNoteUntilACommandCameInBetween() async {
        let rig = rig(stop: "svc-1")
        rig.door.answers = ["command": ["say": "Which visit?"]]
        await hold(rig, "No the dog is out back")
        await hold(rig, "Scratch that")
        XCTAssertEqual(rig.bridge.offlineQueue.list().map(\.kind), ["house_note", "house_note_scratch"])
        XCTAssertTrue(rig.door.asked.isEmpty)
        await hold(rig, "Note, the gate sticks")
        for words in ["Cancel Shakedown Test", "No, the second one", "Scratch that"] {
            await hold(rig, words)
            await finished(rig)
        }
        XCTAssertEqual(rig.door.asked.map { $0.body["words"] as? String }, ["Cancel Shakedown Test", "No, the second one", "Scratch that"])
        XCTAssertEqual(rig.bridge.offlineQueue.list().count, 3)
    }

    func testHalfASentenceIsNoCommand() async {
        let rig = rig()
        rig.mouth.onSentence = { if $0 == WavesLine.goAhead { Task { await self.until { !rig.mouth.isTalking }; try? await Task.sleep(nanoseconds: 100_000_000); rig.ears.talkNow(); rig.ears.failed = true; rig.ears.isListening = false } } }
        await hold(rig, "Move Shakedown Test to")
        XCTAssertTrue(rig.door.asked.isEmpty)
        XCTAssertEqual(rig.log.failures, [HouseNotes.nothingRan(.brokeOff)])
    }

    func testANoteNeedsASignedInPerson() async {
        let rig = rig(stop: "svc-1")
        rig.bridge.setActiveStop(id: "svc-1", label: "Test Home", staffId: nil, customerId: "home-1")
        await hold(rig, "Note, the dog is out back.")
        XCTAssertTrue(rig.bridge.offlineQueue.list().isEmpty)
        XCTAssertEqual(rig.log.failures, [HouseNotes.Failure.notSignedIn.rawValue])
    }

    func testPressTwiceIsTheYesToTheCardHeHeard() async {
        let rig = rig()
        await heardTheCard(rig)
        XCTAssertTrue(rig.bridge.isBusyForAlerts, "No alert talks while the yes is open.")
        rig.bridge.handleCapturePress("doublePress")
        await finished(rig)
        XCTAssertEqual(rig.door.asked.map(\.door), ["command", "press"])
        XCTAssertEqual(rig.door.asked.last?.body as? [String: String], ["cardId": "card-1", "cardHash": "hash-1"])
        XCTAssertEqual(rig.door.asked.last?.within, 5)
        XCTAssertEqual(rig.mouth.said.last, "Done.")
        XCTAssertEqual(rig.log.doublePresses, 0)
        XCTAssertEqual(rig.log.phone, 0)
        rig.bridge.handleCapturePress("doublePress")
        XCTAssertEqual(rig.log.doublePresses, 1, "After that it reads the last alert again.")
        XCTAssertEqual(rig.door.asked.count, 2)
    }

    func testALateDoublePressIsNoYes() async {
        let rig = rig()
        await heardTheCard(rig)
        await finished(rig)
        rig.bridge.handleCapturePress("doublePress")
        XCTAssertEqual(rig.log.doublePresses, 1)
        XCTAssertEqual(rig.door.asked.map(\.door), ["command"])
        XCTAssertEqual(rig.log.phone, 1, "The card waits on the phone.")
    }

    func testAPhotoACallDrivingAHandOffAndANewHoldEndTheYes() async {
        let ends: [(String, (Rig) -> Void)] = [
            ("photo", { $0.bridge.handleCapturePress("shortPress") }),
            ("photo in the page's window", { $0.bridge.photoWindowOpen = true; $0.bridge.isAppInFront = { true }; $0.bridge.handleCapturePress("shortPress") }),
            ("call", { $0.log.onCall = true }), ("driving", { $0.bridge.applySpeed(12) }),
            ("hand-off", { $0.bridge.pauseForHandoff() }), ("sign-out", { $0.bridge.signOut() }), ("hold", { $0.bridge.handleCapturePress("hold") }),
        ]
        for (name, end) in ends {
            let rig = rig()
            await heardTheCard(rig)
            end(rig)
            try? await Task.sleep(nanoseconds: 200_000_000)
            rig.log.onCall = false
            rig.bridge.handleCapturePress("doublePress")
            try? await Task.sleep(nanoseconds: 50_000_000)
            XCTAssertFalse(rig.door.asked.contains { $0.door == "press" }, name)
        }
    }

    func testACardThatWasNotSaidToItsEndCannotBeConfirmedByAPress() async {
        let rig = rig()
        rig.mouth.onSentence = { [ears = rig.ears] in
            if $0 == WavesLine.goAhead { ears.talk() }
            if $0.hasPrefix("Shakedown") { rig.log.onCall = true }
        }
        rig.door.answers = ["command": Self.card]
        await hold(rig, "Move Shakedown Test to Tuesday")
        await finished(rig)
        rig.log.onCall = false
        rig.bridge.handleCapturePress("doublePress")
        XCTAssertEqual(rig.door.asked.map(\.door), ["command"])
        XCTAssertEqual(rig.log.phone, 1)
    }

    func testAnAnswerForThePhoneShowsOneNotificationAndTakesNoYes() async {
        let rig = rig()
        rig.door.answers = ["command": ["say": "The rest is on your phone.", "ends": "phone", "cardId": "card-1", "cardHash": "hash-1"]]
        await hold(rig, "Cancel Shakedown Test")
        await finished(rig)
        XCTAssertEqual(rig.log.phone, 1)
        rig.bridge.handleCapturePress("doublePress")
        XCTAssertEqual(rig.door.asked.count, 1)
        XCTAssertEqual(rig.log.doublePresses, 1)
    }

    func testAYesThatGetsNoAnswerIsNotTriedAgain() async {
        let rig = rig()
        await heardTheCard(rig)
        rig.door.trouble = .noAnswer
        rig.bridge.handleCapturePress("doublePress")
        await finished(rig)
        XCTAssertEqual(rig.mouth.said.suffix(2), ["I could not check that.", "Look at your phone."])
        XCTAssertEqual(rig.door.asked.count, 2)
        XCTAssertEqual(rig.log.phone, 1)
    }

    func testWhatGoesWrongIsSaid() async {
        for (trouble, line) in [(GlassesCommands.Trouble.noSignal, WavesLine.noSignal), (.noAnswer, WavesLine.noAnswer), (.refused(status: 500, say: nil), WavesLine.noAnswer),
                                (.refused(status: 401, say: "Commands are off. Open Waves on your phone and turn them on."), "Commands are off. Open Waves on your phone and turn them on.")] {
            let rig = rig()
            rig.door.trouble = trouble
            await hold(rig, "Will it rain today")
            await finished(rig)
            XCTAssertEqual(rig.mouth.said, ["Go ahead."] + WavesVoice.sentences(line))
            XCTAssertTrue(rig.bridge.commands.isOn, "A dead pass stays, so his next command does not become a house note.")
            XCTAssertTrue(rig.bridge.offlineQueue.list().isEmpty, "The words are forgotten.")
        }
        let off = rig()
        off.door.trouble = .refused(status: 404, say: nil)
        await hold(off, "Will it rain today")
        await finished(off)
        XCTAssertEqual(off.mouth.said.last, WavesLine.commandsOff)
        XCTAssertFalse(off.bridge.commands.isOn, "Switched off in Waves: a hold is a house note again.")
    }

    func testASlowAnswerSaysOneMoment() async {
        let rig = rig()
        rig.bridge.commands.momentAfter = 0.1
        rig.door.takes = 0.4
        rig.door.answers = ["command": ["say": "Four stops left."]]
        await hold(rig, "What is left today")
        await finished(rig)
        XCTAssertEqual(rig.mouth.said, ["Go ahead.", "One moment.", "Four stops left."])
        XCTAssertEqual(rig.door.asked.first?.within, 25)
    }

    func testAHoldWhileWavesWorksStartsOverAndTheOldAnswerIsNotSaid() async {
        let rig = rig()
        rig.door.takes = 0.5
        rig.door.answers = ["command": ["say": "Old answer."]]
        await hold(rig, "First")
        rig.door.answers = ["command": ["say": "New answer."]]
        await hold(rig, "Second")
        await finished(rig)
        try? await Task.sleep(nanoseconds: 300_000_000)
        XCTAssertEqual(rig.mouth.said, ["Go ahead.", "Go ahead.", "New answer."])
    }

    func testSilentWhileDrivingAndInACall() async {
        for start in [{ (rig: Rig) in rig.bridge.applySpeed(12) }, { $0.log.onCall = true }] {
            let rig = rig()
            start(rig)
            await hold(rig, "Will it rain today")
            XCTAssertEqual(rig.ears.starts, 0)
            XCTAssertEqual(rig.mouth.said, [])
        }
        let leaving = rig()
        leaving.door.takes = 0.2
        leaving.door.answers = ["command": ["say": "Four stops left."]]
        await hold(leaving, "What is left today")
        leaving.bridge.applySpeed(12)
        await finished(leaving)
        XCTAssertEqual(leaving.mouth.said, ["Go ahead."])
        XCTAssertEqual(leaving.log.phone, 1)
    }

    func testSignOutForgetsThePass() {
        let rig = rig()
        XCTAssertTrue(rig.bridge.commands.isOn)
        rig.bridge.signOut()
        XCTAssertFalse(rig.bridge.commands.isOn)
    }
}
