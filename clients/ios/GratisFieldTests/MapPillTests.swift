// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

@MainActor
final class MapPillTests: XCTestCase {
    func testACollectionNotOnThePhoneIsLiveAndOpensItsPage() {
        let pill = MapPill.of(online: true, live: true, downloaded: false, lostConnection: false)
        XCTAssertEqual(pill?.label, "map_pill_live")
        XCTAssertEqual(pill?.hint, "map_pill_live_to_download")
        XCTAssertEqual(pill?.tap, .openCollection)
        XCTAssertEqual(pill?.tone, .info)
    }

    func testADownloadedCollectionShowsItsCopyAndOffersLive() {
        let pill = MapPill.of(online: true, live: false, downloaded: true, lostConnection: false)
        XCTAssertEqual(pill?.label, "map_pill_copy")
        XCTAssertEqual(pill?.hint, "map_pill_copy_to_live")
        XCTAssertEqual(pill?.tap, .showLive)
        XCTAssertEqual(pill?.tone, .success)
    }

    func testADownloadedCollectionShownLiveOffersTheCopy() {
        let pill = MapPill.of(online: true, live: true, downloaded: true, lostConnection: false)
        XCTAssertEqual(pill?.hint, "map_pill_live_to_copy")
        XCTAssertEqual(pill?.tap, .showCopy)
    }

    func testOfflineOnTheCopyTellsThePersonAndHasNothingToSwitchTo() {
        let pill = MapPill.of(online: false, live: false, downloaded: true, lostConnection: true)
        XCTAssertEqual(pill?.label, "map_pill_copy")
        XCTAssertEqual(pill?.hint, "map_pill_copy_lost")
        XCTAssertEqual(pill?.tap, MapPill.Tap.none)
        XCTAssertEqual(pill?.tone, .warn)
    }

    func testBackOnlineStaysOnTheCopyAndOffersLive() {
        let pill = MapPill.of(online: true, live: false, downloaded: true, lostConnection: true)
        XCTAssertEqual(pill?.label, "map_pill_back_online")
        XCTAssertEqual(pill?.hint, "map_pill_back_online_hint")
        XCTAssertEqual(pill?.tap, .showLive)
        XCTAssertEqual(pill?.tone, .info)
    }

    func testNeitherLiveNorOnThePhoneShowsNothing() {
        XCTAssertNil(MapPill.of(online: true, live: false, downloaded: false, lostConnection: false))
    }

    private func model(reachable: Bool = true) -> MapViewModel {
        MapViewModel(collectionId: "c1", repository: MapRepository(
            db: try! FieldDatabase(), supportDir: FileManager.default.temporaryDirectory,
            cacheDir: FileManager.default.temporaryDirectory, scope: { nil }, portal: { nil }),
                     reachPortal: { _ in reachable })
    }

    func testAPortalThatDoesNotAnswerKeepsTheMapOnTheCopyAndSaysSo() async {
        let m = model(reachable: false)
        await m.connectionChanged(online: true)
        await m.setViewLive(true)
        XCTAssertFalse(m.viewLive)
        XCTAssertTrue(m.liveUnreachable)
    }

    func testTheNoticeClearsOnTheNextTryThatWorks() async {
        let flaky = model(reachable: false)
        await flaky.setViewLive(true)
        XCTAssertTrue(flaky.liveUnreachable)
        let ok = model()
        await ok.setViewLive(true)
        XCTAssertTrue(ok.viewLive)
        XCTAssertFalse(ok.liveUnreachable)
    }

    func testADropDuringTheVisitIsALossAndStaysSoWhenTheConnectionReturns() async {
        let m = model()
        await m.connectionChanged(online: true)
        XCTAssertFalse(m.lostConnection)
        await m.connectionChanged(online: false)
        XCTAssertTrue(m.lostConnection)
        await m.connectionChanged(online: true)
        XCTAssertTrue(m.lostConnection, "the map stays on the copy and the pill offers live")
    }

    func testAVisitThatStartsOfflineIsNotALoss() async {
        let m = model()
        await m.connectionChanged(online: false)
        XCTAssertFalse(m.lostConnection)
    }

    func testGoingLiveForgetsTheLoss() async {
        let m = model()
        await m.connectionChanged(online: true)
        await m.connectionChanged(online: false)
        await m.connectionChanged(online: true)
        await m.setViewLive(true)
        XCTAssertTrue(m.viewLive)
        XCTAssertFalse(m.lostConnection)
    }

    func testLosingTheConnectionWhileLiveGoesBackToTheCopy() async {
        let m = model()
        await m.connectionChanged(online: true)
        await m.setViewLive(true)
        await m.connectionChanged(online: false)
        XCTAssertFalse(m.viewLive)
        XCTAssertTrue(m.lostConnection)
    }
}
