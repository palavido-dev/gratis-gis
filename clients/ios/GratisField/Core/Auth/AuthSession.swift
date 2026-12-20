// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// The sign-in state machine, with no UI in it so it runs under XCTest against a
/// stubbed token endpoint. Same flow and same rules as the Android `AuthSession`:
/// OIDC authorization code with PKCE against the portal's Keycloak, the
/// `field-app` client, the `gratisgis://auth-callback` redirect (already allowed
/// in the realm, so iOS needs no Keycloak change), and `offline_access` so the
/// refresh token is a Keycloak offline session.
///
/// Flow: `beginSignIn` builds the authorization URL and remembers the verifier;
/// the host opens it; the redirect comes back through `completeSignIn`;
/// afterwards `accessToken()` serves the access token and refreshes it on
/// demand, and the HTTP client calls `refreshAccessToken()` on a 401.
actor AuthSession {
    static let clientId = "field-app"
    static let redirectUri = "gratisgis://auth-callback"
    static let callbackScheme = "gratisgis"
    static let scopes = "openid offline_access"

    private let store: TokenStore
    private let clientId: String
    private let redirectUri: String
    private let session: URLSession
    private let clock: () -> Date
    private var tokens: TokenSet?
    private var discovered: [String: OidcConfig] = [:]
    private var refreshing: Task<String?, Never>?
    private let changeContinuation: AsyncStream<Bool>.Continuation

    /// Emits true when a session starts and false when it ends, including when a
    /// refresh finds the session dead, so the UI never shows a user who is no longer signed in.
    nonisolated let changes: AsyncStream<Bool>

    init(store: TokenStore, clientId: String = AuthSession.clientId, redirectUri: String = AuthSession.redirectUri,
         session: URLSession = .shared, clock: @escaping () -> Date = Date.init) {
        self.store = store
        self.clientId = clientId
        self.redirectUri = redirectUri
        self.session = session
        self.clock = clock
        self.tokens = store.load()
        let pair = AsyncStream.makeStream(of: Bool.self, bufferingPolicy: .bufferingNewest(1))
        changes = pair.stream
        changeContinuation = pair.continuation
    }

    /// Nil when signed out.
    var currentTokens: TokenSet? { tokens }
    var isSignedIn: Bool { tokens != nil }

    /// Fetch and cache the issuer's discovery document. Only a successful read is cached.
    func discover(issuer: String) async throws -> OidcConfig {
        let key = issuer.trimmingTrailingSlashes()
        if let hit = discovered[key] { return hit }
        guard let url = URL(string: key + "/.well-known/openid-configuration") else {
            throw SignInError.failed("Not a web address: \(key)")
        }
        var request = URLRequest(url: url, timeoutInterval: 20)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let (data, response) = try await session.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status < 400 else { throw SignInError.failed("Discovery returned HTTP \(status)") }
        let config = try JSONDecoder().decode(OidcConfig.self, from: data)
        // The document must be about the server that was asked, or a portal could point at someone else's sign-in page.
        guard config.issuer.trimmingTrailingSlashes() == key else {
            throw SignInError.failed("The sign-in server answered for a different address")
        }
        discovered[key] = config
        return config
    }

    /// Build the URL to open in the browser and persist what the redirect will need.
    func beginSignIn(config: OidcConfig) throws -> URL {
        let verifier = Pkce.newVerifier()
        let state = Pkce.newState()
        store.savePending(PendingSignIn(verifier: verifier, state: state, issuer: config.issuer))
        guard var components = URLComponents(string: config.authorizationEndpoint) else {
            throw SignInError.failed("Bad authorization endpoint")
        }
        var items = components.queryItems ?? []
        items += [
            URLQueryItem(name: "response_type", value: "code"),
            URLQueryItem(name: "client_id", value: clientId),
            URLQueryItem(name: "redirect_uri", value: redirectUri),
            URLQueryItem(name: "scope", value: Self.scopes),
            URLQueryItem(name: "state", value: state),
            URLQueryItem(name: "code_challenge", value: Pkce.challenge(for: verifier)),
            URLQueryItem(name: "code_challenge_method", value: "S256"),
        ]
        components.queryItems = items
        guard let url = components.url else { throw SignInError.failed("Bad authorization endpoint") }
        return url
    }

    /// Handle the redirect. Verifies `state` against the pending sign-in,
    /// exchanges the code with the verifier, stores the tokens. Throws
    /// `SignInError` on any refusal; the pending record is cleared either way so
    /// a stale redirect cannot be replayed.
    @discardableResult
    func completeSignIn(redirect: URL) async throws -> TokenSet {
        guard let pending = store.loadPending() else { throw SignInError.failed("No sign-in in progress") }
        store.savePending(nil)
        let params = Self.queryParameters(of: redirect)
        // The text comes from whoever fired the redirect, so it is not shown.
        if let err = params["error"] { throw SignInError.failed("The sign-in was refused (\(err))") }
        guard let state = params["state"] else { throw SignInError.failed("Redirect carried no state") }
        guard state == pending.state else { throw SignInError.failed("Redirect state did not match") }
        guard let code = params["code"] else { throw SignInError.failed("Redirect carried no code") }
        let config = try await discover(issuer: pending.issuer)
        let (data, status) = try await postForm(config.tokenEndpoint, [
            ("grant_type", "authorization_code"),
            ("client_id", clientId),
            ("redirect_uri", redirectUri),
            ("code", code),
            ("code_verifier", pending.verifier),
        ])
        guard status < 400 else { throw SignInError.failed("Token exchange failed: \(Self.describe(data))") }
        let set = TokenSet.from(try JSONDecoder().decode(TokenResponse.self, from: data), now: clock())
        store.save(set)
        tokens = set
        changeContinuation.yield(true)
        return set
    }

    /// Forget the session locally. The Keycloak offline session stays revocable
    /// server-side; ending it from the device is later work.
    func signOut() {
        store.clear()
        store.savePending(nil)
        tokens = nil
        changeContinuation.yield(false)
    }

    /// The access token held now, fresh or not, without any refresh.
    func currentAccessToken() -> String? { tokens?.accessToken }

    func accessToken() async -> String? {
        guard let current = tokens else { return nil }
        if current.isFresh(now: clock()) { return current.accessToken }
        return await refresh(rejected: nil)
    }

    /// Called by the HTTP client after a 401: the server refused the token it was
    /// just sent, however fresh the local clock thinks it is (the session was
    /// revoked, the realm key rotated, or the device clock is behind). It is
    /// refreshed unless another caller already replaced it.
    func refreshAccessToken() async -> String? {
        await refresh(rejected: tokens?.accessToken)
    }

    /// One refresh at a time: callers that arrive while one is running share its answer.
    private func refresh(rejected: String?) async -> String? {
        if let running = refreshing { return await running.value }
        let task = Task { await self.doRefresh(rejected: rejected) }
        refreshing = task
        let result = await task.value
        refreshing = nil
        return result
    }

    private func doRefresh(rejected: String?) async -> String? {
        guard let current = tokens else { return nil }
        if current.accessToken != rejected, current.isFresh(now: clock()) { return current.accessToken }
        guard let refresh = current.refreshToken else { return signOutAndNil(ifStill: current) }
        guard let issuer = current.issuer else { return signOutAndNil(ifStill: current) }
        // Unreachable or broken discovery says nothing about the session.
        guard let config = try? await discover(issuer: issuer) else { return nil }
        guard let (data, status) = try? await postForm(config.tokenEndpoint, [
            ("grant_type", "refresh_token"),
            ("client_id", clientId),
            ("refresh_token", refresh),
        ]) else { return nil }
        if status == 401 || (status == 400 && Self.oauthError(data) == "invalid_grant") {
            // The offline session was revoked or idled out, or the client is no
            // longer accepted: the refresh token is dead.
            return signOutAndNil(ifStill: current)
        }
        // A rate limit, a timeout, a 5xx or an unexpected 400 says nothing about
        // the grant. Discarding the 30 day offline session over one would force an
        // interactive sign-in, which needs coverage. Keep the tokens; the caller retries.
        guard status < 400, let response = try? JSONDecoder().decode(TokenResponse.self, from: data) else { return nil }
        // The awaits above let signOut() or a new sign-in run. If the session this
        // refresh was for is gone or replaced, writing its tokens back would
        // restore a user who signed out. Hand back whatever is current instead.
        guard tokens?.refreshToken == refresh else { return tokens?.accessToken }
        var set = TokenSet.from(response, now: clock())
        // Keycloak rotates refresh tokens only when configured to; keep the old one when omitted.
        if set.refreshToken == nil { set = set.replacing(refreshToken: refresh) }
        store.save(set)
        tokens = set
        return set.accessToken
    }

    /// Ends the session only if it is still the one the caller read, so a refresh
    /// that was overtaken by a new sign-in cannot sign the new user out.
    private func signOutAndNil(ifStill read: TokenSet) -> String? {
        if tokens == read { signOut() }
        return nil
    }

    private func postForm(_ endpoint: String, _ fields: [(String, String)]) async throws -> (Data, Int) {
        guard let url = URL(string: endpoint) else { throw SignInError.failed("Bad token endpoint") }
        var request = URLRequest(url: url, timeoutInterval: 20)
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.httpBody = Data(fields.map { "\(Self.formEncode($0.0))=\(Self.formEncode($0.1))" }.joined(separator: "&").utf8)
        let (data, response) = try await session.data(for: request)
        return (data, (response as? HTTPURLResponse)?.statusCode ?? 0)
    }

    nonisolated static func formEncode(_ s: String) -> String {
        // ASCII only: CharacterSet.alphanumerics includes non-ASCII letters, which must be encoded.
        let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
        return s.addingPercentEncoding(withAllowedCharacters: allowed) ?? s
    }

    nonisolated static func queryParameters(of url: URL) -> [String: String] {
        var out: [String: String] = [:]
        for item in URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? [] {
            if let v = item.value { out[item.name] = v }
        }
        return out
    }

    nonisolated static func oauthError(_ data: Data) -> String? {
        ((try? JSONSerialization.jsonObject(with: data)) as? [String: Any])?["error"] as? String
    }

    nonisolated static func describe(_ data: Data) -> String {
        if let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
           let text = (obj["error_description"] ?? obj["error"]) as? String { return text }
        return String(String(decoding: data, as: UTF8.self).prefix(200))
    }
}


/// Decides when the person must confirm the sign-in server before the sheet opens. A portal names its own sign-in
/// server, so an address from a link or QR code is not trusted blindly: no question when the server is on the portal's
/// own host or this phone already signed in to this portal through it, otherwise both hosts are shown.
enum SignInTrust {
    static func host(_ url: String) -> String {
        (URL(string: url.trimmingCharacters(in: .whitespacesAndNewlines))?.host ?? url).lowercased()
    }

    static func needsConfirm(portalUrl: String, issuer: String, trusted: String?) -> Bool {
        if host(portalUrl) == host(issuer) { return false }
        guard let trusted else { return true }
        return trusted.trimmingTrailingSlashes().lowercased() != issuer.trimmingTrailingSlashes().lowercased()
    }
}
