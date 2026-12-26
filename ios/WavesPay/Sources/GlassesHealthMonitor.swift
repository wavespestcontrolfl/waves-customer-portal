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

// The alerts a person can switch off on this iPhone (owner 2026-12-26). Off = no sound, no voice, no notification. What
// protects the glasses still happens: the camera stops at 10% and when they are hot.
enum GlassesAlert: String, CaseIterable {
    case battery, heat, charge, lastStop, update, leftBehind
    var onAtStart: Bool { self != .leftBehind }

    // nil: an answer to something he just did, such as a photo that was not saved. That is never silenced.
    init?(kind: String) {
        switch kind {
        case "batteryLow20", "batteryCritical10", "batteryCritical": self = .battery
        case "thermalHot", "thermalWarm": self = .heat
        case "firmwareUpdateRequired": self = .update
        case "leftBehind": self = .leftBehind
        default: return nil
        }
    }
}

@MainActor
final class GlassesHealthMonitor {
    static let alertChoicesKey = "waves.glasses.alertChoices.v1"
    static let lastSeenKey = "waves.glasses.lastSeenPin.v1"
    static let disconnectLogKey = "waves.glasses.disconnectLog.v1"
    static let enrolledKey = "waves.glasses.enrolled.v1"
    // Up to app 1.14: every day at 8 PM. Phones can still have it planned.
    static let oldNightlyReminderId = "waves.glasses.nightly-charge"
    static let leaveReminderId = "waves.glasses.leave-last-stop"
    static let leaveMeters: CLLocationDistance = 200
    static let chargeReminderId = "waves.glasses.charge"
    static let batteryKey = "waves.glasses.batteryAlerts.v1"
    // Off his face this long, in work hours (ET): time to charge. Then not again for a while.
    static let chargeAfterOff: TimeInterval = 15 * 60
    static let chargeAlertEvery: TimeInterval = 2 * 3600
    static let workHours = 7..<18
    static let hotLevels: Set<String> = ["severe", "critical", "emergency", "shutdown"]
    static let coolLevels: Set<String> = ["none", "light", "unknown"]

    private let defaults: UserDefaults
    private let calendarET: Calendar
    private let iso = ISO8601DateFormatter()

    private(set) var lastSnapshot = GlassesHealthSnapshot()
    // Saved, because iOS closes and starts this app many times a day: an alert that was sent must not come again.
    private struct BatteryMemory: Codable, Equatable {
        var sent20 = false, sent10 = false
        var firmwareDay: String?
        var level: Int?, levelAt: Date?
        // Glasses that lie around: when the alert is planned, when the last one came, and whether he wore or charged them since.
        var chargePlannedAt: Date?, chargeSentAt: Date?
        var chargeMayAsk = true
        struct Stop: Codable, Equatable { let latitude, longitude: Double; let day: String }
        var lastStop: Stop?
        // What iOS was asked to show when he leaves it.
        var leaveRequest: String?
    }
    private var memory = BatteryMemory() {
        didSet { if memory != oldValue, let d = try? JSONEncoder().encode(memory) { defaults.set(d, forKey: Self.batteryKey) } }
    }
    var lastKnownBattery: Int? { memory.level }
    var lastKnownBatteryAt: Date? { memory.levelAt }
    var chargePlannedAt: Date? { memory.chargePlannedAt }
    // False right after a start: the glasses have not answered yet, so nothing is known about them.
    private var sawGlasses = false
    private(set) var inTruckCase = false
    private(set) var thermalCooldownRequired = false
    private(set) var hasEnrolledGlasses = false
    private(set) var lastSeenPin: GlassesLastSeenPin?
    private(set) var disconnectLog: [GlassesDisconnectLogEntry] = []

    private var sentWarm = false, sentHot = false
    private var disconnectedAt: Date?, activeDisconnectPin: GlassesLastSeenPin?, loggedDisplacement = false

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(identifier: "America/New_York") ?? .current
        self.calendarET = cal
        if let d = defaults.data(forKey: Self.lastSeenKey), let p = try? JSONDecoder().decode(GlassesLastSeenPin.self, from: d) { lastSeenPin = p }
        if let d = defaults.data(forKey: Self.disconnectLogKey), let l = try? JSONDecoder().decode([GlassesDisconnectLogEntry].self, from: d) { disconnectLog = l }
        if let d = defaults.data(forKey: Self.batteryKey), let m = try? JSONDecoder().decode(BatteryMemory.self, from: d) { memory = m }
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
    func isOn(_ alert: GlassesAlert) -> Bool {
        (defaults.dictionary(forKey: Self.alertChoicesKey) as? [String: Bool])?[alert.rawValue] ?? alert.onAtStart
    }
    func setAlert(_ alert: GlassesAlert, on: Bool) {
        var choices = (defaults.dictionary(forKey: Self.alertChoicesKey) as? [String: Bool]) ?? [:]
        choices[alert.rawValue] = on
        defaults.set(choices, forKey: Self.alertChoicesKey)
    }
    func alertChoices() -> [String: Bool] {
        Dictionary(uniqueKeysWithValues: GlassesAlert.allCases.map { ($0.rawValue, isOn($0)) })
    }
    func isSilenced(_ event: GlassesHealthEvent) -> Bool { GlassesAlert(kind: event.kind).map { !isOn($0) } ?? false }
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

    // `mayAlert` false (signed out, or a customer holds the phone): nothing is shown, so nothing counts as sent.
    func evaluate(_ next: GlassesHealthSnapshot, now: Date = Date(), location: CLLocation? = nil, stopLabel: String? = nil, mayAlert: Bool = true) -> [GlassesHealthEvent] {
        let prev = lastSnapshot; lastSnapshot = next
        var evs: [GlassesHealthEvent] = []
        if next.connected { markGlassesEnrolled(); sawGlasses = true }
        if let b = next.batteryLevel { memory.level = b; memory.levelAt = now }
        if next.connected && next.donState == "donned" && inTruckCase { inTruckCase = false }
        if !prev.connected && next.connected && disconnectedAt != nil {
            disconnectedAt = nil; activeDisconnectPin = nil; loggedDisplacement = false
            log("reconnected", at: now, dist: nil, battery: next.batteryLevel, stop: stopLabel)
        }
        evaluateBatteryAndFirmware(next, now: now, mayAlert: mayAlert, into: &evs)
        evaluateThermal(next, into: &evs)
        evaluateDisconnect(prev: prev, next: next, now: now, location: location, stopLabel: stopLabel)
        return evs
    }

    private func evaluateBatteryAndFirmware(_ next: GlassesHealthSnapshot, now: Date, mayAlert: Bool, into evs: inout [GlassesHealthEvent]) {
        let day = etDay(now)
        if next.connected, memory.firmwareDay != day, (next.compatibility == "deviceUpdateRequired" || next.compatibility == "sdkUpdateRequired") {
            if mayAlert { memory.firmwareDay = day }
            evs.append(.init(kind: "firmwareUpdateRequired", severity: "warn", title: "Glasses update needed", body: "Open Meta AI before your route to update Waves Vision software.", shouldSpeak: false, shouldNotify: true, shouldFlushAndStopCamera: false))
        }
        guard next.connected, let b = next.batteryLevel else { return }
        if next.chargingState == "charging" || b >= 25 { memory.sent20 = false; memory.sent10 = false }
        else if b <= 10 && !memory.sent10 {
            if mayAlert { memory.sent10 = true; memory.sent20 = true }
            evs.append(.init(kind: "batteryCritical10", severity: "critical", title: "Waves Vision at \(b)% — video paused", body: "Saved unfinished video and stopped camera. Put glasses in charging case.", shouldSpeak: true, shouldNotify: true, shouldFlushAndStopCamera: true))
        } else if b <= 20 && !memory.sent20 {
            if mayAlert { memory.sent20 = true }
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
        guard isOn(.leftBehind) else { return nil }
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
        // One place on the screen for each kind: a new alert replaces the old one.
        let slot = ev.kind.hasPrefix("battery") ? "battery" : ev.kind
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "waves.glasses.\(slot)", content: c, trigger: nil))
    }

    func cancelPendingReminders() {
        memory.chargePlannedAt = nil
        memory.leaveRequest = nil
        UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: [Self.oldNightlyReminderId, Self.leaveReminderId, Self.chargeReminderId])
    }

    // MARK: - Glasses that lie around

    // iOS shows it at the planned time, also when this app sleeps. Once each time he takes them off.
    func refreshChargeReminder(authorized: Bool, now: Date = Date()) {
        if let planned = memory.chargePlannedAt, planned <= now {
            memory.chargeSentAt = planned; memory.chargePlannedAt = nil; memory.chargeMayAsk = false
        }
        let authorized = authorized && isOn(.charge)
        if authorized, !HandoffLock.shared.isActive, !sawGlasses { return }
        let s = lastSnapshot, center = UNUserNotificationCenter.current()
        let isCharging = s.chargingState == "charging"
        if s.connected, isCharging || s.donState == "donned" {
            memory.chargeMayAsk = true
            center.removeDeliveredNotifications(withIdentifiers: [Self.chargeReminderId])
        }
        guard authorized, !HandoffLock.shared.isActive, s.connected, s.donState == "doffed", !isCharging, let b = s.batteryLevel, b < 100 else {
            if memory.chargePlannedAt != nil {
                memory.chargePlannedAt = nil
                center.removePendingNotificationRequests(withIdentifiers: [Self.chargeReminderId])
            }
            return
        }
        guard memory.chargeMayAsk, memory.chargePlannedAt == nil else { return }
        let at = max(now.addingTimeInterval(Self.chargeAfterOff), memory.chargeSentAt?.addingTimeInterval(Self.chargeAlertEvery) ?? .distantPast)
        guard Self.workHours.contains(calendarET.component(.hour, from: at)) else { return }
        memory.chargePlannedAt = at
        let c = UNMutableNotificationContent(); c.title = "Charge Waves Vision (\(b)%)"; c.sound = .default
        c.body = "You are not wearing them. Put them in the charging case."
        center.add(UNNotificationRequest(identifier: Self.chargeReminderId, content: c, trigger: UNTimeIntervalNotificationTrigger(timeInterval: at.timeIntervalSince(now), repeats: false)))
    }

    // MARK: - Leaving the last stop of the day (owner 2026-12-24, in place of 8 PM)

    // The place of the last open visit of the day; nil when another visit is open. The page says which visit that is.
    func setLastStop(_ place: CLLocationCoordinate2D?, now: Date = Date()) {
        memory.lastStop = place.map { .init(latitude: $0.latitude, longitude: $0.longitude, day: etDay(now)) }
    }

    // About how full they are, when he should hear about it: known today, not full, not charging.
    func levelToRemindWhenLeaving(authorized: Bool, now: Date = Date()) -> Int? {
        guard authorized, isOn(.lastStop), hasEnrolledGlasses, !HandoffLock.shared.isActive, let stop = memory.lastStop, stop.day == etDay(now),
              let level = lastKnownBattery, level < 100, lastKnownBatteryAt.map(etDay) == stop.day,
              !(lastSnapshot.connected && lastSnapshot.chargingState == "charging") else { return nil }
        return level / 10 * 10
    }

    // iOS watches the place and shows the alert, also when this app sleeps. The request is only touched when it changes:
    // a new one in the middle of leaving would miss it.
    func refreshLeaveReminder(authorized: Bool, now: Date = Date()) {
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: [Self.oldNightlyReminderId])
        let level = levelToRemindWhenLeaving(authorized: authorized, now: now)
        let wanted = level.flatMap { level in memory.lastStop.map { "\($0.day) \($0.latitude) \($0.longitude) \(level)" } }
        guard wanted != memory.leaveRequest else { return }
        memory.leaveRequest = wanted
        guard let level, let stop = memory.lastStop else { return center.removePendingNotificationRequests(withIdentifiers: [Self.leaveReminderId]) }
        let region = CLCircularRegion(center: .init(latitude: stop.latitude, longitude: stop.longitude), radius: Self.leaveMeters, identifier: Self.leaveReminderId)
        region.notifyOnEntry = false; region.notifyOnExit = true
        let c = UNMutableNotificationContent(); c.title = "Charge Waves Vision tonight"; c.sound = .default
        c.body = level < 10 ? "They were last seen at under 10%." : "They were last seen at about \(level)%."
        center.add(UNNotificationRequest(identifier: Self.leaveReminderId, content: c, trigger: UNLocationNotificationTrigger(region: region, repeats: false)))
    }

    // He left for lunch, so it was shown, and the visit is still open: it counts again when he leaves the next time.
    func renewLeaveReminderIfShown(authorized: Bool) async {
        guard memory.leaveRequest != nil else { return }
        let pending = await UNUserNotificationCenter.current().pendingNotificationRequests()
        guard !pending.contains(where: { $0.identifier == Self.leaveReminderId }) else { return }
        memory.leaveRequest = nil
        refreshLeaveReminder(authorized: authorized)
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
