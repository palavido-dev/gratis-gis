// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class ConflictReapplyTests: XCTestCase {
    private func row(op: String, properties: String? = #"{"Name":"Oak","_observation_id":"old"}"#, geometry: String? = nil) -> QueueRecord {
        QueueRecord(id: "q1", collectionId: "c", op: op, dataLayerId: "dl", layerKey: "points", globalId: "g1",
                    geometryJson: geometry, propertiesJson: properties, queuedAt: "2026-12-21T10:00:00Z", schemaHash: "h",
                    syncStatus: "rejected", failureJson: nil, lastAttemptAt: nil, retryCount: nil, ownerUserId: "u",
                    baseObservationId: "old", conflictCurrentJson: nil, portal: "p", mayHaveReachedServer: true, label: nil)
    }

    func testAnUpdateOfALiveFeatureIsAPatchOnTheLiveVersionWithoutSystemKeys() {
        let live = ConflictLiveHead(exists: true, observationId: "new")
        let plan = ConflictReapply.plan(row(op: "update"), live: live)
        XCTAssertEqual(plan, .patch(featureId: "g1", properties: .object(["Name": .string("Oak")]), geometry: nil, baseObservationId: "new"))
    }

    func testAnUpdateOfAFeatureThatIsGoneRecreatesIt() {
        let plan = ConflictReapply.plan(row(op: "update", geometry: #"{"type":"Point","coordinates":[1,2]}"#), live: ConflictLiveHead(exists: false))
        guard case .post(let id, let props, let geometry) = plan else { return XCTFail("expected a post, got \(plan)") }
        XCTAssertEqual(id, "g1")
        XCTAssertEqual(props, .object(["Name": .string("Oak")]))
        XCTAssertNotNil(geometry)
    }

    func testADeleteIsADeleteWhileTheFeatureIsLiveAndNothingOnceItIsGone() {
        XCTAssertEqual(ConflictReapply.plan(row(op: "delete"), live: ConflictLiveHead(exists: true, observationId: "new")),
                       .delete(featureId: "g1", baseObservationId: "new"))
        XCTAssertEqual(ConflictReapply.plan(row(op: "delete"), live: ConflictLiveHead(exists: false)), .noop)
    }

    func testAnUpdateWithNothingQueuedCannotBeReapplied() {
        XCTAssertEqual(ConflictReapply.plan(row(op: "update", properties: nil), live: ConflictLiveHead(exists: true)),
                       .unavailable(reason: "missing-losing-side"))
        XCTAssertEqual(ConflictReapply.plan(row(op: "move"), live: ConflictLiveHead(exists: true)), .unavailable(reason: "unsupported-op"))
    }

    func testTheParkedVersionNamesTheLiveHeadOrSaysTheFeatureIsGone() {
        XCTAssertEqual(ConflictReapply.liveHead(currentJson: nil), ConflictLiveHead(exists: false))
        XCTAssertEqual(ConflictReapply.liveHead(currentJson: "null"), ConflictLiveHead(exists: false))
        XCTAssertEqual(ConflictReapply.liveHead(currentJson: #"{"properties":{"_observation_id":"o9"}}"#),
                       ConflictLiveHead(exists: true, observationId: "o9"))
    }

    func testTheOutboxShowsBothSidesOfAConflict() {
        XCTAssertEqual(OutboxViewModel.serverVersion("null"), .deleted)
        XCTAssertEqual(OutboxViewModel.serverVersion(nil), .deleted)
        XCTAssertEqual(OutboxViewModel.serverVersion(#"{"properties":{"Name":"Elm","_global_id":"x","Gone":null}}"#),
                       .values([ValueLine(key: "Name", value: "Elm")]))
        XCTAssertEqual(OutboxViewModel.describeProperties(#"{"Count":3,"Note":"hi"}"#),
                       [ValueLine(key: "Count", value: "3"), ValueLine(key: "Note", value: "hi")])
    }
}

final class ParkedCurrentTests: XCTestCase {
    func testALiveReadReplacesWhatWasKept() {
        XCTAssertEqual(QueueDrain.parkedCurrent(live: #"{"a":1}"#, gone: false, previous: "old"), #"{"a":1}"#)
    }

    func testOnlyAnAnswerWithNoFeatureMeansDeleted() {
        XCTAssertEqual(QueueDrain.parkedCurrent(live: nil, gone: true, previous: #"{"a":1}"#), "null")
    }

    func testAReadThatFailedKeepsThePreviousVersion() {
        XCTAssertEqual(QueueDrain.parkedCurrent(live: nil, gone: false, previous: #"{"a":1}"#), #"{"a":1}"#)
        XCTAssertNil(QueueDrain.parkedCurrent(live: nil, gone: false, previous: nil))
    }
}
