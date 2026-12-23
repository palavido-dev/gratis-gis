// SPDX-License-Identifier: AGPL-3.0-or-later
import CoreLocation
import Foundation

/// One position fix from the device's own receiver. Mirrors Android's `GpsFix` and the web client's
/// `GpsPosition`, so the engine's GPS stamp reads any of them. `elapsedMs` is on the monotonic clock
/// (`ProcessInfo.systemUptime`), which is what age is measured on: the wall clock can be wrong or change
/// under a fix.
struct GpsFix: Equatable {
    var lat: Double
    var lon: Double
    /// Horizontal accuracy in metres, nil when the receiver gave none.
    var accuracyM: Double?
    var altitudeM: Double?
    var altitudeAccuracyM: Double?
    var headingDeg: Double?
    var speedMps: Double?
    /// Wall clock time of the fix, epoch milliseconds.
    var fixAtMs: Int64
    /// Monotonic time of the fix, milliseconds.
    var elapsedMs: Int64
    var satellitesUsed: Int?
    /// What an external receiver reported alongside the fix; nil for the phone's own GPS.
    var gnss: GnssDetails?

    init(lat: Double, lon: Double, accuracyM: Double? = nil, altitudeM: Double? = nil, altitudeAccuracyM: Double? = nil,
         headingDeg: Double? = nil, speedMps: Double? = nil, fixAtMs: Int64, elapsedMs: Int64, satellitesUsed: Int? = nil, gnss: GnssDetails? = nil) {
        self.lat = lat
        self.lon = lon
        self.accuracyM = accuracyM
        self.altitudeM = altitudeM
        self.altitudeAccuracyM = altitudeAccuracyM
        self.headingDeg = headingDeg
        self.speedMps = speedMps
        self.fixAtMs = fixAtMs
        self.elapsedMs = elapsedMs
        self.satellitesUsed = satellitesUsed
        self.gnss = gnss
    }

    /// Monotonic now in milliseconds, the clock `ageMs` is measured on.
    static func nowElapsedMs() -> Int64 { Int64(ProcessInfo.processInfo.systemUptime * 1000) }

    /// How old the fix is at `nowElapsedMs` on the monotonic clock.
    func ageMs(_ nowElapsedMs: Int64) -> Int64 { max(0, nowElapsedMs - elapsedMs) }

    /// A platform location, or nil when the system says the position is not valid (a negative horizontal
    /// accuracy means "no position"). A negative accuracy of any other kind reads as unknown, never as zero.
    init?(_ location: CLLocation, nowElapsedMs: Int64 = GpsFix.nowElapsedMs()) {
        guard location.horizontalAccuracy >= 0 else { return nil }
        let ageMs = Int64((max(0, -location.timestamp.timeIntervalSinceNow) * 1000).rounded())
        self.init(
            lat: location.coordinate.latitude,
            lon: location.coordinate.longitude,
            accuracyM: location.horizontalAccuracy,
            // Ellipsoidal height (WGS84), as Android and the web stamp. `CLLocation.altitude` is above mean sea
            // level, which differs by tens of metres.
            altitudeM: location.verticalAccuracy >= 0 ? location.ellipsoidalAltitude : nil,
            altitudeAccuracyM: location.verticalAccuracy >= 0 ? location.verticalAccuracy : nil,
            headingDeg: location.course >= 0 ? location.course : nil,
            speedMps: location.speed >= 0 ? location.speed : nil,
            fixAtMs: Int64(location.timestamp.timeIntervalSince1970 * 1000),
            elapsedMs: nowElapsedMs - ageMs)
    }

    /// A fix read back from `engineJSON` (a draft keeps the fix it was placed with). Its monotonic time is
    /// derived from its age on the wall clock; nothing reads it except to judge staleness.
    init?(engineJSON json: JSONValue) {
        guard let lat = json["lat"]?.doubleValue, let lon = json["lon"]?.doubleValue else { return nil }
        let at = Int64(json["fixAt"]?.doubleValue ?? 0)
        let ageMs = max(0, Int64(Date().timeIntervalSince1970 * 1000) - at)
        self.init(lat: lat, lon: lon, accuracyM: json["accuracyM"]?.doubleValue, altitudeM: json["altitudeM"]?.doubleValue,
                  altitudeAccuracyM: json["altitudeAccuracyM"]?.doubleValue, headingDeg: json["headingDeg"]?.doubleValue,
                  speedMps: json["speedMps"]?.doubleValue, fixAtMs: at, elapsedMs: GpsFix.nowElapsedMs() - ageMs,
                  satellitesUsed: json["satellites"]?.doubleValue.map { Int($0) },
                  gnss: json["gnss"].flatMap { GnssDetails(engineJSON: $0) })
    }

    /// The `fix` argument of the engine's `feature.stampGps`.
    var engineJSON: JSONValue {
        func num(_ v: Double?) -> JSONValue { v.map { .number($0) } ?? .null }
        var fields: [String: JSONValue] = [
            "lon": .number(lon),
            "lat": .number(lat),
            "accuracyM": num(accuracyM),
            "altitudeM": num(altitudeM),
            "altitudeAccuracyM": num(altitudeAccuracyM),
            "headingDeg": num(headingDeg),
            "speedMps": num(speedMps),
            "fixAt": .number(Double(fixAtMs)),
            "satellites": satellitesUsed.map { .number(Double($0)) } ?? .null,
        ]
        // The shared engine names the source from these: a receiver's details mean an external receiver, none mean
        // the phone's own GPS. Nothing here decides what gets stamped.
        if let gnss { fields["gnss"] = gnss.engineJSON } else { fields["sourceType"] = .string("device-gnss") }
        return .object(fields)
    }
}
