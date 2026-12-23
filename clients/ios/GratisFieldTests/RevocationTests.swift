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

    private final class Mem: RevocationStore { var firstSeenAt: Date? }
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
        XCTAssertFalse(RevocationSignal.fromRefresh(status: 503, error: "invalid_grant", description: "User disabled"))
        XCTAssertFalse(RevocationSignal.fromRefresh(status: 429, error: nil, description: nil))
    }

    func testASignalMustBeSeenTwiceTenMinutesApart() {
        let clock = Clock()
        let watch = RevocationWatch(store: Mem(), clock: { clock.now })
        XCTAssertEqual(watch.signal(), .first)
        clock.now.addTimeInterval(9 * 60)
        XCTAssertEqual(watch.signal(), .waiting)
        clock.now.addTimeInterval(2 * 60)
        XCTAssertEqual(watch.signal(), .confirmed)
    }

    func testAnAccountThatIsFineAgainIsForgotten() {
        let clock = Clock()
        let watch = RevocationWatch(store: Mem(), clock: { clock.now })
        _ = watch.signal()
        watch.clear()
        clock.now.addTimeInterval(3600)
        XCTAssertEqual(watch.signal(), .first, "the clock starts again")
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
            XCTAssertNil(mem.firstSeenAt, "status \(status)")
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
        XCTAssertNil(mem.firstSeenAt)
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
