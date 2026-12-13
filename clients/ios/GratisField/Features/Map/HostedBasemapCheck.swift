// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Times each step of drawing a hosted basemap, on the phone, so a slow or black map can be read from one screenshot:
/// the sign-in token, the basemap list, the style, the archive's header, and its root directory. The requests go through
/// the same `PortalTileAuth` session the map uses, with the same Range headers a PMTiles source sends. The last tile
/// events the app logged are appended.
enum HostedBasemapCheck {
    /// One text line per step; the whole check is capped by each request's 30 second timeout.
    static func run(model: AppModel) async -> [String] {
        var out: [String] = []
        func ms(_ since: Date) -> String { "\(Int(Date().timeIntervalSince(since) * 1000)) ms" }

        var t = Date()
        let token = await model.tileToken()
        out.append("token: \(token == nil ? "none" : "ready") in \(ms(t))")
        guard let client = await model.client else { return out + ["not signed in to a portal"] }

        t = Date()
        guard let items = try? await client.listBasemaps(limit: 200) else { return out + ["basemap list failed after \(ms(t))"] }
        let options = MapDescriptors.basemapOptions(items: items, apiBase: client.apiBaseUrl)
        out.append("basemap list: \(options.count) in \(ms(t))")
        let withStyle = options.filter { $0.basemap.styleUrl != nil }
        // The one called hosted first, since that is the one that reads an archive from the portal.
        let preferred = withStyle.first(where: { $0.label.lowercased().contains("hosted") }) ?? withStyle.first
        guard let option = preferred, let styleUrl = option.basemap.styleUrl, let url = URL(string: styleUrl) else {
            return out + ["no basemap with a style"]
        }
        out.append("basemap tested: \(option.label)")

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [PortalTileAuth.self] + (config.protocolClasses ?? [])
        config.timeoutIntervalForRequest = 30
        let session = URLSession(configuration: config)
        defer { session.finishTasksAndInvalidate() }

        t = Date()
        guard let style = await fetch(session, url, range: nil) else { return out + ["style: no answer after \(ms(t))"] }
        out.append("style: \(style.status), \(style.data.count) bytes in \(ms(t))")
        guard let root = try? JSONSerialization.jsonObject(with: style.data) as? [String: Any],
              let sources = root["sources"] as? [String: Any],
              let source = sources.values.compactMap({ ($0 as? [String: Any])?["url"] as? String }).first
        else { return out + ["style has no archive source"] }
        let archiveText = source.hasPrefix("pmtiles://") ? String(source.dropFirst("pmtiles://".count)) : source
        guard let archive = URL(string: archiveText) else { return out + ["archive address unreadable: \(archiveText)"] }

        t = Date()
        guard let head = await fetch(session, archive, range: "bytes=0-126") else { return out + ["archive header: no answer after \(ms(t))"] }
        out.append("archive header: \(head.status), \(head.data.count) bytes, \(head.contentRange ?? "no Content-Range") in \(ms(t))")
        if head.data.count >= 24, head.status == 206 {
            func u64(_ at: Int) -> UInt64 {
                var value: UInt64 = 0
                for i in 0..<8 {
                    let byte = UInt64(head.data[head.data.startIndex + at + i])
                    value |= byte << UInt64(8 * i)
                }
                return value
            }
            let offset = u64(8), length = u64(16)
            t = Date()
            if length > 0, length < 4_000_000, let dir = await fetch(session, archive, range: "bytes=\(offset)-\(offset + length - 1)") {
                out.append("root directory: \(dir.status), \(dir.data.count) bytes in \(ms(t))")
            } else {
                out.append("root directory: no answer after \(ms(t))")
            }
        }
        out.append("recent tile events:")
        out += TileLog.recent(10).map { "  " + $0 }
        return out
    }

    private struct Answer { let status: Int; let data: Data; let contentRange: String? }

    private static func fetch(_ session: URLSession, _ url: URL, range: String?) async -> Answer? {
        var request = URLRequest(url: url)
        if let range { request.setValue(range, forHTTPHeaderField: "Range") }
        guard let (data, response) = try? await session.data(for: request), let http = response as? HTTPURLResponse else { return nil }
        return Answer(status: http.statusCode, data: data, contentRange: http.value(forHTTPHeaderField: "Content-Range"))
    }
}
