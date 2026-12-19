import AppIntents
import Foundation

// Tier 1 phone-first / Siri / Action Button voice commands (owner 2026-12-19).
// Works on both Matt's iPhone (no glasses) and Adam's iPhone + Ray-Ban Meta Gen 3,
// even when triggered from a locked screen via Siri or the iPhone Action Button.
// Strictly read-only or opens a screen; NEVER sends customer texts, En Route, or gate codes.
enum WavesVoiceCommand: String, AppEnum {
    case closeStop = "close_stop"
    case whatRemains = "what_remains"
    case whatDidWePromise = "what_did_we_promise"
    case needOfficeHelp = "need_office_help"
    case nextStop = "next_stop"

    static var typeDisplayRepresentation: TypeDisplayRepresentation = "Waves Voice Command"

    static var caseDisplayRepresentations: [WavesVoiceCommand: DisplayRepresentation] = [
        .closeStop: "Close stop",
        .whatRemains: "What remains",
        .whatDidWePromise: "What did we promise",
        .needOfficeHelp: "Need office help",
        .nextStop: "Next stop",
    ]
}

struct RunWavesVoiceCommandIntent: AppIntent {
    static var title: LocalizedStringResource = "Run Waves Voice Command"
    static var description = IntentDescription("Opens Waves Admin to run a Tier 1 field voice command.")
    static var openAppWhenRun: Bool = true

    @Parameter(title: "Command")
    var command: WavesVoiceCommand

    init() {
        self.command = .whatRemains
    }

    init(command: WavesVoiceCommand) {
        self.command = command
    }

    @MainActor
    func perform() async throws -> some IntentResult & ProvidesDialog {
        guard !HandoffLock.shared.isActive else {
            return .result(dialog: "Waves Admin is in customer hand-off mode. Unlock first.")
        }
        _ = GlassesBridge.shared.queueVoiceCommand(command.rawValue, source: "siriIntent")
        return .result(dialog: "Opening Waves Admin.")
    }
}

struct WavesVoiceShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: RunWavesVoiceCommandIntent(command: .closeStop),
            phrases: [
                "Close stop in \(.applicationName)",
                "Finish stop in \(.applicationName)",
            ],
            shortTitle: "Close stop",
            systemImageName: "checkmark.circle"
        )
        AppShortcut(
            intent: RunWavesVoiceCommandIntent(command: .whatRemains),
            phrases: [
                "What remains in \(.applicationName)",
                "Check remaining work in \(.applicationName)",
            ],
            shortTitle: "What remains",
            systemImageName: "checklist"
        )
        AppShortcut(
            intent: RunWavesVoiceCommandIntent(command: .whatDidWePromise),
            phrases: [
                "What did we promise in \(.applicationName)",
                "Check customer promises in \(.applicationName)",
            ],
            shortTitle: "What did we promise",
            systemImageName: "text.bubble"
        )
        AppShortcut(
            intent: RunWavesVoiceCommandIntent(command: .needOfficeHelp),
            phrases: [
                "Need office help in \(.applicationName)",
                "Ask Adam in \(.applicationName)",
            ],
            shortTitle: "Need office help",
            systemImageName: "person.crop.circle.badge.questionmark"
        )
        AppShortcut(
            intent: RunWavesVoiceCommandIntent(command: .nextStop),
            phrases: [
                "Next stop in \(.applicationName)",
                "Where am I going next in \(.applicationName)",
            ],
            shortTitle: "Next stop",
            systemImageName: "map"
        )
    }
}
