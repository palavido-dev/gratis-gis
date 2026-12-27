// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

private struct StaticTokens: TokenProviding {
    func accessToken() async -> String? { "t" }
    func refreshAccessToken() async -> String? { nil }
}

final class FeaturePhotosTests: XCTestCase {
    private let scope = AccountScope(userId: "u1", portal: "https://portal.test/api")

    private func blob(_ id: String, name: String = "shot.jpg", mime: String = "image/jpeg", key: String? = nil, owner: String = "u1") -> BlobRecord {
        BlobRecord(id: id, collectionId: "c", dataLayerId: "dl", layerKey: "pts", globalId: "g1", fieldKey: key, fileName: name, mimeType: mime,
                   sizeBytes: 3, capturedAt: "2026-12-09T09:00:00.000Z", ownerUserId: owner, portal: scope.portal, state: "pending")
    }

    private func context(attachments: Bool = true, _ props: String = "{}", onPortal: Bool = true) -> PhotoContext {
        PhotoContext(collectionId: "c", dataLayerId: "dl", layerKey: "pts", globalId: "g1", attachmentsEnabled: attachments,
                     properties: JSONValue.parse(props)?.objectValue ?? [:], onPortal: onPortal)
    }

    private func find(_ c: PhotoContext, blobs: [BlobRecord] = [], online: Bool = true, list: [AttachmentSummary]? = nil,
                      fails: Bool = false) async -> [FeaturePhoto] {
        struct Down: Error {}
        var lister: (() async throws -> [AttachmentSummary])?
        if list != nil || fails { lister = { if fails { throw Down() }; return list ?? [] } }
        return await FeaturePhotos.find(c, blobs: blobs, fileURL: { URL(fileURLWithPath: "/tmp/\($0)") }, fileExists: { _ in true },
                                        scope: scope, online: online, listAttachments: lister)
    }

    func testPictureDescriptorsAreFoundInListsAndInsideRepeatAnswers() {
        let props = JSONValue.parse("""
        {"pics":[{"name":"a.jpg","url":"/api/storage/a.jpg","mimeType":"image/jpeg","key":"k/a.jpg"},
                 {"name":"doc.pdf","url":"/api/storage/doc.pdf","mimeType":"application/pdf"}],
         "visits":[{"photo":[{"name":"b.png","url":"/api/storage/b.png"}]}],
         "note":"text"}
        """)?.objectValue ?? [:]
        let found = FeaturePhotos.descriptors(props)
        XCTAssertEqual(Set(found.map(\.name)), ["a.jpg", "b.png"], "a pdf is not a picture, and a repeat's photo counts (type from the file name)")
    }

    func testTheStorageTailIsTheSameForAKeyAndItsAddress() {
        XCTAssertEqual(FeaturePhotos.storageTail("feature-attachment/abc.jpg"), "abc.jpg")
        XCTAssertEqual(FeaturePhotos.storageTail("https://h/api/storage/feature-attachment/abc.jpg?x=1"), "abc.jpg")
    }

    func testFilesOnThePhoneComeFirstAndAFormPhotoWhoseFileIsHereShowsOnce() async {
        let props = #"{"pics":[{"name":"shot.jpg","url":"/api/storage/shot.jpg","mimeType":"image/jpeg"},{"name":"other.jpg","url":"/api/storage/other.jpg","mimeType":"image/jpeg"}]}"#
        let out = await find(context(props), blobs: [blob("b1")])
        XCTAssertEqual(out.map(\.id).first, "blob:b1")
        XCTAssertEqual(out.map(\.name), ["shot.jpg", "other.jpg"])
    }

    func testLayerAttachmentsAreListedOnceEvenWhenTheRecordHoldsTheSamePhoto() async {
        let props = #"{"pics":[{"name":"a.jpg","url":"/api/storage/feature-attachment/a.jpg","mimeType":"image/jpeg"}]}"#
        let list = [AttachmentSummary(id: "1", fileName: "a.jpg", mime: "image/jpeg", sizeBytes: 3, storageUrl: "/api/storage/feature-attachment/a.jpg"),
                    AttachmentSummary(id: "2", fileName: "b.jpg", mime: "image/jpeg", sizeBytes: 3, storageUrl: "/api/storage/feature-attachment/b.jpg"),
                    AttachmentSummary(id: "3", fileName: "c.pdf", mime: "application/pdf", sizeBytes: 3, storageUrl: "/api/storage/feature-attachment/c.pdf")]
        let out = await find(context(props), list: list)
        XCTAssertEqual(out.map(\.name), ["a.jpg", "b.jpg"])
    }

    func testAQueuedDeleteHidesItsPictureAndOnlyLayerAttachmentsAreDeletable() async {
        let props = #"{"pics":[{"name":"a.jpg","url":"/api/storage/a.jpg","mimeType":"image/jpeg"}]}"#
        let list = [AttachmentSummary(id: "gone", fileName: "x.jpg", mime: "image/jpeg", sizeBytes: 3, storageUrl: "/api/storage/x.jpg"),
                    AttachmentSummary(id: "kept", fileName: "y.jpg", mime: "image/jpeg", sizeBytes: 3, storageUrl: "/api/storage/y.jpg")]
        let out = await FeaturePhotos.find(context(props), blobs: [blob("b1"), blob("q", name: "q.jpg", key: "pics")], fileURL: { _ in URL(fileURLWithPath: "/tmp/x") },
                                           fileExists: { _ in true }, scope: scope, online: true, hidden: ["gone"], listAttachments: { list })
        XCTAssertEqual(out.map(\.id), ["blob:b1", "blob:q", "form:0:/api/storage/a.jpg", "att:kept"])
        XCTAssertEqual(out.map(\.deletable), [true, false, false, true], "a form photo answer is edited out of the record instead")
    }

    func testTheLayerSwitchHidesAttachmentsButNotFormPhotos() async {
        let props = #"{"pics":[{"name":"a.jpg","url":"/api/storage/a.jpg","mimeType":"image/jpeg"}]}"#
        let list = [AttachmentSummary(id: "2", fileName: "b.jpg", mime: "image/jpeg", sizeBytes: 3, storageUrl: "/api/storage/b.jpg")]
        let out = await find(context(attachments: false, props), blobs: [blob("rec"), blob("q", name: "q.jpg", key: "pics")], list: list)
        XCTAssertEqual(out.map(\.id), ["blob:q", "form:0:/api/storage/a.jpg"], "a held record photo and the portal's list are hidden; a question's photos stay")
    }

    func testNoPortalListWhenOfflineOrNotOnThePortalOrItFails() async {
        let list = [AttachmentSummary(id: "2", fileName: "b.jpg", mime: "image/jpeg", sizeBytes: 3, storageUrl: "/api/storage/b.jpg")]
        let offline = await find(context(), online: false, list: list)
        XCTAssertTrue(offline.isEmpty)
        let queued = await find(context(onPortal: false), list: list)
        XCTAssertTrue(queued.isEmpty)
        let failing = await find(context(), blobs: [blob("b1")], fails: true)
        XCTAssertEqual(failing.map(\.id), ["blob:b1"], "a failed read leaves what the phone already has")
    }

    func testAnotherAccountsFilesAreNotShown() async {
        let out = await find(context(), blobs: [blob("mine"), blob("theirs", owner: "u2")])
        XCTAssertEqual(out.map(\.id), ["blob:mine"])
    }

    func testLayerAttachmentsAreFetchedThroughTheDownloadRouteNotTheStoredAddress() async {
        let list = [AttachmentSummary(id: "att 1", fileName: "b.jpg", mime: "image/jpeg", sizeBytes: 3, storageUrl: "https://storage.elsewhere.test/bucket/b.jpg")]
        let out = await find(context(), list: list)
        guard case .remote(let address)? = out.first?.source else { return XCTFail("no remote picture") }
        let client = PortalClient(apiBaseUrl: "https://portal.test/api/portal", tokens: StaticTokens())
        XCTAssertEqual(client.portalAddress(address)?.absoluteString,
                       "https://portal.test/api/portal/items/dl/layers/pts/features/g1/attachments/att%201/download")
    }

    func testOnlyTheirOwnAddressesTakeTheSignInToken() {
        let client = PortalClient(apiBaseUrl: "https://portal.test/api", tokens: StaticTokens())
        XCTAssertEqual(client.portalAddress("/api/storage/x.png")?.absoluteString, "https://portal.test/api/storage/x.png")
        XCTAssertEqual(client.portalAddress("https://portal.test/api/storage/x.png")?.absoluteString, "https://portal.test/api/storage/x.png")
        XCTAssertNil(client.portalAddress("https://elsewhere.test/api/storage/x.png"))
        XCTAssertNil(client.portalAddress("/other/x.png"))
        // A form photo's address as the web app wrote it: the API is asked directly, not through the web session path.
        XCTAssertEqual(client.portalAddress("/api/portal/storage/private/feature-attachment/o/org1/abc")?.absoluteString,
                       "https://portal.test/api/storage/private/feature-attachment/o/org1/abc")
        XCTAssertEqual(client.portalAddress("https://portal.test/api/portal/storage/private/feature-attachment/abc?x=1")?.absoluteString,
                       "https://portal.test/api/storage/private/feature-attachment/abc?x=1")
        XCTAssertNil(client.portalAddress("https://elsewhere.test/api/portal/storage/private/x"))
        // An encoded character stays encoded, so the address means what it did.
        XCTAssertEqual(client.portalAddress("/api/portal/storage/private/feature-attachment/my%20photo%C3%A9.jpg")?.absoluteString,
                       "https://portal.test/api/storage/private/feature-attachment/my%20photo%C3%A9.jpg")
    }

    func testAStepInThePhotoViewerStaysInsideTheList() {
        XCTAssertEqual(PhotoPaging.target(page: 1, count: 5, delta: 1), 2)
        XCTAssertEqual(PhotoPaging.target(page: 1, count: 5, delta: -1), 0)
        XCTAssertNil(PhotoPaging.target(page: 0, count: 5, delta: -1))
        XCTAssertNil(PhotoPaging.target(page: 4, count: 5, delta: 1))
        XCTAssertNil(PhotoPaging.target(page: 0, count: 1, delta: 1))
    }

    /// Checks only the helper the pager's selection goes through (`PhotoPaging.clamped`), not the crash itself, which was
    /// never seen on a device: a third-party summary of the iOS 27 SDK says a selection on a missing page may crash. The
    /// cases: the last picture goes, or the one on screen, or all of them.
    func testThePagerSelectionHelperStaysInsideTheList() {
        XCTAssertEqual(PhotoPaging.clamped(page: 2, count: 3), 2)
        XCTAssertEqual(PhotoPaging.clamped(page: 2, count: 2), 1, "the last of three was deleted")
        XCTAssertEqual(PhotoPaging.clamped(page: 4, count: 1), 0)
        XCTAssertEqual(PhotoPaging.clamped(page: 0, count: 0), 0, "no pictures left")
        XCTAssertEqual(PhotoPaging.clamped(page: 3, count: 0), 0)
        XCTAssertEqual(PhotoPaging.clamped(page: -1, count: 3), 0)
        for count in 0...6 { for page in -2...8 {
            let shown = PhotoPaging.clamped(page: page, count: count)
            XCTAssertTrue(shown >= 0 && (count == 0 ? shown == 0 : shown < count), "page \(page) of \(count) gave \(shown)")
        } }
    }
}
