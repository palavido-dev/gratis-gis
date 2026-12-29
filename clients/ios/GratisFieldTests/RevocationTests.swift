// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// Every request fails as if the phone had no network.
private final class OfflineProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() { client?.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet)) }
    override func stopLoading() {}
}

final class RevocationTests: XCTestCase {
    private let issuer = "https://auth.example.org/realms/gratis"

    private final class Mem: RevocationStore { var sighting: Sighting? }
    private final class Clock: @unchecked Sendable { var now = Date(timeIntervalSince1970: 1_800_000_000) }
    private final class Count: @unchecked Sendable { var n = 0 }

    private func jwt() -> String {
        func b64(_ d: Data) -> String { Pkce.base64Url(d) }
        let payload = (try? JSONSerialization.data(withJSONObject: ["iss": issuer, "sub": "u1", "preferred_username": "matt"])) ?? Data()
        return "\(b64(Data(#"{"alg":"none"}"#.utf8))).\(b64(payload)).sig"
    }

    private var oidc: [String: Any] {
        ["issuer": issuer, "authorization_endpoint": issuer + "/auth", "token_endpoint": issuer + "/token"]
    }

    private func make(clock: Clock, mem: RevocationStore = Mem(), count: Count, watch: Bool = true,
                      refusal: @escaping (URLRequest) -> StubURLProtocol.Reply) async -> (AuthSession, InMemoryTokenStore) {
        let store = InMemoryTokenStore()
        store.save(TokenSet(accessToken: jwt(), refreshToken: "r1", idToken: nil, expiresAt: clock.now.addingTimeInterval(-10), scope: nil))
        let session = StubURLProtocol.makeSession { req in
            if req.url!.absoluteString.hasSuffix("/.well-known/openid-configuration") { return .json(self.oidc) }
            return refusal(req)
        }
        let auth = AuthSession(store: store, session: session, clock: { clock.now },
                               revocation: watch ? RevocationWatch(store: mem, clock: { clock.now }) : nil)
        await auth.setRevocationHandler { count.n += 1 }
        return (auth, store)
    }

    // The rule itself.

    func testOnlyThePortalNamingTheAccountIsASignal() {
        XCTAssertTrue(RevocationSignal.fromApi(status: 401, code: "account_disabled"))
        XCTAssertTrue(RevocationSignal.fromApi(status: 401, code: "account_deleted"))
        XCTAssertFalse(RevocationSignal.fromApi(status: 401, code: nil), "a 401 with no code is an expired token")
        XCTAssertFalse(RevocationSignal.fromApi(status: 401, code: "org_mismatch"))
        XCTAssertFalse(RevocationSignal.fromApi(status: 500, code: "account_disabled"))
        XCTAssertFalse(RevocationSignal.fromApi(status: 429, code: nil))
        XCTAssertTrue(RevocationSignal.fromRefresh(status: 400, error: "invalid_grant", description: "User disabled"))
        XCTAssertFalse(RevocationSignal.fromRefresh(status: 400, error: "invalid_grant", description: "Session not active"), "an idled-out or revoked session")
        XCTAssertFalse(RevocationSignal.fromRefresh(status: 400, error: "invalid_grant", description: nil))
        // Keycloak 26.8.2: only a real disable says "User disabled"; a deleted user, a signed-out-everywhere session and
        // an idle session each say something else.
        XCTAssertFalse(RevocationSignal.fromRefresh(status: 400, error: "invalid_grant", description: "Offline user session not found"))
        XCTAssertFalse(RevocationSignal.fromRefresh(status: 400, error: "invalid_grant", description: "Stale token"))
        XCTAssertFalse(RevocationSignal.fromRefresh(status: 400, error: "invalid_grant", description: "Token is not active"))
        XCTAssertFalse(RevocationSignal.fromRefresh(status: 401, error: "invalid_client", description: "Invalid client or Invalid client credentials"))
        XCTAssertFalse(RevocationSignal.fromRefresh(status: 400, error: "invalid_grant", description: "User disabled by an admin, see the log"))
        XCTAssertTrue(RevocationSignal.fromRefresh(status: 400, error: "invalid_grant", description: "user disabled"))
        XCTAssertFalse(RevocationSignal.fromRefresh(status: 503, error: "invalid_grant", description: "User disabled"))
        XCTAssertFalse(RevocationSignal.fromRefresh(status: 429, error: nil, description: nil))
    }

    func testASignalMustBeSeenTwiceTenMinutesApart() {
        let clock = Clock()
        let watch = RevocationWatch(store: Mem(), clock: { clock.now })
        XCTAssertEqual(watch.signal(account: "u1|a"), .first)
        clock.now.addTimeInterval(9 * 60)
        XCTAssertEqual(watch.signal(account: "u1|a"), .waiting)
        clock.now.addTimeInterval(2 * 60)
        XCTAssertEqual(watch.signal(account: "u1|a"), .confirmed)
    }

    func testASightingOfOneAccountNeverConfirmsAnother() {
        let clock = Clock()
        let watch = RevocationWatch(store: Mem(), clock: { clock.now })
        XCTAssertEqual(watch.signal(account: "u1|a"), .first)
        clock.now.addTimeInterval(3600)
        XCTAssertEqual(watch.signal(account: "u2|a"), .first, "a different account starts over")
        clock.now.addTimeInterval(11 * 60)
        XCTAssertEqual(watch.signal(account: "u2|a"), .confirmed)
    }

    func testAClockThatWentBackStartsOver() {
        let clock = Clock()
        let watch = RevocationWatch(store: Mem(), clock: { clock.now })
        _ = watch.signal(account: "u1|a")
        clock.now.addTimeInterval(-3600)
        XCTAssertEqual(watch.signal(account: "u1|a"), .first)
    }

    func testSigningOutForgetsTheFirstSighting() async {
        let clock = Clock(), count = Count(), mem = Mem()
        let (auth, _) = await make(clock: clock, mem: mem, count: count) { _ in .init(status: 500) }
        await auth.noteResponse(status: 401, code: "account_disabled")
        XCTAssertEqual(mem.sighting?.account, "u1|\(issuer)")
        await auth.signOut(endAtServer: false)
        XCTAssertNil(mem.sighting)
        // Months later the same person is signed in again and a single signal arrives: a first sighting, not a confirmation.
        clock.now.addTimeInterval(90 * 86_400)
        let (again, _) = await make(clock: clock, mem: mem, count: count) { _ in .init(status: 500) }
        await again.noteResponse(status: 401, code: "account_disabled")
        XCTAssertEqual(count.n, 0)
        XCTAssertNotNil(mem.sighting)
    }

    func testTwoRevokedAccountsAreBothHeld() {
        func held(_ user: String, edits: Int = 1) -> HeldWork {
            HeldWork(userId: user, portal: "p", portalHost: "gis.example.org", since: Date(timeIntervalSince1970: 1), edits: edits, drafts: 0, photos: 0, clearUnsent: false)
        }
        var list = HeldWork.replacing([], with: held("u1"))
        list = HeldWork.replacing(list, with: held("u2"))
        XCTAssertEqual(list.map(\.userId), ["u1", "u2"])
        list = HeldWork.replacing(list, with: held("u1", edits: 5))
        XCTAssertEqual(list.count, 2)
        XCTAssertEqual(list.first { $0.userId == "u1" }?.edits, 5)
        XCTAssertEqual(HeldWork.removing(list, scope: AccountScope(userId: "u1", portal: "p")).map(\.userId), ["u2"])
    }

    func testClearingMarkersAreAListOneToAnAccountAndAnOldSingleMarkerIsStillRead() throws {
        let defaults = UserDefaults(suiteName: "test.\(UUID().uuidString)")!
        let a = ClearingMarker(userId: "a", portal: "p", portalHost: "h", since: Date(timeIntervalSince1970: 5), clearUnsent: false)
        let b = ClearingMarker(userId: "b", portal: "p", portalHost: "h", since: Date(timeIntervalSince1970: 6), clearUnsent: false)
        let a2 = ClearingMarker(userId: "a", portal: "p", portalHost: "h", since: Date(timeIntervalSince1970: 9), clearUnsent: true)
        var list = ClearingMarker.adding(ClearingMarker.adding([], a), b)
        XCTAssertEqual(list, [a, b])
        XCTAssertEqual(ClearingMarker.adding(list, a2), [b, a2], "the same account again replaces its marker")
        list = ClearingMarker.removing(list, a)
        XCTAssertEqual(list, [b], "finishing A leaves B")
        // A marker saved by an older version is one object, not a list.
        defaults.set(try JSONEncoder().encode(a), forKey: ClearingMarker.key)
        XCTAssertEqual(ClearingMarker.loadAll(defaults), [a])
    }

    func testTheClearingMarkerAndHeldListSurviveBeingSaved() {
        let defaults = UserDefaults(suiteName: "test.\(UUID().uuidString)")!
        let marker = ClearingMarker(userId: "u1", portal: "p", portalHost: "gis.example.org", since: Date(timeIntervalSince1970: 5), clearUnsent: true)
        ClearingMarker.save(marker, defaults)
        XCTAssertEqual(ClearingMarker.load(defaults), marker)
        ClearingMarker.save(nil, defaults)
        XCTAssertNil(ClearingMarker.load(defaults))
        let list = [HeldWork(userId: "u1", portal: "p", portalHost: "h", since: Date(timeIntervalSince1970: 1), edits: 2, drafts: 1, photos: 0, clearUnsent: false)]
        HeldWork.saveAll(list, defaults)
        XCTAssertEqual(HeldWork.loadAll(defaults), list)
    }

    func testAnAccountThatIsFineAgainIsForgotten() {
        let clock = Clock()
        let watch = RevocationWatch(store: Mem(), clock: { clock.now })
        _ = watch.signal(account: "u1|a")
        watch.clear()
        clock.now.addTimeInterval(3600)
        XCTAssertEqual(watch.signal(account: "u1|a"), .first, "the clock starts again")
    }

    // The session.

    func testADisabledUserNeedsTwoRefusalsTenMinutesApart() async {
        let clock = Clock(), count = Count()
        let (auth, store) = await make(clock: clock, count: count) { _ in .json(["error": "invalid_grant", "error_description": "User disabled"], status: 400) }
        var token = await auth.accessToken()
        XCTAssertNil(token)
        XCTAssertEqual(count.n, 0, "first sighting: nothing happens")
        var signedIn = await auth.isSignedIn
        XCTAssertTrue(signedIn, "the tokens stay for the second look")
        clock.now.addTimeInterval(11 * 60)
        token = await auth.accessToken()
        XCTAssertNil(token)
        XCTAssertEqual(count.n, 1)
        signedIn = await auth.isSignedIn
        XCTAssertFalse(signedIn)
        XCTAssertNil(store.load())
    }

    func testAnIdleSessionOnAManagedPhoneJustSignsOut() async {
        let clock = Clock(), count = Count()
        let (auth, _) = await make(clock: clock, count: count) { _ in .json(["error": "invalid_grant", "error_description": "Session not active"], status: 400) }
        _ = await auth.accessToken()
        let signedIn = await auth.isSignedIn
        XCTAssertFalse(signedIn)
        XCTAssertEqual(count.n, 0)
    }

    func testAServerFaultOrRateLimitNeverCounts() async {
        for status in [429, 500, 503, 408] {
            let clock = Clock(), count = Count(), mem = Mem()
            let (auth, _) = await make(clock: clock, mem: mem, count: count) { _ in .json(["error": "invalid_grant", "error_description": "User disabled"], status: status) }
            _ = await auth.accessToken()
            XCTAssertEqual(count.n, 0, "status \(status)")
            XCTAssertNil(mem.sighting, "status \(status)")
            let signedIn = await auth.isSignedIn
            XCTAssertTrue(signedIn, "status \(status)")
        }
    }

    func testBeingOfflineNeverCounts() async {
        let clock = Clock(), count = Count(), mem = Mem()
        let store = InMemoryTokenStore()
        store.save(TokenSet(accessToken: jwt(), refreshToken: "r1", idToken: nil, expiresAt: clock.now.addingTimeInterval(-10), scope: nil))
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [OfflineProtocol.self]
        let session = URLSession(configuration: config)
        let auth = AuthSession(store: store, session: session, clock: { clock.now }, revocation: RevocationWatch(store: mem, clock: { clock.now }))
        await auth.setRevocationHandler { count.n += 1 }
        _ = await auth.accessToken()
        XCTAssertEqual(count.n, 0)
        XCTAssertNil(mem.sighting)
        let signedIn = await auth.isSignedIn
        XCTAssertTrue(signedIn)
    }

    func testThePortalNamingTheAccountTwiceConfirms() async {
        let clock = Clock(), count = Count()
        let (auth, _) = await make(clock: clock, count: count) { _ in .init(status: 500) }
        await auth.noteResponse(status: 401, code: "account_disabled")
        XCTAssertEqual(count.n, 0)
        clock.now.addTimeInterval(11 * 60)
        await auth.noteResponse(status: 401, code: "account_disabled")
        XCTAssertEqual(count.n, 1)
        let signedIn = await auth.isSignedIn
        XCTAssertFalse(signedIn)
    }

    func testAGoodAnswerBetweenForgetsTheFirstSighting() async {
        let clock = Clock(), count = Count()
        let (auth, _) = await make(clock: clock, count: count) { _ in .init(status: 500) }
        await auth.noteResponse(status: 401, code: "account_disabled")
        await auth.noteResponse(status: 200, code: nil)
        clock.now.addTimeInterval(11 * 60)
        await auth.noteResponse(status: 401, code: "account_disabled")
        XCTAssertEqual(count.n, 0, "the account was fine in between")
    }

    func testWithoutTheSwitchNothingIsWatched() async {
        let clock = Clock(), count = Count()
        let (auth, _) = await make(clock: clock, count: count, watch: false) { _ in .init(status: 500) }
        await auth.noteResponse(status: 401, code: "account_disabled")
        await auth.noteResponse(status: 401, code: "account_disabled")
        XCTAssertEqual(count.n, 0)
        let signedIn = await auth.isSignedIn
        XCTAssertTrue(signedIn)
    }

    func testClearingNeedsAManagedAddressAndIsOffByDefault() {
        XCTAssertFalse(ManagedConfig.parse(["portal_url": "gis.example.org"]).clearsOnRevoke)
        XCTAssertFalse(ManagedConfig.parse(["clear_on_revoke": true]).clearsOnRevoke)
        XCTAssertTrue(ManagedConfig.parse(["portal_url": "gis.example.org", "clear_on_revoke": true]).clearsOnRevoke)
        XCTAssertFalse(ManagedConfig.parse(["portal_url": "gis.example.org", "clear_on_revoke": true]).clearsUnsent)
        XCTAssertFalse(ManagedConfig.parse(["portal_url": "gis.example.org", "clear_unsent_on_revoke": true]).clearsUnsent,
                       "unsent work is never cleared on its own")
        XCTAssertTrue(ManagedConfig.parse(["portal_url": "gis.example.org", "clear_on_revoke": true, "clear_unsent_on_revoke": "true"]).clearsUnsent)
    }
}
