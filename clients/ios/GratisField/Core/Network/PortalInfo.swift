// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// `GET /api/portal-info`. Mirrors `PortalInfo` in shared-types and the Android model.
struct PortalInfo: Codable, Equatable {
    struct Api: Codable, Equatable { let baseUrl: String }
    struct Auth: Codable, Equatable {
        let type: String
        let issuer: String
        /// Alias of the one sign-in method people must use, when the organization requires its identity provider. Sent to the
        /// sign-in page as `kc_idp_hint`. Absent from a portal that predates the setting, which signs in as it always did.
        var providerOnly: String? = nil
    }
    let name: String
    let version: String
    let api: Api
    let auth: Auth
    /// What the portal's operator allows for voice and track logs. Absent from an older portal, which keeps today's behaviour.
    var fieldPolicy: FieldPolicyWire? = nil

    /// What the phone stored at sign-in, with only the version taken from a fresh read. The sign-in server and the rest stay
    /// as they were confirmed at sign-in; the version says what the portal can do now, so an upgrade or downgrade is noticed.
    func withVersion(of fresh: PortalInfo) -> PortalInfo {
        guard fresh.version != version else { return self }
        return PortalInfo(name: name, version: fresh.version, api: api, auth: auth, fieldPolicy: fieldPolicy)
    }
}

/// Error taxonomy, the same as the Android `PortalError` and the Python client,
/// so the native clients talk about failures the same way. The queue's
/// retry-or-park decision is NOT made here; that is `sync.outcome` in the engine.
enum PortalError: Error, Equatable, LocalizedError {
    /// 401 or 403. `code` is the server's error code when it sent one (`org_read_only`).
    case auth(status: Int, message: String, code: String?)
    /// 404. `code` is the server's error code when it sent one (`layer_not_found`: the portal's own "this layer is gone").
    case notFound(message: String, code: String? = nil)
    /// 400 or 422: the server refused the bytes deterministically.
    case validation(status: Int, message: String)
    case conflict(message: String, code: String?)
    /// 429, or 503 with Retry-After.
    case rateLimit(status: Int, message: String, retryAfterSeconds: Int?)
    case server(status: Int, message: String)

    var status: Int {
        switch self {
        case .auth(let s, _, _), .validation(let s, _), .rateLimit(let s, _, _), .server(let s, _): return s
        case .notFound: return 404
        case .conflict: return 409
        }
    }

    var message: String {
        switch self {
        case .auth(_, let m, _), .notFound(let m, _), .validation(_, let m), .conflict(let m, _),
             .rateLimit(_, let m, _), .server(_, let m): return m
        }
    }

    var errorDescription: String? { "\(status): \(message)" }

    static func forStatus(_ status: Int, message: String, retryAfter: String?, body: [String: Any]? = nil) -> PortalError {
        let code = body?["code"] as? String
        switch status {
        case 401, 403: return .auth(status: status, message: message, code: code)
        case 404: return .notFound(message: message, code: code)
        case 400, 422: return .validation(status: status, message: message)
        case 409: return .conflict(message: message, code: code)
        case 429: return .rateLimit(status: status, message: message, retryAfterSeconds: retryAfter.flatMap { Int($0.trimmingCharacters(in: .whitespaces)) })
        case 503:
            if let retryAfter { return .rateLimit(status: status, message: message, retryAfterSeconds: Int(retryAfter.trimmingCharacters(in: .whitespaces))) }
            return .server(status: status, message: message)
        default: return .server(status: status, message: message)
        }
    }

    /// The message to show for a failed response body: the server's `message` or `error`, else the status text.
    static func message(from data: Data, status: Int) -> String {
        if let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
            if let m = obj["message"] as? String, !m.isEmpty { return m }
            if let m = obj["message"] as? [String], !m.isEmpty { return m.joined(separator: "; ") }
            if let e = obj["error"] as? String, !e.isEmpty { return e }
        }
        return HTTPURLResponse.localizedString(forStatusCode: status)
    }
}

enum PortalDiscovery {
    /// `GET {portalUrl}/api/portal-info`, unauthenticated. The one call made before there is a session.
    static func discover(portalUrl: String, session: URLSession = .shared) async throws -> PortalInfo {
        let base = portalUrl.trimmingCharacters(in: .whitespacesAndNewlines).trimmingTrailingSlashes()
        guard let url = URL(string: base + "/api/portal-info"), url.scheme != nil, url.host != nil else {
            throw PortalError.validation(status: 400, message: String(format: String(localized: "msg_not_web_address"), base))
        }
        var request = URLRequest(url: url, timeoutInterval: 15)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let (data, response) = try await session.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status < 400 else {
            let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            throw PortalError.forStatus(status, message: PortalError.message(from: data, status: status),
                                        retryAfter: (response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Retry-After"), body: body)
        }
        return try JSONDecoder().decode(PortalInfo.self, from: data)
    }
}

extension String {
    func trimmingTrailingSlashes() -> String {
        var s = self
        while s.hasSuffix("/") { s.removeLast() }
        return s
    }
}
