// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class AuthTests: XCTestCase {
    private let issuer = "https://auth.example.org/realms/gratis"

    private var oidc: [String: Any] {
        ["issuer": issuer,
         "authorization_endpoint": issuer + "/protocol/openid-connect/auth",
         "token_endpoint": issuer + "/protocol/openid-connect/token"]
    }

    private func jwt(_ claims: [String: Any]) -> String {
        func b64(_ d: Data) -> String { Pkce.base64Url(d) }
        let header = b64(Data(#"{"alg":"none"}"#.utf8))
        let payload = b64((try? JSONSerialization.data(withJSONObject: claims)) ?? Data())
        return "\(header).\(payload).sig"
    }

    private func tokenReply(access: String? = nil, refresh: String? = "refresh-1", expiresIn: Int = 300, subject: String = "u1", name: String = "matt") -> StubURLProtocol.Reply {
        var body: [String: Any] = [
            "access_token": access ?? jwt(["iss": issuer, "sub": subject, "preferred_username": name]),
            "expires_in": expiresIn, "token_type": "Bearer",
        ]
        if let refresh { body["refresh_token"] = refresh }
        return .json(body)
    }

    private func standardSession(token: @escaping (URLRequest) -> StubURLProtocol.Reply) -> URLSession {
        StubURLProtocol.makeSession { req in
            let url = req.url!.absoluteString
            if url.hasSuffix("/.well-known/openid-configuration") { return .json(self.oidc) }
            if url.hasSuffix("/token") { return token(req) }
            return .init(status: 404)
        }
    }

    private func redirect(state: String, code: String = "the-code") -> URL {
        URL(string: "gratisgis://auth-callback?state=\(state)&code=\(code)")!
    }

    private func stateOf(_ url: URL) -> String { AuthSession.queryParameters(of: url)["state"]! }

    // MARK: PKCE

    func testPkceMatchesTheRfcVector() {
        // RFC 7636 appendix B.
        XCTAssertEqual(Pkce.challenge(for: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
                       "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
        let v = Pkce.newVerifier()
        XCTAssertEqual(v.count, 43)
        XCTAssertNil(v.range(of: "[^A-Za-z0-9\\-._~]", options: .regularExpression))
        XCTAssertNotEqual(Pkce.newState(), Pkce.newState())
    }

    // MARK: sign-in

    func testSignInBuildsTheRequestAndStoresTheTokens() async throws {
        let session = standardSession { _ in self.tokenReply() }
        let store = InMemoryTokenStore()
        let auth = AuthSession(store: store, session: session)
        let config = try await auth.discover(issuer: issuer + "/")
        let url = try await auth.beginSignIn(config: config)
        let q = AuthSession.queryParameters(of: url)
        XCTAssertEqual(q["client_id"], "field-app")
        XCTAssertEqual(q["redirect_uri"], "gratisgis://auth-callback")
        XCTAssertEqual(q["scope"], "openid offline_access")
        XCTAssertEqual(q["code_challenge_method"], "S256")
        let pending = try XCTUnwrap(store.loadPending())
        XCTAssertEqual(q["code_challenge"], Pkce.challenge(for: pending.verifier))

        final class Saw: @unchecked Sendable { var subject: String?; var hadTokens = true }
        let saw = Saw()
        await auth.setBeforeSignIn { subject in saw.subject = subject; saw.hadTokens = store.load() != nil }
        let set = try await auth.completeSignIn(redirect: redirect(state: stateOf(url)))
        // The hook runs with the new person's id, before their tokens are stored.
        XCTAssertEqual(saw.subject, set.subject)
        XCTAssertFalse(saw.hadTokens)
        XCTAssertEqual(set.username, "matt")
        XCTAssertNil(store.loadPending(), "the pending record is cleared")
        XCTAssertEqual(store.load(), set)
        let exchange = try XCTUnwrap(StubURLProtocol.requests.last)
        XCTAssertEqual(exchange.method, "POST")
        XCTAssertTrue(exchange.body.contains("grant_type=authorization_code"))
        XCTAssertTrue(exchange.body.contains("code=the-code"))
        XCTAssertTrue(exchange.body.contains("code_verifier=\(pending.verifier)"))
        XCTAssertTrue(exchange.body.contains("redirect_uri=gratisgis%3A%2F%2Fauth-callback"))
        // A first sign-in asks for no new password; one after a sign-out does, once.
        XCTAssertNil(q["prompt"])
        await auth.signOut(endAtServer: false)
        let again = try await auth.beginSignIn(config: config)
        XCTAssertEqual(AuthSession.queryParameters(of: again)["prompt"], "login")
        _ = try await auth.completeSignIn(redirect: redirect(state: stateOf(again)))
        let later = try await auth.beginSignIn(config: config)
        XCTAssertNil(AuthSession.queryParameters(of: later)["prompt"])
    }

    func testAPortalThatRequiresItsProviderSendsTheHintAndAnOlderOneDoesNot() async throws {
        let auth = AuthSession(store: InMemoryTokenStore(), session: standardSession { _ in self.tokenReply() })
        let config = try await auth.discover(issuer: issuer)
        let hinted = AuthSession.queryParameters(of: try await auth.beginSignIn(config: config, providerHint: "entra"))
        XCTAssertEqual(hinted["kc_idp_hint"], "entra")
        XCTAssertEqual(hinted["code_challenge_method"], "S256")
        XCTAssertEqual(hinted["scope"], "openid offline_access")
        // The emergency local sign-in, an older portal and a blank alias all open the page as before.
        for hint in [nil, "  ", ""] as [String?] {
            let q = AuthSession.queryParameters(of: try await auth.beginSignIn(config: config, providerHint: hint))
            XCTAssertNil(q["kc_idp_hint"])
        }
        let plain = AuthSession.queryParameters(of: try await auth.beginSignIn(config: config))
        XCTAssertNil(plain["kc_idp_hint"])
    }

    func testThePortalInfoReadsTheProviderRequirementAndAnOlderPortalHasNone() throws {
        func info(_ auth: String) throws -> PortalInfo {
            let json = #"{"name":"P","version":"1","api":{"baseUrl":"https://p/api"},"auth":{\#(auth)}}"#
            return try JSONDecoder().decode(PortalInfo.self, from: Data(json.utf8))
        }
        XCTAssertNil(try info(#""type":"oidc","issuer":"https://p/realms/r""#).auth.providerOnly)
        XCTAssertNil(try info(#""type":"oidc","issuer":"https://p/realms/r","providerOnly":null"#).auth.providerOnly)
        XCTAssertEqual(try info(#""type":"oidc","issuer":"https://p/realms/r","providerOnly":"entra""#).auth.providerOnly, "entra")
    }

    func testThePortalsProviderRefusalGetsPlainWordsAndOtherRefusalsDoNot() {
        let text = "This organization requires signing in through its identity provider. Sign out and sign in again with it."
        XCTAssertTrue(ProviderOnly.isRefusal(status: 401, message: text))
        XCTAssertFalse(ProviderOnly.isRefusal(status: 401, message: "Invalid token."))
        XCTAssertFalse(ProviderOnly.isRefusal(status: 403, message: text))
        let provider = AppModel.friendly(PortalError.auth(status: 401, message: text, code: nil))
        let expired = AppModel.friendly(PortalError.auth(status: 401, message: "Invalid token.", code: nil))
        XCTAssertNotEqual(provider, expired)
    }

    func testRefusedRedirectsThrowAndClearThePendingRecord() async throws {
        let session = standardSession { _ in self.tokenReply() }
        let store = InMemoryTokenStore()
        let auth = AuthSession(store: store, session: session)
        let config = try await auth.discover(issuer: issuer)

        // No sign-in in progress.
        do { _ = try await auth.completeSignIn(redirect: redirect(state: "x")); XCTFail() } catch {}

        // Wrong state.
        _ = try await auth.beginSignIn(config: config)
        do { _ = try await auth.completeSignIn(redirect: redirect(state: "not-it")); XCTFail() } catch {
            XCTAssertEqual(error as? SignInError, .failed("Redirect state did not match"))
        }
        XCTAssertNil(store.loadPending())

        // An error from the server, with its description.
        _ = try await auth.beginSignIn(config: config)
        let denied = URL(string: "gratisgis://auth-callback?error=access_denied&error_description=Nope")!
        do { _ = try await auth.completeSignIn(redirect: denied); XCTFail() } catch {
            XCTAssertEqual(error as? SignInError, .failed("The sign-in was refused (access_denied)"))
        }
        let isSignedIn = await auth.isSignedIn
        XCTAssertFalse(isSignedIn)
    }

    func testAFailedTokenExchangeIsReportedWithTheServersWords() async throws {
        let session = standardSession { _ in .json(["error": "invalid_grant", "error_description": "Code not valid"], status: 400) }
        let auth = AuthSession(store: InMemoryTokenStore(), session: session)
        let url = try await auth.beginSignIn(config: try await auth.discover(issuer: issuer))
        do { _ = try await auth.completeSignIn(redirect: redirect(state: stateOf(url))); XCTFail() } catch {
            XCTAssertEqual(error as? SignInError, .failed("Token exchange failed: Code not valid"))
        }
    }

    func testDiscoveryRefusesADocumentThatNamesAnotherIssuer() async throws {
        let session = StubURLProtocol.makeSession { _ in .json(self.oidc) }
        let auth = AuthSession(store: InMemoryTokenStore(), session: session)
        do { _ = try await auth.discover(issuer: "https://other.example.org/realms/x"); XCTFail() } catch {
            XCTAssertEqual(error as? SignInError, .failed("The sign-in server answered for a different address"))
        }
    }

    func testSignInTrustAsksOnlyForANewServer() {
        let portal = "https://demo.example.org"
        let issuer = "https://auth.example.org/realms/gratis-gis"
        let api = "https://demo.example.org/api"
        let fp = SignInTrust.fingerprint(issuer: issuer, apiBaseUrl: api)
        XCTAssertTrue(SignInTrust.needsConfirm(portalUrl: portal, issuer: issuer, apiBaseUrl: api, trusted: nil))
        XCTAssertFalse(SignInTrust.needsConfirm(portalUrl: portal, issuer: issuer + "/", apiBaseUrl: api + "/", trusted: fp))
        XCTAssertTrue(SignInTrust.needsConfirm(portalUrl: portal, issuer: "https://other.example.org/realms/x", apiBaseUrl: api, trusted: fp))
        XCTAssertTrue(SignInTrust.needsConfirm(portalUrl: portal, issuer: issuer, apiBaseUrl: "https://elsewhere.example.org/api", trusted: fp))
        XCTAssertFalse(SignInTrust.needsConfirm(portalUrl: portal, issuer: "https://demo.example.org/realms/x", apiBaseUrl: api, trusted: nil))
        // The sign-in server is on the portal's host but the API is not: still asked.
        XCTAssertTrue(SignInTrust.needsConfirm(portalUrl: portal, issuer: "https://demo.example.org/realms/x", apiBaseUrl: "https://elsewhere.example.org/api", trusted: nil))
    }

    func testEndpointsMustBeOnTheIssuersOrigin() {
        let issuer = "https://auth.example.org/realms/gratis-gis"
        XCTAssertTrue(SignInTrust.sameOrigin(issuer, issuer + "/protocol/openid-connect/auth"))
        XCTAssertTrue(SignInTrust.sameOrigin("https://auth.example.org:443/x", "https://auth.example.org/y"))
        XCTAssertFalse(SignInTrust.sameOrigin(issuer, "https://real-keycloak.example.com/realms/x/auth"))
        XCTAssertFalse(SignInTrust.sameOrigin(issuer, "http://auth.example.org/realms/x/auth"))
        XCTAssertFalse(SignInTrust.sameOrigin(issuer, "https://auth.example.org:8443/x"))
    }

    func testPlainHttpIsRefusedExceptToATestServerInADebugBuild() {
        XCTAssertTrue(SignInTrust.isAllowedAddress("https://portal.example.org"))
        XCTAssertFalse(SignInTrust.isAllowedAddress("http://portal.example.org"))
        XCTAssertFalse(SignInTrust.isAllowedAddress("http://10.example.org"))
        #if DEBUG
        XCTAssertTrue(SignInTrust.isAllowedAddress("http://10.0.0.5:3000"))
        XCTAssertTrue(SignInTrust.isAllowedAddress("http://localhost:8080"))
        #else
        XCTAssertFalse(SignInTrust.isAllowedAddress("http://10.0.0.5:3000"))
        XCTAssertFalse(SignInTrust.isAllowedAddress("http://localhost:8080"))
        #endif
    }

    func testAPortalFromALinkThePhoneHasNeverSignedInToAsksOnceEvenOnItsOwnHost() {
        let own = "https://demo.example.org/realms/x"
        let api = "https://demo.example.org/api"
        let portal = "https://demo.example.org"
        XCTAssertTrue(SignInTrust.needsConfirm(portalUrl: portal, issuer: own, apiBaseUrl: api, trusted: nil, fromLink: true))
        XCTAssertFalse(SignInTrust.needsConfirm(portalUrl: portal, issuer: own, apiBaseUrl: api, trusted: nil, fromLink: false))
        XCTAssertFalse(SignInTrust.needsConfirm(portalUrl: portal, issuer: own, apiBaseUrl: api,
                                                trusted: SignInTrust.fingerprint(issuer: own, apiBaseUrl: api), fromLink: true))
    }

    func testALookAlikeHostIsShownInAscii() {
        XCTAssertEqual(SignInTrust.host("https://p\u{0430}ypal.example/x"), "xn--pypal-4ve.example")
    }

    func testDiscoveryRefusesEndpointsOnAnotherHost() async throws {
        let moved: [String: Any] = ["issuer": issuer, "authorization_endpoint": issuer + "/auth", "token_endpoint": "https://real-keycloak.example.com/token"]
        let session = StubURLProtocol.makeSession { _ in .json(moved) }
        let auth = AuthSession(store: InMemoryTokenStore(), session: session)
        do { _ = try await auth.discover(issuer: issuer); XCTFail() } catch {
            XCTAssertEqual(error as? SignInError, .failed("The sign-in server points at another address"))
        }
    }

    @MainActor
    func testContinueUsesTheAnswerThatWasConfirmedNotASecondOne() async throws {
        var asked = 0
        let session = StubURLProtocol.makeSession { req in
            let url = req.url!.absoluteString
            if url.hasSuffix("/api/portal-info") {
                asked += 1
                // The second answer names a different server.
                let named = asked == 1 ? self.issuer : "https://login.evil.example/realms/x"
                return .json(["name": "Demo", "version": "2.1.0", "api": ["baseUrl": "https://p/api"], "auth": ["type": "oidc", "issuer": named]])
            }
            if url.hasSuffix("/.well-known/openid-configuration") { return .json(self.oidc) }
            if url.hasSuffix("/token") { return self.tokenReply() }
            return .init(status: 404)
        }
        let model = AppModel(auth: AuthSession(store: InMemoryTokenStore(), session: session), web: FakeWeb(),
                             defaults: UserDefaults(suiteName: "test.\(UUID().uuidString)")!, session: session)
        model.setPortalUrl("https://portal.example.org")
        await model.signIn()
        XCTAssertNotNil(model.confirmIssuer)
        await model.confirmSignIn()
        XCTAssertEqual(asked, 1, "Continue must not ask the portal again")
        XCTAssertTrue(model.isSignedIn, model.error ?? "")
    }

    private final class WatchMem: RevocationStore { var sighting: Sighting? }
    private final class TestClock { var now = Date() }

    @MainActor
    private func signedInModel(revocation: RevocationWatch? = nil) async throws -> (AppModel, AccountScope, AuthSession) {
        let session = StubURLProtocol.makeSession { req in
            let url = req.url!.absoluteString
            if url.hasSuffix("/api/portal-info") {
                return .json(["name": "Demo", "version": "2.1.0", "api": ["baseUrl": "https://p/api"], "auth": ["type": "oidc", "issuer": self.issuer]])
            }
            if url.hasSuffix("/.well-known/openid-configuration") { return .json(self.oidc) }
            if url.hasSuffix("/token") { return self.tokenReply() }
            return .init(status: 404)
        }
        let auth = AuthSession(store: InMemoryTokenStore(), session: session, revocation: revocation)
        let model = AppModel(auth: auth, web: FakeWeb(),
                             defaults: UserDefaults(suiteName: "test.\(UUID().uuidString)")!, session: session)
        model.setPortalUrl("https://portal.example.org")
        await model.signIn()
        await model.confirmSignIn()
        let found = await model.accountScope()
        let scope = try XCTUnwrap(found)
        // AppModel.init sets the revocation handler inside a Task: let it run before a refusal is noted.
        try await Task.sleep(nanoseconds: 200_000_000)
        return (model, scope, auth)
    }

    @MainActor
    private func waitUntil(_ what: String, timeout: TimeInterval = 5, _ condition: () async -> Bool) async {
        let end = Date().addingTimeInterval(timeout)
        while Date() < end {
            if await condition() { return }
            try? await Task.sleep(nanoseconds: 50_000_000)
        }
        XCTFail("timed out waiting for \(what)")
    }

    /// A download holds its collection's lock while it calls the portal, and that call can be the second refusal that
    /// ends the account. The revocation must return at once (the clear goes on apart from it), or the call, the clear and
    /// the sign-out after it would wait on each other forever. Once the lock is released, the clear finishes: the
    /// collection and the marker are gone.
    @MainActor
    func testARevocationSeenDuringALockedDownloadDoesNotWaitForItAndFinishesAfterwards() async throws {
        let (model, scope, _) = try await signedInModel()
        try await model.database.upsert(CollectionRecord(id: "c1", title: "c1", mapId: "m", dataJson: "{}", downloadedAt: "2026-12-25T10:00:00Z",
                                                         ownerUserId: scope.userId, portal: scope.portal))
        let held = expectation(description: "download holds the lock")
        let release = AsyncStream<Void>.makeStream()
        let download = Task { try await model.collectionLocks.withLock("c1") { held.fulfill(); for await _ in release.stream { break } } }
        await fulfillment(of: [held], timeout: 5)

        let returned = expectation(description: "accountRevoked returned while the lock is held")
        Task { await model.accountRevoked(); returned.fulfill() }
        await fulfillment(of: [returned], timeout: 2)
        XCTAssertFalse(ClearingMarker.loadAll(model.defaults).isEmpty, "the marker is saved before the clear")

        release.continuation.yield()
        _ = try await download.value
        await waitUntil("the collection to be cleared") { (try? await model.database.collection(id: "c1")) == nil }
        await waitUntil("the marker to go") { ClearingMarker.loadAll(model.defaults).isEmpty }
    }

    /// The real path: two refusals naming the account, noted by the session while a download holds the collection's lock.
    /// The second must return, the person must be signed out, and the clear must finish once the download lets go.
    @MainActor
    func testTwoRefusalsDuringALockedDownloadSignTheAccountOutAndTheClearFinishes() async throws {
        let clock = TestClock()
        let watch = RevocationWatch(store: WatchMem(), clock: { clock.now })
        let (model, scope, auth) = try await signedInModel(revocation: watch)
        try await model.database.upsert(CollectionRecord(id: "c1", title: "c1", mapId: "m", dataJson: "{}", downloadedAt: "2026-12-25T10:00:00Z",
                                                         ownerUserId: scope.userId, portal: scope.portal))
        let held = expectation(description: "download holds the lock")
        let release = AsyncStream<Void>.makeStream()
        let download = Task { try await model.collectionLocks.withLock("c1") { held.fulfill(); for await _ in release.stream { break } } }
        await fulfillment(of: [held], timeout: 5)

        await auth.noteResponse(status: 401, code: "account_disabled")
        clock.now = clock.now.addingTimeInterval(11 * 60)
        let second = expectation(description: "the second refusal returns while the lock is held")
        Task { await auth.noteResponse(status: 401, code: "account_disabled"); second.fulfill() }
        await fulfillment(of: [second], timeout: 2)
        let tokens = await auth.currentTokens
        XCTAssertNil(tokens, "the person is signed out")

        release.continuation.yield()
        _ = try await download.value
        await waitUntil("the collection to be cleared") { (try? await model.database.collection(id: "c1")) == nil }
        await waitUntil("the marker to go") { ClearingMarker.loadAll(model.defaults).isEmpty }
    }

    /// Account A's clear is waiting on a download when account B is revoked too: B's marker is added to A's, not written
    /// over it, and both accounts end up cleared.
    @MainActor
    func testASecondAccountRevokedWhileTheFirstClearWaitsIsClearedToo() async throws {
        let (model, scope, _) = try await signedInModel()
        let other = AccountScope(userId: "other-user", portal: scope.portal)
        for (id, owner) in [("a1", scope.userId), ("b1", other.userId)] {
            try await model.database.upsert(CollectionRecord(id: id, title: id, mapId: "m", dataJson: "{}", downloadedAt: "2026-12-25T10:00:00Z",
                                                             ownerUserId: owner, portal: scope.portal))
        }
        let held = expectation(description: "download holds the lock")
        let release = AsyncStream<Void>.makeStream()
        let download = Task { try await model.collectionLocks.withLock("a1") { held.fulfill(); for await _ in release.stream { break } } }
        await fulfillment(of: [held], timeout: 5)

        let a = ClearingMarker(userId: scope.userId, portal: scope.portal, portalHost: "p", since: Date(), clearUnsent: false)
        ClearingMarker.saveAll(ClearingMarker.adding(ClearingMarker.loadAll(model.defaults), a), model.defaults)
        let first = Task { await model.resumeClearing() }
        await waitUntil("the first clear to be running") { model.clearRunning }
        // B is revoked now: its marker is added, and its own resume stops at the one-clear-at-a-time guard.
        let b = ClearingMarker(userId: other.userId, portal: scope.portal, portalHost: "p", since: Date(), clearUnsent: false)
        ClearingMarker.saveAll(ClearingMarker.adding(ClearingMarker.loadAll(model.defaults), b), model.defaults)
        await model.resumeClearing()
        XCTAssertEqual(ClearingMarker.loadAll(model.defaults).count, 2, "both accounts are still to clear")

        release.continuation.yield()
        _ = try await download.value
        await first.value
        let aGone = (try? await model.database.collection(id: "a1")) == nil
        let bGone = (try? await model.database.collection(id: "b1")) == nil
        XCTAssertTrue(aGone && bGone, "both accounts' collections are cleared")
        XCTAssertTrue(ClearingMarker.loadAll(model.defaults).isEmpty)
    }

    /// The collections cannot be read: nothing is cleared, and the marker must stay so the next start tries again.
    @MainActor
    func testAClearThatCannotReadTheCollectionsKeepsItsMarkerAndFinishesAtTheNextStart() async throws {
        let (model, scope, _) = try await signedInModel()
        try await model.database.upsert(CollectionRecord(id: "c1", title: "c1", mapId: "m", dataJson: "{}", downloadedAt: "2026-12-25T10:00:00Z",
                                                         ownerUserId: scope.userId, portal: scope.portal))
        let a = ClearingMarker(userId: scope.userId, portal: scope.portal, portalHost: "p", since: Date(), clearUnsent: false)
        ClearingMarker.saveAll([a], model.defaults)
        try await model.database.queue.write { try $0.execute(sql: "ALTER TABLE collection RENAME TO collection_away") }
        await model.resumeClearing()
        XCTAssertEqual(ClearingMarker.loadAll(model.defaults), [a], "the marker stays when the clear could not run")

        try await model.database.queue.write { try $0.execute(sql: "ALTER TABLE collection_away RENAME TO collection") }
        await model.resumeClearing()
        let gone = (try? await model.database.collection(id: "c1")) == nil
        XCTAssertTrue(gone, "the next start clears it")
        XCTAssertTrue(ClearingMarker.loadAll(model.defaults).isEmpty)
    }

    /// An account whose clear always fails must not hold up the account behind it. It is tried once per start, keeps its
    /// marker, and is cleared at a later start.
    @MainActor
    func testAnAccountWhoseClearFailsDoesNotBlockTheNextOne() async throws {
        let (model, scope, _) = try await signedInModel()
        let other = AccountScope(userId: "other-user", portal: scope.portal)
        for (id, owner) in [("a1", scope.userId), ("b1", other.userId)] {
            try await model.database.upsert(CollectionRecord(id: id, title: id, mapId: "m", dataJson: "{}", downloadedAt: "2026-12-25T10:00:00Z",
                                                             ownerUserId: owner, portal: scope.portal))
            try await model.database.insertFeatures([FeatureRecord(collectionId: id, dataLayerId: "dl", layerKey: "points", globalId: "g1",
                                                                   featureJson: "{}", cachedAt: "2026-12-25T10:00:00Z")])
        }
        // Deleting a1's records fails, as a database error would.
        try await model.database.queue.write {
            try $0.execute(sql: "CREATE TRIGGER block_a1 BEFORE DELETE ON feature WHEN old.collectionId = 'a1' BEGIN SELECT RAISE(ABORT, 'blocked'); END")
        }
        let a = ClearingMarker(userId: scope.userId, portal: scope.portal, portalHost: "p", since: Date(), clearUnsent: false)
        let b = ClearingMarker(userId: other.userId, portal: scope.portal, portalHost: "p", since: Date(), clearUnsent: false)
        ClearingMarker.saveAll([a, b], model.defaults)
        await model.resumeClearing()
        let bGone = (try? await model.database.collection(id: "b1")) == nil
        let aLeft = (try? await model.database.collection(id: "a1")) != nil
        XCTAssertTrue(bGone, "the second account is cleared although the first failed")
        XCTAssertTrue(aLeft, "the first account's data is still there")
        XCTAssertEqual(ClearingMarker.loadAll(model.defaults), [a], "only the failed account keeps its marker")

        try await model.database.queue.write { try $0.execute(sql: "DROP TRIGGER block_a1") }
        await model.resumeClearing()
        let aGone = (try? await model.database.collection(id: "a1")) == nil
        XCTAssertTrue(aGone, "the next start clears it")
        XCTAssertTrue(ClearingMarker.loadAll(model.defaults).isEmpty)
    }

    func testDiscoveryErrorsAreNotCached() async throws {
        var up = false
        let session = StubURLProtocol.makeSession { _ in up ? .json(self.oidc) : .init(status: 503) }
        let auth = AuthSession(store: InMemoryTokenStore(), session: session)
        do { _ = try await auth.discover(issuer: issuer); XCTFail() } catch {
            XCTAssertEqual(error as? SignInError, .failed("Discovery returned HTTP 503"))
        }
        up = true
        let config = try await auth.discover(issuer: issuer)
        XCTAssertEqual(config.tokenEndpoint, issuer + "/protocol/openid-connect/token")
    }

    // MARK: access token and refresh

    private func signedIn(store: InMemoryTokenStore, expiresIn: Int, refresh: String? = "refresh-1", now: Date) {
        let access = jwt(["iss": issuer, "sub": "u1", "preferred_username": "matt", "n": "old"])
        store.save(TokenSet(accessToken: access, refreshToken: refresh, idToken: nil,
                            expiresAt: now.addingTimeInterval(TimeInterval(expiresIn)), scope: nil))
    }

    func testAFreshTokenIsServedWithoutTheNetwork() async {
        let now = Date()
        let store = InMemoryTokenStore()
        signedIn(store: store, expiresIn: 300, now: now)
        let session = StubURLProtocol.makeSession { _ in .init(status: 500) }
        let auth = AuthSession(store: store, session: session, clock: { now })
        let token = await auth.accessToken()
        XCTAssertEqual(token, store.load()?.accessToken)
        XCTAssertTrue(StubURLProtocol.requests.isEmpty)
    }

    func testAnExpiredTokenRefreshesAndKeepsTheOldRefreshTokenWhenOmitted() async throws {
        let now = Date()
        let store = InMemoryTokenStore()
        signedIn(store: store, expiresIn: -10, now: now)
        let fresh = jwt(["iss": issuer, "sub": "u1", "n": "new"])
        let session = standardSession { _ in self.tokenReply(access: fresh, refresh: nil) }
        let auth = AuthSession(store: store, session: session, clock: { now })
        let token = await auth.accessToken()
        XCTAssertEqual(token, fresh)
        XCTAssertEqual(store.load()?.refreshToken, "refresh-1")
        XCTAssertTrue(StubURLProtocol.requests.last!.body.contains("grant_type=refresh_token"))
    }

    func testAServerRefusalRefreshesEvenAFreshLookingToken() async throws {
        let now = Date()
        let store = InMemoryTokenStore()
        signedIn(store: store, expiresIn: 300, now: now)
        let fresh = jwt(["iss": issuer, "sub": "u1", "n": "new"])
        let session = standardSession { _ in self.tokenReply(access: fresh) }
        let auth = AuthSession(store: store, session: session, clock: { now })
        let token = await auth.refreshAccessToken()
        XCTAssertEqual(token, fresh)
    }

    func testADeadRefreshTokenSignsOutButATransientFailureDoesNot() async throws {
        let now = Date()

        let revoked = InMemoryTokenStore()
        signedIn(store: revoked, expiresIn: -10, now: now)
        var auth = AuthSession(store: revoked, session: standardSession { _ in .json(["error": "invalid_grant"], status: 400) }, clock: { now })
        var token = await auth.accessToken()
        XCTAssertNil(token)
        var signedInNow = await auth.isSignedIn
        XCTAssertFalse(signedInNow)
        XCTAssertNil(revoked.load())

        let flaky = InMemoryTokenStore()
        signedIn(store: flaky, expiresIn: -10, now: now)
        auth = AuthSession(store: flaky, session: standardSession { _ in .init(status: 503) }, clock: { now })
        token = await auth.accessToken()
        XCTAssertNil(token)
        signedInNow = await auth.isSignedIn
        XCTAssertTrue(signedInNow, "a 5xx says nothing about the session")
        XCTAssertNotNil(flaky.load())
    }

    func testASignOutDuringARefreshIsNotUndoneByIt() async throws {
        let now = Date()
        let store = InMemoryTokenStore()
        signedIn(store: store, expiresIn: -10, now: now)
        let hit = DispatchSemaphore(value: 0)
        let gate = DispatchSemaphore(value: 0)
        let session = standardSession { _ in
            hit.signal()
            _ = gate.wait(timeout: .now() + 10)
            return self.tokenReply()
        }
        let auth = AuthSession(store: store, session: session, clock: { now })
        let refresh = Task { await auth.accessToken() }
        // Wait until the token request is in flight, then sign out underneath it.
        _ = await Task.detached { hit.wait(timeout: .now() + 10) }.value
        await auth.signOut(endAtServer: false)
        gate.signal()
        _ = await refresh.value
        XCTAssertNil(store.load(), "the late refresh must not write the old session back")
        let current = await auth.currentTokens
        XCTAssertNil(current)
        let signedInNow = await auth.isSignedIn
        XCTAssertFalse(signedInNow)
    }

    func testConcurrentRefreshesShareOneRequest() async throws {
        let now = Date()
        let store = InMemoryTokenStore()
        signedIn(store: store, expiresIn: -10, now: now)
        let gate = DispatchSemaphore(value: 0)
        let session = standardSession { _ in
            _ = gate.wait(timeout: .now() + 10)
            return self.tokenReply()
        }
        let auth = AuthSession(store: store, session: session, clock: { now })
        async let a = auth.refreshAccessToken()
        async let b = auth.refreshAccessToken()
        async let c = auth.refreshAccessToken()
        async let d = auth.accessToken()
        try await Task.sleep(nanoseconds: 300_000_000)
        gate.signal()
        let results = await [a, b, c, d]
        XCTAssertEqual(Set(results.compactMap { $0 }).count, 1, "everyone gets the same new token")
        let posts = StubURLProtocol.requests.filter { $0.url.absoluteString.hasSuffix("/token") }
        XCTAssertEqual(posts.count, 1)
    }

    func testADeadSessionIsAnnouncedToTheUI() async throws {
        let now = Date()
        let store = InMemoryTokenStore()
        signedIn(store: store, expiresIn: -10, now: now)
        let auth = AuthSession(store: store, session: standardSession { _ in .json(["error": "invalid_grant"], status: 400) }, clock: { now })
        var iterator = auth.changes.makeAsyncIterator()
        _ = await auth.accessToken()
        let signedInNow = await iterator.next()
        XCTAssertEqual(signedInNow, false)
    }

    func testTokenClaims() {
        let set = TokenSet(accessToken: jwt(["sub": "u1", "preferred_username": "matt", "org_role": "editor", "iss": issuer]),
                           refreshToken: nil, idToken: nil, expiresAt: Date(), scope: nil)
        XCTAssertEqual(set.subject, "u1")
        XCTAssertEqual(set.username, "matt")
        XCTAssertEqual(set.orgRole, "editor")
        XCTAssertNil(TokenSet.jwtClaims("not-a-jwt"))
    }

    func testFormEncoding() {
        XCTAssertEqual(AuthSession.formEncode("a b+c/d=e&f"), "a%20b%2Bc%2Fd%3De%26f")
        XCTAssertEqual(AuthSession.formEncode("A-z_0.9~"), "A-z_0.9~")
        XCTAssertEqual(AuthSession.formEncode("é"), "%C3%A9", "non-ASCII letters are encoded")
    }

    // MARK: portal discovery and errors

    func testPortalInfoDecodesAndErrorsMapLikeAndroid() async throws {
        let session = StubURLProtocol.makeSession { req in
            req.url!.absoluteString.hasSuffix("/api/portal-info")
                ? .json(["name": "Demo", "version": "2.1.0", "api": ["baseUrl": "https://p/api"], "auth": ["type": "oidc", "issuer": self.issuer]])
                : .init(status: 404)
        }
        let info = try await PortalDiscovery.discover(portalUrl: " https://p.example.org/ ", session: session)
        XCTAssertEqual(info.name, "Demo")
        XCTAssertEqual(info.auth.issuer, issuer)
        XCTAssertEqual(StubURLProtocol.requests.first?.url.absoluteString, "https://p.example.org/api/portal-info")

        XCTAssertEqual(PortalError.forStatus(403, message: "m", retryAfter: nil, body: ["code": "org_read_only"]),
                       .auth(status: 403, message: "m", code: "org_read_only"))
        XCTAssertEqual(PortalError.forStatus(404, message: "m", retryAfter: nil), .notFound(message: "m"))
        XCTAssertEqual(PortalError.forStatus(422, message: "m", retryAfter: nil), .validation(status: 422, message: "m"))
        XCTAssertEqual(PortalError.forStatus(429, message: "m", retryAfter: " 7 "), .rateLimit(status: 429, message: "m", retryAfterSeconds: 7))
        XCTAssertEqual(PortalError.forStatus(503, message: "m", retryAfter: "3"), .rateLimit(status: 503, message: "m", retryAfterSeconds: 3))
        XCTAssertEqual(PortalError.forStatus(503, message: "m", retryAfter: nil), .server(status: 503, message: "m"))

        do { _ = try await PortalDiscovery.discover(portalUrl: "https://p.example.org", session: StubURLProtocol.makeSession { _ in .init(status: 404) }); XCTFail() } catch {
            XCTAssertEqual((error as? PortalError)?.status, 404)
        }
    }

    // MARK: the app model

    private struct FakeWeb: WebAuthenticating {
        var result: Result<URL, Error>?
        var echoState = true
        func authenticate(url: URL, callbackScheme: String) async throws -> URL {
            XCTAssertEqual(callbackScheme, "gratisgis")
            if let result { return try result.get() }
            let state = AuthSession.queryParameters(of: url)["state"]!
            return URL(string: "gratisgis://auth-callback?state=\(state)&code=c")!
        }
    }

    @MainActor
    func testTheAppModelSignsInAndOut() async throws {
        let defaults = UserDefaults(suiteName: "test.\(UUID().uuidString)")!
        let session = StubURLProtocol.makeSession { req in
            let url = req.url!.absoluteString
            if url.hasSuffix("/api/portal-info") {
                return .json(["name": "Demo", "version": "2.1.0", "api": ["baseUrl": "https://p/api"], "auth": ["type": "oidc", "issuer": self.issuer]])
            }
            if url.hasSuffix("/.well-known/openid-configuration") { return .json(self.oidc) }
            if url.hasSuffix("/token") { return self.tokenReply() }
            return .init(status: 404)
        }
        let store = InMemoryTokenStore()
        let model = AppModel(auth: AuthSession(store: store, session: session), web: FakeWeb(), defaults: defaults, session: session)
        await model.restore()
        XCTAssertFalse(model.isSignedIn)
        XCTAssertFalse(model.isRestoring)

        model.setPortalUrl("portal.example.org")
        await model.signIn()
        // A sign-in server this phone has not used for this portal is confirmed before the sheet opens.
        XCTAssertFalse(model.isSignedIn)
        XCTAssertEqual(model.confirmIssuer, AppModel.IssuerConfirm(portalHost: "portal.example.org", issuerHost: "auth.example.org", apiHost: "p"))
        await model.confirmSignIn()
        XCTAssertNil(model.confirmIssuer)
        XCTAssertTrue(model.isSignedIn, model.error ?? "")
        XCTAssertEqual(model.signedInAs, "matt")
        XCTAssertEqual(model.portalUrl, "https://portal.example.org")
        XCTAssertEqual(defaults.string(forKey: "app.portalUrl"), "https://portal.example.org")
        XCTAssertEqual(model.portal?.name, "Demo")

        await model.signOut()
        XCTAssertFalse(model.isSignedIn)
        XCTAssertNil(store.load())

        // The same server is remembered for this portal, so the next sign-in goes straight through.
        await model.signIn()
        XCTAssertNil(model.confirmIssuer)
        XCTAssertTrue(model.isSignedIn, model.error ?? "")
    }

    /// The session is found dead with the screens open (nobody signed out), then somebody signs in at the banner.
    @MainActor
    private func afterADeadSession(thenSignInAs subject: String) async throws -> AppModel {
        var who = ("u1", "matt")
        let session = StubURLProtocol.makeSession { req in
            let url = req.url!.absoluteString
            if url.hasSuffix("/api/portal-info") {
                return .json(["name": "Demo", "version": "2.1.0", "api": ["baseUrl": "https://p/api"], "auth": ["type": "oidc", "issuer": self.issuer]])
            }
            if url.hasSuffix("/.well-known/openid-configuration") { return .json(self.oidc) }
            if url.hasSuffix("/token") { return self.tokenReply(subject: who.0, name: who.1) }
            return .init(status: 404)
        }
        let auth = AuthSession(store: InMemoryTokenStore(), session: session)
        let model = AppModel(auth: auth, web: FakeWeb(), defaults: UserDefaults(suiteName: "test.\(UUID().uuidString)")!, session: session)
        await model.restore()
        model.setPortalUrl("https://portal.example.org")
        await model.signIn()
        await model.confirmSignIn()
        XCTAssertTrue(model.isSignedIn, model.error ?? "")
        LayerVisibility.clearAll()
        CameraMemory.clearAll()
        LayerVisibility.save("c1", id: "roads", on: false, defaultOn: true)
        CameraMemory.save("c1", CameraMemory.View(lat: 1, lon: 2, zoom: 3, bearing: 0))
        // The sign-in server refuses the session: the phone forgets it and the listener follows (no explicit sign-out).
        await auth.signOut(endAtServer: false)
        await waitUntil("the session to read as ended") { !model.isSignedIn }
        who = (subject, subject == "u1" ? "matt" : "ana")
        await model.signIn()
        XCTAssertTrue(model.isSignedIn, model.error ?? "")
        return model
    }

    @MainActor
    func testADifferentPersonSigningInOverADeadSessionStartsWithNothingOfTheFirstPersons() async throws {
        defer { LayerVisibility.clearAll(); CameraMemory.clearAll() }
        _ = try await afterADeadSession(thenSignInAs: "u2")
        XCTAssertTrue(LayerVisibility.saved("c1").isEmpty, "hidden layers are the first person's")
        XCTAssertNil(CameraMemory.saved("c1"), "so is where their map was looking")
    }

    @MainActor
    func testTheSamePersonSigningInAgainKeepsTheirHiddenLayersAndMapPosition() async throws {
        defer { LayerVisibility.clearAll(); CameraMemory.clearAll() }
        _ = try await afterADeadSession(thenSignInAs: "u1")
        XCTAssertEqual(LayerVisibility.saved("c1")["roads"], false)
        XCTAssertNotNil(CameraMemory.saved("c1"))
    }

    @MainActor
    func testACancelledSheetIsSilentAndAFailureIsShown() async throws {
        let session = StubURLProtocol.makeSession { req in
            let url = req.url!.absoluteString
            if url.hasSuffix("/api/portal-info") {
                return .json(["name": "Demo", "version": "2.1.0", "api": ["baseUrl": "https://p/api"], "auth": ["type": "oidc", "issuer": self.issuer]])
            }
            return url.hasSuffix("/.well-known/openid-configuration") ? .json(self.oidc) : .init(status: 500)
        }
        let defaults = UserDefaults(suiteName: "test.\(UUID().uuidString)")!
        let cancelled = AppModel(auth: AuthSession(store: InMemoryTokenStore(), session: session),
                                 web: FakeWeb(result: .failure(SignInError.cancelled)), defaults: defaults, session: session)
        cancelled.setPortalUrl("https://p.example.org")
        await cancelled.signIn()
        await cancelled.confirmSignIn()
        XCTAssertNil(cancelled.error)
        XCTAssertFalse(cancelled.isSignedIn)

        let offline = StubURLProtocol.makeSession { _ in .init(status: 502) }
        let failed = AppModel(auth: AuthSession(store: InMemoryTokenStore(), session: offline), web: FakeWeb(), defaults: defaults, session: offline)
        failed.setPortalUrl("https://p.example.org")
        await failed.signIn()
        XCTAssertEqual(failed.error, String(localized: "error_server_busy"))
    }

    func testPortalAddressNormalisation() {
        XCTAssertEqual(AppModel.normalized(" portal.example.org/ "), "https://portal.example.org")
        XCTAssertEqual(AppModel.normalized("http://10.0.0.5:3000"), "http://10.0.0.5:3000")
        XCTAssertEqual(AppModel.normalized("  "), "")
    }

    func testTextWithASpaceOrNoHostIsNotAnAddress() {
        XCTAssertFalse(SignInTrust.looksLikeAddress(AppModel.normalized("not a url")))
        XCTAssertFalse(SignInTrust.looksLikeAddress("https://"))
        XCTAssertTrue(SignInTrust.looksLikeAddress(AppModel.normalized("nosuchportal.example.org")))
        XCTAssertTrue(SignInTrust.looksLikeAddress("http://10.0.0.5:3000"))
    }

    func testAFailedLookupIsToldInPlainWords() {
        XCTAssertEqual(AppModel.discoveryFailure(URLError(.cannotFindHost)), String(localized: "signin_host_unknown"))
        XCTAssertEqual(AppModel.discoveryFailure(URLError(.timedOut)), String(localized: "signin_unreachable"))
        XCTAssertEqual(AppModel.discoveryFailure(URLError(.serverCertificateUntrusted)), String(localized: "signin_tls_failed"))
        XCTAssertEqual(AppModel.discoveryFailure(URLError(.notConnectedToInternet)), String(localized: "error_no_connection"))
        XCTAssertEqual(AppModel.discoveryFailure(URLError(.appTransportSecurityRequiresSecureConnection)), String(localized: "signin_https_only"))
    }

    // MARK: ending the sign-in server's session on sign-out

    func testSignOutAsksTheSignInServerToRevokeTheRefreshToken() async throws {
        let store = InMemoryTokenStore()
        signedIn(store: store, expiresIn: 300, now: Date())
        let session = StubURLProtocol.makeSession { req in
            let url = req.url!.absoluteString
            if url.hasSuffix("/.well-known/openid-configuration") {
                var doc = self.oidc
                doc["revocation_endpoint"] = self.issuer + "/protocol/openid-connect/revoke"
                return .json(doc)
            }
            return url.hasSuffix("/revoke") ? .init(status: 200) : .init(status: 404)
        }
        let auth = AuthSession(store: store, session: session)
        await auth.signOut()
        let signedInNow = await auth.isSignedIn
        XCTAssertFalse(signedInNow)
        XCTAssertNil(store.load())
        await auth.endSessionTask?.value
        let revoke = try XCTUnwrap(StubURLProtocol.requests.last)
        XCTAssertTrue(revoke.url.absoluteString.hasSuffix("/revoke"))
        XCTAssertTrue(revoke.body.contains("token_type_hint=refresh_token"))
        XCTAssertTrue(revoke.body.contains("client_id=field-app"))
    }

    func testSignOutWorksWithNoConnection() async throws {
        let store = InMemoryTokenStore()
        signedIn(store: store, expiresIn: 300, now: Date())
        let session = StubURLProtocol.makeSession { _ in .init(status: 503) }
        let auth = AuthSession(store: store, session: session)
        await auth.signOut()
        await auth.endSessionTask?.value
        let signedInNow = await auth.isSignedIn
        XCTAssertFalse(signedInNow)
        XCTAssertNil(store.load())
    }

    private final class Flag: @unchecked Sendable { var up = false }

    private func discoveryWithRevocation() -> [String: Any] {
        var doc = oidc
        doc["revocation_endpoint"] = issuer + "/protocol/openid-connect/revoke"
        return doc
    }

    func testAnEndThatDidNotGetThroughIsTriedAgainBeforeTheNextSignInPage() async throws {
        let store = InMemoryTokenStore()
        signedIn(store: store, expiresIn: 300, now: Date())
        let flag = Flag()
        let session = StubURLProtocol.makeSession { req in
            let url = req.url!.absoluteString
            if url.hasSuffix("/.well-known/openid-configuration") {
                return .json(self.discoveryWithRevocation())
            }
            return url.hasSuffix("/revoke") ? .init(status: flag.up ? 200 : 503) : .init(status: 404)
        }
        let auth = AuthSession(store: store, session: session)
        await auth.signOut()
        await auth.endSessionTask?.value
        XCTAssertNotNil(store.loadUnfinishedEnd(), "the request did not get through, so the token is kept for the retry")
        let failed = await auth.prepareSignIn()
        XCTAssertFalse(failed, "still not ended: the sign-in page opens in a private session")
        flag.up = true
        let ended = await auth.prepareSignIn()
        XCTAssertTrue(ended)
        XCTAssertNil(store.loadUnfinishedEnd(), "forgotten once the server has taken it")
    }

    func testOnlyASuccessAnswerEndsTheRetry() async throws {
        for (status, ended) in [(200, true), (204, true), (400, false), (401, false), (403, false), (503, false)] {
            let store = InMemoryTokenStore()
            signedIn(store: store, expiresIn: 300, now: Date())
            let flag = Flag()
            let session = StubURLProtocol.makeSession { req in
                let url = req.url!.absoluteString
                if url.hasSuffix("/.well-known/openid-configuration") { return .json(self.discoveryWithRevocation()) }
                return flag.up ? .init(status: status) : .init(status: 503)
            }
            let auth = AuthSession(store: store, session: session)
            await auth.signOut()
            await auth.endSessionTask?.value
            flag.up = true
            let result = await auth.prepareSignIn()
            XCTAssertEqual(result, ended, "status \(status)")
            XCTAssertEqual(store.loadUnfinishedEnd() == nil, ended, "status \(status)")
        }
    }

    func testAKeptEndWhoseTokenHasExpiredIsForgotten() async throws {
        let store = InMemoryTokenStore()
        store.saveUnfinishedEnd(UnfinishedEnd(issuer: issuer, refreshToken: jwt(["exp": 1_000])))
        let session = StubURLProtocol.makeSession { _ in .init(status: 500) }
        let auth = AuthSession(store: store, session: session, clock: { Date(timeIntervalSince1970: 5_000_000) })
        let ready = await auth.prepareSignIn()
        XCTAssertTrue(ready)
        XCTAssertNil(store.loadUnfinishedEnd())
    }

    func testASignOutWithNothingToEndItWithStillOpensThePageInAPrivateSession() async throws {
        let store = InMemoryTokenStore()
        signedIn(store: store, expiresIn: 300, refresh: nil, now: Date())
        let session = StubURLProtocol.makeSession { _ in .init(status: 500) }
        let auth = AuthSession(store: store, session: session)
        await auth.signOut()
        let ready = await auth.prepareSignIn()
        XCTAssertFalse(ready, "the browser may still hold the sign-in")
    }

    func testAProviderSignInThatEndedSignsOutAndKeepsEverythingElse() async throws {
        let store = InMemoryTokenStore()
        signedIn(store: store, expiresIn: 300, now: Date())
        let told = Flag()
        let session = StubURLProtocol.makeSession { _ in .init(status: 500) }
        let auth = AuthSession(store: store, session: session)
        await auth.setProviderSignInEndedHandler { told.up = true }
        let current = await auth.currentTokens?.accessToken
        await auth.noteResponse(status: 401, code: "some_other_code", token: current)
        await auth.noteResponse(status: 403, code: AuthSession.providerSignInRequired, token: current)
        let stillIn = await auth.isSignedIn
        XCTAssertTrue(stillIn, "another code or status changes nothing")
        XCTAssertFalse(told.up)
        await auth.noteResponse(status: 401, code: AuthSession.providerSignInRequired, token: "an-older-access-token")
        await auth.noteResponse(status: 401, code: AuthSession.providerSignInRequired)
        let stillInAfterOld = await auth.isSignedIn
        XCTAssertTrue(stillInAfterOld, "an answer to a request sent with another token is not about this session")
        XCTAssertFalse(told.up)
        await auth.noteResponse(status: 401, code: AuthSession.providerSignInRequired, token: current)
        let signedIn = await auth.isSignedIn
        XCTAssertFalse(signedIn)
        XCTAssertNil(store.load())
        XCTAssertNil(store.loadUnfinishedEnd(), "the portal ended the session already: nothing to end at the sign-in server")
        XCTAssertTrue(told.up)
    }
}
