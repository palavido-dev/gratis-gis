// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class RelatedRecordsTests: XCTestCase {
    private func row(_ id: String, _ json: String, pending: Bool = false) -> RelatedRow {
        RelatedRow(globalId: id, properties: JSONValue.parse(json)?.objectValue ?? [:], pending: pending)
    }

    func testNewestFirstBySortFieldWithUnsentOnesOnTop() {
        let rows = [row("a", #"{"d":"2026-11-01"}"#), row("b", #"{"d":"2026-11-30T14:40:00-05:00"}"#),
                    row("c", #"{"d":"2026-10-01"}"#, pending: true), row("blank", #"{"d":""}"#)]
        XCTAssertEqual(RelatedRows.order(rows, sortField: "d").map(\.globalId), ["c", "b", "a", "blank"])
    }

    func testTwoOffsetsOfTheSameMomentTieAndFallBackToCreatedTime() {
        let rows = [row("a", #"{"d":"2026-11-30T19:40:00Z","_created_at":"2026-11-30T20:00:00Z"}"#),
                    row("b", #"{"d":"2026-11-30T14:40:00-05:00","_created_at":"2026-11-30T21:00:00Z"}"#)]
        XCTAssertEqual(RelatedRows.order(rows, sortField: "d").map(\.globalId), ["b", "a"])
    }

    func testNumbersSortAsNumbers() {
        let rows = [row("a", #"{"n":9}"#), row("b", #"{"n":10}"#)]
        XCTAssertEqual(RelatedRows.order(rows, sortField: "n").map(\.globalId), ["b", "a"])
    }

    func testARowIsNamedByItsDateThenItsTitleThenTheRecordName() {
        let fmt: (String) -> String? = { "fmt(\($0))" }
        let dated = row("a", #"{"visit":"2026-11-30T14:40:00Z","who":"J. Ortiz"}"#)
        XCTAssertEqual(RelatedRows.rowTitle(dated, sortField: "visit", recordName: "Visit", formatMoment: fmt), "fmt(2026-11-30T14:40:00Z)")
        XCTAssertEqual(RelatedRows.rowSubtitle(dated, sortField: "visit", summaryField: "who", formatMoment: fmt), "J. Ortiz")
        XCTAssertNil(RelatedRows.rowSubtitle(dated, sortField: "visit", summaryField: "visit", formatMoment: fmt))
        let named = row("b", #"{"name":"Bottle 1","n":7}"#)
        XCTAssertEqual(RelatedRows.rowTitle(named, sortField: nil, recordName: "Bottle", formatMoment: fmt), "Bottle 1")
        let bare = row("c", #"{"n":7,"flag":true}"#)
        XCTAssertEqual(RelatedRows.rowTitle(bare, sortField: nil, recordName: "Bottle", formatMoment: fmt), "Bottle")
    }

    func testTheAddNameKeepsAcronymsAndGerman() {
        XCTAssertEqual(RelatedRows.addName("Sampling visit", language: "en"), "sampling visit")
        XCTAssertEqual(RelatedRows.addName("NPDES sample", language: "en"), "NPDES sample")
        XCTAssertEqual(RelatedRows.addName("Probenahme", language: "de"), "Probenahme")
    }

    func testAPlainDayIsMidnightUTCAndATimeWithoutOffsetIsLocal() {
        XCTAssertEqual(RelatedRows.moment("2026-12-02"), 1_796_169_600)
        let zone = TimeZone(identifier: "America/New_York")!
        XCTAssertEqual(RelatedRows.moment("2026-12-02T09:00", zone: zone), 1_796_169_600 + 14 * 3600)
        XCTAssertNil(RelatedRows.moment("yesterday"))
    }

    func testLinksStoredBeforeSortAndSummaryFieldsStillDecode() throws {
        let old = #"[{"dataLayerId":"dl","childLayerKey":"visits","parentLayerKey":"sites","fkColumn":"site_gid","recordName":"Visit","label":"Visits"}]"#
        let links = try JSONDecoder().decode([RelatedLink].self, from: Data(old.utf8))
        XCTAssertEqual(links.first?.onParentDelete, "delete")
        XCTAssertNil(links.first?.sortField)
        let round = try JSONDecoder().decode([RelatedLink].self, from: Data(RelatedLinks.encode(links).utf8))
        XCTAssertEqual(round, links)
    }

    func testLinksReadTheSortAndSummaryFieldsAndWhetherTheChildIsATable() {
        let layers = JSONValue.parse(#"[{"id":"sites","geometryType":"Point"},{"id":"visits","label":"Visits","parentLayerId":"sites","parentFkColumn":"site_gid","recordName":"Sampling visit","relatedSortField":"visit","relatedSummaryField":"who"}]"#)!.arrayValue!
        let link = RelatedLinks.fromDataLayer(dataLayerId: "dl", sublayers: layers).first
        XCTAssertEqual(link?.sortField, "visit")
        XCTAssertEqual(link?.summaryField, "who")
        XCTAssertEqual(link?.isTable, true)
    }

    func testAKeyMatchesInAnySpellingOfAGuid() {
        let link = RelatedLink(dataLayerId: "dl", childLayerKey: "v", parentLayerKey: "s", fkColumn: "site", recordName: "V", label: "V")
        let id = "ABCDEF01-2345-6789-ABCD-EF0123456789"
        XCTAssertTrue(RelatedLinks.belongsTo(["site": .string("{" + id + "}")], link: link, parentId: id.lowercased()))
        XCTAssertFalse(RelatedLinks.belongsTo(["site": .string("other")], link: link, parentId: id))
    }

    func testAParentListsItsCachedAndUnsentRecords() async throws {
        let db = try FieldDatabase()
        let link = RelatedLink(dataLayerId: "dl", childLayerKey: "visits", parentLayerKey: "sites", fkColumn: "site", recordName: "Visit", label: "Visits")
        func cached(_ id: String, _ site: String) -> FeatureRecord {
            FeatureRecord(collectionId: "c", dataLayerId: "dl", layerKey: "visits", globalId: id,
                          featureJson: "{\"type\":\"Feature\",\"geometry\":null,\"properties\":{\"site\":\"\(site)\",\"note\":\"n\(id)\"}}", cachedAt: "t")
        }
        try await db.insertFeatures([cached("v1", "p1"), cached("v2", "p1"), cached("v3", "p2")])
        func q(_ id: String, op: String, props: String) -> QueueRecord {
            QueueRecord(id: "q" + id, collectionId: "c", op: op, dataLayerId: "dl", layerKey: "visits", globalId: id, geometryJson: nil,
                        propertiesJson: props, queuedAt: "2026-12-08T10:00:00.000Z", schemaHash: "h", syncStatus: "pending", failureJson: nil,
                        lastAttemptAt: nil, retryCount: nil, ownerUserId: "u1", baseObservationId: nil, conflictCurrentJson: nil,
                        portal: "p", mayHaveReachedServer: false)
        }
        let queued = [q("v4", op: "insert", props: #"{"site":"p1","note":"new"}"#), q("v2", op: "update", props: #"{"note":"edited"}"#),
                      q("v1", op: "delete", props: "{}")]
        let rows = try await db.relatedRows(collectionId: "c", link: link, parentId: "p1", ownQueued: queued)
        XCTAssertEqual(Set(rows.map(\.globalId)), ["v2", "v4"], "v1 is deleted here, v3 belongs to another site")
        XCTAssertEqual(rows.first { $0.globalId == "v2" }?.properties["note"]?.stringValue, "edited")
        XCTAssertTrue(rows.first { $0.globalId == "v2" }?.pending ?? false)
        XCTAssertTrue(rows.first { $0.globalId == "v4" }?.pending ?? false)
    }

    func testRelatedPointStartsAtAFreshFixElseAtTheParent() {
        let parent = JSONValue.parse(#"{"type":"Polygon","coordinates":[[[-78.5,38.4],[-78.4,38.4],[-78.4,38.5],[-78.5,38.4]]]}"#)
        let now = GpsFix.nowElapsedMs()
        let fresh = GpsFix(lat: 38.45, lon: -78.45, accuracyM: 4, fixAtMs: 0, elapsedMs: now)
        let stale = GpsFix(lat: 38.45, lon: -78.45, accuracyM: 4, fixAtMs: 0, elapsedMs: now - 60_000)
        let atFix = RelatedPlacement.start(fix: fresh, granted: true, nowElapsedMs: now, parentGeometry: parent)
        XCTAssertEqual(atFix?.geometry, RelatedPlacement.point(lon: -78.45, lat: 38.45))
        XCTAssertNotNil(atFix?.fix)
        let atParent = RelatedPlacement.start(fix: stale, granted: true, nowElapsedMs: now, parentGeometry: parent)
        XCTAssertEqual(atParent?.geometry, RelatedPlacement.point(lon: -78.5, lat: 38.4))
        XCTAssertNil(atParent?.fix)
        XCTAssertNil(RelatedPlacement.start(fix: nil, granted: false, nowElapsedMs: now, parentGeometry: nil))
    }
}
