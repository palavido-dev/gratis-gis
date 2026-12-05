// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Where the client gets a bearer token. `AuthSession` is the real one; tests use a fake.
protocol TokenProviding {
    func accessToken() async -> String?
    func refreshAccessToken() async -> String?
}

extension AuthSession: TokenProviding {}

/// One row of `GET /api/items`. `data` is present only with `full=1`.
struct ItemSummary: Codable, Equatable, Identifiable {
    let id: String
    let title: String
    let type: String
    var description: String?
    var updatedAt: String?
    var ownerId: String?
    var data: JSONValue?

    /// False for a collection that is explicitly mapless; unknown data counts as mapped.
    var hasMap: Bool {
        guard let data else { return true }
        guard let id = data["mapId"]?.stringValue else { return false }
        return !id.isEmpty
    }
}

/// What the collections list needs from the portal. A protocol so the list's
/// merge and offline rules can be tested without a network.
protocol CollectionsAPI {
    func listCollections(limit: Int) async throws -> [ItemSummary]
}

/// The portal-api client. One instance per signed-in portal.
///
/// Routes here are portal-api's own (`/api/...`), reached directly: the web
/// client goes through a BFF that this app does not have (docs/mobile-field-app.md,
/// "What the app talks to"). Every request carries the bearer token; a 401
/// refreshes it once and retries, as the Android client's Ktor Auth plugin does.
final class PortalClient: CollectionsAPI {
    /// `PortalInfo.api.baseUrl`, ending in `/api`, no trailing slash.
    let apiBaseUrl: String
    private let tokens: TokenProviding
    private let session: URLSession

    init(apiBaseUrl: String, tokens: TokenProviding, session: URLSession = .shared) {
        self.apiBaseUrl = apiBaseUrl.trimmingTrailingSlashes()
        self.tokens = tokens
        self.session = session
    }

    /// `GET /api/items?type=data_collection&full=1`. A collection whose data carries
    /// no `mapId` (a form-first collection) is left out: the app opens and downloads
    /// collections through their map, so it cannot use one yet.
    func listCollections(limit: Int = 200) async throws -> [ItemSummary] {
        let items: [ItemSummary] = try await get("items", query: [
            URLQueryItem(name: "type", value: "data_collection"),
            URLQueryItem(name: "full", value: "1"),
            URLQueryItem(name: "limit", value: String(limit)),
        ])
        return items.filter(\.hasMap)
    }

    /// `GET /api/items/{id}`.
    func getItem(id: String) async throws -> ItemSummary {
        try await get("items/\(Self.pathSegment(id))")
    }

    func get<T: Decodable>(_ path: String, query: [URLQueryItem] = []) async throws -> T {
        let (data, _) = try await send(path: path, query: query)
        do { return try JSONDecoder().decode(T.self, from: data) }
        catch { throw PortalError.server(status: 200, message: "The portal's answer was not what the app expects (\(path))") }
    }

    /// Raw bytes of a GET, for GeoJSON and files the caller parses or streams itself.
    func getData(_ path: String, query: [URLQueryItem] = []) async throws -> Data {
        try await send(path: path, query: query).0
    }

    private func request(path: String, query: [URLQueryItem], token: String?) throws -> URLRequest {
        guard var components = URLComponents(string: apiBaseUrl + "/" + path) else {
            throw PortalError.validation(status: 400, message: "Bad request path: \(path)")
        }
        if !query.isEmpty { components.queryItems = query }
        guard let url = components.url else { throw PortalError.validation(status: 400, message: "Bad request path: \(path)") }
        var request = URLRequest(url: url, timeoutInterval: 60)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        return request
    }

    private func send(path: String, query: [URLQueryItem]) async throws -> (Data, HTTPURLResponse) {
        var token = await tokens.accessToken()
        var (data, response) = try await perform(try request(path: path, query: query, token: token))
        if response.statusCode == 401, let fresh = await tokens.refreshAccessToken(), fresh != token {
            token = fresh
            (data, response) = try await perform(try request(path: path, query: query, token: token))
        }
        guard response.statusCode < 400 else { throw Self.error(from: data, response: response) }
        return (data, response)
    }

    private func perform(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw PortalError.server(status: 0, message: "No HTTP response")
        }
        return (data, http)
    }

    static func error(from data: Data, response: HTTPURLResponse) -> PortalError {
        let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        return PortalError.forStatus(response.statusCode,
                                     message: PortalError.message(from: data, status: response.statusCode),
                                     retryAfter: response.value(forHTTPHeaderField: "Retry-After"), body: body)
    }

    /// A path segment, percent-encoded, so an id or layer key with a slash or space cannot change the route.
    static func pathSegment(_ s: String) -> String {
        var allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
        allowed.remove(charactersIn: "/")
        return s.addingPercentEncoding(withAllowedCharacters: allowed) ?? s
    }

    /// The bearer token goes only to the portal's own host. A presigned upload to the
    /// storage host must not carry it: it invalidates the signature.
    func isApiUrl(_ url: URL) -> Bool {
        guard let base = URL(string: apiBaseUrl) else { return false }
        guard url.scheme == base.scheme, url.host == base.host, url.port == base.port else { return false }
        let basePath = base.path.trimmingTrailingSlashes()
        return url.path == basePath || url.path.hasPrefix(basePath + "/")
    }
}
