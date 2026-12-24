import Foundation

// Durable on-disk queue for photos, silent clips and house notes in dead-signal areas.
struct GlassesQueuedCapture: Codable, Equatable, Sendable {
    let id, kind, contentType, fileName, createdAtISO: String
    let byteCount: Int
    let durationMs: Int?
    let stopId, note: String?
    var status: String // saved_local | uploading | verified | failed
    var lastError: String?
    // A house note only: who took it and for which customer, so it never goes in under another sign-in or another home.
    var takenBy: String?
    var customerId: String?

    func toPayload() -> [String: Any] {
        var out: [String: Any] = ["id": id, "kind": kind, "contentType": contentType, "byteCount": byteCount, "createdAtISO": createdAtISO, "status": status]
        if let durationMs { out["durationMs"] = durationMs }
        if let stopId, !stopId.isEmpty { out["stopId"] = stopId }
        if let note, !note.isEmpty { out["note"] = note }
        if let lastError, !lastError.isEmpty { out["lastError"] = lastError }
        if let takenBy { out["takenBy"] = takenBy }
        if let customerId { out["customerId"] = customerId }
        return out
    }
}

@MainActor
final class GlassesOfflineQueue {
    static let maxItems = 60
    static let maxTotalBytes = 250 * 1024 * 1024
    static let validStatuses: Set<String> = ["saved_local", "uploading", "verified", "failed"]

    private let dirURL, manifestURL: URL
    private let fm = FileManager.default
    private let iso = ISO8601DateFormatter()
    private var items: [GlassesQueuedCapture] = []

    init(directoryURL: URL? = nil) {
        let base = directoryURL ?? (FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first ?? FileManager.default.temporaryDirectory).appendingPathComponent("WavesVisionQueue", isDirectory: true)
        dirURL = base; manifestURL = base.appendingPathComponent("manifest.json")
        prepareDirectory()
        if let d = try? Data(contentsOf: manifestURL), let list = try? JSONDecoder().decode([GlassesQueuedCapture].self, from: d) {
            items = list.filter { fm.fileExists(atPath: dirURL.appendingPathComponent($0.fileName).path) }
        }
    }

    var pendingCount: Int { items.filter { $0.status != "verified" }.count }
    func list() -> [GlassesQueuedCapture] { items }

    @discardableResult
    func enqueue(data: Data, kind: String, contentType: String, durationMs: Int? = nil, stopId: String? = nil, note: String? = nil, takenBy: String? = nil, customerId: String? = nil, now: Date = Date()) throws -> GlassesQueuedCapture {
        guard !data.isEmpty else { throw NSError(domain: "WavesAdminGlassesQueue", code: 1, userInfo: [NSLocalizedDescriptionKey: "Cannot queue empty media."]) }
        while (items.count >= Self.maxItems || items.reduce(0) { $0 + $1.byteCount } + data.count > Self.maxTotalBytes),
              let idx = items.firstIndex(where: { $0.status == "verified" }) {
            let old = items.remove(at: idx); try? fm.removeItem(at: dirURL.appendingPathComponent(old.fileName))
        }
        guard items.count < Self.maxItems, items.reduce(0) { $0 + $1.byteCount } + data.count <= Self.maxTotalBytes else {
            throw NSError(domain: "WavesAdminGlassesQueue", code: 2, userInfo: [NSLocalizedDescriptionKey: "Offline glasses queue is full. Upload pending captures on signal."])
        }
        prepareDirectory()
        let id = UUID().uuidString.lowercased()
        let type = contentType.lowercased()
        let fileName = "\(id).\(type.contains("mp4") ? "mp4" : type.contains("text") ? "txt" : "jpg")"
        let fileURL = dirURL.appendingPathComponent(fileName)
        try data.write(to: fileURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        let cleanKind = kind.trimmingCharacters(in: .whitespacesAndNewlines)
        let entry = GlassesQueuedCapture(
            id: id, kind: cleanKind.isEmpty ? "photo" : cleanKind, contentType: contentType, fileName: fileName,
            createdAtISO: iso.string(from: now), byteCount: data.count, durationMs: durationMs,
            stopId: stopId?.trimmingCharacters(in: .whitespacesAndNewlines), note: note?.trimmingCharacters(in: .whitespacesAndNewlines),
            status: "saved_local", lastError: nil, takenBy: takenBy, customerId: customerId
        )
        items.append(entry)
        do {
            try saveManifest()
        } catch {
            items.removeLast()
            try? fm.removeItem(at: fileURL)
            throw error
        }
        return entry
    }

    func readData(id: String) throws -> (entry: GlassesQueuedCapture, data: Data) {
        guard let entry = items.first(where: { $0.id == id }) else {
            throw NSError(domain: "WavesAdminGlassesQueue", code: 3, userInfo: [NSLocalizedDescriptionKey: "Queued capture not found."])
        }
        return (entry, try Data(contentsOf: dirURL.appendingPathComponent(entry.fileName)))
    }

    @discardableResult
    func markStatus(id: String, status: String, errorMessage: String? = nil) -> GlassesQueuedCapture? {
        guard Self.validStatuses.contains(status), let idx = items.firstIndex(where: { $0.id == id }) else { return nil }
        let prev = items[idx]
        items[idx].status = status; items[idx].lastError = status == "failed" ? errorMessage : nil
        do { try saveManifest() } catch { items[idx] = prev; return nil }
        return items[idx]
    }

    @discardableResult
    func remove(id: String) -> Bool {
        guard let idx = items.firstIndex(where: { $0.id == id }) else { return false }
        let removed = items.remove(at: idx)
        try? fm.removeItem(at: dirURL.appendingPathComponent(removed.fileName))
        try? saveManifest()
        return true
    }

    private func prepareDirectory() {
        try? fm.createDirectory(at: dirURL, withIntermediateDirectories: true)
        var url = dirURL
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? url.setResourceValues(values)
    }

    private func saveManifest() throws {
        let data = try JSONEncoder().encode(items)
        try data.write(to: manifestURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
}
