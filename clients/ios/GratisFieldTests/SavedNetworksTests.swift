// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

@MainActor
final class SavedNetworksTests: XCTestCase {
    func testSavedNetworksAreListedWithTheirNamesAndSizesLargestFirst() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("saved-networks-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let scope = AccountScope(userId: "u1", portal: "https://p.example.org")
        let dir = root.appendingPathComponent(NetworkHost.key(userId: scope.userId, portal: scope.portal), isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try Data(count: 10).write(to: dir.appendingPathComponent("network-small.ndjson"))
        try Data(count: 5000).write(to: dir.appendingPathComponent("network-big.ndjson"))
        try Data(#"[{"id":"big","title":"Water mains"}]"#.utf8).write(to: dir.appendingPathComponent("list.json"))
        let host = NetworkHost(client: { nil }, scope: { scope }, directory: root)
        let copies = await host.savedCopies()
        XCTAssertEqual(copies.map(\.id), ["big", "small"])
        XCTAssertEqual(copies.map(\.title), ["Water mains", "small"], "a network the portal never named is shown by its id")
        XCTAssertEqual(copies.map(\.bytes), [5000, 10])
    }

    func testAnAccountWithNoSavedNetworksHasNone() async {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("saved-networks-\(UUID().uuidString)", isDirectory: true)
        let host = NetworkHost(client: { nil }, scope: { AccountScope(userId: "u2", portal: "https://p.example.org") }, directory: root)
        let copies = await host.savedCopies()
        XCTAssertTrue(copies.isEmpty)
    }

    func testTheRemovalQuestionSaysWhenASavedNetworkStaysForAnotherCollection() {
        let preview = RemovalPreview(unsentEdits: 0, drafts: 0, photos: 0, bytes: 0)
        XCTAssertFalse(RemovalCopy.message(preview, final: false).contains(String(localized: "collection_remove_network_kept")))
        XCTAssertTrue(RemovalCopy.message(preview, final: false, networkKept: true).contains(String(localized: "collection_remove_network_kept")))
    }

    func testRemovingTheCollectionWithItsNetworkTakesTheNetworkToo() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("saved-networks-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let scope = AccountScope(userId: "u1", portal: "https://p.example.org")
        let dir = root.appendingPathComponent(NetworkHost.key(userId: scope.userId, portal: scope.portal), isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try Data(count: 10).write(to: dir.appendingPathComponent("network-n1.ndjson"))
        let host = NetworkHost(client: { nil }, scope: { scope }, directory: root)
        let before = await host.savedCopies().map(\.id)
        XCTAssertEqual(before, ["n1"])
        await host.removeCopy("n1")
        let after = await host.savedCopies().map(\.id)
        XCTAssertTrue(after.isEmpty)
    }

    func testClearingAnAccountRemovesItsSavedNetworksAndNoOneElses() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("saved-networks-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let one = AccountScope(userId: "u1", portal: "https://p.example.org")
        let two = AccountScope(userId: "u2", portal: "https://p.example.org")
        for scope in [one, two] {
            let dir = root.appendingPathComponent(NetworkHost.key(userId: scope.userId, portal: scope.portal), isDirectory: true)
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            try Data(count: 10).write(to: dir.appendingPathComponent("network-a.ndjson"))
        }
        let host = NetworkHost(client: { nil }, scope: { one }, directory: root)
        await host.removeAll(userId: one.userId, portal: one.portal)
        let mine = await host.savedCopies()
        XCTAssertTrue(mine.isEmpty)
        let other = NetworkHost(client: { nil }, scope: { two }, directory: root)
        let theirs = await other.savedCopies()
        XCTAssertEqual(theirs.map(\.id), ["a"])
    }
}
