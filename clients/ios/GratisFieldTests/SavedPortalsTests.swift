// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class SavedPortalsTests: XCTestCase {
    func testNewestFirstNoDuplicates() {
        var l = SavedPortals.remember([], url: "https://a.example.org/", name: "A", username: "ann", now: 1)
        l = SavedPortals.remember(l, url: "https://b.example.org", name: "B", username: "ann", now: 2)
        l = SavedPortals.remember(l, url: "HTTPS://A.example.org", name: nil, username: nil, now: 3)
        XCTAssertEqual(l.map { $0.url.lowercased() }, ["https://a.example.org", "https://b.example.org"])
        XCTAssertEqual(l[0].name, "A")
        XCTAssertEqual(l[0].username, "ann")
    }

    func testForgetAndRoundTrip() {
        let defaults = UserDefaults(suiteName: "saved-portals-test")!
        defaults.removePersistentDomain(forName: "saved-portals-test")
        var l = SavedPortals.remember([], url: "https://a.org", name: "A", username: "x", now: 1)
        l = SavedPortals.remember(l, url: "https://b.org", name: "B", username: "y", now: 2)
        SavedPortals.save(l, defaults)
        XCTAssertEqual(SavedPortals.load(defaults), l)
        XCTAssertEqual(SavedPortals.forget(l, url: "https://a.org/").map(\.url), ["https://b.org"])
    }

    func testCapsTheList() {
        var l: [SavedPortal] = []
        for i in 1...20 { l = SavedPortals.remember(l, url: "https://p\(i).org", name: nil, username: nil, now: Double(i)) }
        XCTAssertEqual(l.count, SavedPortals.maxCount)
        XCTAssertEqual(l[0].url, "https://p20.org")
    }
}
