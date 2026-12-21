// SPDX-License-Identifier: AGPL-3.0-or-later
import CoreLocation
import XCTest
@testable import GratisField

final class LocationTests: XCTestCase {
    private func fix(_ lat: Double, _ lon: Double, acc: Double?, at: Int64) -> GpsFix {
        GpsFix(lat: lat, lon: lon, accuracyM: acc, altitudeM: 10, fixAtMs: 1_000 + at, elapsedMs: at)
    }

    // MARK: fixes

    func testAnInvalidPlatformLocationIsNotAFix() {
        let bad = CLLocation(coordinate: CLLocationCoordinate2D(latitude: 1, longitude: 2), altitude: 0,
                             horizontalAccuracy: -1, verticalAccuracy: -1, timestamp: Date())
        XCTAssertNil(GpsFix(bad))
    }

    func testAPlatformLocationKeepsWhatItKnowsAndDropsWhatItDoesNot() throws {
        let loc = CLLocation(coordinate: CLLocationCoordinate2D(latitude: 33.5, longitude: -117.2), altitude: 40,
                             horizontalAccuracy: 4.5, verticalAccuracy: -1, course: -1, speed: -1, timestamp: Date())
        let f = try XCTUnwrap(GpsFix(loc))
        XCTAssertEqual(f.accuracyM, 4.5)
        XCTAssertNil(f.altitudeM, "no vertical accuracy means no altitude")
        XCTAssertNil(f.headingDeg)
        XCTAssertNil(f.speedMps)
    }

    func testAgeIsMeasuredOnTheMonotonicClock() {
        XCTAssertEqual(fix(1, 1, acc: 3, at: 5_000).ageMs(8_000), 3_000)
        XCTAssertEqual(fix(1, 1, acc: 3, at: 5_000).ageMs(1_000), 0)
    }

    // MARK: averaging

    func testTheAverageIsTheMeanPositionAndTheMeanAccuracy() throws {
        var a = FixAverager(target: 3, rejectOverM: 5)
        XCTAssertTrue(a.add(fix(10, 20, acc: 2, at: 1)))
        XCTAssertTrue(a.add(fix(12, 22, acc: 4, at: 2)))
        XCTAssertFalse(a.complete)
        XCTAssertTrue(a.add(fix(14, 24, acc: 3, at: 3)))
        XCTAssertTrue(a.complete)
        let r = try XCTUnwrap(a.result())
        XCTAssertEqual(r.lat, 12, accuracy: 1e-9)
        XCTAssertEqual(r.lon, 22, accuracy: 1e-9)
        XCTAssertEqual(r.accuracyM ?? 0, 3, accuracy: 1e-9, "the mean, not a better figure")
    }

    func testAFixTooInaccurateOrWithoutAccuracyIsLeftOut() {
        var a = FixAverager(target: 3, rejectOverM: 5)
        XCTAssertFalse(a.add(fix(1, 1, acc: 9, at: 1)))
        XCTAssertFalse(a.add(fix(1, 1, acc: nil, at: 2)))
        XCTAssertEqual(a.rejected, 2)
        XCTAssertEqual(a.size, 0)
        XCTAssertNil(a.result())
    }

    func testTheSameFixTwiceCountsOnce() {
        var a = FixAverager(target: 3, rejectOverM: nil)
        XCTAssertTrue(a.add(fix(1, 1, acc: 9, at: 7)))
        XCTAssertFalse(a.add(fix(1, 1, acc: 9, at: 7)))
        XCTAssertEqual(a.size, 1)
    }

    // MARK: the requirement and the shared rule

    func testTheLinkedNetworkIsReadFromTheCollectionData() {
        XCTAssertEqual(CollectionNetwork.id(dataJson: #"{"networkId":"7f1c0a52-0000-4000-8000-000000000001"}"#), "7f1c0a52-0000-4000-8000-000000000001")
        XCTAssertNil(CollectionNetwork.id(dataJson: #"{"networkId":null}"#))
        XCTAssertNil(CollectionNetwork.id(dataJson: #"{"networkId":""}"#))
        XCTAssertNil(CollectionNetwork.id(dataJson: #"{"networkId":5}"#))
        XCTAssertNil(CollectionNetwork.id(dataJson: "{}"))
        XCTAssertNil(CollectionNetwork.id(dataJson: nil))
        XCTAssertEqual(CollectionNetwork.linkedIds([#"{"networkId":"a"}"#, #"{"networkId":"b"}"#, "{}", nil]), ["a", "b"])
    }

    func testTheCollectionRequirementIsReadFromItsData() {
        XCTAssertEqual(GpsRequirement.requiredM(dataJson: #"{"gpsAccuracy":{"requiredM":5}}"#), 5)
        XCTAssertNil(GpsRequirement.requiredM(dataJson: #"{"gpsAccuracy":{"requiredM":null}}"#))
        XCTAssertNil(GpsRequirement.requiredM(dataJson: #"{"gpsAccuracy":{"requiredM":5000}}"#), "out of range")
        XCTAssertTrue(ConfirmLocation.enabled(dataJson: #"{"confirmLocation":true}"#))
        XCTAssertFalse(ConfirmLocation.enabled(dataJson: #"{"confirmLocation":"true"}"#))
        XCTAssertFalse(ConfirmLocation.enabled(dataJson: #"{"confirmLocation":false}"#))
        XCTAssertFalse(ConfirmLocation.enabled(dataJson: nil))
        XCTAssertNil(GpsRequirement.requiredM(dataJson: #"{"gpsAccuracy":{"requiredM":0.01}}"#), "out of range")
        XCTAssertNil(GpsRequirement.requiredM(dataJson: "{}"))
        XCTAssertNil(GpsRequirement.requiredM(dataJson: nil))
    }

    private func rules() throws -> FieldEngineGps {
        FieldEngineGps(engine: try FieldEngine.load(from: Bundle(for: FieldEngine.self)))
    }

    func testTheEngineJudgesAFixAgainstTheStricterRequirement() async throws {
        let r = try rules()
        let over = try await r.judge(accuracyM: 12, collectionM: 5, userM: nil)
        XCTAssertEqual(over, FixVerdict(requiredM: 5, ok: false, flag: true))
        let within = try await r.judge(accuracyM: 4, collectionM: 5, userM: nil)
        XCTAssertEqual(within, FixVerdict(requiredM: 5, ok: true, flag: false))
        let stricter = try await r.judge(accuracyM: 4, collectionM: 5, userM: 3)
        XCTAssertEqual(stricter.requiredM, 3)
        XCTAssertFalse(stricter.ok)
        let looser = try await r.judge(accuracyM: 4, collectionM: 5, userM: 50)
        XCTAssertEqual(looser.requiredM, 5, "a device setting never loosens the collection's")
        let noFix = try await r.judge(accuracyM: nil, collectionM: 5, userM: nil)
        XCTAssertTrue(noFix.flag, "no fix although GPS was intended is flagged")
    }

    func testNoRequirementMeansNoWarning() async throws {
        let v = try await rules().judge(accuracyM: 80, collectionM: nil, userM: nil)
        XCTAssertNil(v.requiredM)
        XCTAssertTrue(v.ok)
        XCTAssertFalse(v.flag)
    }

    func testStampingWritesTheAccuracyAndTheReviewFlag() async throws {
        let fields = JSONValue.parse(#"[{"name":"gps_accuracy_m","type":"double"},{"name":"gps_below_requirement","type":"boolean"},{"name":"note","type":"text"}]"#)!
        let point = JSONValue.parse(#"{"type":"Point","coordinates":[-117.2,33.5]}"#)!
        let f = fix(33.5, -117.2, acc: 12, at: 1)
        let out = try await rules().stampGps(fields: fields, properties: ["note": .string("x")], geometry: point, fix: f, requiredAccuracyM: 5)
        XCTAssertEqual(out["gps_accuracy_m"], .number(12))
        XCTAssertEqual(out["gps_below_requirement"], .bool(true))
        XCTAssertEqual(out["note"], .string("x"))
    }

    func testAPointPlacedByHandAwayFromTheFixIsNotStamped() async throws {
        let fields = JSONValue.parse(#"[{"name":"gps_accuracy_m","type":"double"}]"#)!
        let away = JSONValue.parse(#"{"type":"Point","coordinates":[-100.0,40.0]}"#)!
        let out = try await rules().stampGps(fields: fields, properties: [:], geometry: away, fix: fix(33.5, -117.2, acc: 12, at: 1), requiredAccuracyM: 5)
        XCTAssertNil(out["gps_accuracy_m"])
    }

    func testTheFixNamesThePhonesOwnReceiverAsTheSource() {
        guard case .object(let o) = fix(1, 2, acc: 3, at: 1).engineJSON else { return XCTFail("not an object") }
        XCTAssertEqual(o["sourceType"], .string("device-gnss"))
        XCTAssertNil(o["gnss"])
    }

    func testStampingNamesTheSourceAsTheDeviceReceiverNotTheBrowser() async throws {
        let fields = JSONValue.parse(#"[{"name":"position_source_type","type":"text"},{"name":"esrignss_positionsourcetype","type":"integer"}]"#)!
        let point = JSONValue.parse(#"{"type":"Point","coordinates":[-117.2,33.5]}"#)!
        let out = try await rules().stampGps(fields: fields, properties: [:], geometry: point, fix: fix(33.5, -117.2, acc: 3, at: 1), requiredAccuracyM: nil)
        XCTAssertEqual(out["position_source_type"], .string("device-gnss"))
        XCTAssertEqual(out["esrignss_positionsourcetype"], .number(2))
    }
}
