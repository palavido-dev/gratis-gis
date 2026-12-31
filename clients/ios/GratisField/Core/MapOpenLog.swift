// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation
import os

/// What happens while a map opens, written down so a map that never appears can be explained afterwards: when the
/// collection is read, when provisioning waits for the collection's lock and for how long, and when each step ends.
/// The lines go to the system log (category `map-open`). In a simulator UI test they are also appended to a file the
/// CI run uploads, next to the screenshots, so a failed run says where the app stopped.
enum MapOpenLog {
    private static let logger = Logger(subsystem: "org.gratisgis.field", category: "map-open")

    static func note(_ text: String) {
        logger.info("\(text, privacy: .public)")
        #if DEBUG
        guard UITestSeam.isActive else { return }
        let line = "\(stamp(Date())) \(text)\n"
        let url = URL(fileURLWithPath: "/tmp/gratisgis-ui-shots/app.log")
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        if let handle = try? FileHandle(forWritingTo: url) {
            handle.seekToEndOfFile(); handle.write(Data(line.utf8)); try? handle.close()
        } else {
            try? line.write(to: url, atomically: true, encoding: .utf8)
        }
        #endif
    }

    /// A line for Debug builds and the simulator tests only. The system log, and so Share diagnostics (its last 300 lines),
    /// must not fill with something that happens on every vertex and every frame.
    static func debugNote(_ text: String) {
        #if DEBUG
        note(text)
        #endif
    }

    /// The time of a line, to the millisecond, so a test can tell a delay of a second from none.
    static func stamp(_ date: Date) -> String {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f.string(from: date)
    }

    /// Milliseconds since `start`, for a line.
    static func ms(since start: Date) -> Int { Int(Date().timeIntervalSince(start) * 1000) }
}
