// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation
import ImageIO
import UIKit
import UniformTypeIdentifiers
import os

/// The bytes of captured files, kept in `Application Support/GratisGIS/blobs/<id>` with the row in the `blob` table.
/// The row never holds a path: the app's folder moves when the app is updated.
final class BlobStore {
    private let dir: URL
    private let db: FieldDatabase

    init(supportDir: URL, db: FieldDatabase) {
        dir = supportDir.appendingPathComponent("blobs", isDirectory: true)
        self.db = db
    }

    func url(_ id: String) -> URL { dir.appendingPathComponent(id) }

    /// Write the bytes, then the row, so a row never points at nothing.
    func save(_ row: BlobRecord, data: Data) async throws -> BlobRecord {
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try data.write(to: url(row.id), options: .atomic)
        var saved = row
        saved.sizeBytes = Int64(data.count)
        do { try await db.saveBlob(saved) } catch {
            try? FileManager.default.removeItem(at: url(row.id))
            throw error
        }
        return saved
    }

    /// Like `save`, for a file already on disk (a recorded video): it is moved into place, never read into memory.
    func save(_ row: BlobRecord, movingFrom source: URL) async throws -> BlobRecord {
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let target = url(row.id)
        if FileManager.default.fileExists(atPath: target.path) { try FileManager.default.removeItem(at: target) }
        try FileManager.default.moveItem(at: source, to: target)
        var saved = row
        saved.sizeBytes = size(row.id) ?? row.sizeBytes
        do { try await db.saveBlob(saved) } catch {
            try? FileManager.default.removeItem(at: target)
            throw error
        }
        return saved
    }

    func data(_ id: String) -> Data? { try? Data(contentsOf: url(id)) }

    /// The size of a kept file, read from the folder without opening it.
    func size(_ id: String) -> Int64? {
        (try? FileManager.default.attributesOfItem(atPath: url(id).path)[.size] as? NSNumber)?.int64Value
    }

    /// Remove every file kept for one feature (it was discarded, or its record was thrown away).
    /// `keepingEntryFiles`: a file of an entry in a repeating group may still be named by another unsent write of the
    /// record, so it is left for the sweep, which deletes it once no write names it.
    /// `keepingHeld`: a held file belongs to an unfinished edit, never to a queued write, so discarding a write leaves it.
    /// `forgettingEditOf`: the record itself is gone, so the unfinished edit kept for this person goes with its files.
    func deleteAll(collectionId: String, dataLayerId: String, layerKey: String, globalId: String, keepingEntryFiles: Bool = false,
                   keepingHeld: Bool = false, forgettingEditOf scope: AccountScope? = nil) async {
        for b in (try? await db.blobs(collectionId: collectionId, dataLayerId: dataLayerId, layerKey: layerKey, globalId: globalId)) ?? [] {
            if keepingEntryFiles, (b.fieldKey ?? "").contains("[") { continue }
            if keepingHeld, b.state == BlobStates.held { continue }
            await delete(b.id)
        }
        if let scope, !keepingHeld {
            try? await db.deleteForm(id: EditDraft.key(scope: scope, collectionId: collectionId, dataLayerId: dataLayerId, layerKey: layerKey, globalId: globalId))
        }
    }

    /// At launch: a held form file whose draft and queued record are both gone belongs to nothing, and a file with no
    /// row (a day old or more) is left over from a crash between the two writes. Both are removed. Only held files, and only a week old
    /// (Android `staleHeld`): a file that is pending, uploading or failed is waiting for the drain, which sends the
    /// record first and deletes its queue row while the photos are still on the phone.
    func sweep(now: Date = Date()) async {
        // Photos held for an edit that the system killed are cleaned up only when the same record is edited again,
        // unless the launch takes them: a week old, so a restored edit keeps its own.
        let cutoff = ISO8601DateFormatter().string(from: now.addingTimeInterval(-7 * 24 * 3600))
        for id in (try? await db.orphanedFormBlobIds(before: cutoff)) ?? [] { await delete(id) }
        for id in (try? await db.orphanedHeldAttachmentIds(before: cutoff)) ?? [] { await delete(id) }
        await sweepRowlessFiles(now: now)
        // Video leftovers: recordings that never reached the store and the temporary copies a video makes.
        VideoPending.sweepTemporary(now: now)
    }

    /// Files that no row names. An error is never an empty list: when the rows or the folder cannot be read, nothing is
    /// removed. Nothing is removed either when there are no rows at all but the folder holds files (a database that was
    /// reset or restored looks exactly like that, and a photo is the one thing that cannot be made again). A file under a
    /// day old is left, because a capture writes the file first and its row second. A file a kept edit, a draft or a
    /// queued record still names is left too.
    private func sweepRowlessFiles(now: Date) async {
        let log = Logger(subsystem: "org.gratisgis.field", category: "sweep")
        guard let ids = try? await db.allBlobIds() else { log.notice("sweep skipped: the photo rows could not be read"); return }
        guard let texts = try? await db.keptTexts() else { log.notice("sweep skipped: the kept edits, drafts and queue could not be read"); return }
        guard let names = try? FileManager.default.contentsOfDirectory(atPath: dir.path) else { log.notice("sweep skipped: the photo folder could not be read"); return }
        let known = Set(ids)
        if known.isEmpty && !names.isEmpty { log.notice("sweep skipped: no photo rows but \(names.count) files in the folder"); return }
        for name in names where !known.contains(name) {
            let url = dir.appendingPathComponent(name)
            guard let values = try? url.resourceValues(forKeys: [.isRegularFileKey, .contentModificationDateKey]),
                  values.isRegularFile == true, let modified = values.contentModificationDate,
                  now.timeIntervalSince(modified) > Self.rowlessFileMinAge else { continue }
            if texts.contains(where: { $0.contains(name) }) { continue }
            try? FileManager.default.removeItem(at: url)
        }
    }

    /// How old a file with no row must be before the launch sweep takes it.
    static let rowlessFileMinAge: TimeInterval = 24 * 3600

    /// The person's delete of a picture still on the phone: the row and the file go unless a drain is sending it.
    /// False means it stays (being sent, or already sent): the caller shows it again.
    func deleteUnlessSending(_ id: String) async -> Bool {
        guard (try? await db.deleteBlobRowUnlessSending(id: id)) == true else { return false }
        try? FileManager.default.removeItem(at: url(id))
        return true
    }

    /// Remove the row and the file. Never throws: a file already gone is the outcome wanted.
    func delete(_ id: String) async {
        // The file goes only once its row has: a failed row delete leaves both, for the next try.
        do { try await db.deleteBlobRow(id: id) } catch { return }
        try? FileManager.default.removeItem(at: url(id))
    }
}

/// Camera and library pictures made small and upright before they are kept.
/// The time and position written in a picture's EXIF. Both optional.
struct PhotoMetadata: Equatable {
    var lat: Double?
    var lon: Double?
    var takenAt: Date?

    /// EXIF text carries no zone; the app writes and reads it as UTC, as Android does.
    static let exifTime: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "UTC")
        f.dateFormat = "yyyy:MM:dd HH:mm:ss"
        return f
    }()
}

/// The text burned into a stamped photo (time, accuracy, coordinates), as Android `PhotoStamp`.
enum PhotoStamp {
    static func lines(capturedAt: Date, fix: GpsFix?) -> [String] {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "UTC")
        f.dateFormat = "yyyy-MM-dd HH:mm:ss 'UTC'"
        var out = [f.string(from: capturedAt)]
        if let fix {
            out.append(String(format: "%.6f, %.6f", locale: Locale(identifier: "en_US_POSIX"), fix.lat, fix.lon))
            if let a = fix.accuracyM { out.append(String(format: "±%.0f m", locale: Locale(identifier: "en_US_POSIX"), a)) }
        }
        return out
    }

    /// Android's file name for a photo: UTC time and the first four characters of its id.
    static func fileName(at date: Date, id: String) -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "UTC")
        f.dateFormat = "yyyyMMdd-HHmmss"
        return "photo-\(f.string(from: date))-\(id.prefix(4).lowercased()).jpg"
    }
}

enum PhotoProcessing {
    static let maxEdge: CGFloat = 2048
    static let thumbnailEdge: CGFloat = 320

    /// JPEG bytes of the image, upright (EXIF orientation applied), at most `maxEdge` on the long side. Nil when the
    /// bytes are not an image the system can read.
    static func jpeg(from data: Data, maxEdge: CGFloat = maxEdge, quality: CGFloat = 0.85) -> Data? {
        jpeg(from: data, metadata: PhotoMetadata(), maxEdge: maxEdge, quality: quality)
    }

    /// As above, with the time and the position written into the file's EXIF (as Android does), and, when `stampLines`
    /// are given, burned into the bottom of the picture.
    static func jpeg(from data: Data, metadata: PhotoMetadata, stampLines: [String] = [], maxEdge: CGFloat = maxEdge, quality: CGFloat = 0.85) -> Data? {
        guard var image = downsample(data: data, maxEdge: maxEdge) else { return nil }
        if !stampLines.isEmpty { image = stamped(image, lines: stampLines) }
        let out = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(out, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
        var props: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: quality]
        if let t = metadata.takenAt { props[kCGImagePropertyExifDictionary] = [kCGImagePropertyExifDateTimeOriginal: PhotoMetadata.exifTime.string(from: t)] }
        if let lat = metadata.lat, let lon = metadata.lon {
            props[kCGImagePropertyGPSDictionary] = [
                kCGImagePropertyGPSLatitude: abs(lat), kCGImagePropertyGPSLatitudeRef: lat >= 0 ? "N" : "S",
                kCGImagePropertyGPSLongitude: abs(lon), kCGImagePropertyGPSLongitudeRef: lon >= 0 ? "E" : "W",
            ]
        }
        CGImageDestinationAddImage(dest, image, props as CFDictionary)
        return CGImageDestinationFinalize(dest) ? out as Data : nil
    }

    /// The time and position a picture already carries (a library pick keeps its own; the picker often removes the position).
    static func metadata(in data: Data) -> PhotoMetadata {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any] else { return PhotoMetadata() }
        var meta = PhotoMetadata()
        if let exif = props[kCGImagePropertyExifDictionary] as? [CFString: Any], let text = exif[kCGImagePropertyExifDateTimeOriginal] as? String {
            meta.takenAt = PhotoMetadata.exifTime.date(from: text.trimmingCharacters(in: .whitespaces))
        }
        if let gps = props[kCGImagePropertyGPSDictionary] as? [CFString: Any],
           let lat = gps[kCGImagePropertyGPSLatitude] as? Double, let lon = gps[kCGImagePropertyGPSLongitude] as? Double {
            meta.lat = (gps[kCGImagePropertyGPSLatitudeRef] as? String) == "S" ? -lat : lat
            meta.lon = (gps[kCGImagePropertyGPSLongitudeRef] as? String) == "W" ? -lon : lon
        }
        return meta
    }

    /// The text burned into a stamped picture: a dark band along the bottom with one line each.
    static func stamped(_ image: CGImage, lines: [String]) -> CGImage {
        let size = CGSize(width: image.width, height: image.height)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let rendered = UIGraphicsImageRenderer(size: size, format: format).image { ctx in
            UIImage(cgImage: image).draw(at: .zero)
            let fontSize = size.width / 40
            let pad = fontSize / 2
            let lineHeight = fontSize * 1.25
            let box = lineHeight * CGFloat(lines.count) + pad * 2
            UIColor(white: 0, alpha: 0.63).setFill()
            ctx.fill(CGRect(x: 0, y: size.height - box, width: size.width, height: box))
            let attrs: [NSAttributedString.Key: Any] = [.font: UIFont.systemFont(ofSize: fontSize), .foregroundColor: UIColor.white]
            for (i, line) in lines.enumerated() {
                (line as NSString).draw(at: CGPoint(x: pad, y: size.height - box + pad + lineHeight * CGFloat(i)), withAttributes: attrs)
            }
        }
        return rendered.cgImage ?? image
    }

    /// A small decoded image, off the full-size path: ImageIO reads only what it needs and applies the orientation.
    static func downsample(data: Data, maxEdge: CGFloat) -> CGImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary) else { return nil }
        return thumbnail(source, maxEdge: maxEdge)
    }

    static func downsample(url: URL, maxEdge: CGFloat) -> CGImage? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary) else { return nil }
        return thumbnail(source, maxEdge: maxEdge)
    }

    private static func thumbnail(_ source: CGImageSource, maxEdge: CGFloat) -> CGImage? {
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: maxEdge,
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }
}
