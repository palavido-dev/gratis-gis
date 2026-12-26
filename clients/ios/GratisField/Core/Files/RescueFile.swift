// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// The "Save unsent records to a file" zip. Same layout as the web app's and Android's saved copy
/// (`pending-edits.json` plus `files/<id>/<name>`), so the portal's one import reads a copy from any app.
/// Plain, readable JSON on purpose. Photos are copied one at a time, so a large set never has to fit in memory.
enum RescueFile {
    static let kind = "gratisgis-offline-recovery"

    /// What one saved copy holds: a single collection's unsent records and the files that belong to them.
    struct Input {
        var collectionId: String
        var title: String
        var userId: String
        var exportedAt: Date
        var rows: [QueueRecord]
        var blobs: [BlobRecord]
    }

    /// A file that is still on the phone, with where it goes in the zip.
    struct Rescued {
        var blob: BlobRecord
        var url: URL
        var path: String
        var size: Int64
    }

    static func isoString(_ date: Date) -> String {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f.string(from: date)
    }

    /// A name that is safe as a path segment and as a file on the phone.
    static func safeName(_ name: String, fallback: String) -> String {
        let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.- ")
        var out = ""
        for scalar in name.unicodeScalars { out.unicodeScalars.append(allowed.contains(scalar) ? scalar : "_") }
        out = String(out.prefix(120))
        return out.trimmingCharacters(in: .whitespaces).isEmpty || out.allSatisfy({ $0 == "." }) ? fallback : out
    }

    /// What the copy is called when the collection is no longer on the phone: never its raw id, which means nothing to a person.
    static let removedTitle = "Removed collection"

    /// The collection's own title, or `removedTitle` when the collection is gone or has no title.
    static func title(for stored: String?) -> String {
        let trimmed = stored?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty ? removedTitle : trimmed
    }

    /// `name`, or `name` with -2, -3 and so on before the extension when `used` already holds it, so one file never replaces another.
    static func uniqueName(_ name: String, used: inout Set<String>) -> String {
        let stem = name.hasSuffix(".zip") ? String(name.dropLast(4)) : name
        var candidate = name
        var n = 2
        while !used.insert(candidate).inserted { candidate = "\(stem)-\(n).zip"; n += 1 }
        return candidate
    }

    /// `pending-<collection>-<user>-<day>.zip`, readable by a person.
    static func fileName(title: String, userId: String, exportedAt: Date) -> String {
        func slug(_ text: String, _ fallback: String) -> String {
            var out = ""
            var lastDash = true
            for ch in text.lowercased() {
                if ch.isASCII && (ch.isLetter || ch.isNumber) { out.append(ch); lastDash = false }
                else if !lastDash { out.append("-"); lastDash = true }
            }
            while out.hasSuffix("-") { out.removeLast() }
            out = String(out.prefix(40))
            return out.isEmpty ? fallback : out
        }
        let day = String(isoString(exportedAt).prefix(10))
        return "pending-\(slug(title, "collection"))-\(slug(userId, "user"))-\(day).zip"
    }

    private static func parsed(_ text: String?) -> JSONValue {
        guard let text, !text.isEmpty, let v = JSONValue.parse(text) else { return .null }
        return v
    }

    private static func optional(_ s: String?) -> JSONValue { s.map { .string($0) } ?? .null }

    /// The files whose bytes are still on the phone (`url` resolves a file by its id).
    static func rescued(_ blobs: [BlobRecord], url: (String) -> URL) -> [Rescued] {
        blobs.compactMap { b in
            let u = url(b.id)
            guard let size = (try? FileManager.default.attributesOfItem(atPath: u.path))?[.size] as? NSNumber else { return nil }
            return Rescued(blob: b, url: u, path: "files/\(b.id)/\(safeName(b.fileName, fallback: "file"))", size: size.int64Value)
        }
    }

    /// The manifest the portal import reads. Exposed so a test can check it without a zip.
    static func manifest(_ input: Input, files: [Rescued]) -> JSONValue {
        let records: [JSONValue] = input.rows.map { r in
            .object([
                "id": .string(r.id), "op": .string(r.op), "dataLayerId": .string(r.dataLayerId), "layerKey": .string(r.layerKey),
                "globalId": .string(r.globalId), "geometry": parsed(r.geometryJson), "properties": parsed(r.propertiesJson),
                "queuedAt": .string(r.queuedAt), "schemaHash": .string(r.schemaHash), "baseObservationId": optional(r.baseObservationId),
                "syncStatus": .string(r.syncStatus), "failure": parsed(r.failureJson), "ownerUserId": optional(r.ownerUserId),
            ])
        }
        let fileList: [JSONValue] = files.map { f in
            .object([
                "blobId": .string(f.blob.id), "dataLayerId": .string(f.blob.dataLayerId), "layerKey": .string(f.blob.layerKey),
                "fieldKey": optional(f.blob.fieldKey), "capturedAt": .string(f.blob.capturedAt), "globalId": .string(f.blob.globalId), "fileName": .string(f.blob.fileName),
                "mimeType": .string(f.blob.mimeType), "sizeBytes": .number(Double(f.size)), "path": .string(f.path),
            ])
        }
        return .object([
            "kind": .string(kind), "version": .number(1), "dataCollectionId": .string(input.collectionId),
            "deploymentTitle": .string(input.title), "userId": .string(input.userId), "exportedAt": .string(isoString(input.exportedAt)),
            "note": .string("These edits and files had not synced when this copy was saved. They are not a portal backup."),
            "records": .array(records), "files": .array(fileList),
        ])
    }

    static func readme(_ input: Input, photos: Int) -> String {
        """
        GratisGIS Field: unsent records from \(input.title)
        Saved \(isoString(input.exportedAt)) by \(input.userId).

        \(input.rows.count) record(s) and \(photos) photo(s) had not reached the portal.
        To add them: open this collection in the portal's field view, choose More, then
        "Add work from a saved copy", and pick this file. A record the portal already
        has is not added a second time, so it is safe to try more than once. The records are
        added under the account that does the import.

        This file is not encrypted. It holds the records and photos as they are, so keep it
        to people who may see them.

        """
    }

    /// Write the zip. `url` resolves a captured file by its id (the blob store's folder).
    static func write(_ input: Input, to destination: URL, url: (String) -> URL) throws {
        let files = rescued(input.blobs, url: url)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        let json = try encoder.encode(manifest(input, files: files))
        let zip = try ZipStoreWriter(destination)
        try zip.add("pending-edits.json", data: json, date: input.exportedAt)
        try zip.add("README.txt", data: Data(readme(input, photos: files.count).utf8), date: input.exportedAt)
        for f in files { try zip.add(f.path, fileAt: f.url, date: input.exportedAt) }
        try zip.finish()
    }

    /// Whether anything has been stuck long enough to offer the file: a record or file queued more than `minAgeMinutes` ago
    /// that is not being sent right now. `queuedAt` strings are ISO 8601.
    static func offer(rows: [OutboxRow], fileTimes: [String], now: Date, minAgeMinutes: Double = 60) -> Bool {
        let cutoff = now.addingTimeInterval(-minAgeMinutes * 60)
        func old(_ text: String) -> Bool {
            let plain = ISO8601DateFormatter()
            let fractional = ISO8601DateFormatter()
            fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            guard let d = plain.date(from: text) ?? fractional.date(from: text) else { return false }
            return d < cutoff
        }
        return rows.contains { $0.status != .sending && old($0.queuedAt) } || fileTimes.contains(where: old)
    }
}

/// What a bare HTTP status on a refused edit means, so the row can say it in plain words.
enum StatusKind: Equatable {
    case signIn, forbidden, tooLarge, server, other

    init(_ status: String?) {
        guard let n = status.flatMap({ Int($0) }) else { self = .other; return }
        switch n {
        case 401: self = .signIn
        case 403: self = .forbidden
        case 413: self = .tooLarge
        case 500...: self = .server
        default: self = .other
        }
    }
}

/// A minimal zip writer that stores entries uncompressed (photos are already compressed). Streams a file in chunks and
/// computes its checksum first, so nothing larger than one chunk is in memory. Zip32 only: refuses a file over 4 GB.
final class ZipStoreWriter {
    private struct Entry { var name: String; var crc: UInt32; var size: UInt32; var offset: UInt32; var time: UInt16; var date: UInt16 }

    private let handle: FileHandle
    private var entries: [Entry] = []
    private var written: UInt64 = 0

    struct TooLarge: Error {}

    init(_ url: URL) throws {
        try? FileManager.default.removeItem(at: url)
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        guard FileManager.default.createFile(atPath: url.path, contents: nil) else { throw CocoaError(.fileWriteUnknown) }
        handle = try FileHandle(forWritingTo: url)
    }

    private static let table: [UInt32] = (0..<256).map { i -> UInt32 in
        var c = UInt32(i)
        for _ in 0..<8 { c = (c & 1) != 0 ? (0xEDB88320 ^ (c >> 1)) : (c >> 1) }
        return c
    }

    static func crc32(_ crc: UInt32, _ data: Data) -> UInt32 {
        var c = ~crc
        for b in data { c = table[Int((c ^ UInt32(b)) & 0xFF)] ^ (c >> 8) }
        return ~c
    }

    private static func dos(_ date: Date) -> (time: UInt16, date: UInt16) {
        let p = Calendar(identifier: .gregorian).dateComponents(in: TimeZone(identifier: "UTC")!, from: date)
        let year = max(1980, p.year ?? 1980)
        let time = UInt16(((p.hour ?? 0) << 11) | ((p.minute ?? 0) << 5) | ((p.second ?? 0) / 2))
        let day = UInt16(((year - 1980) << 9) | ((p.month ?? 1) << 5) | (p.day ?? 1))
        return (time, day)
    }

    private func le16(_ v: UInt16) -> Data { Data([UInt8(v & 0xFF), UInt8(v >> 8)]) }
    private func le32(_ v: UInt32) -> Data { Data([UInt8(v & 0xFF), UInt8((v >> 8) & 0xFF), UInt8((v >> 16) & 0xFF), UInt8(v >> 24)]) }

    private func put(_ data: Data) throws {
        try handle.write(contentsOf: data)
        written += UInt64(data.count)
    }

    private func header(name: String, crc: UInt32, size: UInt32, stamp: (time: UInt16, date: UInt16)) -> Data {
        let n = Data(name.utf8)
        var h = Data()
        h.append(le32(0x04034b50)); h.append(le16(20)); h.append(le16(0x0800)); h.append(le16(0))
        h.append(le16(stamp.time)); h.append(le16(stamp.date)); h.append(le32(crc)); h.append(le32(size)); h.append(le32(size))
        h.append(le16(UInt16(n.count))); h.append(le16(0)); h.append(n)
        return h
    }

    func add(_ name: String, data: Data, date: Date) throws {
        guard data.count < Int(UInt32.max), written < UInt64(UInt32.max) else { throw TooLarge() }
        let crc = Self.crc32(0, data)
        let stamp = Self.dos(date)
        entries.append(Entry(name: name, crc: crc, size: UInt32(data.count), offset: UInt32(written), time: stamp.time, date: stamp.date))
        try put(header(name: name, crc: crc, size: UInt32(data.count), stamp: stamp))
        try put(data)
    }

    func add(_ name: String, fileAt url: URL, date: Date) throws {
        let chunk = 256 * 1024
        var crc: UInt32 = 0
        var size: UInt64 = 0
        let reader = try FileHandle(forReadingFrom: url)
        defer { try? reader.close() }
        while let part = try reader.read(upToCount: chunk), !part.isEmpty {
            crc = Self.crc32(crc, part)
            size += UInt64(part.count)
        }
        guard size < UInt64(UInt32.max), written < UInt64(UInt32.max) else { throw TooLarge() }
        let stamp = Self.dos(date)
        entries.append(Entry(name: name, crc: crc, size: UInt32(size), offset: UInt32(written), time: stamp.time, date: stamp.date))
        try put(header(name: name, crc: crc, size: UInt32(size), stamp: stamp))
        try reader.seek(toOffset: 0)
        while let part = try reader.read(upToCount: chunk), !part.isEmpty { try put(part) }
    }

    func finish() throws {
        let directoryStart = written
        for e in entries {
            let n = Data(e.name.utf8)
            var c = Data()
            c.append(le32(0x02014b50)); c.append(le16(20)); c.append(le16(20)); c.append(le16(0x0800)); c.append(le16(0))
            c.append(le16(e.time)); c.append(le16(e.date)); c.append(le32(e.crc)); c.append(le32(e.size)); c.append(le32(e.size))
            c.append(le16(UInt16(n.count))); c.append(le16(0)); c.append(le16(0)); c.append(le16(0)); c.append(le16(0))
            c.append(le32(0)); c.append(le32(e.offset)); c.append(n)
            try put(c)
        }
        let directorySize = written - directoryStart
        guard entries.count < Int(UInt16.max), written < UInt64(UInt32.max) else { throw TooLarge() }
        var end = Data()
        end.append(le32(0x06054b50)); end.append(le16(0)); end.append(le16(0))
        end.append(le16(UInt16(entries.count))); end.append(le16(UInt16(entries.count)))
        end.append(le32(UInt32(directorySize))); end.append(le32(UInt32(directoryStart))); end.append(le16(0))
        try put(end)
        try handle.close()
    }
}
