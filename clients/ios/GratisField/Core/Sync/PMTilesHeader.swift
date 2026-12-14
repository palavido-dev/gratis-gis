// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// The few facts a downloaded .pmtiles file states about itself in its fixed 127-byte header: the box it covers and
/// its zoom range. The map uses these when the collection's stored copy of the offline area is missing, so a package
/// that is on the phone still draws.
struct PMTilesHeader: Equatable {
    /// west, south, east, north.
    var bbox: [Double]
    var minZoom: Int
    var maxZoom: Int

    /// Reads the header of a PMTiles v3 file. Nil when the file is not one, is too short, or states no box.
    static func read(at url: URL) -> PMTilesHeader? {
        guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
        defer { try? handle.close() }
        guard let data = try? handle.read(upToCount: 127) else { return nil }
        return parse(data)
    }

    static func parse(_ data: Data) -> PMTilesHeader? {
        let bytes = [UInt8](data)
        guard bytes.count >= 118, bytes.prefix(7).elementsEqual(Array("PMTiles".utf8)), bytes[7] == 3 else { return nil }
        func e7(_ at: Int) -> Double {
            let raw = UInt32(bytes[at]) | UInt32(bytes[at + 1]) << 8 | UInt32(bytes[at + 2]) << 16 | UInt32(bytes[at + 3]) << 24
            return Double(Int32(bitPattern: raw)) / 1e7
        }
        let box = [e7(102), e7(106), e7(110), e7(114)]
        // A file that never stated its bounds has them all zero; an inverted or out of range box is as useless.
        guard box[0] < box[2], box[1] < box[3], box[0] >= -180, box[2] <= 180, box[1] >= -90, box[3] <= 90 else { return nil }
        return PMTilesHeader(bbox: box, minZoom: Int(bytes[100]), maxZoom: Int(bytes[101]))
    }
}
