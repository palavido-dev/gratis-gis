// SPDX-License-Identifier: AGPL-3.0-or-later
import Combine
import XCTest
@testable import GratisField

@MainActor
final class InstrumentsTests: XCTestCase {
    /// A source the test drives by hand, counting the claims on it.
    @MainActor
    final class FakeSource: InstrumentsSource {
        var permission: LocationPermission = .granted
        var fix: GpsFix?
        let subject = CurrentValueSubject<InstrumentsState, Never>(InstrumentsState())
        var fixes: AnyPublisher<GpsFix?, Never> { subject.map(\.fix).eraseToAnyPublisher() }
        var instrumentsState: AnyPublisher<InstrumentsState, Never> { subject.eraseToAnyPublisher() }
        private(set) var holds = 0
        private(set) var fastHolds = 0
        func hold() -> LocationHold {
            holds += 1
            return LocationHold { [weak self] in Task { @MainActor in self?.holds -= 1 } }
        }
        func requestFastUpdates() -> LocationHold {
            fastHolds += 1
            return LocationHold { [weak self] in Task { @MainActor in self?.fastHolds -= 1 } }
        }
    }

    private func fix(acc: Double?) -> GpsFix { GpsFix(lat: 1, lon: 2, accuracyM: acc, fixAtMs: 1, elapsedMs: 1) }

    func testTheModelFollowsTheSourcesState() {
        let source = FakeSource()
        let model = InstrumentsModel(source: source)
        XCTAssertNil(model.state.fix)
        source.subject.send(InstrumentsState(fix: fix(acc: 3)))
        XCTAssertEqual(model.state.fix?.accuracyM, 3)
        XCTAssertNil(model.receiver, "the phone's own GPS is no receiver")
        let info = ReceiverInfo(name: "Arrow Gold", connection: .bluetooth, fixType: 4, hdop: 0.6, pdop: 1.1, correctionAgeS: 2)
        source.subject.send(InstrumentsState(fix: fix(acc: 0.02), receiver: info, satellitesUsed: 14))
        XCTAssertEqual(model.receiver, info)
    }

    func testTheScreenWatchesFastWhileItIsUpAndLetsGoWhenItLeaves() async {
        let source = FakeSource()
        let model = InstrumentsModel(source: source)
        model.appear()
        model.appear()
        XCTAssertEqual(source.holds, 1, "a second appear must not claim twice")
        XCTAssertEqual(source.fastHolds, 1)
        model.disappear()
        await Task.yield()
        await Task.yield()
        XCTAssertEqual(source.holds, 0)
        XCTAssertEqual(source.fastHolds, 0)
    }

    func testNumbersReadLikeAndroidsFmt() {
        XCTAssertEqual(InstrumentsFormat.number(0.02), "0.02")
        XCTAssertEqual(InstrumentsFormat.number(4.5), "4.5")
        XCTAssertEqual(InstrumentsFormat.number(3), "3")
        XCTAssertEqual(InstrumentsFormat.number(12.4), "12")
    }

    func testDistancesReadLikeTheNotification() {
        XCTAssertEqual(InstrumentsFormat.distance(850.9), "850 m")
        XCTAssertEqual(InstrumentsFormat.distance(1234), "1.2 km")
    }

    func testTheReceiverSummaryListsConnectionFixSatellitesAndAccuracy() {
        let info = ReceiverInfo(name: "R", connection: .bluetooth, fixType: 4)
        XCTAssertEqual(InstrumentsFormat.receiverSummary(info, accuracyM: 0.02, satellites: 14),
                       "Bluetooth · RTK fixed · 14 satellites · ±0.02 m")
        let none = ReceiverInfo(name: "R", connection: .bluetooth, fixType: 0)
        XCTAssertEqual(InstrumentsFormat.receiverSummary(none, accuracyM: nil, satellites: nil), "Bluetooth")
    }

    func testFixTypeLabelsMatchAndroid() {
        XCTAssertEqual(FixTypes.label(5), "RTK float")
        XCTAssertNil(FixTypes.label(0))
        XCTAssertEqual(FixTypes.labelKey(2), "fix_dgps")
    }

    func testTheLocationScreenIsADestination() {
        let router = AppRouter()
        router.push(.locationInstruments)
        XCTAssertEqual(router.path, [.locationInstruments])
    }
}
