// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// The same cases as the Android `VoiceParserTest`: both apps must hear the same words the same way.
final class VoiceParserTests: XCTestCase {
    private static let schema = """
    {"title":"Transect","questions":[
      {"id":"species","type":"select-one","label":"Species","choices":[
        {"value":"cobr","label":"Coyote brush"},{"value":"casa","label":"California sagebrush"},
        {"value":"blsa","label":"Black sage"},{"value":"deer","label":"Deerweed"},{"value":"bare","label":"Bare ground"},{"value":"oth","label":"Other"}]},
      {"id":"cover","type":"number","label":"Cover","min":0,"max":100},
      {"id":"height","type":"number","label":"Height","min":0,"max":30},
      {"id":"count","type":"integer","label":"Count"},
      {"id":"condition","type":"select-one","label":"Condition","choices":[
        {"value":"h","label":"Healthy"},{"value":"s","label":"Stressed"},{"value":"d","label":"Dead"},{"value":"o2","label":"Other"}]},
      {"id":"flowering","type":"boolean","label":"Flowering"},
      {"id":"pid","type":"integer","label":"Point ID"},
      {"id":"rv","type":"boolean","label":"Repeat visit"},
      {"id":"comments","type":"text","label":"Comments"},
      {"id":"area","type":"number","label":"Area","calculate":"cover * height"},
      {"id":"when","type":"date","label":"Date"},
      {"id":"pics","type":"photo","label":"Photos"}
    ]}
    """

    private static let sharedVocab: VoiceVocabulary = {
        guard case .object(let o)? = JSONValue.parse(schema) else { fatalError("bad schema") }
        return VoiceVocabulary.from(FormModelParser.parse(o))
    }()
    private var vocab: VoiceVocabulary { Self.sharedVocab }
    private var parser: VoiceParser { VoiceParser(vocab: Self.sharedVocab) }

    /// Field id and the stored value as text ("40", "2.5", "true", "cobr").
    private func answers(_ text: String, filled: Set<String> = []) -> [String] {
        parser.parse(text, context: ParseContext(filled: filled)).compactMap { c -> String? in
            guard case .answer(let a) = c else { return nil }
            return "\(a.field.id)=\(Self.text(a.value))"
        }
    }

    private static func text(_ v: JSONValue) -> String {
        switch v {
        case .bool(let b): return b ? "true" : "false"
        case .number(let n): return n == n.rounded(.down) ? String(Int64(n)) : String(n)
        case .string(let s): return s
        default: return "?"
        }
    }

    private func rejected(_ text: String) -> Bool {
        let cs = parser.parse(text)
        let anyAnswer = cs.contains { if case .answer = $0 { return true } else { return false } }
        let anyUnrec = cs.contains { if case .unrecognized = $0 { return true } else { return false } }
        return !anyAnswer && anyUnrec
    }

    private func isUnrecognized(_ c: VoiceCommand?) -> Bool {
        if case .unrecognized? = c { return true } else { return false }
    }

    func testVocabularyIsBuiltFromTheFormAndSkipsWhatVoiceCannotFill() {
        XCTAssertEqual(vocab.fields.map { $0.id }, ["species", "cover", "height", "count", "condition", "flowering", "pid", "rv", "comments"])
        XCTAssertTrue(vocab.hints.contains("coyote brush"))
        XCTAssertTrue(vocab.hints.contains("cover"))
    }

    func testNumbersInWordsAndDigits() {
        XCTAssertEqual(SpokenNumbers.parse(["forty"]), 40)
        XCTAssertEqual(SpokenNumbers.parse(["forty", "five"]), 45)
        XCTAssertEqual(SpokenNumbers.parse(["four", "five"]), 45)
        XCTAssertEqual(SpokenNumbers.parse(["two", "point", "five"]), 2.5)
        XCTAssertEqual(SpokenNumbers.parse(["two", "and", "a", "half"]), 2.5)
        XCTAssertEqual(SpokenNumbers.parse(["one", "hundred", "fifty"]), 150)
    }

    func testValuesAreStoredAsTheEngineExpectsThem() {
        let a = parser.parse("species coyote brush cover forty flowering yes count 3").compactMap { c -> VoiceAnswer? in
            if case .answer(let x) = c { return x } else { return nil }
        }
        XCTAssertEqual(a.count, 4)
        XCTAssertEqual(a[0].value, .string("cobr"))
        XCTAssertEqual(a[0].shown, "Coyote brush")
        XCTAssertEqual(a[1].value, .number(40))
        XCTAssertEqual(a[2].value, .bool(true))
        XCTAssertEqual(a[3].value, .number(3))
    }

    func testPointIsACommandUnlessItIsADecimalPoint() {
        XCTAssertEqual(parser.parse("point"), [.newPoint])
        XCTAssertEqual(answers("height two point five"), ["height=2.5"])
        XCTAssertEqual(answers("point cover forty height two point five"), ["cover=40", "height=2.5"])
    }

    func testPickListsSnapToTheNearestEntry() {
        XCTAssertEqual(answers("species covote bush"), ["species=cobr"])
        XCTAssertEqual(answers("species coyote"), ["species=cobr"])
        XCTAssertEqual(answers("species california sage brush"), ["species=casa"])
        XCTAssertTrue(isUnrecognized(parser.parse("species purple unicorn").first))
    }

    func testOutOfRangeAndWrongTypeAreRejectedNotStored() {
        XCTAssertTrue(isUnrecognized(parser.parse("cover one hundred fifty").first))
        XCTAssertTrue(isUnrecognized(parser.parse("count two point five").first))
        XCTAssertTrue(isUnrecognized(parser.parse("height").first))
    }

    func testCommands() {
        XCTAssertEqual(parser.parse("undo"), [.undo])
        XCTAssertEqual(parser.parse("scratch that"), [.undo])
        XCTAssertEqual(parser.parse("read back"), [.repeatBack])
        XCTAssertEqual(parser.parse("reread"), [.repeatBack])
        XCTAssertEqual(parser.parse("read it back"), [.repeatBack])
        for w in ["done", "save", "submit"] { XCTAssertEqual(parser.parse(w), [.done]) }
        XCTAssertTrue(isUnrecognized(parser.parse("next").first))
        XCTAssertEqual(parser.parse("note lots of lichen here"), [.note("lots of lichen here")])
        XCTAssertEqual(parser.parse("notes"), [.note("")])
    }

    func testBareSpeciesAndBareNumberGoToTheRightField() {
        XCTAssertEqual(answers("Coyote brush"), ["species=cobr"])
        XCTAssertEqual(answers("40 height 2.5 count 3 condition healthy flowering yes"),
                       ["cover=40", "height=2.5", "count=3", "condition=h", "flowering=true"])
        XCTAssertEqual(answers("seven", filled: ["cover"]), ["height=7"])
        if case .answer(let a)? = parser.parse("40").first { XCTAssertTrue(a.assumed) } else { XCTFail("40 should be an assumed answer") }
        XCTAssertTrue(isUnrecognized(parser.parse("for").first))
    }

    func testPluralsAndNearMissesOfFieldNamesStillParse() {
        XCTAssertEqual(answers("Species Black Sage cover 90 height 10.3 count 245 conditions stressed flowering no"),
                       ["species=blsa", "cover=90", "height=10.3", "count=245", "condition=s", "flowering=false"])
        XCTAssertEqual(answers("hight three"), ["height=3"])
    }

    func testABadTokenDoesNotSwallowTheNextField() {
        XCTAssertEqual(answers("count 245 stressed"), ["count=245", "condition=s"])
        // Left-over words after a number that are not an answer make the whole phrase unusable: nothing is shortened.
        XCTAssertEqual(answers("count 7 blah condition dead"), ["condition=d"])
    }

    func testANewPointOrDoneEmptiesWhatIsAlreadyAnswered() {
        XCTAssertEqual(answers("twenty", filled: ["cover"]), ["height=20"])
        XCTAssertEqual(answers("point twenty", filled: ["cover"]), ["cover=20"])
    }

    func testMalformedNumbersAreRejectedNotAddedUp() {
        for t in ["cover forty forty", "cover thirty forty", "height three ten", "count twenty thirty", "cover forty two three", "count to five"] {
            XCTAssertTrue(rejected(t), t)
        }
        XCTAssertEqual(answers("count five"), ["count=5"])
        XCTAssertEqual(answers("cover forty five"), ["cover=45"])
        XCTAssertEqual(answers("cover four five"), ["cover=45"])
    }

    func testHundredAndWorksAndIsNeverShortened() {
        XCTAssertEqual(SpokenNumbers.parse(["one", "hundred", "and", "five"]), 105)
        XCTAssertEqual(SpokenNumbers.parse(["one", "hundred", "and", "fifty"]), 150)
        XCTAssertTrue(rejected("cover one hundred and five"))
        XCTAssertTrue(rejected("cover one hundred and fifty"))
        XCTAssertEqual(answers("count one hundred and five"), ["count=105"])
    }

    func testPointNextToANumberIsADecimalPointNotANewPoint() {
        XCTAssertEqual(answers("height point five"), ["height=0.5"])
        XCTAssertFalse(parser.parse("height point five").contains(.newPoint))
        XCTAssertTrue(rejected("height two point"))
        XCTAssertTrue(rejected("height two point five meters"))
        XCTAssertFalse(parser.parse("height two point five meters").contains(.newPoint))
        XCTAssertFalse(parser.parse("height two point").contains(.newPoint))
    }

    func testUnitWordsAreNotDropped() {
        XCTAssertTrue(rejected("height 30 centimeters"))
        XCTAssertTrue(rejected("height three meters"))
        XCTAssertEqual(answers("cover 40 percent"), ["cover=40"])
    }

    func testYesNoMustBeExactlyYesOrNo() {
        XCTAssertTrue(rejected("flowering not sure"))
        XCTAssertTrue(rejected("flowering no wait yes"))
        XCTAssertTrue(rejected("flowering maybe"))
        XCTAssertEqual(answers("flowering yes"), ["flowering=true"])
        XCTAssertEqual(answers("flowering not present"), ["flowering=false"])
    }

    func testABareWordMustMatchExactlyNotApproximately() {
        XCTAssertTrue(rejected("head"))
        XCTAssertTrue(rejected("dad"))
        XCTAssertEqual(answers("dead"), ["condition=d"])
        XCTAssertEqual(answers("condition deed"), ["condition=d"])
    }

    func testABareEntryOnTwoListsAsksWhichField() {
        if case .unrecognized(_, let reason)? = parser.parse("other").first { XCTAssertTrue(reason.hasPrefix("which field"), reason) } else { XCTFail("expected unrecognized") }
        XCTAssertEqual(answers("species other"), ["species=oth"])
    }

    func testFieldNamesBeatCommandWords() {
        XCTAssertEqual(answers("point id seven"), ["pid=7"])
        XCTAssertEqual(answers("repeat visit yes"), ["rv=true"])
        XCTAssertEqual(parser.parse("point"), [.newPoint])
        XCTAssertEqual(parser.parse("repeat"), [.repeatBack])
    }

    func testTwoQuestionsWithTheSameNameAreNotOfferedByVoice() {
        let v = VoiceVocabulary(allFields: [
            VoiceField(id: "a", label: "Height", spoken: "height", kind: .number),
            VoiceField(id: "b", label: "Height", spoken: "height", kind: .number),
            VoiceField(id: "c", label: "Cover", spoken: "cover", kind: .number),
        ])
        XCTAssertEqual(v.fields.map { $0.id }, ["c"])
    }

    func testCommandsAreNotSpellingCorrected() {
        XCTAssertTrue(isUnrecognized(parser.parse("summit").first))
        XCTAssertTrue(isUnrecognized(parser.parse("cause").first))
        XCTAssertEqual(answers("hight three"), ["height=3"])
    }

    func testFreeTextIsKeptExactlyAsHeard() {
        XCTAssertEqual(answers("comments weight of the plant"), ["comments=weight of the plant"])
        XCTAssertEqual(answers("comments lots of lichen"), ["comments=lots of lichen"])
    }

    func testHiddenReadOnlyAndCalculatedQuestionsAreNotFilled() {
        // Cover is hidden right now: a bare number goes to height (max 30), and naming cover is refused with a reason.
        let ctx = ParseContext(filled: [], writable: ["height", "count", "species", "condition", "flowering", "comments", "pid", "rv"])
        if case .answer(let a)? = parser.parse("twenty", context: ctx).first { XCTAssertEqual(a.field.id, "height") } else { XCTFail("expected an answer") }
        if case .unrecognized(_, let reason)? = parser.parse("cover forty", context: ctx).first { XCTAssertTrue(reason.contains("not open"), reason) } else { XCTFail("expected unrecognized") }
        XCTAssertFalse(vocab.fields.map { $0.id }.contains("area"))
    }

    func testAVeryLongNumberDoesNotCrash() {
        // A recognizer can read out a serial number; Int64 would trap on it.
        XCTAssertEqual(answers("count 12345678901234567890").count, 1)
        XCTAssertFalse(SpokenNumbers.shown(12345678901234567890).isEmpty)
        XCTAssertEqual(SpokenNumbers.shown(40), "40")
        XCTAssertEqual(SpokenNumbers.shown(2.5), "2.5")
    }

    func testADecimalCommaIsRejectedAndThousandsCommasAreNot() {
        XCTAssertTrue(rejected("count 2,5"))
        XCTAssertEqual(answers("count 1,200"), ["count=1200"])
    }

    func testAPhraseCanBeCutAtPointAndTheRestHandedOn() {
        let split = parser.parseSplit("cover forty point height three species black sage", context: ParseContext(), stopAtPoint: true)
        let ids = split.commands.compactMap { c -> String? in if case .answer(let a) = c { return a.field.id } else { return nil } }
        XCTAssertEqual(ids, ["cover"])
        XCTAssertEqual(split.commands.last, .newPoint)
        XCTAssertEqual(split.tail, "height three species black sage")
        // On the bare map the same words are said to a parser that knows no fields; the tail is still handed on whole.
        let bare = VoiceParser(vocab: .empty).parseSplit("point cover forty", context: ParseContext(), stopAtPoint: true)
        XCTAssertEqual(bare.commands, [.newPoint])
        XCTAssertEqual(bare.tail, "cover forty")
        XCTAssertNil(parser.parseSplit("height two point five", context: ParseContext(), stopAtPoint: true).tail)
        XCTAssertNil(parser.parseSplit("point", context: ParseContext(), stopAtPoint: true).tail)
    }
}
