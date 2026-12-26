import SwiftUI
import WebKit

// The admin page's bridge messages for the customer hand-off (Book at the
// Table). PortalCoordinator passes these to `handle`; every other message stays
// in PortalView. The customer's own messages are in CustomerHandoff.swift.
//
//   { type: 'capabilities', requestId }  -> 'wavesadmin:capabilities'
//        { requestId, capabilities: ['handoffOpen'] }
//        (capabilities: [] on an iPhone that cannot ask for Face ID, Touch ID
//        or the passcode, e.g. no passcode set: nothing could end a hand-off)
//   { type: 'handoffOpen', requestId, url, firstName } -> 'wavesadmin:handoff'
//        { requestId, status: 'ended' }
//        | { requestId, status: 'failed', message }
//      url is the portal's own /secure/<token>?handoff=1 page. The app shows
//      it full screen in an isolated web view (no admin sign-in) until the
//      owner hands back with Face ID. It answers once, when that ends.
//
// Each request gets exactly one answer, in the web view that asked.
@MainActor
final class NativeBridge {
    static let messageTypes: Set<String> = [
        "capabilities", "handoffOpen",
        "glassesStatus", "glassesPair", "glassesSpeak", "glassesStopSpeaking",
        "glassesCapturePhoto", "glassesStartClip", "glassesStopClip",
        "glassesStartVoice", "glassesStopVoice", "glassesMockPair",
        "glassesSetInCase", "glassesSetActiveStop", "glassesSetPhotoWindow", "glassesClearLastSeen", "glassesAllowNotes", "glassesSetPass", "glassesAlerts",
        "glassesConsumeVoiceCommand",
        "glassesQueueList", "glassesQueueRead", "glassesQueueMarkStatus", "glassesQueueDelete",
    ]
    static let capabilities = ["handoffOpen"]

    static let capabilitiesEvent = "wavesadmin:capabilities"
    static let handoffEvent = "wavesadmin:handoff"
    static let glassesEvent = "wavesadmin:glasses"

    private let lock: HandoffLock
    // Owns the shared busy state: app.cardSaveOpen is true from the moment a
    // save opens until it ends, whatever the outcome.
    private let app: AppState
    private let glasses: GlassesBridge
    private weak var portalPage: WKWebView?
    private var saveCardController: UIViewController?
    private var customerHandoff: CustomerHandoff?
    private var pendingClipQueueMeta: (token: Int, kind: String, stopId: String?, note: String?)?
    private var clipMetaSeq = 0

    init(lock: HandoffLock? = nil, app: AppState, glasses: GlassesBridge = .shared) {
        self.lock = lock ?? HandoffLock.shared
        self.app = app
        self.glasses = glasses
        self.glasses.onHardwareEvent = { [weak self] detail in
            guard let self, !self.lock.isActive else { return }
            Self.dispatch(Self.glassesEvent, detail, requestId: nil, to: self.portalPage)
        }
        self.glasses.canDeliverLiveVoiceEvent = { [weak self] in self.map { !$0.lock.isActive && $0.portalPage?.url != nil } ?? false }
    }

    func attachPortalPage(_ page: WKWebView) {
        portalPage = page
        glasses.resumePassiveListenersIfConnected()
    }

    func signOut() {
        pendingClipQueueMeta = nil
        glasses.signOut()
    }

    func handle(_ body: [String: Any], from page: WKWebView) {
        let requestId = body["requestId"] as? String
        switch body["type"] as? String {
        case "capabilities":
            // A freshly loaded page has no photo window open.
            glasses.photoWindowOpen = false
            var offered = HandoffLock.ownerCheckAvailable() ? Self.capabilities : []
            if glasses.isSDKConfigured {
                glasses.resumePassiveListenersIfConnected()
                offered.append("glasses")
                offered.append("glassesOfflineQueue")
                offered.append("glassesStopPhotos")
                offered.append("glassesCommands")
                offered.append("glassesAlerts")
            }
            Self.dispatch(Self.capabilitiesEvent, ["capabilities": offered], requestId: requestId, to: page)
        case "handoffOpen":
            openHandoff(body, requestId: requestId, from: page)
        case let t? where t.hasPrefix("glasses"):
            handleGlasses(type: t, body: body, requestId: requestId, from: page)
        default:
            break
        }
    }

    // MARK: - Meta AI glasses bridge

    private func handleGlasses(type: String, body: [String: Any], requestId: String?, from page: WKWebView) {
        portalPage = page
        func reply(_ detail: [String: Any]) {
            Self.dispatch(Self.glassesEvent, detail, requestId: requestId, to: page)
        }
        guard !lock.isActive else {
            return reply(["status": "failed", "action": type, "message": "Glasses are paused during customer hand-off."])
        }
        glasses.resumePassiveListenersIfConnected()
        switch type {
        case "glassesStatus":
            var d = glasses.statusPayload(); d["status"] = "ok"; d["action"] = type; reply(d)
        case "glassesPair":
            Task {
                do {
                    var answer: [String: Any] = ["status": "ok", "action": type]
                    answer["message"] = try await glasses.startRegistration()
                    reply(answer)
                }
                catch { reply(["status": "failed", "action": type, "message": error.localizedDescription]) }
            }
        case "glassesAllowNotes":
            glasses.houseNotes.microphone.ask()
            reply(["status": "ok", "action": type])
        case "glassesSetPass":
            glasses.commands.setPass(body["pass"] as? String)
            reply(["status": "ok", "action": type])
        case "glassesAlerts":
            let alert = (body["alert"] as? String).flatMap(GlassesAlert.init(rawValue:)), on = body["on"] as? Bool
            guard body["alert"] == nil || (alert != nil && on != nil) else { return reply(["status": "failed", "action": type]) }
            reply(["status": "ok", "action": type, "alerts": glasses.alertChoices(turning: alert, on: on ?? true)])
        case "glassesSpeak":
            let privateOnly = (body["privateOnly"] as? Bool) ?? true
            let ok = glasses.speak((body["text"] as? String) ?? "", privateOnly: privateOnly)
            var d: [String: Any] = ["status": ok ? "ok" : "failed", "action": type]
            if !ok, let reason = glasses.lastSpeechBlockReason { d["message"] = reason }
            reply(d)
        case "glassesConsumeVoiceCommand":
            var d: [String: Any] = ["status": "ok", "action": type]
            if let cmd = glasses.consumePendingVoiceCommand() { d["command"] = cmd }
            reply(d)
        case "glassesStopSpeaking":
            glasses.stopSpeaking(); reply(["status": "ok", "action": type])
        case "glassesCapturePhoto":
            let queueKind = (body["queueKind"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let stopId = (body["stopId"] as? String) ?? glasses.activeStopId
            let note = body["note"] as? String
            Task {
                do {
                    let jpg = try await glasses.capturePhoto()
                    var d: [String: Any] = ["status": "ok", "action": type, "contentType": "image/jpeg", "dataBase64": jpg.base64EncodedString()]
                    if let queueKind, !queueKind.isEmpty {
                        do {
                            let entry = try glasses.offlineQueue.enqueue(data: jpg, kind: queueKind, contentType: "image/jpeg", stopId: stopId, note: note)
                            d["queuedItem"] = entry.toPayload()
                            glasses.notifyQueueChanged()
                        } catch { d["queueError"] = error.localizedDescription }
                    }
                    reply(d)
                } catch { reply(["status": "failed", "action": type, "message": error.localizedDescription]) }
            }
        case "glassesStartClip":
            let maxSec = (body["maxSeconds"] as? NSNumber)?.doubleValue
            let resolution = body["resolution"] as? String
            let backgroundSafe = (body["backgroundSafeHEVC"] as? Bool) ?? false
            let queueKind = (body["queueKind"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            clipMetaSeq += 1
            let token = clipMetaSeq
            let clipMeta: (token: Int, kind: String, stopId: String?, note: String?)? = (queueKind?.isEmpty == false)
                ? (token: token, kind: queueKind!, stopId: (body["stopId"] as? String) ?? glasses.activeStopId, note: body["note"] as? String)
                : nil
            Task {
                do {
                    try await glasses.startSilentClip(maxSeconds: maxSec, resolution: resolution, backgroundSafeHEVC: backgroundSafe) { [weak self, weak page] res in
                        if self?.pendingClipQueueMeta?.token == token { self?.pendingClipQueueMeta = nil }
                        switch res {
                        case .success(let clip):
                            var d: [String: Any] = [
                                "event": "clipFinished", "status": "ok", "contentType": "video/mp4",
                                "durationMs": clip.durationMs, "dataBase64": clip.data.base64EncodedString(),
                            ]
                            if let self, let alreadyQueued = self.glasses.consumeLastSafetyFlushedItem() {
                                d["queuedItem"] = alreadyQueued.toPayload()
                            } else if let self, let meta = clipMeta {
                                do {
                                    let entry = try self.glasses.offlineQueue.enqueue(data: clip.data, kind: meta.kind, contentType: "video/mp4", durationMs: clip.durationMs, stopId: meta.stopId, note: meta.note)
                                    d["queuedItem"] = entry.toPayload()
                                    self.glasses.notifyQueueChanged()
                                } catch { d["queueError"] = error.localizedDescription }
                            }
                            Self.dispatch(Self.glassesEvent, d, requestId: nil, to: page)
                        case .failure(let err):
                            Self.dispatch(Self.glassesEvent, ["event": "clipFinished", "status": "failed", "message": err.localizedDescription], requestId: nil, to: page)
                        }
                    }
                    pendingClipQueueMeta = clipMeta
                    reply(["status": "ok", "action": type])
                } catch {
                    reply(["status": "failed", "action": type, "message": error.localizedDescription])
                }
            }
        case "glassesStopClip":
            let meta = pendingClipQueueMeta
            pendingClipQueueMeta = nil
            Task {
                do {
                    let clip = try await glasses.stopSilentClip()
                    var d: [String: Any] = ["status": "ok", "action": type, "contentType": "video/mp4", "durationMs": clip.durationMs, "dataBase64": clip.data.base64EncodedString()]
                    if let meta {
                        do {
                            let entry = try glasses.offlineQueue.enqueue(data: clip.data, kind: meta.kind, contentType: "video/mp4", durationMs: clip.durationMs, stopId: meta.stopId, note: meta.note)
                            d["queuedItem"] = entry.toPayload()
                            glasses.notifyQueueChanged()
                        } catch { d["queueError"] = error.localizedDescription }
                    }
                    reply(d)
                } catch { reply(["status": "failed", "action": type, "message": error.localizedDescription]) }
            }
        case "glassesStartVoice":
            Task {
                do {
                    try await glasses.startSoloVoice { [weak page] res in
                        switch res {
                        case .success(let v):
                            Self.dispatch(Self.glassesEvent, [
                                "event": "voiceFinished", "status": "ok", "contentType": "audio/mp4",
                                "durationSeconds": v.durationSeconds, "dataBase64": v.data.base64EncodedString(),
                            ], requestId: nil, to: page)
                        case .failure(let err):
                            Self.dispatch(Self.glassesEvent, ["event": "voiceFinished", "status": "failed", "message": err.localizedDescription], requestId: nil, to: page)
                        }
                    }
                    reply(["status": "ok", "action": type])
                } catch { reply(["status": "failed", "action": type, "message": error.localizedDescription]) }
            }
        case "glassesStopVoice":
            do {
                let v = try glasses.stopSoloVoice()
                reply(["status": "ok", "action": type, "contentType": "audio/mp4", "durationSeconds": v.durationSeconds, "dataBase64": v.data.base64EncodedString()])
            } catch { reply(["status": "failed", "action": type, "message": error.localizedDescription]) }
        case "glassesMockPair":
            #if DEBUG
            do {
                var d = try glasses.mockPair(modelName: (body["model"] as? String) ?? "adventurer")
                d["status"] = "ok"; d["action"] = type; reply(d)
            } catch { reply(["status": "failed", "action": type, "message": error.localizedDescription]) }
            #else
            reply(["status": "failed", "action": type, "message": "Mock pairing is debug-only."])
            #endif
        case "glassesSetInCase":
            glasses.setInTruckCase((body["inCase"] as? Bool) ?? true)
            var d = glasses.statusPayload(); d["status"] = "ok"; d["action"] = type; reply(d)
        case "glassesSetActiveStop":
            glasses.setActiveStop(
                id: body["stopId"] as? String, label: body["stopLabel"] as? String,
                staffId: body["staffId"] as? String, customerId: body["customerId"] as? String,
                isLastOfDay: body["isLastOfDay"] as? Bool ?? false
            )
            reply(["status": "ok", "action": type])
        case "glassesSetPhotoWindow":
            glasses.photoWindowOpen = (body["open"] as? Bool) ?? false
            reply(["status": "ok", "action": type])
        case "glassesClearLastSeen":
            glasses.clearLastSeenPin()
            var d = glasses.statusPayload(); d["status"] = "ok"; d["action"] = type; reply(d)
        case "glassesQueueList":
            reply(["status": "ok", "action": type, "pendingCount": glasses.offlineQueue.pendingCount, "items": glasses.offlineQueue.list().map { $0.toPayload() }])
        case "glassesQueueRead":
            guard let id = body["id"] as? String, !id.isEmpty else {
                return reply(["status": "failed", "action": type, "message": "Queue item id is required."])
            }
            do {
                let (entry, data) = try glasses.offlineQueue.readData(id: id)
                reply(["status": "ok", "action": type, "item": entry.toPayload(), "contentType": entry.contentType, "dataBase64": data.base64EncodedString()])
            } catch { reply(["status": "failed", "action": type, "message": error.localizedDescription]) }
        case "glassesQueueMarkStatus":
            guard let id = body["id"] as? String, let status = body["status"] as? String,
                  let updated = glasses.offlineQueue.markStatus(id: id, status: status, errorMessage: body["error"] as? String) else {
                return reply(["status": "failed", "action": type, "message": "Unknown queue item or invalid status."])
            }
            glasses.notifyQueueChanged()
            reply(["status": "ok", "action": type, "item": updated.toPayload(), "pendingCount": glasses.offlineQueue.pendingCount])
        case "glassesQueueDelete":
            guard let id = body["id"] as? String, glasses.offlineQueue.remove(id: id) else {
                return reply(["status": "failed", "action": type, "message": "Queued capture not found."])
            }
            glasses.notifyQueueChanged()
            reply(["status": "ok", "action": type, "pendingCount": glasses.offlineQueue.pendingCount])
        default:
            break
        }
    }

    // MARK: - Customer hand-off

    private func openHandoff(_ body: [String: Any], requestId: String?, from page: WKWebView) {
        func failed(_ message: String) {
            Self.dispatch(Self.handoffEvent, ["status": "failed", "message": message], requestId: requestId, to: page)
        }
        if customerHandoff != nil || app.cardSaveOpen || app.flow.isActive {
            return failed("A payment or a hand-off is already open in Waves Admin. Finish it first.")
        }
        guard HandoffLock.ownerCheckAvailable() else {
            return failed("Set a passcode on this iPhone first. Waves Admin asks for Face ID or the passcode to take the phone back.")
        }
        guard let link = body["url"] as? String, let checked = CustomerHandoff.validate(link) else {
            return failed("This card link is not valid. Start again from the booking page.")
        }
        let name = String(((body["firstName"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).prefix(40))
        let handoff = CustomerHandoff(
            url: checked.url, secureToken: checked.token, firstName: name, requestId: requestId, adminPage: page,
            app: app, lock: lock,
            runSaveCard: { [weak self] token, onOutcome in self?.runSaveCard(token: token, onOutcome: onOutcome) },
            onEnded: { [weak self, weak page] detail in
                self?.customerHandoff = nil
                self?.glasses.resumePassiveListenersIfConnected()
                Self.dispatch(Self.handoffEvent, detail, requestId: requestId, to: page)
            }
        )
        guard handoff.present() else {
            return failed("Waves Admin could not open the card screen. Try again.")
        }
        pendingClipQueueMeta = nil
        glasses.pauseForHandoff()
        customerHandoff = handoff
    }

    // MARK: - Save card

    // Opens the save screen and runs one save. `onOutcome` runs when the save
    // ends, before the "Card saved" screen closes. A busy or unopenable screen
    // ends at once with a failed outcome. Everything that starts the save
    // happens before this returns, so the busy guard is set on the same turn.
    private func runSaveCard(token: String, onOutcome: @escaping (SaveCardSession.Outcome) -> Void) {
        // One save at a time, and never over an open payment.
        if app.cardSaveOpen || app.flow.isActive {
            let busy = app.cardSaveOpen ? AppState.cardSaveOpenMessage : "A payment is open in Waves Admin. Finish it first."
            return onOutcome(.failed(busy))
        }
        let session = SaveCardSession()
        let controller = UIHostingController(rootView: SaveCardView(session: session))
        // The Waves look is light by design; dark mode would fight the glass.
        controller.overrideUserInterfaceStyle = .light
        // Closed only by this flow ending: a swipe must not strand the request.
        controller.isModalInPresentation = true
        guard present(controller) else {
            return onOutcome(.failed("Waves Admin could not open the card screen. Try again."))
        }
        app.cardSaveOpen = true
        saveCardController = controller
        // Connect the reader while the link is checked.
        TerminalManager.shared.prepare()
        Task { [weak self] in
            let outcome = await session.run(token: token)
            onOutcome(outcome)
            if case .succeeded = outcome {
                // Hold "Card saved" a moment, then close the screen.
                try? await Task.sleep(nanoseconds: 1_300_000_000)
            }
            self?.finishSaveCard()
        }
    }

    private func finishSaveCard() {
        saveCardController?.dismiss(animated: true)
        saveCardController = nil
        app.cardSaveOpen = false
    }

    // MARK: - Helpers

    private func present(_ controller: UIViewController) -> Bool {
        guard let top = TopViewController.current(), !top.isBeingDismissed, !top.isBeingPresented else { return false }
        top.present(controller, animated: true)
        return true
    }

    // A CustomEvent on a web view's window, only while it shows a portal page.
    static func dispatch(_ event: String, _ detail: [String: Any], requestId: String?, to page: WKWebView?) {
        guard let page, let url = page.url, Portal.isPortal(url) else { return }
        var detail = detail
        if let requestId { detail["requestId"] = requestId }
        page.callAsyncJavaScript(
            "window.dispatchEvent(new CustomEvent(name, { detail }));",
            arguments: ["name": event, "detail": detail],
            in: nil,
            in: .page,
            completionHandler: nil
        )
    }

    // MARK: - A save-card link from outside the app

    // wavespay://save-card from Safari or another app never starts a save: the
    // link carries no page to answer, so the owner is told where to start.
    static func showOpenFromAppNotice(retry: Bool = true) {
        guard let top = TopViewController.current(), !top.isBeingDismissed, !top.isBeingPresented else {
            // A cold launch has no screen to show it on yet: try once more.
            if retry {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { showOpenFromAppNotice(retry: false) }
            }
            return
        }
        let alert = UIAlertController(title: nil, message: "Open this from Waves Admin.", preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default))
        top.present(alert, animated: true)
    }
}
