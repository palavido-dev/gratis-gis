// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class FilePreviewTests: XCTestCase {
    func testAStoredFileAndAHeldFileEachCanBeOpened() {
        let answer = JSONValue.array([
            .object(["name": .string("repair.pdf"), "url": .string("/api/portal/storage/private/x/repair.pdf")]),
            .string("blob-1"),
        ])
        let files = FormReadout.files(answer, ["blob-1": "note.m4a"])
        XCTAssertEqual(files, [
            ReadoutFile(name: "repair.pdf", source: .stored("/api/portal/storage/private/x/repair.pdf")),
            ReadoutFile(name: "note.m4a", source: .held("blob-1")),
        ])
    }

    func testAnAnswerWithNoAddressOrUnknownIdOffersNothingToOpen() {
        let answer = JSONValue.array([.object(["name": .string("lost.pdf")]), .string("gone")])
        XCTAssertEqual(FormReadout.files(answer, [:]), [])
    }

    func testTheRowCarriesItsFiles() {
        let q = FormQuestion(id: "report", type: "file", kind: .file, label: "Vendor repair report")
        let response: JSONObject = ["report": .array([.object(["name": .string("a.pdf"), "url": .string("/u/a.pdf")])])]
        let words = ReadoutWords(yes: "Yes", no: "No", notSet: "Not set", photos: { "\($0)" })
        let rows = FormReadout.rows(questions: [q], response: response, states: [:], words: words)
        XCTAssertEqual(rows.first?.files.map(\.name), ["a.pdf"])
        XCTAssertEqual(rows.first?.value, "a.pdf")
    }

    func testPreviewFilesKeepTheNameAndExtension() throws {
        let url = try XCTUnwrap(PreviewFiles.write(Data("pdf".utf8), named: "Salsa Tatemada (Clone).pdf"))
        XCTAssertEqual(url.lastPathComponent, "Salsa Tatemada (Clone).pdf")
        XCTAssertEqual(try Data(contentsOf: url), Data("pdf".utf8))
        let source = FileManager.default.temporaryDirectory.appendingPathComponent("held-\(UUID().uuidString)")
        try Data("m4a".utf8).write(to: source)
        let copy = try XCTUnwrap(PreviewFiles.copy(of: source, named: "voice/note.m4a"))
        XCTAssertEqual(copy.lastPathComponent, "voice_note.m4a")
        XCTAssertNil(PreviewFiles.copy(of: source.appendingPathExtension("missing"), named: "x.pdf"))
        PreviewFiles.clear()
    }

    func testOnlyDocumentPictureAndSoundTypesArePreviewed() {
        XCTAssertNil(PreviewFiles.write(Data("x".utf8), named: "setup.html"))
        XCTAssertNil(PreviewFiles.write(Data("x".utf8), named: "noextension"))
        XCTAssertNotNil(PreviewFiles.write(Data("x".utf8), named: "Photo.JPG"))
        PreviewFiles.clear()
    }

    func testAStoredFileWithNoNameUsesTheTranslatedFallback() {
        let answer = JSONValue.array([.object(["url": .string("/u/x")])])
        XCTAssertEqual(FormReadout.fileNames(answer, [:], "Fichier"), ["Fichier"])
        XCTAssertEqual(FormReadout.files(answer, [:], "Fichier").first?.name, "Fichier")
    }
}
