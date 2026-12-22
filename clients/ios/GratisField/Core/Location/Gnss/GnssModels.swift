// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

extension ReceiverConnection: Codable {}

/// A receiver the person picked. `address` is the peripheral's identifier (a UUID the phone makes up for it: iOS
/// never shows a Bluetooth address).
struct ReceiverChoice: Equatable, Codable {
    var kind: ReceiverConnection
    var address: String
    var name: String
}

/// An external receiver's own figures for one fix: the engine's `GpsGnssDetails`. Mirrors Android's `GnssDetails`.
struct GnssDetails: Equatable {
    var receiver: String
    /// GGA fix quality code (Esri's esrignss_fixtype).
    var fixType: Int
    var fixTypeLabel: String
    var satellites: Int?
    var hdop: Double?
    var pdop: Double?
    var vdop: Double?
    var correctionAgeS: Double?
    var stationId: String?
    var hRmsM: Double?
    var vRmsM: Double?

    var engineJSON: JSONValue {
        func num(_ v: Double?) -> JSONValue { v.map { .number($0) } ?? .null }
        return .object([
            "receiver": .string(receiver),
            "fixType": .number(Double(fixType)),
            "fixTypeLabel": .string(fixTypeLabel),
            "satellites": satellites.map { .number(Double($0)) } ?? .null,
            "hdop": num(hdop),
            "pdop": num(pdop),
            "vdop": num(vdop),
            "correctionAgeS": num(correctionAgeS),
            "stationId": stationId.map { .string($0) } ?? .null,
            "hRmsM": num(hRmsM),
            "vRmsM": num(vRmsM),
        ])
    }

    init(receiver: String, fixType: Int, fixTypeLabel: String, satellites: Int? = nil, hdop: Double? = nil, pdop: Double? = nil,
         vdop: Double? = nil, correctionAgeS: Double? = nil, stationId: String? = nil, hRmsM: Double? = nil, vRmsM: Double? = nil) {
        self.receiver = receiver
        self.fixType = fixType
        self.fixTypeLabel = fixTypeLabel
        self.satellites = satellites
        self.hdop = hdop
        self.pdop = pdop
        self.vdop = vdop
        self.correctionAgeS = correctionAgeS
        self.stationId = stationId
        self.hRmsM = hRmsM
        self.vRmsM = vRmsM
    }

    /// Read back from `engineJSON` (a draft keeps the fix it was placed with).
    init?(engineJSON o: JSONValue) {
        guard let receiver = o["receiver"]?.stringValue, let type = o["fixType"]?.doubleValue else { return nil }
        self.init(receiver: receiver, fixType: Int(type), fixTypeLabel: o["fixTypeLabel"]?.stringValue ?? "",
                  satellites: o["satellites"]?.doubleValue.map { Int($0) }, hdop: o["hdop"]?.doubleValue,
                  pdop: o["pdop"]?.doubleValue, vdop: o["vdop"]?.doubleValue, correctionAgeS: o["correctionAgeS"]?.doubleValue,
                  stationId: o["stationId"]?.stringValue, hRmsM: o["hRmsM"]?.doubleValue, vRmsM: o["vRmsM"]?.doubleValue)
    }
}

/// One fix as the engine's `gnss.parse` returns it (the same `GnssFix` the web client uses). Nothing here decides
/// anything about a fix: the accuracy, the fix type and the time were all worked out by the shared parser.
struct ReceiverFix: Equatable {
    var lat: Double
    var lon: Double
    var altitudeM: Double?
    var fixType: Int
    var satellites: Int?
    var hdop: Double?
    var pdop: Double?
    var vdop: Double?
    var correctionAgeS: Double?
    var stationId: String?
    var vRmsM: Double?
    var accuracyM: Double
    var accuracyFromReceiver: Bool
    var speedMps: Double?
    var courseDeg: Double?
    var fixAtMs: Int64
    var hRmsM: Double?

    init?(json o: JSONValue) {
        guard let lat = o["lat"]?.doubleValue, let lon = o["lon"]?.doubleValue,
              let type = o["fixType"]?.doubleValue, let acc = o["accuracyM"]?.doubleValue,
              let at = o["fixAt"]?.doubleValue else { return nil }
        self.lat = lat
        self.lon = lon
        altitudeM = o["altitudeM"]?.doubleValue
        fixType = Int(type)
        satellites = o["satellites"]?.doubleValue.map { Int($0) }
        hdop = o["hdop"]?.doubleValue
        pdop = o["pdop"]?.doubleValue
        vdop = o["vdop"]?.doubleValue
        correctionAgeS = o["correctionAgeS"]?.doubleValue
        stationId = o["stationId"]?.stringValue
        vRmsM = o["vRmsM"]?.doubleValue
        accuracyM = acc
        if case .bool(let b)? = o["accuracyFromReceiver"] { accuracyFromReceiver = b } else { accuracyFromReceiver = false }
        speedMps = o["speedMps"]?.doubleValue
        courseDeg = o["courseDeg"]?.doubleValue
        fixAtMs = Int64(at)
        hRmsM = o["hRmsM"]?.doubleValue
    }

    /// The app-wide fix, stamped with the monotonic time it arrived at, with this receiver's own figures.
    func gpsFix(arrivedElapsedMs: Int64, receiverName: String) -> GpsFix {
        var fix = GpsFix(lat: lat, lon: lon, accuracyM: accuracyM, altitudeM: altitudeM, altitudeAccuracyM: vRmsM,
                         headingDeg: courseDeg, speedMps: speedMps, fixAtMs: fixAtMs, elapsedMs: arrivedElapsedMs,
                         satellitesUsed: satellites)
        fix.gnss = GnssDetails(receiver: receiverName, fixType: fixType, fixTypeLabel: FixTypes.label(fixType) ?? "",
                               satellites: satellites, hdop: hdop, pdop: pdop, vdop: vdop, correctionAgeS: correctionAgeS,
                               stationId: stationId, hRmsM: hRmsM, vRmsM: vRmsM)
        return fix
    }

    func info(name: String, connection: ReceiverConnection) -> ReceiverInfo {
        ReceiverInfo(name: name, connection: connection, fixType: fixType, hdop: hdop, pdop: pdop, correctionAgeS: correctionAgeS)
    }
}

/// Where the link to the receiver stands, for the Location screen.
enum LinkStatus: Equatable {
    /// No receiver chosen, or the screen that wanted it is gone.
    case idle
    case connecting(ReceiverChoice)
    /// The link is open. `hasFix` is false while the receiver sends no position yet.
    case connected(ReceiverChoice, hasFix: Bool)
    /// The link failed; the next try is `retryInMs` away.
    case failed(ReceiverChoice, message: String, retryInMs: Int64)
}

extension LinkStatus {
    /// The one line the Location screen says about the link, already in words; nil when there is nothing to say.
    var line: String? {
        switch self {
        case .idle: return nil
        case .connecting(let c): return String(format: String(localized: "loc_link_connecting"), c.name)
        case .connected(let c, let hasFix): return hasFix ? nil : String(format: String(localized: "loc_link_no_fix"), c.name)
        case .failed(let c, let message, let retryInMs):
            let why = message == ExternalGnssSource.stoppedMessage ? String(localized: "link_stopped") : message
            return String(format: String(localized: "loc_link_failed"), c.name, why, Int((retryInMs + 999) / 1000))
        }
    }

    var isIdle: Bool { if case .idle = self { return true } else { return false } }
}
