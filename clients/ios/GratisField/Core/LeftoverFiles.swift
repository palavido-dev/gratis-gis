// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// One file found in the app's photo or offline-map folders.
struct DiskFile: Equatable {
    var path: String
    var bytes: Int64
    var modified: Date
}

/// How many files nothing names, and how much room they take. Report only: nothing here deletes anything.
struct LeftoverReport: Equatable {
    var count: Int
    var bytes: Int64
}

/// Counts files that no record names, so a person (and a support person) can see whether they exist at all and how big they
/// are. Step one of the leftover-files plan: it looks and reports, and has no code that removes a file. Mirrors Android
/// `LeftoverFiles`.
///
/// A file counts only if all of these hold, and any doubt means it does not count:
/// no row names its path; for a photo, its id appears in no kept edit, draft or queued row; and it is old enough that it
/// cannot belong to a capture or download in progress (7 days, or 1 day for a `.part` file).
/// When any part of the database cannot be read the answer is nil ("not checked"), never a smaller number.
enum LeftoverFiles {
    static let oldInterval: TimeInterval = 7 * 24 * 3600
    static let oldPartInterval: TimeInterval = 24 * 3600

    /// The pure part, for tests. `photos` and `packages` are the files on disk, `namedPaths` the paths rows name, and
    /// `texts` every kept edit, draft and queued row's text. A photo's name is its id.
    static func count(photos: [DiskFile], packages: [DiskFile], namedPaths: Set<String>, texts: [String], now: Date) -> LeftoverReport {
        var n = 0
        var bytes: Int64 = 0
        for f in photos {
            if now.timeIntervalSince(f.modified) < oldInterval { continue }
            if namedPaths.contains(f.path) { continue }
            let id = URL(fileURLWithPath: f.path).deletingPathExtension().lastPathComponent
            if id.isEmpty || texts.contains(where: { $0.contains(id) }) { continue }
            n += 1; bytes += f.bytes
        }
        for f in packages {
            let limit = f.path.hasSuffix(".part") ? oldPartInterval : oldInterval
            if now.timeIntervalSince(f.modified) < limit { continue }
            if namedPaths.contains(f.path) { continue }
            n += 1; bytes += f.bytes
        }
        return LeftoverReport(count: n, bytes: bytes)
    }

    /// Looks at the folders and the database. Nil when anything could not be read.
    static func scan(db: FieldDatabase, supportDir: URL, now: Date = Date()) async -> LeftoverReport? {
        do {
            let blobIds = try await db.allBlobIds()
            let packages = try await db.allPackages()
            let texts = try await db.keptTexts()
            var named = Set<String>()
            for id in blobIds { named.insert(canonical(supportDir.appendingPathComponent("blobs/" + id).path)) }
            for p in packages { named.insert(canonical(p.fileURL(in: supportDir).path)) }
            guard let photos = list(supportDir.appendingPathComponent("blobs", isDirectory: true)),
                  let maps = list(supportDir.appendingPathComponent("packages", isDirectory: true)) else { return nil }
            return count(photos: photos, packages: maps, namedPaths: named, texts: texts, now: now)
        } catch {
            return nil
        }
    }

    /// Every file below `root` with its canonical path. A folder that does not exist is empty; one that cannot be listed is nil.
    private static func list(_ root: URL) -> [DiskFile]? {
        let fm = FileManager.default
        guard fm.fileExists(atPath: root.path) else { return [] }
        var failed = false
        guard let walker = fm.enumerator(at: root, includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey],
                                         options: [], errorHandler: { _, _ in failed = true; return false }) else { return nil }
        var out: [DiskFile] = []
        for case let url as URL in walker {
            guard let v = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey]) else { failed = true; continue }
            if v.isRegularFile == true {
                out.append(DiskFile(path: canonical(url.path), bytes: Int64(v.fileSize ?? 0), modified: v.contentModificationDate ?? Date()))
            }
        }
        return failed ? nil : out
    }

    private static func canonical(_ path: String) -> String { URL(fileURLWithPath: path).resolvingSymlinksInPath().path }
}
