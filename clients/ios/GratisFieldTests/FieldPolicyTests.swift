// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// The voice and track log switches. The same cases are in `FieldPolicyTest` on Android.
final class FieldPolicyTests: XCTestCase {
    func testAnOlderPortalKeepsTodaysBehaviour() {
        XCTAssertEqual(FieldPolicy.fromPortal(nil), .default)
        XCTAssertEqual(FieldPolicy.fromPortal(FieldPolicyWire()), .default)
    }

    func testThePortalsWordsAreRead() {
        let p = FieldPolicy.fromPortal(FieldPolicyWire(voice: "on_device", trackLogs: "off"))
        XCTAssertEqual(p.voice, .onDevice)
        XCTAssertTrue(p.voiceOnDeviceOnly)
        XCTAssertFalse(p.trackLogs)
        XCTAssertFalse(FieldPolicy.fromPortal(FieldPolicyWire(voice: "off", trackLogs: "on")).voiceAllowed)
    }

    func testAWordWeDoNotKnowIsTheStrictest() {
        let p = FieldPolicy.fromPortal(FieldPolicyWire(voice: "sometimes", trackLogs: "maybe"))
        XCTAssertEqual(p.voice, .off)
        XCTAssertFalse(p.trackLogs)
    }

    func testManagedLimitsOnlyMakeItStricter() {
        let open = FieldPolicy.default
        let strict = FieldPolicy(voice: .off, trackLogs: false)
        XCTAssertEqual(open.stricter(than: strict), strict)
        XCTAssertEqual(strict.stricter(than: open), strict)
        XCTAssertEqual(FieldPolicy(voice: .onDevice).stricter(than: FieldPolicy.fromManaged(voice: "on", trackLogs: nil)).voice, .onDevice)
        XCTAssertEqual(FieldPolicy(voice: .on).stricter(than: FieldPolicy.fromManaged(voice: "on_device", trackLogs: "false")),
                       FieldPolicy(voice: .onDevice, trackLogs: false))
    }

    func testManagedKeysAreRead() {
        let c = ManagedConfig.parse(["voice": " Off ", "track_logs": false])
        XCTAssertEqual(c.fieldLimits, FieldPolicy(voice: .off, trackLogs: false))
        XCTAssertEqual(ManagedConfig.parse(["track_logs": "off"]).fieldLimits.trackLogs, false)
        XCTAssertEqual(ManagedConfig.parse([:]).fieldLimits, .default)
        XCTAssertEqual(ManagedConfig.parse(["voice": "loud"]).fieldLimits.voice, .off)
    }

    private struct NoWeb: WebAuthenticating {
        func authenticate(url: URL, callbackScheme: String) async throws -> URL { throw URLError(.cancelled) }
    }

    /// The settings are part of what the phone already stored, so they hold with no signal at all.
    @MainActor
    func testTheSwitchesHoldOffline() throws {
        let defaults = UserDefaults(suiteName: "test.\(UUID().uuidString)")!
        let info = PortalInfo(name: "Portal", version: "2.1.0", api: .init(baseUrl: "https://gis.example.org/api"),
                              auth: .init(type: "oidc", issuer: "https://auth.example.org"),
                              fieldPolicy: FieldPolicyWire(voice: "off", trackLogs: "off"))
        defaults.set(try JSONEncoder().encode(info), forKey: "app.portalInfo")
        defaults.set("https://gis.example.org", forKey: "app.portalUrl")
        let m = AppModel(auth: AuthSession(store: InMemoryTokenStore(), session: .shared), web: NoWeb(), defaults: defaults, managed: { .none })
        XCTAssertEqual(m.fieldPolicy, FieldPolicy(voice: .off, trackLogs: false))
        XCTAssertFalse(VoicePolicy.allowed)
        XCTAssertFalse(m.trackLog.allowed)
        m.trackLog.start()
        XCTAssertNil(m.trackLog.recording)
        VoicePolicy.allowed = true
    }

    /// A managed phone can tighten a portal that allows everything.
    @MainActor
    func testManagedConfigTightensAnOpenPortal() {
        let defaults = UserDefaults(suiteName: "test.\(UUID().uuidString)")!
        let cfg = ManagedConfig.parse(["voice": "off"])
        let m = AppModel(auth: AuthSession(store: InMemoryTokenStore(), session: .shared), web: NoWeb(), defaults: defaults, managed: { cfg })
        XCTAssertFalse(m.fieldPolicy.voiceAllowed)
        XCTAssertTrue(m.fieldPolicy.trackLogs)
        VoicePolicy.allowed = true
    }
}
