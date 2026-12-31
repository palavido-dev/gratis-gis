// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation
import os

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

    /// Set only on a managed phone whose organization asked for clearing. Without it a refused refresh signs the person
    /// out and nothing is cleared.
    private let revocation: RevocationWatch?
    /// Called once, when the portal has confirmed twice that the account was removed, before the session is signed out.
    private var onRevoked: (@Sendable () async -> Void)?

    func setRevocationHandler(_ handler: @escaping @Sendable () async -> Void) { onRevoked = handler }

    /// Called after the portal said the person's provider sign-in has ended and the phone was signed out because of it.
    private var onProviderSignInEnded: (@Sendable () async -> Void)?

    func setProviderSignInEndedHandler(_ handler: @escaping @Sendable () async -> Void) { onProviderSignInEnded = handler }

    /// The code on a 401 when the person's sign-in with their organization's provider has ended.
    static let providerSignInRequired = "provider_signin_required"

    init(store: TokenStore, clientId: String = AuthSession.clientId, redirectUri: String = AuthSession.redirectUri,
         session: URLSession = .shared, clock: @escaping () -> Date = Date.init, revocation: RevocationWatch? = nil) {
        self.revocation = revocation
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

    /// Called with the new person's user id after a sign-in is verified and before its tokens are stored.
    private var beforeSignIn: (@Sendable (String?) async -> Void)?

    func setBeforeSignIn(_ hook: (@Sendable (String?) async -> Void)?) { beforeSignIn = hook }

    /// Fetch and cache the issuer's discovery document. Only a successful read is cached.
    func discover(issuer: String, timeout: TimeInterval = 20) async throws -> OidcConfig {
        let key = issuer.trimmingTrailingSlashes()
        if let hit = discovered[key] { return hit }
        guard let url = URL(string: key + "/.well-known/openid-configuration") else {
            throw SignInError.failed(String(format: String(localized: "msg_not_web_address"), key))
        }
        var request = URLRequest(url: url, timeoutInterval: timeout)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let (data, response) = try await session.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status < 400 else { throw SignInError.failed("Discovery returned HTTP \(status)") }
        let config = try JSONDecoder().decode(OidcConfig.self, from: data)
        // The document must be about the server that was asked, or a portal could point at someone else's sign-in page.
        guard config.issuer.trimmingTrailingSlashes() == key else {
            throw SignInError.failed(String(localized: "msg_signin_other_address"))
        }
        // The pages the person types a password into, and the address the code is traded at, must be the issuer's own.
        // Otherwise a portal could name an issuer on its own host and point the endpoints at someone else's server.
        for endpoint in [config.authorizationEndpoint, config.tokenEndpoint, config.endSessionEndpoint, config.revocationEndpoint].compactMap({ $0 }) {
            guard SignInTrust.sameOrigin(key, endpoint) else {
                throw SignInError.failed(String(localized: "msg_signin_endpoints"))
            }
        }
        discovered[key] = config
        return config
    }

    /// Build the URL to open in the browser and persist what the redirect will need.
    func beginSignIn(config: OidcConfig, providerHint: String? = nil) throws -> URL {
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
        // After a sign-out the browser may still hold the last person's sign-in cookie: ask for the password again once.
        if store.loadFreshLogin() { items.append(URLQueryItem(name: "prompt", value: "login")) }
        // The organization requires its identity provider: go straight there instead of showing a password form.
        if let hint = providerHint?.trimmingCharacters(in: .whitespaces), !hint.isEmpty {
            items.append(URLQueryItem(name: "kc_idp_hint", value: hint))
        }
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
        endUnknown = false
        let params = Self.queryParameters(of: redirect)
        // The text comes from whoever fired the redirect, so it is not shown.
        if let err = params["error"] { throw SignInError.failed(String(format: String(localized: "msg_signin_refused"), err)) }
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
        // The token must come from the server the person confirmed.
        guard let issued = set.issuer, issued.trimmingTrailingSlashes() == pending.issuer.trimmingTrailingSlashes() else {
            throw SignInError.failed(String(localized: "msg_signin_mismatch"))
        }
        revocation?.clear()
        // Whatever the previous person had running (a track) ends before the new tokens are stored, not after.
        await beforeSignIn?(set.subject)
        store.saveFreshLogin(false)
        store.save(set)
        tokens = set
        changeContinuation.yield(true)
        return set
    }

    /// How long the sign-in server gets to end the session after a sign-out.
    static let endSessionLimit: TimeInterval = 5

    /// The background ask to the sign-in server after the latest sign-out, kept so a test can wait for it.
    private(set) var endSessionTask: Task<Void, Never>?

    /// Forget the session on the phone, then ask the sign-in server to end it as well so a copy of the refresh token
    /// taken earlier stops working. The ask is best effort: it runs in the background with a short limit, never delays
    /// the sign-out, and is skipped with no connection. Pass `endAtServer: false` when the server already refused the
    /// session or the account was removed.
    func signOut(endAtServer: Bool = true) {
        let held = tokens
        // Signing out ends the account's session, so a first sighting does not carry over to whoever signs in next.
        revocation?.clear()
        store.clear()
        store.savePending(nil)
        store.saveFreshLogin(true)
        tokens = nil
        changeContinuation.yield(false)
        if endAtServer, let held {
            if let refresh = held.refreshToken, let issuer = held.issuer {
                // Kept until the server has taken it, so an end that never got through is tried again before the next sign-in page.
                store.saveUnfinishedEnd(UnfinishedEnd(issuer: issuer, refreshToken: refresh))
                endSessionTask = Task { _ = await self.finishUnfinishedEnd() }
            } else {
                // Nothing to end it with: the browser may still hold the person's sign-in, so the next page opens privately.
                endUnknown = true
                Logger(subsystem: "org.gratisgis.field", category: "sign-out").notice("sign-in server session not ended: no refresh token or issuer")
            }
        }
    }

    /// Set when a sign-out had nothing to end the server session with. Cleared by the next completed sign-in.
    private var endUnknown = false

    /// Before the sign-in page opens: finish ending the earlier session if that did not get through. True only when the server
    /// has taken the end (or nothing needed ending). False means the browser may still hold the last person's sign-in, so the
    /// page is opened in a private session that shares no cookies (a sign-in through the usual session would be carried over
    /// or stopped).
    func prepareSignIn() async -> Bool {
        if store.loadUnfinishedEnd() == nil { return !endUnknown }
        return await finishUnfinishedEnd()
    }

    /// Revoke the refresh token kept by the last sign-out at the sign-in server, giving up after `endSessionLimit`. The token is
    /// forgotten only when the server answered with success (which includes a session that is already gone) or the token itself
    /// has expired. Any refusal may leave the session alive. Never throws; false when it did not finish.
    func finishUnfinishedEnd() async -> Bool {
        guard let end = store.loadUnfinishedEnd() else { return true }
        if hasExpired(end.refreshToken) {
            store.saveUnfinishedEnd(nil)
            return true
        }
        let log = Logger(subsystem: "org.gratisgis.field", category: "sign-out")
        // One budget for the whole ask: discovery and the request share the limit, as on Android.
        let started = Date()
        guard let config = try? await discover(issuer: end.issuer, timeout: Self.endSessionLimit) else {
            log.notice("sign-in server session not ended: discovery failed")
            return false
        }
        let useRevocation = config.revocationEndpoint != nil
        guard let endpoint = config.revocationEndpoint ?? config.endSessionEndpoint else {
            log.notice("sign-in server session not ended: no end-of-session address")
            return false
        }
        let fields: [(String, String)] = useRevocation
            ? [("client_id", clientId), ("token", end.refreshToken), ("token_type_hint", "refresh_token")]
            : [("client_id", clientId), ("refresh_token", end.refreshToken)]
        do {
            let left = Self.endSessionLimit - Date().timeIntervalSince(started)
            guard left > 0.1 else {
                log.notice("sign-in server session not ended: out of time")
                return false
            }
            let (_, status) = try await postForm(endpoint, fields, timeout: left)
            // Only a success counts. A refusal (a bad request, a failed client check, a proxy) may leave the session alive.
            if (200..<300).contains(status) {
                store.saveUnfinishedEnd(nil)
                return true
            }
            log.notice("sign-in server session not ended: HTTP \(status)")
            return false
        } catch {
            // Only the kind of failure is logged, never an address or a token.
            log.notice("sign-in server session not ended: request failed (\((error as NSError).code))")
            return false
        }
    }

    /// A refresh token that carries its own expiry and is past it cannot be used any more, so there is nothing to end.
    private func hasExpired(_ token: String) -> Bool {
        guard let exp = TokenSet.jwtClaims(token)?["exp"] as? NSNumber else { return false }
        return exp.doubleValue <= clock().timeIntervalSince1970
    }

    /// The portal's answers, from the HTTP client. A good answer forgets a first sighting; the portal naming the account
    /// as disabled or deleted is a sighting. Does nothing without a revocation watch.
    func noteResponse(status: Int, code: String?, token: String? = nil) async {
        // The person's sign-in with their organization's provider ended. The account itself is fine, so this is not a removal:
        // a plain sign-out that keeps every unsent record, draft, photo and track, then the person signs in again as themselves.
        // The portal already ended the session, so there is nothing to end at the sign-in server.
        // Only when the request that was refused carried the access token held now: on a weak connection answers arrive late,
        // and one meant for the earlier session must not sign out someone who has just signed in again.
        if status == 401, code == Self.providerSignInRequired {
            if let token, tokens?.accessToken == token {
                signOut(endAtServer: false)
                await onProviderSignInEnded?()
            }
            return
        }
        guard let revocation else { return }
        if (200..<300).contains(status) {
            revocation.clear()
        } else if RevocationSignal.fromApi(status: status, code: code) {
            guard let account = accountKey() else { return }
            await confirmed(revocation.signal(account: account))
        }
    }

    /// Who the signed-in session belongs to: the person and the sign-in server, so a sighting is only ever counted for them.
    private func accountKey() -> String? {
        guard let sub = tokens?.subject, let iss = tokens?.issuer else { return nil }
        return "\(sub)|\(iss.trimmingTrailingSlashes())"
    }

    private func confirmed(_ outcome: RevocationWatch.Outcome) async {
        guard outcome == .confirmed else { return }
        revocation?.clear()
        await onRevoked?()
        signOut(endAtServer: false)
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
        if let revocation, RevocationSignal.fromRefresh(status: status, error: Self.oauthError(data), description: Self.oauthDescription(data)) {
            // The sign-in server says the user is disabled. Look twice before acting; the tokens stay until then.
            guard tokens == current, let account = accountKey() else { return nil }
            await confirmed(revocation.signal(account: account))
            return nil
        }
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
        if tokens == read { signOut(endAtServer: false) }
        return nil
    }

    private func postForm(_ endpoint: String, _ fields: [(String, String)], timeout: TimeInterval = 20) async throws -> (Data, Int) {
        guard let url = URL(string: endpoint) else { throw SignInError.failed("Bad token endpoint") }
        var request = URLRequest(url: url, timeoutInterval: timeout)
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

    nonisolated static func oauthDescription(_ data: Data) -> String? {
        ((try? JSONSerialization.jsonObject(with: data)) as? [String: Any])?["error_description"] as? String
    }

    nonisolated static func describe(_ data: Data) -> String {
        if let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
           let text = (obj["error_description"] ?? obj["error"]) as? String { return text }
        return String(String(decoding: data, as: UTF8.self).prefix(200))
    }
}


/// Decides when the person must confirm the sign-in server before the sheet opens. A portal names its own sign-in
/// server and its own API address, so an address from a link or QR code is not trusted blindly: no question when both are
/// on the portal's own host or this phone already signed in to this portal through the same pair, otherwise the hosts
/// are shown.
enum SignInTrust {
    /// The host in its ASCII (punycode) form, so a look-alike made of other letters cannot read like the real one.
    static func host(_ url: String) -> String {
        (URLComponents(string: url.trimmingCharacters(in: .whitespacesAndNewlines))?.encodedHost ?? url).lowercased()
    }

    /// What a trusted portal is remembered by: its sign-in server and its API address.
    static func fingerprint(issuer: String, apiBaseUrl: String) -> String {
        issuer.trimmingTrailingSlashes().lowercased() + " " + apiBaseUrl.trimmingTrailingSlashes().lowercased()
    }

    /// `fromLink` is true when the person did not type the address but it came from a link or QR code (and the phone is
    /// not managed): a portal this phone has not signed in to before (`trusted` is nil) is then confirmed once even when
    /// everything is on its own host, because a printed look-alike address would otherwise lead straight to a sign-in page.
    static func needsConfirm(portalUrl: String, issuer: String, apiBaseUrl: String, trusted: String?, fromLink: Bool = false) -> Bool {
        let portal = host(portalUrl)
        if portal == host(issuer) && portal == host(apiBaseUrl) { return fromLink && trusted == nil }
        guard let trusted else { return true }
        return trusted != fingerprint(issuer: issuer, apiBaseUrl: apiBaseUrl)
    }

    /// Whether `endpoint` has the scheme, host and port of `issuer`.
    static func sameOrigin(_ issuer: String, _ endpoint: String) -> Bool {
        guard let a = URL(string: issuer), let b = URL(string: endpoint), let ah = a.host, let bh = b.host else { return false }
        func port(_ u: URL) -> Int? { u.port ?? (u.scheme == "https" ? 443 : u.scheme == "http" ? 80 : nil) }
        return a.scheme?.lowercased() == b.scheme?.lowercased() && ah.lowercased() == bh.lowercased() && port(a) == port(b)
    }

    /// Whether `url` (as `AppModel.normalized` made it) names a host at all. Text with a space in it, or nothing after the
    /// scheme, is not an address; it is told apart from a real address that simply is not reachable.
    static func looksLikeAddress(_ url: String) -> Bool {
        let t = url.trimmingCharacters(in: .whitespacesAndNewlines)
        if t.contains(where: { $0.isWhitespace }) { return false }
        guard let u = URL(string: t), u.scheme != nil, let host = u.host else { return false }
        return !host.isEmpty
    }

    /// The apps sign in over https. Release builds refuse plain http for every address, as the Android app does; a debug
    /// build still allows it to a test server on this machine or the local network.
    static func isAllowedAddress(_ url: String) -> Bool {
        guard let u = URL(string: url), let host = u.host?.lowercased(), let scheme = u.scheme?.lowercased() else { return false }
        if scheme == "https" { return true }
        #if DEBUG
        guard scheme == "http" else { return false }
        if host == "localhost" || host.hasSuffix(".local") { return true }
        let parts = host.split(separator: ".").compactMap { Int($0) }
        guard parts.count == 4, !host.contains(where: \.isLetter) else { return false }
        return parts[0] == 127 || parts[0] == 10 || (parts[0] == 192 && parts[1] == 168) || (parts[0] == 172 && (16...31).contains(parts[1]))
        #else
        return false
        #endif
    }
}
