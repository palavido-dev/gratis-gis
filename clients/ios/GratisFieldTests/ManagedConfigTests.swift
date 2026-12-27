// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class ManagedConfigTests: XCTestCase {
    func testNothingPushedMeansNoManagedConfig() {
        XCTAssertEqual(ManagedConfig.parse(nil), .none)
        XCTAssertEqual(ManagedConfig.parse([:]), .none)
        XCTAssertFalse(ManagedConfig.parse([:]).locked)
    }

    func testAnAddressWithoutSchemeBecomesHttps() {
        let c = ManagedConfig.parse(["portal_url": "gis.example.org/"])
        XCTAssertEqual(c.portalUrl, "https://gis.example.org")
        XCTAssertFalse(c.locked)
    }

    func testTheLockNeedsAnAddress() {
        XCTAssertFalse(ManagedConfig.parse(["lock_portal_url": true]).locked)
        XCTAssertTrue(ManagedConfig.parse(["portal_url": "https://gis.example.org", "lock_portal_url": true]).locked)
    }

    func testALockSentAsTextStillCounts() {
        XCTAssertTrue(ManagedConfig.parse(["portal_url": "gis.example.org", "lock_portal_url": "TRUE"]).locked)
        XCTAssertFalse(ManagedConfig.parse(["portal_url": "gis.example.org", "lock_portal_url": "no"]).locked)
    }

    func testAnUnusableAddressIsIgnored() {
        XCTAssertNil(ManagedConfig.parse(["portal_url": "http://gis.example.org"]).portalUrl)
        XCTAssertNil(ManagedConfig.parse(["portal_url": "   "]).portalUrl)
        XCTAssertNil(ManagedConfig.parse(["portal_url": 42]).portalUrl)
        XCTAssertFalse(ManagedConfig.parse(["portal_url": "http://gis.example.org", "lock_portal_url": true]).locked)
    }

    func testManagedPortalMatchIgnoresCaseAndSlash() {
        let c = ManagedConfig.parse(["portal_url": "https://Gis.Example.org/"])
        XCTAssertTrue(c.isManagedPortal("https://gis.example.org"))
        XCTAssertTrue(c.isManagedPortal("gis.example.org/"))
        XCTAssertFalse(c.isManagedPortal("https://other.example.org"))
    }

    private struct NoWeb: WebAuthenticating {
        func authenticate(url: URL, callbackScheme: String) async throws -> URL { throw URLError(.cancelled) }
    }

    @MainActor
    private func model(_ cfg: ManagedConfig, stored: String? = nil) -> AppModel {
        let defaults = UserDefaults(suiteName: "test.\(UUID().uuidString)")!
        if let stored { defaults.set(stored, forKey: "app.portalUrl") }
        return AppModel(auth: AuthSession(store: InMemoryTokenStore(), session: .shared), web: NoWeb(), defaults: defaults, managed: { cfg })
    }

    @MainActor
    func testALockedAddressIsUsedAndCannotBeEdited() async {
        let m = model(ManagedConfig.parse(["portal_url": "gis.example.org", "lock_portal_url": true]), stored: "https://old.example.org")
        // The move now checks for unsent work first, so it finishes a moment after launch.
        for _ in 0..<100 where m.portalUrl != "https://gis.example.org" { try? await Task.sleep(nanoseconds: 50_000_000) }
        XCTAssertEqual(m.portalUrl, "https://gis.example.org")
        XCTAssertTrue(m.portalLocked)
        m.setPortalUrl("evil.example.org")
        XCTAssertEqual(m.portalUrl, "https://gis.example.org")
    }

    @MainActor
    func testALockedPhoneRefusesALinkToAnotherPortal() async {
        let m = model(ManagedConfig.parse(["portal_url": "gis.example.org", "lock_portal_url": true]))
        await m.restore()
        m.acceptLink(CollectionLink(portal: "https://other.example.org", collectionId: "c1"))
        XCTAssertNil(m.pendingLink)
        XCTAssertNotNil(m.error)
    }

    @MainActor
    func testAnUnlockedAddressOnlyPrefillsAndKeepsAnEdit() {
        let m = model(ManagedConfig.parse(["portal_url": "gis.example.org"]))
        XCTAssertEqual(m.portalUrl, "https://gis.example.org")
        XCTAssertFalse(m.portalLocked)
        m.setPortalUrl("other.example.org")
        m.applyManagedConfig()
        XCTAssertEqual(m.portalUrl, "other.example.org")
    }

    @MainActor
    func testNoManagedConfigChangesNothing() {
        let m = model(.none, stored: "https://mine.example.org")
        XCTAssertEqual(m.portalUrl, "https://mine.example.org")
        XCTAssertFalse(m.portalLocked)
    }

    func testGalleryCopiesAreAllowedUnlessTurnedOff() {
        XCTAssertTrue(ManagedConfig.parse([:]).allowGalleryCopy)
        XCTAssertFalse(ManagedConfig.parse(["allow_gallery_copy": false]).allowGalleryCopy)
        XCTAssertFalse(ManagedConfig.parse(["allow_gallery_copy": " FALSE "]).allowGalleryCopy)
        XCTAssertTrue(ManagedConfig.parse(["allow_gallery_copy": true]).allowGalleryCopy)
        XCTAssertTrue(ManagedConfig.parse(["allow_gallery_copy": "maybe"]).allowGalleryCopy)
    }
}
