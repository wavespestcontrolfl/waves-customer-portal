import CoreLocation
import Foundation
import UserNotifications

// Pure device-health monitor for Meta AI glasses + host iPhone.
// Owner ruling 2026-12-19: moisture/rain/weather alerts are intentionally excluded.
struct GlassesHealthSnapshot: Equatable, Sendable {
    var connected = false
    var deviceName = "No glasses paired"
    var batteryLevel: Int?
    var chargingState = "unknown"
    var donState = "unknown"
    var hingeState = "unknown"
    var thermalLevel = "unknown"
    var phoneThermalLevel = "nominal"
    var compatibility = "undefined"

    static func normalizedBattery(_ raw: Int?) -> Int? {
        guard let v = raw, (0...100).contains(v) else { return nil }
        return v
    }

    static func phoneThermalName(_ state: ProcessInfo.ThermalState) -> String {
        switch state {
        case .nominal: return "nominal"
        case .fair: return "fair"
        case .serious: return "serious"
        case .critical: return "critical"
        @unknown default: return "nominal"
        }
    }
}

struct GlassesLastSeenPin: Codable, Equatable, Sendable {
    let latitude, longitude, accuracyMeters: Double
    let capturedAtISO, deviceName: String
    let batteryPercent: Int?
    let stopLabel: String?

    func toPayload() -> [String: Any] {
        var out: [String: Any] = [
            "latitude": latitude, "longitude": longitude, "accuracyMeters": accuracyMeters,
            "capturedAtISO": capturedAtISO, "deviceName": deviceName,
        ]
        if let batteryPercent { out["batteryPercent"] = batteryPercent }
        if let stopLabel, !stopLabel.isEmpty { out["stopLabel"] = stopLabel }
        return out
    }
}

struct GlassesDisconnectLogEntry: Codable, Equatable, Sendable {
    let kind, atISO: String
    let distanceMeters: Double?
    let batteryPercent: Int?
    let stopLabel: String?
}

struct GlassesHealthEvent: Equatable, Sendable {
    let kind, severity, title, body: String
    let shouldSpeak, shouldNotify, shouldFlushAndStopCamera: Bool

    func toPayload() -> [String: Any] {
        ["event": "healthAlert", "kind": kind, "severity": severity, "title": title, "body": body, "shouldFlushAndStopCamera": shouldFlushAndStopCamera]
    }
}

@MainActor
final class GlassesHealthMonitor {
    static let lastSeenKey = "waves.glasses.lastSeenPin.v1"
    static let disconnectLogKey = "waves.glasses.disconnectLog.v1"
    static let enrolledKey = "waves.glasses.enrolled.v1"
    static let nightlyReminderId = "waves.glasses.nightly-charge"
    static let hotLevels: Set<String> = ["severe", "critical", "emergency", "shutdown"]
    static let coolLevels: Set<String> = ["none", "light", "unknown"]

    private let defaults: UserDefaults
    private let calendarET: Calendar
    private let iso = ISO8601DateFormatter()

    private(set) var lastSnapshot = GlassesHealthSnapshot()
    private(set) var lastKnownBattery: Int?
    private(set) var lastKnownBatteryAt: Date?
    private(set) var inTruckCase = false
    private(set) var thermalCooldownRequired = false
    private(set) var driveAwayAlarmEnabled = false
    private(set) var hasEnrolledGlasses = false
    private(set) var lastSeenPin: GlassesLastSeenPin?
    private(set) var disconnectLog: [GlassesDisconnectLogEntry] = []

    private var sentFull = false, sent20 = false, sent10 = false, sentWarm = false, sentHot = false
    private var morningDay: String?, firmwareDay: String?, disconnectedAt: Date?, activeDisconnectPin: GlassesLastSeenPin?, loggedDisplacement = false

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(identifier: "America/New_York") ?? .current
        self.calendarET = cal
        if let d = defaults.data(forKey: Self.lastSeenKey), let p = try? JSONDecoder().decode(GlassesLastSeenPin.self, from: d) { lastSeenPin = p }
        if let d = defaults.data(forKey: Self.disconnectLogKey), let l = try? JSONDecoder().decode([GlassesDisconnectLogEntry].self, from: d) { disconnectLog = l }
        hasEnrolledGlasses = defaults.bool(forKey: Self.enrolledKey) || lastSeenPin != nil
    }

    var needsDisconnectLocationWatch: Bool {
        !lastSnapshot.connected && !inTruckCase && disconnectedAt != nil && activeDisconnectPin != nil && !loggedDisplacement
    }
    func markGlassesEnrolled() {
        hasEnrolledGlasses = true
        defaults.set(true, forKey: Self.enrolledKey)
    }

    var shouldThrottleCapture: Bool {
        thermalCooldownRequired || lastSnapshot.thermalLevel == "moderate"
            || lastSnapshot.phoneThermalLevel == "serious" || lastSnapshot.phoneThermalLevel == "critical"
            || ((lastSnapshot.batteryLevel ?? 100) <= 20 && lastSnapshot.chargingState != "charging")
    }
    var recommendedClipMaxSeconds: Int { thermalCooldownRequired ? 0 : (shouldThrottleCapture ? 15 : 60) }
    var recommendedResolution: String { shouldThrottleCapture ? "standard" : "high" }

    func setInTruckCase(_ v: Bool, now: Date = Date(), stopLabel: String? = nil) {
        inTruckCase = v
        if v { log("in_case_suppressed", at: now, dist: nil, battery: lastKnownBattery, stop: stopLabel) }
    }
    func setDriveAwayAlarmEnabled(_ v: Bool) { driveAwayAlarmEnabled = v }
    func clearLastSeenPin() { lastSeenPin = nil; activeDisconnectPin = nil; defaults.removeObject(forKey: Self.lastSeenKey) }

    func statusPayload() -> [String: Any] {
        var out: [String: Any] = [
            "chargingState": lastSnapshot.chargingState, "donState": lastSnapshot.donState,
            "hingeState": lastSnapshot.hingeState, "phoneThermalStatus": lastSnapshot.phoneThermalLevel,
            "compatibility": lastSnapshot.compatibility, "inTruckCase": inTruckCase,
            "thermalCooldownRequired": thermalCooldownRequired, "recommendedResolution": recommendedResolution,
            "recommendedClipMaxSeconds": recommendedClipMaxSeconds, "disconnectLogCount": disconnectLog.count,
        ]
        if let b = lastKnownBattery { out["lastKnownBattery"] = b }
        if let ts = lastKnownBatteryAt { out["lastKnownBatteryAtISO"] = iso.string(from: ts) }
        if let pin = lastSeenPin { out["lastSeenPin"] = pin.toPayload() }
        return out
    }

    func evaluate(_ next: GlassesHealthSnapshot, now: Date = Date(), location: CLLocation? = nil, stopLabel: String? = nil) -> [GlassesHealthEvent] {
        let prev = lastSnapshot; lastSnapshot = next
        var evs: [GlassesHealthEvent] = []
        if next.connected { markGlassesEnrolled() }
        if let b = next.batteryLevel { lastKnownBattery = b; lastKnownBatteryAt = now }
        if next.connected && next.donState == "donned" && inTruckCase { inTruckCase = false }
        if !prev.connected && next.connected && disconnectedAt != nil {
            disconnectedAt = nil; activeDisconnectPin = nil; loggedDisplacement = false
            log("reconnected", at: now, dist: nil, battery: next.batteryLevel, stop: stopLabel)
        }
        evaluateBatteryAndFirmware(next, now: now, into: &evs)
        evaluateThermal(next, into: &evs)
        evaluateDisconnect(prev: prev, next: next, now: now, location: location, stopLabel: stopLabel)
        return evs
    }

    private func evaluateBatteryAndFirmware(_ next: GlassesHealthSnapshot, now: Date, into evs: inout [GlassesHealthEvent]) {
        if next.connected, next.chargingState == "charging", let b = next.batteryLevel {
            if b >= 95 && !sentFull {
                sentFull = true
                evs.append(.init(kind: "batteryFull", severity: "info", title: "Waves Vision charged (\(b)%)", body: "Glasses are at \(b)% and ready for stops.", shouldSpeak: false, shouldNotify: true, shouldFlushAndStopCamera: false))
            }
        } else if next.chargingState == "notCharging" || (next.batteryLevel ?? 100) < 90 { sentFull = false }
        let day = etDay(now)
        if next.connected, let b = next.batteryLevel, morningDay != day {
            morningDay = day
            if b < 80 && next.chargingState != "charging" {
                evs.append(.init(kind: "morningBatteryLow", severity: "warn", title: "Charge Waves Vision (\(b)%)", body: "Glasses started at \(b)%. Top up in the truck between stops.", shouldSpeak: false, shouldNotify: true, shouldFlushAndStopCamera: false))
            }
        }
        if next.connected, firmwareDay != day, (next.compatibility == "deviceUpdateRequired" || next.compatibility == "sdkUpdateRequired") {
            firmwareDay = day
            evs.append(.init(kind: "firmwareUpdateRequired", severity: "warn", title: "Glasses update needed", body: "Open Meta AI before your route to update Waves Vision software.", shouldSpeak: false, shouldNotify: true, shouldFlushAndStopCamera: false))
        }
        guard next.connected, let b = next.batteryLevel else { return }
        if next.chargingState == "charging" || b >= 25 { sent20 = false; sent10 = false }
        else if b <= 10 && !sent10 {
            sent10 = true; sent20 = true
            evs.append(.init(kind: "batteryCritical10", severity: "critical", title: "Waves Vision at \(b)% — video paused", body: "Saved unfinished video and stopped camera. Put glasses in charging case.", shouldSpeak: true, shouldNotify: true, shouldFlushAndStopCamera: true))
        } else if b <= 20 && !sent20 {
            sent20 = true
            evs.append(.init(kind: "batteryLow20", severity: "warn", title: "Waves Vision low (\(b)%)", body: "Battery is at \(b)%. Keep clips short and charge at the truck.", shouldSpeak: true, shouldNotify: true, shouldFlushAndStopCamera: false))
        }
    }

    private func evaluateThermal(_ next: GlassesHealthSnapshot, into evs: inout [GlassesHealthEvent]) {
        let isHot = Self.hotLevels.contains(next.thermalLevel) || next.phoneThermalLevel == "critical"
        let isWarm = next.thermalLevel == "moderate" || next.phoneThermalLevel == "serious"
        let isCool = Self.coolLevels.contains(next.thermalLevel) && (next.phoneThermalLevel == "nominal" || next.phoneThermalLevel == "fair")
        if isHot {
            thermalCooldownRequired = true
            if !sentHot {
                sentHot = true; sentWarm = true
                let src = next.phoneThermalLevel == "critical" ? "iPhone" : "Waves Vision"
                evs.append(.init(kind: "thermalHot", severity: "critical", title: "\(src) too hot — camera paused", body: "Saved unfinished clip and paused video. Cool down in truck AC first.", shouldSpeak: true, shouldNotify: true, shouldFlushAndStopCamera: true))
            }
        } else if isWarm && !sentWarm {
            sentWarm = true
            let src = next.phoneThermalLevel == "serious" ? "iPhone" : "Waves Vision"
            evs.append(.init(kind: "thermalWarm", severity: "warn", title: "\(src) warming up", body: "Keeping clips short (15s standard) to avoid heat shutoff.", shouldSpeak: true, shouldNotify: false, shouldFlushAndStopCamera: false))
        } else if isCool { thermalCooldownRequired = false; sentWarm = false; sentHot = false }
    }

    private func evaluateDisconnect(prev: GlassesHealthSnapshot, next: GlassesHealthSnapshot, now: Date, location: CLLocation?, stopLabel: String?) {
        guard prev.connected && !next.connected else { return }
        if inTruckCase || prev.chargingState == "charging" {
            log("in_case_suppressed", at: now, dist: nil, battery: lastKnownBattery, stop: stopLabel)
            return
        }
        disconnectedAt = now; activeDisconnectPin = nil; loggedDisplacement = false
        if let loc = location, loc.horizontalAccuracy >= 0 && loc.horizontalAccuracy <= 150 {
            let pin = GlassesLastSeenPin(latitude: loc.coordinate.latitude, longitude: loc.coordinate.longitude, accuracyMeters: loc.horizontalAccuracy, capturedAtISO: iso.string(from: now), deviceName: prev.deviceName, batteryPercent: lastKnownBattery, stopLabel: stopLabel)
            lastSeenPin = pin; activeDisconnectPin = pin
            if let d = try? JSONEncoder().encode(pin) { defaults.set(d, forKey: Self.lastSeenKey) }
        }
        log("disconnect", at: now, dist: 0, battery: lastKnownBattery, stop: stopLabel)
    }

    func evaluateLocationWhileDisconnected(_ loc: CLLocation, now: Date = Date(), stopLabel: String? = nil) -> GlassesHealthEvent? {
        guard !lastSnapshot.connected, !inTruckCase, let dropped = disconnectedAt, let pin = activeDisconnectPin, !loggedDisplacement,
              loc.horizontalAccuracy >= 0 && loc.horizontalAccuracy <= 150, now.timeIntervalSince(dropped) >= 90 else { return nil }
        let dist = loc.distance(from: CLLocation(latitude: pin.latitude, longitude: pin.longitude))
        guard dist >= 120 else { return nil }
        loggedDisplacement = true; activeDisconnectPin = nil
        log("displacement", at: now, dist: dist, battery: pin.batteryPercent, stop: pin.stopLabel ?? stopLabel)
        guard driveAwayAlarmEnabled else { return nil }
        return .init(kind: "leftBehind", severity: "critical", title: "Waves Vision left behind?", body: "Last connected at \(pin.stopLabel ?? "your last stop"). Open Waves Admin for the map pin.", shouldSpeak: false, shouldNotify: true, shouldFlushAndStopCamera: false)
    }

    func handleStreamOrSessionError(kind: String, message: String) -> GlassesHealthEvent {
        let crit = ["thermalHot", "batteryCritical", "peakPower"].contains(kind)
        if kind == "thermalHot" { thermalCooldownRequired = true }
        return .init(kind: kind, severity: crit ? "critical" : "warn", title: crit ? "Waves Vision paused" : "Waves Vision notice", body: message, shouldSpeak: true, shouldNotify: crit, shouldFlushAndStopCamera: crit)
    }

    func deliverLocalNotification(_ ev: GlassesHealthEvent) {
        guard ev.shouldNotify, !HandoffLock.shared.isActive else { return }
        let c = UNMutableNotificationContent(); c.title = ev.title; c.body = ev.body; c.sound = .default
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "waves.glasses.\(ev.kind).\(UUID().uuidString)", content: c, trigger: nil))
    }

    func cancelPendingReminders() {
        UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: [Self.nightlyReminderId])
    }

    func shouldScheduleNightlyChargeReminder(authorized: Bool) -> Bool {
        authorized && hasEnrolledGlasses && !HandoffLock.shared.isActive
            && !(lastSnapshot.connected && lastSnapshot.chargingState == "charging" && (lastSnapshot.batteryLevel ?? 0) >= 80)
    }

    func refreshNightlyChargeReminder(authorized: Bool = true) {
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: [Self.nightlyReminderId])
        guard shouldScheduleNightlyChargeReminder(authorized: authorized) else { return }
        let c = UNMutableNotificationContent(); c.title = "Plug in Waves Vision for tomorrow"; c.sound = .default
        if let b = lastKnownBattery, let ts = lastKnownBatteryAt {
            let tf = DateFormatter(); tf.timeZone = calendarET.timeZone; tf.dateFormat = "h:mm a"
            c.body = "8 PM reminder: last seen at \(b)% (\(tf.string(from: ts))). Check that the case is plugged in."
        } else {
            c.body = "8 PM reminder: check that your Waves Vision glasses case is plugged in."
        }
        var comps = DateComponents(); comps.timeZone = calendarET.timeZone; comps.hour = 20; comps.minute = 0
        center.add(UNNotificationRequest(identifier: Self.nightlyReminderId, content: c, trigger: UNCalendarNotificationTrigger(dateMatching: comps, repeats: true)))
    }

    private func etDay(_ date: Date) -> String {
        let c = calendarET.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", c.year ?? 0, c.month ?? 0, c.day ?? 0)
    }
    private func log(_ kind: String, at: Date, dist: Double?, battery: Int?, stop: String?) {
        disconnectLog.append(.init(kind: kind, atISO: iso.string(from: at), distanceMeters: dist, batteryPercent: battery, stopLabel: stop))
        if disconnectLog.count > 50 { disconnectLog.removeFirst(disconnectLog.count - 50) }
        if let d = try? JSONEncoder().encode(disconnectLog) { defaults.set(d, forKey: Self.disconnectLogKey) }
    }
}
