// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// A track as a GPX 1.1 file, the format every GIS and GPS tool reads. The same layout as Android's `GpxWriter`.
enum GpxWriter {
    static func write(name: String, points: [TrackPoint]) -> String {
        var out = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
        out += "<gpx version=\"1.1\" creator=\"GratisGIS Field\" xmlns=\"http://www.topografix.com/GPX/1/1\">\n"
        out += "  <trk>\n"
        out += "    <name>\(escape(name))</name>\n"
        out += "    <trkseg>\n"
        for p in points {
            out += "      <trkpt lat=\"\(plain(p.lat))\" lon=\"\(plain(p.lon))\">"
            if let ele = p.altitudeM { out += "<ele>\(plain(ele))</ele>" }
            out += "<time>\(instant(p.fixAtMs))</time>"
            out += "</trkpt>\n"
        }
        out += "    </trkseg>\n"
        out += "  </trk>\n"
        out += "</gpx>\n"
        return out
    }

    /// A decimal without an exponent and without trailing zeros: GPX does not allow `9.5E-4`.
    static func plain(_ d: Double) -> String {
        var s = String(format: "%.12f", d)
        while s.hasSuffix("0") { s.removeLast() }
        if s.hasSuffix(".") { s.removeLast() }
        return (s == "-0" || s.isEmpty) ? "0" : s
    }

    static func escape(_ s: String) -> String {
        var out = ""
        for c in s.unicodeScalars {
            switch c {
            case "&": out += "&amp;"
            case "<": out += "&lt;"
            case ">": out += "&gt;"
            case "\"": out += "&quot;"
            case "'": out += "&apos;"
            default: if c.value >= 0x20 || c == "\n" || c == "\t" { out.unicodeScalars.append(c) }
            }
        }
        return out
    }

    /// ISO 8601 in UTC with milliseconds, "2026-12-21T23:56:26.123Z".
    static func instant(_ ms: Int64) -> String {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f.string(from: Date(timeIntervalSince1970: Double(ms) / 1000))
    }

    /// The time of an ISO 8601 string, in epoch milliseconds.
    static func parseInstant(_ s: String) -> Int64? {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = f.date(from: s) { return Int64((d.timeIntervalSince1970 * 1000).rounded()) }
        f.formatOptions = [.withInternetDateTime]
        return f.date(from: s).map { Int64($0.timeIntervalSince1970 * 1000) }
    }
}
