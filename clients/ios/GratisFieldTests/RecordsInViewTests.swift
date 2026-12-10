// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// Mirrors Android's `RecordsInViewTest`: the same cases, so the two lists answer alike.
final class RecordsInViewTests: XCTestCase {
    private func square(_ w: Double, _ s: Double, _ e: Double, _ n: Double) -> ViewArea {
        ViewArea(corners: [LatLon(lat: n, lon: w), LatLon(lat: n, lon: e), LatLon(lat: s, lon: e), LatLon(lat: s, lon: w)])!
    }

    private func point(_ id: String, _ lon: Double, _ lat: Double, props: String? = nil) -> String {
        let p = props ?? "{\"_global_id\":\"\(id)\"}"
        return "{\"type\":\"Feature\",\"geometry\":{\"type\":\"Point\",\"coordinates\":[\(lon),\(lat)]},\"properties\":\(p)}"
    }

    private func collection(_ features: [String]) -> String {
        "{\"type\":\"FeatureCollection\",\"features\":[" + features.joined(separator: ",") + "]}"
    }

    private func titleOf(_ p: [String: JSONValue]) -> String? { p["name"]?.stringValue }

    private func rec(_ text: String, fields: String? = nil) -> ViewRecord {
        let f = RecordsInView.index(layerId: "L", featureCollection: collection([text]))[0]
        return RecordsInView.record(f, dataLayerId: "dl", layerKey: "k", fieldsJson: fields, fallbackTitle: "Hydrants", titleOf: titleOf)
    }

    private func with(_ r: ViewRecord, layerId: String) -> ViewRecord {
        ViewRecord(layerId: layerId, dataLayerId: r.dataLayerId, layerKey: r.layerKey, globalId: r.globalId, title: r.title,
                   extras: r.extras, geometry: r.geometry, properties: r.properties, center: r.center, bbox: r.bbox,
                   edited: r.edited, searchText: r.searchText)
    }

    func testAPointInsideTheViewIsInAndOneOutsideIsNot() {
        let area = square(-81.7, 38.3, -81.6, 38.4)
        let index = RecordsInView.index(layerId: "L", featureCollection: collection([
            point("a", -81.65, 38.35), point("b", -80.0, 38.35), point("c", -81.65, 39.0)]))
        let found = RecordsInView.inView(index, area: area, around: area.center)
        XCTAssertEqual(found.features.map { $0.globalId }, ["a"])
        XCTAssertEqual(found.total, 1)
    }

    func testALineCrossingTheViewIsInEvenWithNoVertexInside() {
        let area = square(-81.7, 38.3, -81.6, 38.4)
        let line = "{\"type\":\"Feature\",\"geometry\":{\"type\":\"LineString\",\"coordinates\":[[-82.0,38.35],[-81.0,38.35]]},\"properties\":{\"_global_id\":\"l\"}}"
        let found = RecordsInView.inView(RecordsInView.index(layerId: "L", featureCollection: collection([line])), area: area, around: area.center)
        XCTAssertEqual(found.total, 1)
    }

    func testARotatedViewDoesNotTakeInTheCornersOfItsEnvelope() {
        let diamond = ViewArea(corners: [LatLon(lat: 1, lon: 0), LatLon(lat: 0, lon: 1), LatLon(lat: -1, lon: 0), LatLon(lat: 0, lon: -1)])!
        XCTAssertTrue(diamond.intersects(west: 0.1, south: 0.1, east: 0.1, north: 0.1))
        XCTAssertFalse(diamond.intersects(west: 0.9, south: 0.9, east: 0.9, north: 0.9))
        XCTAssertTrue(diamond.intersects(west: 0.4, south: 0.4, east: 2.0, north: 2.0))
    }

    func testMoreThanTheLimitKeepsTheNearestAndStillCountsAll() {
        let area = square(0, 0, 1, 1)
        let index = RecordsInView.index(layerId: "L", featureCollection: collection((0..<10).map { point("p\($0)", 0.05 * Double($0) + 0.01, 0.5) }))
        let found = RecordsInView.inView(index, area: area, around: LatLon(lat: 0.5, lon: 0.01), limit: 3)
        XCTAssertEqual(found.total, 10)
        XCTAssertEqual(found.features.map { $0.globalId }, ["p0", "p1", "p2"])
    }

    func testAFeatureWithNoGeometryOrNoIdIsLeftOutOfTheIndex() {
        let noGeom = "{\"type\":\"Feature\",\"geometry\":null,\"properties\":{\"_global_id\":\"x\"}}"
        let noId = "{\"type\":\"Feature\",\"geometry\":{\"type\":\"Point\",\"coordinates\":[1,1]},\"properties\":{}}"
        XCTAssertTrue(RecordsInView.index(layerId: "L", featureCollection: collection([noGeom, noId])).isEmpty)
        XCTAssertTrue(RecordsInView.index(layerId: "L", featureCollection: "not json").isEmpty)
        XCTAssertTrue(RecordsInView.index(layerId: "L", featureCollection: nil).isEmpty)
    }

    func testARowIsTitledByItsNameAndShowsTwoMoreAnswersInFieldOrder() {
        let fields = "[{\"name\":\"status\",\"label\":\"Status\"},{\"name\":\"name\",\"label\":\"Name\"},{\"name\":\"size\",\"label\":\"Size\"},{\"name\":\"owner\",\"label\":\"Owner\"}]"
        let r = rec(point("a", 1, 1, props: "{\"_global_id\":\"a\",\"name\":\"H-12\",\"owner\":\"City\",\"size\":\"6 in\",\"status\":\"Active\"}"), fields: fields)
        XCTAssertEqual(r.title, "H-12")
        XCTAssertEqual(r.extras, ["Status: Active", "Size: 6 in"])
    }

    func testARecordWithNoNameIsCalledByItsLayer() {
        let r = rec(point("a", 1, 1, props: "{\"_global_id\":\"a\",\"size\":\"6 in\"}"))
        XCTAssertEqual(r.title, "Hydrants")
    }

    func testIdsInternalColumnsAndEmptyAnswersAreNotShown() {
        let r = rec(point("a", 1, 1, props: "{\"_global_id\":\"a\",\"name\":\"X\",\"parent\":\"3f2b8c1e-1111-4222-8333-444455556666\",\"note\":\"  \",\"_edited_by\":\"me\",\"size\":7,\"ok\":true}"))
        XCTAssertEqual(r.extras.count, 2)
        XCTAssertTrue(r.extras.contains { $0.hasPrefix("size: 7") })
        XCTAssertFalse(r.extras.contains { $0.contains("3f2b8c1e") || $0.hasPrefix("note") || $0.hasPrefix("_edited_by") })
    }

    func testADateShowsAsItsDay() {
        let r = rec(point("a", 1, 1, props: "{\"_global_id\":\"a\",\"name\":\"X\",\"seen\":\"2026-12-09T14:30:00Z\"}"))
        XCTAssertEqual(r.extras, ["seen: 2026-12-09"])
    }

    func testSearchNeedsEveryWordAndIgnoresCase() {
        let a = rec(point("a", 1, 1, props: "{\"_global_id\":\"a\",\"name\":\"Mill Creek outfall\",\"status\":\"Active\"}"))
        let b = rec(point("b", 1, 1, props: "{\"_global_id\":\"b\",\"name\":\"Oak St inlet\",\"status\":\"Active\"}"))
        XCTAssertEqual(RecordsInView.search([a, b], query: "creek ACTIVE").map { $0.globalId }, ["a"])
        XCTAssertEqual(RecordsInView.search([a, b], query: "  ").count, 2)
        XCTAssertTrue(RecordsInView.search([a, b], query: "creek inlet").isEmpty)
    }

    func testSortsByDistanceEditedTitleAndField() {
        let a = rec(point("a", 1, 1, props: "{\"_global_id\":\"a\",\"name\":\"Bravo\",\"size\":10,\"_edited_at\":\"2026-12-01T10:00:00Z\"}"))
        let b = rec(point("b", 1, 1, props: "{\"_global_id\":\"b\",\"name\":\"alpha\",\"size\":9,\"_edited_at\":\"2026-12-05T10:00:00Z\"}"))
        let c = rec(point("c", 1, 1, props: "{\"_global_id\":\"c\",\"name\":\"Charlie\"}"))
        let dist = ["a": 5.0, "b": 9.0, "c": 1.0]
        func ids(_ s: ViewSort) -> [String] { RecordsInView.sorted([a, b, c], by: s) { dist[$0.globalId] ?? 0 }.map { $0.globalId } }
        XCTAssertEqual(ids(.distance), ["c", "a", "b"])
        XCTAssertEqual(ids(.edited), ["b", "a", "c"])
        XCTAssertEqual(ids(.title), ["b", "a", "c"])
        // Numbers sort as numbers (9 before 10), and a record without the field goes last.
        XCTAssertEqual(ids(.field("size")), ["b", "a", "c"])
    }

    func testGroupsFollowTheLayerOrderAndKeepRowOrder() {
        let base = rec(point("a", 1, 1))
        let a = with(rec(point("a", 1, 1)), layerId: "two")
        let b = with(rec(point("b", 1, 1)), layerId: "one")
        let c = with(rec(point("c", 1, 1)), layerId: "two")
        _ = base
        let groups = RecordsInView.grouped([a, b, c], layerOrder: ["one", "two"])
        XCTAssertEqual(groups.map { $0.layerId }, ["one", "two"])
        XCTAssertEqual(groups[1].records.map { $0.globalId }, ["a", "c"])
    }

    func testSortableFieldsAreTheDeclaredOnesWithoutInternalColumns() {
        let one = "[{\"name\":\"name\",\"label\":\"Name\"},{\"name\":\"_edited_at\"}]"
        let two = "[{\"name\":\"name\",\"label\":\"Name\"},{\"name\":\"size\",\"label\":\"Size\"}]"
        let got = RecordsInView.sortableFields([one, two, nil])
        XCTAssertEqual(got.map { $0.name }, ["name", "size"])
        XCTAssertEqual(got.map { $0.label }, ["Name", "Size"])
    }

    func testASortSurvivesBeingSavedAsText() {
        for s in [ViewSort.distance, .edited, .title, .field("pipe_size")] {
            XCTAssertEqual(ViewSort.decode(s.encoded), s)
        }
        XCTAssertEqual(ViewSort.decode(nil), .distance)
        XCTAssertNil(rec(point("a", 1, 1)).edited)
    }

    func testAFormsQuestionsAreTheFieldsAndAStrayKeyIsNeverShown() {
        let schema = #"{"questions":[{"id":"issue","type":"select-one","label":"Issue type"},{"id":"photos","type":"photo","label":"Photos"},{"id":"g","type":"group","children":[{"id":"sev","type":"text","label":"Severity"}]},{"id":"rep","type":"group","repeat":{"min":0},"children":[{"id":"inner","type":"text","label":"Inner"}]},{"id":"n","type":"note","label":"Note"}]}"#
        let fields = RecordsInView.formFields(schemaJson: schema)
        XCTAssertEqual(RecordsInView.declaredFields(fields).map(\.name), ["issue", "sev"])
        let props = #"{"_global_id":"a","name":"washout","submitted_at":"2026-06-02","schema_version":"3","issue":"Road washout","sev":"High"}"#
        let r = rec(point("a", 1, 1, props: props), fields: fields)
        XCTAssertEqual(r.extras, ["Issue type: Road washout", "Severity: High"])
        XCTAssertNil(RecordsInView.formFields(schemaJson: #"{"questions":[{"id":"n","type":"note"}]}"#))
    }
}

/// The list asks the portal once for a view, not again for every small move of the phone.
@MainActor
final class RecordsInViewModelTests: XCTestCase {
    private final class Counter { var asked = 0; var text = "" }

    private func content() -> MapContent {
        var spec = MapLayerSpec(dataLayerId: "d", layerKey: "k", title: "T", kind: .point, visible: true, color: "#3b7a57", look: nil)
        spec.paint.renderer = .simple
        return MapContent(collectionId: "c1", title: "t", layers: [spec], geoJson: [:], packages: [], onlineBasemap: nil,
                          onlineBasemapId: nil, mapId: nil, basemapOptions: [], bounds: nil, vectorTiles: [spec.id: "https://x/{z}/{x}/{y}"])
    }

    private func feature(_ id: String, name: String) -> String {
        "{\"type\":\"FeatureCollection\",\"features\":[{\"type\":\"Feature\",\"geometry\":{\"type\":\"Point\",\"coordinates\":[0.5,0.5]},\"properties\":{\"_global_id\":\"\(id)\",\"name\":\"\(name)\"}}]}"
    }

    private func area() -> ViewArea {
        ViewArea(corners: [LatLon(lat: 1, lon: 0), LatLon(lat: 1, lon: 1), LatLon(lat: 0, lon: 1), LatLon(lat: 0, lon: 0)])!
    }

    /// Waits (up to 10 s) until `done` holds, then a moment more so a wrong extra fetch would show.
    private func settle(_ model: RecordsInViewModel, until done: () -> Bool) async {
        for _ in 0..<100 {
            if done() { break }
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
        try? await Task.sleep(nanoseconds: 700_000_000)
    }

    func testAMovingPhoneDoesNotAskThePortalAgainButAChangedViewDoes() async {
        let counter = Counter()
        counter.text = feature("a", name: "First")
        let model = RecordsInViewModel(live: { _, _, _, _ in counter.asked += 1; return (counter.text, false) }, fields: { _ in [:] })
        let c = content()
        let id = c.layers[0].id
        model.update(content: c, area: area(), visible: [id], here: LatLon(lat: 0.1, lon: 0.1), online: true)
        await settle(model) { model.rows.map { $0.title } == ["First"] }
        XCTAssertEqual(counter.asked, 1)
        XCTAssertEqual(model.rows.map { $0.title }, ["First"])

        // The phone moved: distances change, the portal is not asked.
        model.update(content: c, area: area(), visible: [id], here: LatLon(lat: 0.2, lon: 0.2), online: true)
        await settle(model) { false }
        XCTAssertEqual(counter.asked, 1)

        // The map moved: the portal is asked, and a record changed there shows as it is now.
        counter.text = feature("a", name: "Second")
        let moved = ViewArea(corners: [LatLon(lat: 1, lon: 0.1), LatLon(lat: 1, lon: 1.1), LatLon(lat: 0, lon: 1.1), LatLon(lat: 0, lon: 0.1)])!
        model.update(content: c, area: moved, visible: [id], here: LatLon(lat: 0.2, lon: 0.2), online: true)
        await settle(model) { model.rows.map { $0.title } == ["Second"] }
        XCTAssertEqual(counter.asked, 2)
        XCTAssertEqual(model.rows.map { $0.title }, ["Second"])

        // Same view, but a record was sent from this phone: the portal is asked again.
        counter.text = feature("a", name: "Third")
        model.update(content: c, area: moved, visible: [id], here: LatLon(lat: 0.2, lon: 0.2), online: true, refresh: 1)
        await settle(model) { model.rows.map { $0.title } == ["Third"] }
        XCTAssertEqual(counter.asked, 3)
        XCTAssertEqual(model.rows.map { $0.title }, ["Third"])
    }
}
