// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class FeatureDetailsTests: XCTestCase {
    private let fields = """
    [{"name":"issue","type":"string","label":"Issue type","nullable":true},
     {"name":"severity","type":"integer","label":"Severity","nullable":true},
     {"name":"notes","type":"string","label":" ","nullable":true},
     {"name":"gps_accuracy_m","type":"number","label":"GPS accuracy","nullable":true}]
    """

    private func props(_ text: String) -> [String: JSONValue] { JSONValue.parse(text)?.objectValue ?? [:] }
    private func title(_ text: String) -> String? {
        let p = props(text)
        return FeatureDetails.title(properties: p, order: FeatureDetails.order(fieldsJson: fields, properties: p))
    }

    func testPlainFieldsUseTheLayersLabelsAndOrderAndSkipEmptyAndPlumbing() {
        let f = FeatureDetails.plainFields(fieldsJson: fields, properties: props(#"{"severity":3,"issue":"Washout","notes":"","gps_accuracy_m":4.2,"_edited_at":"x"}"#))
        XCTAssertEqual(f, [DetailField(label: "Issue type", value: "Washout"), DetailField(label: "Severity", value: "3")])
    }

    func testTheTitleIsANameKeyIncludingSiteName() {
        XCTAssertEqual(FeatureDetails.title(properties: props(#"{"issue":"x","site_name":"Mill Creek"}"#), order: ["issue", "site_name"]), "Mill Creek")
        XCTAssertEqual(FeatureDetails.title(properties: props(#"{"sitename":"Outfall 3","issue":"x"}"#), order: ["issue", "sitename"]), "Outfall 3")
    }

    func testTheTitleIsElseTheFirstTextValueButNeverARawDate() {
        XCTAssertEqual(title(#"{"issue":"Washout"}"#), "Washout")
        XCTAssertNil(title(#"{"issue":"2026-12-02T10:00:00Z"}"#))
        XCTAssertEqual(title(#"{"when":"2026-12-02T10:00:00Z","issue":"Washout"}"#), "Washout")
    }

    func testTheTitleSkipsGuidsNumbersAndSystemKeys() {
        XCTAssertNil(title(#"{"issue":"0b6f1c52-4f3a-4a0e-9b7c-3d2b6c9e1f11","severity":3,"_note":"hidden"}"#))
        XCTAssertEqual(title(#"{"_note":"hidden","notes":"Muddy"}"#), "Muddy")
    }

    func testALongTitleIsCutToFiftySevenAndDots() {
        let long = String(repeating: "a", count: 70)
        XCTAssertEqual(title(#"{"issue":"\#(long)"}"#), String(repeating: "a", count: 57) + "...")
        XCTAssertEqual(title(#"{"issue":"\#(String(repeating: "b", count: 60))"}"#)?.count, 60)
    }

    func testAPointShowsItsCoordinatesAndOtherShapesDoNot() {
        XCTAssertEqual(FeatureDetails.pointText(JSONValue.parse(#"{"type":"Point","coordinates":[-117.6791,34.0058]}"#)), "34.005800, -117.679100")
        XCTAssertNil(FeatureDetails.pointText(JSONValue.parse(#"{"type":"LineString","coordinates":[[0,0],[1,1]]}"#)))
    }

    func testBuildUsesTheLayerNameWhenNothingNamesTheFeatureAndCarriesQueued() {
        let d = FeatureDetails.build(globalId: "g", layerLabel: "Trail issue", fieldsJson: fields, fields: [], properties: JSONValue.parse(#"{"severity":3}"#),
                                     geometry: nil, queued: true)
        XCTAssertEqual(d.title, "Trail issue")
        XCTAssertTrue(d.queued)
        XCTAssertNil(d.lastEditedAt)
    }

    func testLastEditedPrefersEditedOverCreatedAndNamesAPersonButNotAnId() {
        let a = FeatureDetails.build(globalId: "g", layerLabel: "L", fieldsJson: "[]", fields: [],
                                     properties: JSONValue.parse(#"{"_edited_at":"2026-12-03T15:45:00Z","_created_at":"2026-12-01T10:00:00Z","_edited_by":"Sam Rivera"}"#),
                                     geometry: nil, queued: false)
        XCTAssertEqual(a.lastEditedAt, "2026-12-03T15:45:00Z")
        XCTAssertEqual(a.lastEditedBy, "Sam Rivera")
        let b = FeatureDetails.build(globalId: "g", layerLabel: "L", fieldsJson: "[]", fields: [],
                                     properties: JSONValue.parse(#"{"_created_at":"2026-12-01T10:00:00Z","_created_by":"0b6f1c52-4f3a-4a0e-9b7c-3d2b6c9e1f11"}"#),
                                     geometry: nil, queued: false)
        XCTAssertEqual(b.lastEditedAt, "2026-12-01T10:00:00Z")
        XCTAssertNil(b.lastEditedBy)
    }
}

final class FormReadoutTests: XCTestCase {
    private let schema: JSONObject = JSONValue.parse("""
    {"title":"Hydrant","questions":[
      {"id":"name","type":"text","label":"Name"},
      {"id":"state","type":"select-one","label":"State","choices":[{"value":"ok","label":"Working"},{"value":"bad","label":"Broken"}]},
      {"id":"tags","type":"select-many","label":"Tags","choices":[{"value":"a","label":"Alpha"},{"value":"b","label":"Beta"}]},
      {"id":"flag","type":"boolean","label":"Painted"},
      {"id":"note","type":"note","label":"Read me"},
      {"id":"secret","type":"text","label":"Secret"},
      {"id":"pics","type":"photo","label":"Photos"},
      {"id":"box","type":"group","label":"Box","children":[{"id":"depth","type":"number","label":"Depth"}]}
    ]}
    """)?.objectValue ?? [:]
    private let words = ReadoutWords(yes: "Yes", no: "No", notSet: "Not set", photos: { "\($0) photos" })

    private func rows(_ response: String, hidden: [String] = []) -> [ReadoutRow] {
        let model = FormModelParser.parse(schema)
        let states = Dictionary(uniqueKeysWithValues: hidden.map { ($0, QuestionState(path: $0, id: $0, visible: false, required: false, readOnly: false)) })
        return FormReadout.rows(questions: model.questions, response: JSONValue.parse(response)?.objectValue ?? [:], states: states, words: words)
    }

    func testChoicesReadAsLabelsAndManyAreJoined() {
        let r = rows(#"{"name":"Hydrant 7","state":"bad","tags":["a","b"],"flag":true,"depth":2.5,"pics":[{"name":"a.jpg"},{"name":"b.jpg"}]}"#)
        XCTAssertEqual(r.map { "\($0.id)=\($0.value)" },
                       ["name=Hydrant 7", "state=Broken", "tags=Alpha, Beta", "flag=Yes", "secret=Not set", "pics=2 photos", "depth=2.5"])
        XCTAssertEqual(r.first(where: { $0.id == "pics" })?.photoCount, 2)
    }

    func testAnEmptyAnswerReadsNotSetAndNotesAreLeftOut() {
        let r = rows("{}")
        XCTAssertEqual(r.first(where: { $0.id == "name" })?.value, "Not set")
        XCTAssertEqual(r.first(where: { $0.id == "pics" })?.value, "Not set")
        XCTAssertFalse(r.contains { $0.id == "note" })
    }

    func testAQuestionTheEngineHidesIsLeftOut() {
        let r = rows(#"{"name":"x"}"#, hidden: ["secret"])
        XCTAssertFalse(r.contains { $0.id == "secret" })
        XCTAssertTrue(r.contains { $0.id == "name" })
    }

    func testFalseReadsNoAndAnUnknownChoiceKeepsItsCode() {
        let r = rows(#"{"flag":false,"state":"gone"}"#)
        XCTAssertEqual(r.first(where: { $0.id == "flag" })?.value, "No")
        XCTAssertEqual(r.first(where: { $0.id == "state" })?.value, "gone")
    }
}
