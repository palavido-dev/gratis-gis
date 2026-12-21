// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class UnsentCountsTests: XCTestCase {
    private func row(_ id: String, _ collection: String, _ status: String) -> QueueRecord {
        QueueRecord(id: id, collectionId: collection, op: "insert", dataLayerId: "dl", layerKey: "points", globalId: id,
                    geometryJson: nil, propertiesJson: nil, queuedAt: "2026-12-21T10:00:00Z", schemaHash: "h", syncStatus: status,
                    failureJson: nil, lastAttemptAt: nil, retryCount: nil, ownerUserId: "u", baseObservationId: nil,
                    conflictCurrentJson: nil, portal: "p", mayHaveReachedServer: false, label: nil)
    }

    func testWaitingAndSendingCountAsWaitingAndFailedAndRefusedCountAsRefused() {
        let rows = [row("1", "a", "pending"), row("2", "a", "syncing"), row("3", "a", "failed"), row("4", "a", "rejected"), row("5", "b", "pending")]
        let by = UnsentCounts.byCollection(rows)
        XCTAssertEqual(by["a"], UnsentCounts(waiting: 2, refused: 2))
        XCTAssertEqual(by["a"]?.total, 4)
        XCTAssertEqual(by["b"], UnsentCounts(waiting: 1, refused: 0))
        XCTAssertEqual(UnsentCounts.sum(by), UnsentCounts(waiting: 3, refused: 2))
        XCTAssertEqual(UnsentCounts.of(rows, collectionId: "none"), UnsentCounts())
    }
}

final class BatteryReadingTests: XCTestCase {
    func testTheNoticeShowsAtTwentyAndTenPercentAndNeverOnACharger() {
        XCTAssertEqual(BatteryReading(percent: 50, charging: false).level, .fine)
        XCTAssertEqual(BatteryReading(percent: 21, charging: false).level, .fine)
        XCTAssertEqual(BatteryReading(percent: 20, charging: false).level, .low)
        XCTAssertEqual(BatteryReading(percent: 11, charging: false).level, .low)
        XCTAssertEqual(BatteryReading(percent: 10, charging: false).level, .critical)
        XCTAssertEqual(BatteryReading(percent: 5, charging: true).level, .fine)
    }

    func testTheReadingComesFromTheDevicesLevelAndState() {
        XCTAssertEqual(BatteryReading.of(level: 0.18, state: .unplugged), BatteryReading(percent: 18, charging: false))
        XCTAssertEqual(BatteryReading.of(level: 0.5, state: .charging), BatteryReading(percent: 50, charging: true))
        XCTAssertNil(BatteryReading.of(level: -1, state: .unknown))
    }
}
