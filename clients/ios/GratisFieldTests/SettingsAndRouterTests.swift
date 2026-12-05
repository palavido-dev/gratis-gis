// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class SettingsAndRouterTests: XCTestCase {
    private func freshDefaults() -> UserDefaults {
        let name = "test.\(UUID().uuidString)"
        let d = UserDefaults(suiteName: name)!
        d.removePersistentDomain(forName: name)
        return d
    }

    func testGpsEntryParsing() {
        XCTAssertEqual(AppSettings.parseGps(""), .cleared)
        XCTAssertEqual(AppSettings.parseGps("  "), .cleared)
        XCTAssertEqual(AppSettings.parseGps("3"), .set(3))
        XCTAssertEqual(AppSettings.parseGps("2,5"), .set(2.5), "a comma is a decimal mark")
        XCTAssertEqual(AppSettings.parseGps("0.1"), .set(0.1))
        XCTAssertEqual(AppSettings.parseGps("100"), .set(100))
        XCTAssertEqual(AppSettings.parseGps("1000"), .set(1000))
        XCTAssertEqual(AppSettings.parseGps("0"), .invalid)
        XCTAssertEqual(AppSettings.parseGps("1001"), .invalid)
        XCTAssertEqual(AppSettings.parseGps("abc"), .invalid)
    }

    func testSettingsPersistAndAnInvalidGpsValueChangesNothing() {
        let defaults = freshDefaults()
        let s = AppSettings(defaults: defaults)
        XCTAssertEqual(s.theme, .system)
        XCTAssertFalse(s.leftHanded)
        XCTAssertNil(s.gpsRequiredM)

        s.theme = .dark
        s.leftHanded = true
        s.keepScreenOn = true
        XCTAssertTrue(s.applyGps("4"))
        XCTAssertFalse(s.applyGps("5000"))
        XCTAssertEqual(s.gpsRequiredM, 4)

        let again = AppSettings(defaults: defaults)
        XCTAssertEqual(again.theme, .dark)
        XCTAssertTrue(again.leftHanded)
        XCTAssertTrue(again.keepScreenOn)
        XCTAssertEqual(again.gpsRequiredM, 4)

        XCTAssertTrue(again.applyGps(""))
        XCTAssertNil(AppSettings(defaults: defaults).gpsRequiredM)
    }

    func testRouterPushPopAndReset() {
        let r = AppRouter()
        r.push(.account)
        r.push(.collection(id: "c1"))
        XCTAssertEqual(r.path, [.account, .collection(id: "c1", showDrafts: false)])
        r.pop()
        XCTAssertEqual(r.path, [.account])
        r.popToRoot()
        XCTAssertTrue(r.path.isEmpty)
        r.pop() // popping an empty stack is not an error
    }
}
