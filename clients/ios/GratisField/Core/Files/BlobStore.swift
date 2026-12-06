// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation
import ImageIO
import UIKit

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

    func data(_ id: String) -> Data? { try? Data(contentsOf: url(id)) }

    /// Remove the row and the file. Never throws: a file already gone is the outcome wanted.
    func delete(_ id: String) async {
        try? await db.deleteBlobRow(id: id)
        try? FileManager.default.removeItem(at: url(id))
    }
}

/// Camera and library pictures made small and upright before they are kept.
enum PhotoProcessing {
    static let maxEdge: CGFloat = 2048
    static let thumbnailEdge: CGFloat = 320

    /// JPEG bytes of the image, upright (EXIF orientation applied), at most `maxEdge` on the long side. Nil when the
    /// bytes are not an image the system can read.
    static func jpeg(from data: Data, maxEdge: CGFloat = maxEdge, quality: CGFloat = 0.85) -> Data? {
        guard let image = downsample(data: data, maxEdge: maxEdge) else { return nil }
        return UIImage(cgImage: image).jpegData(compressionQuality: quality)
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
