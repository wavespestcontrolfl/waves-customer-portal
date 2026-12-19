import Foundation
import Security

// Isolated Keychain for Waves Vision (strictly separate from ios/WavesPay).
enum VisionKeychain {
    private static let service = "com.wavespestcontrol.wavesvision"

    static func write(key: String, value: String) {
        guard let data = value.data(using: .utf8) else { return }
        let base: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: key]
        SecItemDelete(base as CFDictionary)
        var add = base
        add[kSecValueData as String] = data
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(add as CFDictionary, nil)
    }

    static func read(key: String) -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
            kSecAttrAccount as String: key, kSecReturnData as String: true, kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var out: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    static func delete(key: String) {
        SecItemDelete([kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: key] as CFDictionary)
    }
}

struct VisionStop: Identifiable, Sendable {
    let id: String
    let customerId: String?
    let customerName: String
    let address: String
    let city: String
    let serviceType: String
    let status: String
    var streetLabel: String { address.split(separator: ",").first.map(String.init) ?? address }
}

struct VisionUser: Sendable {
    let id: String
    let name: String
    let role: String
}

struct VisionInstantAnswer: Sendable {
    let lines: [String]
    let visitId: String?
}

enum VisionAPIError: LocalizedError {
    case unauthorized, unconfirmedSend, badResponse, http(Int, String)

    var errorDescription: String? {
        switch self {
        case .unauthorized: return "Sign in to Waves Vision first."
        case .unconfirmedSend: return "Customer texts require preview and second confirmation."
        case .badResponse: return "Unexpected response from Waves portal."
        case .http(let code, let msg): return msg.isEmpty ? "Server error (\(code))." : msg
        }
    }
}

// Connects directly to existing live Waves Admin & Tech API routes ($0 new backend).
final class WavesAPI: @unchecked Sendable {
    let baseURL: URL
    private let session: URLSession
    private var overrideToken: String?

    init(baseURL: URL? = nil, session: URLSession = .shared, token: String? = nil) {
        let raw = (Bundle.main.object(forInfoDictionaryKey: "WAVESVISION_API_BASE") as? String) ?? "https://portal.wavespestcontrol.com/api"
        self.baseURL = baseURL ?? URL(string: raw)!
        self.session = session
        self.overrideToken = token
    }

    var token: String? {
        get { overrideToken ?? VisionKeychain.read(key: "staffToken") }
        set {
            overrideToken = newValue
            if let v = newValue, !v.isEmpty { VisionKeychain.write(key: "staffToken", value: v) }
            else { VisionKeychain.delete(key: "staffToken") }
        }
    }

    func login(email: String, password: String) async throws -> (user: VisionUser?, mfaChallenge: String?) {
        let obj = try await jsonRequest("POST", "/admin/auth/login", body: ["email": email, "password": password], auth: false)
        if obj["mfaRequired"] as? Bool == true, let chal = obj["challengeToken"] as? String { return (nil, chal) }
        guard let jwt = obj["token"] as? String else { throw VisionAPIError.badResponse }
        token = jwt
        return (parseUser(obj["user"] as? [String: Any]), nil)
    }

    func completeMFA(challengeToken: String, code: String) async throws -> VisionUser? {
        let obj = try await jsonRequest("POST", "/admin/auth/login/mfa", body: ["challengeToken": challengeToken, "code": code], auth: false)
        guard let jwt = obj["token"] as? String else { throw VisionAPIError.badResponse }
        token = jwt
        return parseUser(obj["user"] as? [String: Any])
    }

    func fetchCurrentUser() async throws -> VisionUser? {
        parseUser(try await jsonRequest("GET", "/admin/auth/me"))
    }

    func fetchTodayStops(etDate: String) async throws -> [VisionStop] {
        let obj = try await jsonRequest("GET", "/admin/dispatch/\(etDate)")
        let rows = (obj["services"] as? [[String: Any]]) ?? []
        let ended: Set<String> = ["completed", "cancelled", "skipped", "no_show", "rescheduled"]
        let mapped: [VisionStop] = rows.compactMap { row in
            guard let id = row["id"] as? String else { return nil }
            let name = ((row["customerName"] as? String) ?? "Customer").trimmingCharacters(in: .whitespaces)
            return VisionStop(
                id: id, customerId: row["customerId"] as? String, customerName: name,
                address: (row["address"] as? String) ?? "", city: (row["city"] as? String) ?? "",
                serviceType: (row["serviceType"] as? String) ?? "Service", status: (row["status"] as? String) ?? "scheduled"
            )
        }
        return mapped.sorted { !ended.contains($0.status) && ended.contains($1.status) }
    }

    func fetchInstantAnswer(kind: String) async throws -> VisionInstantAnswer {
        let obj = try await jsonRequest("GET", "/tech/answers/\(kind)")
        return VisionInstantAnswer(lines: (obj["lines"] as? [String]) ?? [], visitId: obj["visitId"] as? String)
    }

    // Visual-only access codes (never passed to AVSpeechSynthesizer).
    func fetchVisualAccessCodes(visitId: String) async throws -> [String] {
        let obj = try await jsonRequest("GET", "/admin/access-codes/visits/\(visitId)")
        let list = (obj["accessCodes"] as? [[String: Any]]) ?? []
        return list.compactMap { row in
            let kind = ((row["kind"] as? String) ?? "code").capitalized
            let code = (row["code"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let note = (row["instructions"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if !code.isEmpty { return note.isEmpty ? "\(kind): \(code)" : "\(kind): \(code) (\(note))" }
            return note.isEmpty ? nil : "\(kind): \(note)"
        }
    }

    func fetchMorningMixSummary() async throws -> [String] {
        let obj = try await jsonRequest("GET", "/tech/mix-plan")
        var out: [String] = []
        if let loads = obj["estimatedRigLoads"] as? [String: Any] {
            if let t1 = loads["tank_110_1"] as? [String: Any], let g = t1["gallons"] as? Double, g > 0 { out.append("Tank #1: \(Int(g.rounded())) gal") }
            if let fz = loads["flowzone_4_gal"] as? [String: Any], let f = fz["fills"] as? Int, f > 0 { out.append("FlowZone: \(f) fill(s)") }
        }
        if let warns = obj["routeWarnings"] as? [String] { out.append(contentsOf: warns.prefix(2)) }
        return out
    }

    func placeCustomerCall(serviceId: String) async throws -> String {
        let obj = try await jsonRequest("POST", "/tech/line/call", body: ["scheduledServiceId": serviceId])
        return (obj["message"] as? String) ?? "Ringing your phone from Waves business line."
    }

    func sendConfirmedText(_ pending: PendingTextConfirm) async throws -> String {
        guard pending.confirmed else { throw VisionAPIError.unconfirmedSend }
        if let kind = pending.kind, !kind.isEmpty {
            let obj = try await jsonRequest("POST", "/tech/line/set-text", body: ["scheduledServiceId": pending.serviceId, "kind": kind])
            return (obj["message"] as? String) ?? "Set text sent."
        }
        let obj = try await jsonRequest("POST", "/tech/line/sms", body: ["scheduledServiceId": pending.serviceId, "body": pending.body])
        return (obj["message"] as? String) ?? "Text sent from Waves line."
    }

    // Uploads a silent MP4 clip or JPEG photo directly to S3 via live /tech/services/:id/recap-media.
    func uploadRecapMedia(serviceId: String, role: String, mediaType: String, contentType: String, fileData: Data, durationMs: Int?) async throws -> String {
        let presign = try await jsonRequest("POST", "/tech/services/\(serviceId)/recap-media/presign", body: [
            "role": role, "mediaType": mediaType, "contentType": contentType,
        ])
        guard let mediaId = presign["mediaId"] as? String, let urlStr = presign["uploadUrl"] as? String, let uploadURL = URL(string: urlStr) else {
            throw VisionAPIError.badResponse
        }
        var put = URLRequest(url: uploadURL)
        put.httpMethod = "PUT"
        put.setValue(contentType, forHTTPHeaderField: "Content-Type")
        put.httpBody = fileData
        let (_, putResp) = try await session.data(for: put)
        guard let http = putResp as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            throw VisionAPIError.http((putResp as? HTTPURLResponse)?.statusCode ?? 0, "Media upload failed.")
        }
        let confirmBody: [String: Any] = durationMs.map { ["durationMs": $0] } ?? [:]
        _ = try await jsonRequest("POST", "/tech/services/\(serviceId)/recap-media/\(mediaId)/confirm", body: confirmBody)
        return mediaId
    }

    func transcribeSoloNote(serviceId: String, customerId: String?, audioData: Data, durationSeconds: Int) async throws -> String {
        var comps = URLComponents(url: baseURL.appendingPathComponent("tech/dictation"), resolvingAgainstBaseURL: false)!
        var q = [URLQueryItem(name: "service_id", value: serviceId), URLQueryItem(name: "channel", value: "tech_note")]
        if let cid = customerId { q.append(URLQueryItem(name: "customer_id", value: cid)) }
        comps.queryItems = q
        guard let jwt = token else { throw VisionAPIError.unauthorized }
        let boundary = "WavesVision-\(UUID().uuidString)"
        var req = URLRequest(url: comps.url!)
        req.httpMethod = "POST"
        req.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(jwt)", forHTTPHeaderField: "Authorization")
        var body = Data()
        body.append("--\(boundary)\r\nContent-Disposition: form-data; name=\"duration_seconds\"\r\n\r\n\(durationSeconds)\r\n".data(using: .utf8)!)
        body.append("--\(boundary)\r\nContent-Disposition: form-data; name=\"audio\"; filename=\"solo.m4a\"\r\nContent-Type: audio/mp4\r\n\r\n".data(using: .utf8)!)
        body.append(audioData)
        body.append("\r\n--\(boundary)--\r\n".data(using: .utf8)!)
        req.httpBody = body
        let (data, resp) = try await session.data(for: req)
        return (try decodeJSON(data: data, resp: resp)["text"] as? String) ?? ""
    }

    func extractVoiceFillProducts(serviceId: String, note: String) async throws -> [String] {
        let obj = try await jsonRequest("POST", "/admin/dispatch/\(serviceId)/fast-complete/voice-fill/products", body: ["note": note])
        return ((obj["products"] as? [[String: Any]]) ?? []).compactMap { row in
            let heard = (row["heard"] as? String) ?? (row["productId"] as? String) ?? ""
            let amt = row["amount"].map { "\($0)" } ?? ""
            let unit = (row["unit"] as? String) ?? ""
            return heard.isEmpty ? nil : "\(heard) \(amt) \(unit)".trimmingCharacters(in: .whitespaces)
        }
    }

    func stageFieldFindingLead(customerId: String?, serviceId: String, serviceType: String, notes: String) async throws -> String {
        var body: [String: Any] = ["scheduledServiceId": serviceId, "leadServiceType": serviceType, "notes": notes, "urgency": "normal"]
        if let cid = customerId { body["customerId"] = cid }
        let obj = try await jsonRequest("POST", "/tech/field-lead", body: body)
        return (obj["success"] as? Bool == true) ? "Yard finding staged for estimate." : "Could not stage yard finding."
    }

    func queryIntelligenceBar(prompt: String, ownerMode: Bool) async throws -> String {
        let obj = try await jsonRequest("POST", "/admin/intelligence-bar/query", body: [
            "prompt": prompt,
            "context": ownerMode ? "dashboard" : "tech",
            "dictation_used": true,
        ])
        return (obj["response"] as? String) ?? "No reply from Intelligence Bar."
    }

    private func jsonRequest(_ method: String, _ path: String, body: [String: Any]? = nil, auth: Bool = true) async throws -> [String: Any] {
        let clean = path.hasPrefix("/") ? String(path.dropFirst()) : path
        let url = URL(string: clean, relativeTo: baseURL.appendingPathComponent(""))!.absoluteURL
        var req = URLRequest(url: url)
        req.httpMethod = method
        if auth {
            guard let jwt = token else { throw VisionAPIError.unauthorized }
            req.setValue("Bearer \(jwt)", forHTTPHeaderField: "Authorization")
        }
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let (data, resp) = try await session.data(for: req)
        return try decodeJSON(data: data, resp: resp)
    }

    private func decodeJSON(data: Data, resp: URLResponse) throws -> [String: Any] {
        guard let http = resp as? HTTPURLResponse else { throw VisionAPIError.badResponse }
        let obj = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
        if http.statusCode == 401 { throw VisionAPIError.unauthorized }
        guard (200..<300).contains(http.statusCode) else { throw VisionAPIError.http(http.statusCode, (obj["error"] as? String) ?? "") }
        return obj
    }

    private func parseUser(_ dict: [String: Any]?) -> VisionUser? {
        guard let d = dict, let id = d["id"] as? String else { return nil }
        return VisionUser(id: id, name: (d["name"] as? String) ?? "Tech", role: (d["role"] as? String) ?? "technician")
    }
}
