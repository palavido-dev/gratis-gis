// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// The String Catalog is generated from the Android resources
/// (`tools/android_strings_to_xcstrings.py`), so the five languages carry the
/// same keys. This checks that what Xcode compiled into the app still does.
final class StringsTests: XCTestCase {
    private let languages = ["en", "fr", "es", "de", "pt-BR"]
    private let appBundle = Bundle(for: FieldEngine.self)

    private func lproj(_ lang: String) throws -> Bundle {
        let path = try XCTUnwrap(appBundle.path(forResource: lang, ofType: "lproj"), "\(lang).lproj is not in the app")
        return try XCTUnwrap(Bundle(path: path))
    }

    private func keys(_ lang: String) throws -> Set<String> {
        let b = try lproj(lang)
        var out = Set<String>()
        if let p = b.path(forResource: "Localizable", ofType: "strings"),
           let d = NSDictionary(contentsOfFile: p) as? [String: Any] { out.formUnion(d.keys) }
        if let p = b.path(forResource: "Localizable", ofType: "stringsdict"),
           let d = NSDictionary(contentsOfFile: p) as? [String: Any] { out.formUnion(d.keys) }
        return out
    }

    func testEveryLanguageHasEveryKey() throws {
        let english = try keys("en")
        XCTAssertGreaterThan(english.count, 400)
        for lang in languages.dropFirst() {
            let other = try keys(lang)
            XCTAssertEqual(english.subtracting(other), [], "\(lang) is missing keys")
            XCTAssertEqual(other.subtracting(english), [], "\(lang) has extra keys")
        }
    }

    func testAKnownStringTranslatesAndKeepsItsPlaceholders() throws {
        XCTAssertEqual(try lproj("en").localizedString(forKey: "dialog_cancel", value: nil, table: nil), "Cancel")
        XCTAssertNotEqual(try lproj("fr").localizedString(forKey: "dialog_cancel", value: nil, table: nil), "Cancel")
        let battery = try lproj("de").localizedString(forKey: "battery_notice", value: nil, table: nil)
        XCTAssertEqual(String(format: battery, 7), battery.replacingOccurrences(of: "%1$lld", with: "7").replacingOccurrences(of: "%%", with: "%"))
    }

    func testPluralsFollowTheLanguage() throws {
        let en = try lproj("en").localizedString(forKey: "collections_drafts", value: nil, table: nil)
        XCTAssertEqual(String(format: en, locale: Locale(identifier: "en"), 1), "1 draft")
        XCTAssertEqual(String(format: en, locale: Locale(identifier: "en"), 2), "2 drafts")
    }
}
