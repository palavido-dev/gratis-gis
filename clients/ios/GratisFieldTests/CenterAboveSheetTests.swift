// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class CenterAboveSheetTests: XCTestCase {
    func testTheMapCentreSitsSouthOfTheFeatureByTheShiftedPoints() {
        let c = MapLibreView.centre(shifting: LatLon(lat: 0, lon: 10), southBy: 100, atZoom: 16)
        XCTAssertEqual(c.longitude, 10, accuracy: 1e-9)
        // One point at zoom 16 is 360 / (512 * 65536) degrees.
        XCTAssertEqual(c.latitude, -100 * 360.0 / (512.0 * 65536.0), accuracy: 1e-9)
    }

    func testTheShiftShrinksWithLatitudeAndNeverLeavesTheMap() {
        let high = MapLibreView.centre(shifting: LatLon(lat: 60, lon: 0), southBy: 100, atZoom: 16)
        let equator = MapLibreView.centre(shifting: LatLon(lat: 0, lon: 0), southBy: 100, atZoom: 16)
        XCTAssertLessThan(60 - high.latitude, 0 - equator.latitude * -1)
        XCTAssertGreaterThanOrEqual(MapLibreView.centre(shifting: LatLon(lat: -85, lon: 0), southBy: 5000, atZoom: 1).latitude, -85)
    }
}
