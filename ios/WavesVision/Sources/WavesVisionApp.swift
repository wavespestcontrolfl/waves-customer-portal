import MWDATMockDevice
import SwiftUI

@main
struct WavesVisionApp: App {
    @StateObject private var engine = GlassesEngine()

    var body: some Scene {
        WindowGroup {
            VisionHomeView(engine: engine)
                .onOpenURL { engine.handleIncomingURL($0) }
        }
    }
}

struct VisionHomeView: View {
    @ObservedObject var engine: GlassesEngine
    @State private var email = ""
    @State private var password = ""
    @State private var mfaCode = ""
    @State private var mfaChallenge: String?

    var body: some View {
        NavigationStack {
            List {
                Section("Glasses & Telemetry") {
                    HStack {
                        Text(engine.deviceName).fontWeight(.semibold)
                        Spacer()
                        Text(engine.batteryPercent.map { "\($0)%" } ?? "--")
                        Text(engine.thermalStatus).foregroundStyle(.secondary)
                    }
                    if engine.isVisualLocked {
                        Text("Driving lock active (>5 mph): HUD & camera paused.").foregroundStyle(.orange)
                    }
                    HStack {
                        Button("Pair") { engine.startMetaRegistration() }
                        Spacer()
                        Button("HSTN") { engine.startMockPair(model: .oakleyMetaHSTN) }
                        Button("Vanguard") { engine.startMockPair(model: .oakleyMetaVanguard) }
                        Button("Display") { engine.startMockPair(model: .metaRayBanDisplay) }
                    }.buttonStyle(.bordered)
                }

                if engine.api.token == nil {
                    Section("Waves Staff Sign-In") {
                        TextField("Email", text: $email).textInputAutocapitalization(.never)
                        SecureField("Password", text: $password)
                        if mfaChallenge != nil { TextField("6-digit code", text: $mfaCode).keyboardType(.numberPad) }
                        Button(mfaChallenge == nil ? "Sign In" : "Verify Code") { Task { await doSignIn() } }.buttonStyle(.borderedProminent)
                    }
                } else {
                    Section("Active Stop") {
                        if let stop = engine.activeStop {
                            Text(stop.customerName).font(.headline)
                            Text("\(stop.serviceType) · \(stop.address)").foregroundStyle(.secondary)
                            HStack {
                                Button("Brief") { Task { await engine.speakDrivewayBrief() } }
                                Button("Next GPS") { engine.launchNextStopGPS() }
                                Button("Call") { Task { await engine.callActiveCustomer() } }
                            }.buttonStyle(.bordered)
                            HStack {
                                Button(engine.isRecordingClip ? "Stop Clip" : "15s Clip") { Task { await engine.toggleSilentRecapClip() } }
                                    .tint(engine.isRecordingClip ? .red : .blue)
                                    .disabled(engine.isVisualLocked && !engine.isRecordingClip)
                                Button("Photo") { Task { await engine.captureRecapPhoto() } }.disabled(engine.isVisualLocked)
                                Button("Gate Code") { Task { await engine.revealVisualGateCodes() } }.disabled(engine.isVisualLocked)
                            }.buttonStyle(.borderedProminent)
                            if !engine.visualGateCodes.isEmpty {
                                Text(engine.visualGateCodes.joined(separator: " · ")).font(.callout).foregroundStyle(.teal)
                            }
                        } else {
                            Button("Load Today's Route") { Task { await engine.refreshRoute() } }
                        }
                    }

                    Section("Pre-Written Texts (2-Step Confirm)") {
                        HStack {
                            Button("Gate Locked") { engine.stageSetText(kind: "gate_locked", previewBody: "Back gate locked set text") }
                            Button("Dog Outside") { engine.stageSetText(kind: "dog_outside", previewBody: "Dog outside set text") }
                            Button("Yard Lead") { Task { await engine.stageYardFinding() } }
                        }.buttonStyle(.bordered)
                        if let p = engine.pendingText {
                            Text("Confirm send to \(p.customerName) (\(p.street)): \(p.body)").font(.footnote)
                            HStack {
                                Button("Confirm Send") { Task { await engine.confirmAndSendPendingText() } }.buttonStyle(.borderedProminent)
                                Button("Cancel", role: .cancel) { engine.pendingText = nil }
                            }
                        }
                    }

                    Section("Solo Voice Closeout & Intelligence Bar") {
                        HStack {
                            Button(engine.activeVoiceMode == .closeout ? "Stop & Draft" : "45s Closeout") {
                                Task { await engine.toggleSoloVoice(mode: .closeout) }
                            }.disabled(engine.activeVoiceMode == .intelligenceBar)
                            Button(engine.activeVoiceMode == .intelligenceBar ? "Stop & Ask" : "Ask IB") {
                                Task { await engine.toggleSoloVoice(mode: .intelligenceBar) }
                            }.disabled(engine.activeVoiceMode == .closeout)
                            if engine.user?.role == "admin" && !engine.ownerIBUnlocked {
                                Button("Face ID") { Task { await engine.unlockOwnerIBWithFaceID() } }
                            }
                        }.buttonStyle(.bordered)
                        if !engine.draftNote.isEmpty { Text("Draft: \(engine.draftNote)").font(.footnote) }
                        if !engine.ibReply.isEmpty { Text("IB: \(engine.ibReply)").font(.footnote).foregroundStyle(.secondary) }
                    }
                }

                Section("Status") { Text(engine.statusLine).font(.footnote).foregroundStyle(.secondary) }
            }
            .navigationTitle("Waves Vision")
            .toolbar { if engine.api.token != nil { Button("Sign Out") { engine.signOut() } } }
            .task { await engine.restoreSession() }
        }
    }

    private func doSignIn() async {
        do {
            if let chal = mfaChallenge {
                engine.user = try await engine.api.completeMFA(challengeToken: chal, code: mfaCode); mfaChallenge = nil
            } else {
                let res = try await engine.api.login(email: email, password: password)
                if let chal = res.mfaChallenge { mfaChallenge = chal; engine.statusLine = "Enter your 6-digit MFA code."; return }
                engine.user = res.user
            }
            await engine.refreshRoute()
        } catch { engine.statusLine = error.localizedDescription }
    }
}
