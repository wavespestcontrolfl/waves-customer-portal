import MWDATCore
import SwiftUI

@main
struct WavesVisionApp: App {
    @State private var sdkStatus = "Ready"

    init() {
        do {
            try Wearables.configure()
        } catch WearablesError.alreadyConfigured {
            // Already initialized during test host relaunch.
        } catch {
            _sdkStatus = State(initialValue: "Phone-only mode: \(error.localizedDescription)")
        }
    }

    var body: some Scene {
        WindowGroup {
            VStack(spacing: 12) {
                Text("Waves Vision").font(.title2.bold())
                Text(sdkStatus).font(.footnote).foregroundStyle(.secondary)
            }.padding()
        }
    }
}
