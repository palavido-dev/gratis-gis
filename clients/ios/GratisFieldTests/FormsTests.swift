// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class FormsTests: XCTestCase {
    private func obj(_ text: String) -> JSONObject {
        guard case .object(let o)? = JSONValue.parse(text) else { fatalError("not an object: \(text)") }
        return o
    }

    private let formText = """
    {"schemaVersion":1,"id":"f","title":"T","geometryQuestionId":"geo","questions":[
      {"id":"geo","type":"geopoint","label":"Where"},
      {"id":"kind","type":"select-one","label":"Kind","required":true,"choices":[{"value":"a","label":"A"},{"value":"b"}]},
      {"id":"count","type":"integer","label":"Count","visibleIf":{"op":"eq","left":{"ref":"kind"},"right":{"value":"a"}},
       "constraint":{"op":"gte","left":{"ref":"count"},"right":{"value":0}}},
      {"id":"double","type":"calculated","label":"Double","calculate":{"op":"mul","left":{"ref":"count"},"right":{"value":2}}},
      {"id":"insp","type":"group","label":"Inspections","repeat":{"min":1,"addLabel":"Add one"},"children":[
        {"id":"note","type":"text","label":"Note","required":true},
        {"id":"pic","type":"photo","label":"Pic"}]},
      {"id":"pg","type":"page","label":"Second"},
      {"id":"photos","type":"photo","label":"Photos","maxCount":3},
      {"id":"pl","type":"select-one","label":"List","pickListId":"L1"},
      {"id":"odd","type":"mystery","label":"Odd"}
    ]}
    """

    // MARK: model

    func testTheModelReadsKindsPagesAndDeclaredLimits() {
        let model = FormModelParser.parse(obj(formText))
        XCTAssertEqual(model.title, "T")
        XCTAssertNil(model.find("geo"), "the map supplies the geometry, so the form's own location question is dropped")
        XCTAssertEqual(model.find("kind")?.kind, .selectOne)
        XCTAssertEqual(model.find("kind")?.choices, [FormChoice(value: "a", label: "A"), FormChoice(value: "b", label: "b")])
        XCTAssertEqual(model.find("insp")?.kind, .repeatGroup)
        XCTAssertEqual(model.find("insp")?.minEntries, 1)
        XCTAssertEqual(model.find("insp")?.addLabel, "Add one")
        XCTAssertEqual(model.find("pic")?.kind, .photo, "a photo in an entry is answered: its files are keyed to the entry's own id")
        XCTAssertEqual(model.find("photos")?.maxCount, 3)
        XCTAssertEqual(model.find("pl")?.kind, .unsupported, "a pick list not resolved yet stays a web row")
        XCTAssertEqual(model.find("odd")?.kind, .unsupported)
        XCTAssertEqual(model.find("double")?.kind, .calculated)
        XCTAssertTrue(model.paged)
        XCTAssertEqual(model.pages.map { $0.title }, ["T", "Second"])
        XCTAssertEqual(model.pages[0].questions.map { $0.id }, ["kind", "count", "double", "insp"])
    }

    func testAScaleQuestionIsAnsweredOnThePhoneAndKeepsItsRangeAndWords() {
        let model = FormModelParser.parse(obj("""
        {"title":"T","questions":[
          {"id":"s","type":"slider","label":"S","min":0,"max":100,"step":5},
          {"id":"r","type":"rating","label":"R","max":7,"shape":"heart"},
          {"id":"l","type":"likert","label":"L","points":7,"leftLabel":"No","centerLabel":"Maybe","rightLabel":"Yes"},
          {"id":"n","type":"nps","label":"N","caption":"How likely?"},
          {"id":"m","type":"matrix-single","label":"M"}]}
        """))
        XCTAssertEqual(model.find("s")?.kind, .slider)
        XCTAssertEqual(model.find("s")?.step, 5)
        XCTAssertEqual(model.find("s")?.max, 100)
        XCTAssertEqual(model.find("r")?.kind, .rating)
        XCTAssertEqual(model.find("r")?.max, 7)
        XCTAssertEqual(model.find("r")?.shape, "heart")
        XCTAssertEqual(model.find("l")?.kind, .likert)
        XCTAssertEqual(model.find("l")?.points, 7)
        XCTAssertEqual(model.find("l")?.leftLabel, "No")
        XCTAssertEqual(model.find("l")?.centerLabel, "Maybe")
        XCTAssertEqual(model.find("l")?.rightLabel, "Yes")
        XCTAssertEqual(model.find("n")?.kind, .nps)
        XCTAssertEqual(model.find("n")?.caption, "How likely?")
        XCTAssertEqual(model.find("m")?.kind, .unsupported)
    }

    func testARankingWithChoicesIsAnsweredOnThePhoneAndKeepsItsCap() {
        let model = FormModelParser.parse(obj("""
        {"title":"T","questions":[
          {"id":"r","type":"ranking","label":"R","maxRanked":2,"choices":[{"value":"a","label":"A"},{"value":"b","label":"B"},{"value":"c","label":"C"}]},
          {"id":"p","type":"ranking","label":"P","pickListId":"pl","choices":[]}]}
        """))
        XCTAssertEqual(model.find("r")?.kind, .ranking)
        XCTAssertEqual(model.find("r")?.maxRanked, 2)
        XCTAssertEqual(model.find("p")?.kind, .unsupported, "a pick list that is not on the phone stays a web row")
    }

    func testAnImageChoiceKeepsEachChoicesPictureAndItsBoundsAndAnImageDisplayItsPictureAndCaption() {
        let model = FormModelParser.parse(obj("""
        {"title":"T","questions":[
          {"id":"c","type":"image-choice","label":"Pick","multi":true,"minSelected":1,"maxSelected":2,"choices":[
            {"value":"a","label":"Oak","imageUrl":"https://x.example/oak.jpg","alt":"An oak"},{"value":"b","label":"Elm"}]},
          {"id":"d","type":"image-display","label":"Look","imageUrl":"/uploads/map.png","alt":"A map","caption":"North is up"},
          {"id":"e","type":"image-choice","label":"None","choices":[]}]}
        """))
        let c = model.find("c")
        XCTAssertEqual(c?.kind, .imageChoice)
        XCTAssertEqual(c?.multi, true)
        XCTAssertEqual(c?.minSelected, 1)
        XCTAssertEqual(c?.maxSelected, 2)
        XCTAssertEqual(c?.choices[0].imageUrl, "https://x.example/oak.jpg")
        XCTAssertEqual(c?.choices[0].alt, "An oak")
        XCTAssertNil(c?.choices[1].imageUrl)
        let d = model.find("d")
        XCTAssertEqual(d?.kind, .imageDisplay)
        XCTAssertEqual(d?.imageUrl, "/uploads/map.png")
        XCTAssertEqual(d?.alt, "A map")
        XCTAssertEqual(d?.caption, "North is up")
        XCTAssertEqual(model.find("e")?.kind, .imageChoice, "an image choice has no pick list to wait for")
        XCTAssertEqual(model.find("e")?.multi, false)
    }

    func testAnImageHotspotKeepsItsPictureAndPointLimit() {
        let model = FormModelParser.parse(obj("""
        {"title":"T","questions":[{"id":"h","type":"image-hotspot","label":"Spot","imageUrl":"/uploads/plan.png","alt":"A plan","maxPoints":3}]}
        """))
        let h = model.find("h")
        XCTAssertEqual(h?.kind, .imageHotspot)
        XCTAssertEqual(h?.imageUrl, "/uploads/plan.png")
        XCTAssertEqual(h?.alt, "A plan")
        XCTAssertEqual(h?.maxPoints, 3)
    }

    func testASketchKeepsItsShapeAndBackgroundPicture() {
        let model = FormModelParser.parse(obj("""
        {"title":"T","questions":[{"id":"s","type":"sketch","label":"Plan","aspectRatio":1.5,"backgroundImageUrl":"https://x/p.png"},
                                  {"id":"t","type":"sketch","label":"Plain"}]}
        """))
        XCTAssertEqual(model.find("s")?.kind, .sketch)
        XCTAssertEqual(model.find("s")?.aspectRatio, 1.5)
        XCTAssertEqual(model.find("s")?.backgroundImageUrl, "https://x/p.png")
        XCTAssertNil(model.find("t")?.aspectRatio)
    }

    func testConsentNameAndAddressAreAnsweredOnThePhoneAndKeepTheirWords() {
        let model = FormModelParser.parse(obj("""
        {"title":"T","questions":[
          {"id":"a","type":"acknowledge","label":"Consent","body":"Long text","agreeLabel":"I agree"},
          {"id":"n","type":"name","label":"N","components":["first","middle","last"]},
          {"id":"d","type":"address","label":"D"}]}
        """))
        XCTAssertEqual(model.find("a")?.kind, .acknowledge)
        XCTAssertEqual(model.find("a")?.body, "Long text")
        XCTAssertEqual(model.find("a")?.agreeLabel, "I agree")
        XCTAssertEqual(model.find("n")?.kind, .name)
        XCTAssertEqual(PartsQuestionView.parts(for: model.find("n")!), ["first", "middle", "last"])
        XCTAssertEqual(model.find("d")?.kind, .address)
        XCTAssertEqual(PartsQuestionView.parts(for: model.find("d")!), ["street1", "street2", "city", "region", "postal", "country"])
    }

    func testAFormWithoutBreaksIsOnePageEvenWhenEmpty() {
        XCTAssertEqual(FormModelParser.parse(obj(#"{"title":"E","questions":[]}"#)).pages, [FormPage(title: "E", questions: [])])
    }

    func testTheEngineSchemaLacksTheGeometryQuestionAndItsDescendants() {
        let stripped = FormModelParser.withoutQuestion(obj(#"{"questions":[{"id":"g","type":"group","children":[{"id":"geo","type":"geopoint"},{"id":"x","type":"text"}]},{"id":"geo"}]}"#), id: "geo")
        XCTAssertEqual(JSONValue.object(stripped).jsonString, #"{"questions":[{"children":[{"id":"x","type":"text"}],"id":"g","type":"group"}]}"#)
    }

    // MARK: answers and paths

    func testAnswerCodecOnlyTranslatesShapes() {
        XCTAssertNil(AnswerCodec.fromText(.text, "   "))
        XCTAssertEqual(AnswerCodec.fromText(.integer, " 12 "), .number(12))
        XCTAssertEqual(AnswerCodec.fromText(.integer, "abc"), .string("abc"), "the engine says it is not a number, not the codec")
        XCTAssertEqual(AnswerCodec.fromText(.number, "1.5"), .number(1.5))
        XCTAssertEqual(AnswerCodec.fromText(.text, " keep "), .string(" keep "))
        XCTAssertEqual(AnswerCodec.fromChoices([]), nil)
        XCTAssertEqual(AnswerCodec.geopoint(latText: "1.5", lngText: "x"), .object(["lat": .number(1.5), "lng": .string("x")]))
        XCTAssertNil(AnswerCodec.geopoint(latText: " ", lngText: ""))
        XCTAssertEqual(AnswerCodec.date(year: 2026, month: 12, day: 6), .string("2026-12-06"))
        XCTAssertEqual(AnswerCodec.time(hour: 7, minute: 5), .string("07:05"))
        XCTAssertEqual(AnswerCodec.toText(.number(3)), "3")
        XCTAssertEqual(AnswerCodec.toText(.array([.string("a"), .number(2.5)])), "a, 2.5")
        XCTAssertEqual(AnswerCodec.toText(.bool(true)), "true")
        XCTAssertEqual(AnswerCodec.toChoices(.array([.string("a"), .number(1)])), ["a"])
    }

    func testResponsePathsWalkAndRebuildRepeatingEntries() {
        XCTAssertEqual(ResponsePath.parse("a[1].b"), [.init(id: "a", index: 1), .init(id: "b", index: nil)])
        XCTAssertNil(ResponsePath.parse("a.b"), "a step before the last must name an entry")
        XCTAssertNil(ResponsePath.parse("a[1]"), "the last step is a bare id")
        XCTAssertNil(ResponsePath.parse("a[x].b"))
        XCTAssertNil(ResponsePath.parse(""))
        var root: JSONObject = [:]
        root = ResponsePath.addEntry(root, "insp")
        root = ResponsePath.addEntry(root, "insp")
        root = ResponsePath.set(root, "insp[1].note", .string("second"))
        root = ResponsePath.set(root, "insp[0].note", .string("first"))
        XCTAssertEqual(ResponsePath.entryCount(root, "insp"), 2)
        XCTAssertEqual(ResponsePath.get(root, "insp[1].note"), .string("second"))
        root = ResponsePath.removeEntry(root, "insp", 0)
        XCTAssertEqual(ResponsePath.get(root, "insp[0].note"), .string("second"), "later entries move up")
        XCTAssertEqual(ResponsePath.set(root, "insp[5].note", .string("x")), root, "a path that leads nowhere changes nothing")
        XCTAssertNil(ResponsePath.get(ResponsePath.set(root, "insp[0].note", nil), "insp[0].note"))
        XCTAssertEqual(ResponsePath.entryPrefix(groupPath: "insp", index: 2), "insp[2].")
    }

    func testPickListsFillOnlyQuestionsWithoutChoices() {
        let schema = obj(#"{"questions":[{"id":"a","type":"select-one","pickListId":"L1"},{"id":"g","type":"group","children":[{"id":"b","type":"select-many","pickListId":"L1"}]},{"id":"c","type":"select-one","pickListId":"L1","choices":[{"value":"own","label":"Own"}]}]}"#)
        XCTAssertEqual(PickListResolver.referencedIds(schema), ["L1"])
        let lists = ["L1": PickListResolver.choicesOf(obj(#"{"entries":[{"code":"x","label":"X"},{"code":"y"},{"label":"no code"}]}"#))]
        XCTAssertEqual(lists["L1"], [FormChoice(value: "x", label: "X"), FormChoice(value: "y", label: "y")])
        let model = FormModelParser.parse(PickListResolver.resolve(schema, lists: lists))
        XCTAssertEqual(model.find("a")?.kind, .selectOne)
        XCTAssertEqual(model.find("b")?.choices.count, 2)
        XCTAssertEqual(model.find("c")?.choices, [FormChoice(value: "own", label: "Own")], "the author's own choices win")
    }

    func testSchemaDriftIsOnlyKnownWhenBothSidesAre() {
        let saved = SchemaDrift.stamp(["a": .number(1)], hash: "h1")
        XCTAssertEqual(SchemaDrift.capturedHash(saved), "h1")
        XCTAssertEqual(SchemaDrift.strip(saved), ["a": .number(1)])
        XCTAssertEqual(SchemaDrift.stamp(["a": .number(1)], hash: nil), ["a": .number(1)])
        XCTAssertTrue(SchemaDrift.drifted(captured: "h1", current: "h2"))
        XCTAssertFalse(SchemaDrift.drifted(captured: "h1", current: "h1"))
        XCTAssertFalse(SchemaDrift.drifted(captured: nil, current: "h2"))
        XCTAssertFalse(SchemaDrift.drifted(captured: "h1", current: nil))
    }

    // MARK: session over the real engine

    private func session() throws -> FormSession {
        let engine = try FieldEngine.load(from: Bundle(for: FieldEngine.self))
        return FormSession(schema: obj(formText), engine: FieldEngineFormEngine(engine: engine))
    }

    func testTheSessionLetsTheEngineDecideVisibilityCalculationsAndValidity() async throws {
        let s = try session()
        var snap = try await s.open([:])
        XCTAssertEqual(snap.states["count"]?.visible, false, "shown only for kind a")
        XCTAssertEqual(snap.states["kind"]?.required, true)

        snap = try await s.set(snap, path: "kind", value: .string("a"))
        XCTAssertEqual(snap.states["count"]?.visible, true)
        snap = try await s.set(snap, path: "count", value: .number(4), rawText: "4")
        XCTAssertEqual(snap.response["double"], .number(8), "the engine calculated it")
        XCTAssertEqual(snap.raw["count"], "4")

        // An entry with its required note left empty: whether that is invalid is the engine's call.
        snap = try await s.addEntry(snap, groupPath: "insp")
        let invalid = try await s.submit(snap)
        guard case .invalid(let bad) = invalid else { return XCTFail("a required answer inside an entry must be asked for") }
        XCTAssertTrue(bad.submitAttempted)
        XCTAssertNotNil(bad.errors["insp[0].note"], "the message is keyed by the answer's path")

        snap = try await s.set(snap, path: "insp[0].note", value: .string("ok"))
        let outcome = try await s.submit(snap)
        guard case .valid(let done, let properties, let blobs) = outcome else { return XCTFail("expected a valid form, got \(outcome)") }
        XCTAssertTrue(done.errors.isEmpty)
        XCTAssertEqual(properties["kind"], .string("a"))
        XCTAssertNil(properties["photos"])
        XCTAssertTrue(blobs.isEmpty)
    }

    func testBlobAnswersTravelApartFromTheColumns() async throws {
        let s = try session()
        XCTAssertEqual(s.blobIds, ["photos"], "a photo inside a repeating group is not a blob question")
        var snap = try await s.open([:])
        snap = try await s.set(snap, path: "kind", value: .string("b"))
        snap = try await s.addEntry(snap, groupPath: "insp")
        snap = try await s.set(snap, path: "insp[0].note", value: .string("n"))
        snap = try await s.set(snap, path: "photos", value: AnswerCodec.fromBlobIds(["b1", "b2"]))
        guard case .valid(_, let properties, let blobs) = try await s.submit(snap) else { return XCTFail("expected valid") }
        XCTAssertEqual(blobs, ["photos": ["b1", "b2"]])
        XCTAssertNil(properties["photos"])
    }

    func testAFileOnThePhoneInAnEntryIsNamedByAPlaceholderWhereThePersonLeftIt() async throws {
        let s = try session()
        var snap = try await s.open([:])
        snap = try await s.set(snap, path: "kind", value: .string("b"))
        snap = try await s.addEntry(snap, groupPath: "insp")
        snap = try await s.set(snap, path: "insp[0].note", value: .string("n"))
        snap = try await s.set(snap, path: "insp[0].pic", value: AnswerCodec.fromBlobIds(["b1"]))
        guard case .valid(_, let properties, let blobs) = try await s.submit(snap) else { return XCTFail("expected valid") }
        XCTAssertEqual(blobs, ["insp[0].pic": ["b1"]])
        guard case .array(let list)? = properties["insp"], case .object(let entry) = list[0] else { return XCTFail("the entry is there") }
        XCTAssertEqual(entry["pic"], .array([PendingFiles.placeholder("b1")]))
        XCTAssertFalse(JSONValue.object(properties).jsonString.contains("_eid"))
    }

    func testAPlaceholderInAWaitingWriteOpensAsAFileOnThePhoneAndIsKeptWhenSavedAgain() async throws {
        let s = try session()
        let waiting = obj(#"{"kind":"b","insp":[{"note":"n","pic":[{"pendingFile":"f1"}]}]}"#)
        let snap = try await s.open(waiting)
        XCTAssertEqual(s.entryBlobIds(snap.response, groupPath: "insp", index: 0), ["f1"])
        guard case .valid(_, let properties, _) = try await s.submit(snap) else { return XCTFail("expected valid") }
        XCTAssertEqual(properties["insp"], waiting["insp"])
    }

    func testFilesARulesPassDroppedAreKept() async throws {
        let s = try session()
        let from = obj(#"{"insp":[{"note":"n","pic":[{"pendingFile":"f1"}]}]}"#)
        let rebuilt = obj(#"{"insp":[{"note":"n"}]}"#)
        XCTAssertEqual(s.keepEntryFiles(from: from, to: rebuilt), from)
    }

    func testRemovingAnEntryDropsTheTypedTextOfTheGroup() async throws {
        let s = try session()
        var snap = try await s.open([:])
        snap = try await s.addEntry(snap, groupPath: "insp")
        snap = try await s.set(snap, path: "insp[0].note", value: .string("a"), rawText: "a")
        snap = try await s.removeEntry(snap, groupPath: "insp", index: 0)
        XCTAssertTrue(snap.raw.isEmpty)
        XCTAssertEqual(ResponsePath.entryCount(snap.response, "insp"), 0)
    }
}

extension FormsTests {
    func testAFormNeedingANewerEngineIsBlockedWithAnUpdateMessage() async throws {
        let engine = try FieldEngine.load(from: Bundle(for: FieldEngine.self))
        let plain = #"{"schemaVersion":1,"id":"f","title":"T","questions":[{"id":"n","type":"text","label":"N"}]}"#
        let s = FormSession(schema: obj(plain), engine: FieldEngineFormEngine(engine: engine))
        let have = engine.info.engineVersion
        let none = await s.engineGate(requiredVersion: nil)
        XCTAssertNil(none)
        let ok = await s.engineGate(requiredVersion: have)
        XCTAssertNil(ok)
        let blocked = await s.engineGate(requiredVersion: have + 1)
        XCTAssertNotNil(blocked)
        XCTAssertTrue(blocked?.contains("\(have + 1)") ?? false)
        // A form using a feature a newer engine added (here a repeat minimum) is blocked by its own requirement.
        let walked = await FormSession(schema: obj(formText), engine: FieldEngineFormEngine(engine: engine)).engineGate(requiredVersion: nil)
        let needs = await FieldEngineFormEngine(engine: engine).requirement(form: obj(formText)) ?? Int.max
        XCTAssertEqual(walked != nil, needs > have)
    }

    // MARK: paths and areas

    private var shapeForm: String { """
    {"schemaVersion":1,"id":"s","title":"T","questions":[
      {"id":"area","type":"geoshape","label":"Area","required":true},
      {"id":"walk","type":"geotrace","label":"Walk"},
      {"id":"zone","type":"area-buffer","label":"Zone"}]}
    """ }

    private func polygon(_ corners: [(Double, Double)]) -> JSONValue {
        let ring = (corners + [corners[0]]).map { JSONValue.array([.number($0.0), .number($0.1)]) }
        return .object(["type": .string("Polygon"), "coordinates": .array([.array(ring)])])
    }

    func testAPathAndAnAreaAreQuestionsThePhoneCanAnswer() {
        let model = FormModelParser.parse(obj(shapeForm))
        XCTAssertEqual(model.find("area")?.kind, .geoshape)
        XCTAssertEqual(model.find("walk")?.kind, .geotrace)
    }

    func testAPickedFeatureLeftAsItIsIsNotCheckedAgainButAChangedOneIs() throws {
        let engine = try FieldEngine.load(from: Bundle(for: FieldEngine.self))
        let schema = obj("""
        {"schemaVersion":1,"id":"p","title":"T","questions":[{"id":"asset","type":"pick-feature","label":"Asset","sourceItemId":"i"}]}
        """)
        let session = FormSession(schema: schema, engine: FieldEngineFormEngine(engine: engine))
        func pick(_ id: Double) -> JSONValue { .object(["featureId": .number(id)]) }
        let issues = [ValidationIssue(path: "asset", message: "Pick a feature on the map.")]
        session.stored = ["asset": pick(7)]
        XCTAssertEqual(session.withoutUnchangedShapes(issues, response: ["asset": pick(7)]), [])
        XCTAssertEqual(session.withoutUnchangedShapes(issues, response: ["asset": pick(8)]), issues)
    }

    func testAnAreaBufferQuestionHasItsOwnKindAndReadsItsDistanceRules() {
        let model = FormModelParser.parse(obj("""
        {"schemaVersion":1,"id":"b","title":"T","questions":[
          {"id":"z","type":"area-buffer","label":"Zone","defaultDistanceMeters":250,"maxDistanceMeters":2000,"lockDistance":true}]}
        """))
        let q = model.find("z")
        XCTAssertEqual(q?.kind, .areaBuffer)
        XCTAssertEqual(q?.defaultDistanceMeters, 250)
        XCTAssertEqual(q?.maxDistanceMeters, 2000)
        XCTAssertEqual(q?.lockDistance, true)
    }

    func testARouteQuestionHasItsOwnKindAndReadsItsStopAndModeRules() {
        let model = FormModelParser.parse(obj("""
        {"schemaVersion":1,"id":"r","title":"T","questions":[
          {"id":"r","type":"route","label":"Trip","minWaypoints":3,"maxWaypoints":6,"profile":"walking","profiles":["walking","auto"]}]}
        """))
        let q = model.find("r")
        XCTAssertEqual(q?.kind, .route)
        XCTAssertEqual(q?.minWaypoints, 3)
        XCTAssertEqual(q?.maxWaypoints, 6)
        XCTAssertEqual(q?.routeProfile, "walking")
        XCTAssertEqual(q?.routeProfiles, ["walking", "auto"])
    }

    func testAnAreaBufferLeftAsItIsIsNotCheckedAgainEitherEvenThoughThePhoneCannotPlaceOne() throws {
        let engine = try FieldEngine.load(from: Bundle(for: FieldEngine.self))
        let session = FormSession(schema: obj(shapeForm), engine: FieldEngineFormEngine(engine: engine))
        func zone(_ meters: Double) -> JSONValue {
            .object(["input": .object(["type": .string("Point"), "coordinates": .array([.number(1), .number(2)])]), "distanceMeters": .number(meters)])
        }
        let issues = [ValidationIssue(path: "zone", message: "The buffer distance can be at most 500 meters.")]
        session.stored = ["zone": zone(900)]
        XCTAssertEqual(session.withoutUnchangedShapes(issues, response: ["zone": zone(900)]), [])
        XCTAssertEqual(session.withoutUnchangedShapes(issues, response: ["zone": zone(800)]), issues)
    }

    func testAPathOrAreaLeftAsItIsIsNotCheckedAgainButAChangedOneIs() throws {
        let engine = try FieldEngine.load(from: Bundle(for: FieldEngine.self))
        let session = FormSession(schema: obj(shapeForm), engine: FieldEngineFormEngine(engine: engine))
        let bowTie = polygon([(0, 0), (1, 1), (1, 0), (0, 1)])
        let response: JSONObject = ["area": bowTie, "walk": .string("x")]
        let issues = [ValidationIssue(path: "area", message: "The outline crosses itself."), ValidationIssue(path: "walk", message: "other")]
        // A new record has nothing stored: every message stays.
        XCTAssertEqual(session.withoutUnchangedShapes(issues, response: response), issues)
        session.stored = ["area": bowTie]
        XCTAssertEqual(session.withoutUnchangedShapes(issues, response: response), [issues[1]])
        // A different area is held to the rules, and so is a missing one.
        session.stored = ["area": polygon([(0, 0), (2, 2), (2, 0), (0, 2)])]
        XCTAssertEqual(session.withoutUnchangedShapes(issues, response: response), issues)
        session.stored = ["area": bowTie]
        XCTAssertEqual(session.withoutUnchangedShapes(issues, response: [:]), issues)
        // A required error stays even when the value equals the stored one.
        let required = [ValidationIssue(path: "area", message: "This field is required.")]
        XCTAssertEqual(session.withoutUnchangedShapes(required, response: response), required)
    }
}
