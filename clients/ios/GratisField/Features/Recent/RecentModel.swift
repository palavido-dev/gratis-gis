// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Where a saved feature is on its way to the portal (Android `RecentState`).
enum RecentState: Equatable { case waiting, sending, photos, failed, sent }

/// One line of the Saved today and My submissions lists.
struct RecentRow: Identifiable, Equatable {
    let id: String
    let dataLayerId: String
    let layerKey: String
    let globalId: String
    let layerLabel: String
    /// insert, update or delete.
    let op: String
    let at: Date
    let lat: Double?
    let lon: Double?
    let state: RecentState
    /// A name for the record from its own answers (the details sheet's title rule); nil when none reads as a name.
    var title: String? = nil
}

/// The rules behind both lists, pure so they test without a database. Mirrors Android's `RecentModel`.
enum RecentModel {
    /// Midnight at the start of the local day `now` falls in.
    static func startOfToday(_ now: Date, calendar: Calendar = .current) -> Date { calendar.startOfDay(for: now) }

    /// The state of one feature from its queue rows and files: the worst one wins; none left means it was sent.
    static func stateOf(_ rows: [QueueRecord], photos: [BlobRecord] = []) -> RecentState {
        if rows.contains(where: { $0.syncStatus == "failed" || $0.syncStatus == "rejected" }) { return .failed }
        if photos.contains(where: { $0.state == BlobStates.failed || $0.state == BlobStates.rejected }) { return .failed }
        if rows.contains(where: { $0.syncStatus == "syncing" }) { return .sending }
        if rows.contains(where: { $0.syncStatus == "pending" }) { return .waiting }
        // The record is there but its photos are still on the phone.
        if photos.contains(where: { $0.state == BlobStates.pending || $0.state == BlobStates.uploading }) { return .photos }
        return .sent
    }

    /// `saved` as rows: only this account's own, not before `since`, each with the state its queue rows and files give
    /// it, newest first. `labels` maps `dataLayerId/layerKey` to the layer's name.
    static func rows(saved: [SubmissionRecord], queue: [QueueRecord], blobs: [BlobRecord], labels: [String: String],
                     scope: AccountScope, since: Date) -> [RecentRow] {
        func key(_ d: String, _ l: String, _ g: String) -> String { "\(d)|\(l)|\(g)" }
        let byFeature = Dictionary(grouping: queue.filter { scope.ownsQueueRow($0) }) { key($0.dataLayerId, $0.layerKey, $0.globalId) }
        let photosOf = Dictionary(grouping: blobs.filter { scope.ownsBlob($0) }) { key($0.dataLayerId, $0.layerKey, $0.globalId) }
        return saved
            .filter { scope.ownsSubmission($0) }
            .compactMap { s -> RecentRow? in
                guard let at = SubmissionRecord.stampDate(s.at), at >= since else { return nil }
                let k = key(s.dataLayerId, s.layerKey, s.globalId)
                return RecentRow(id: s.id, dataLayerId: s.dataLayerId, layerKey: s.layerKey, globalId: s.globalId,
                                 layerLabel: labels["\(s.dataLayerId)/\(s.layerKey)"] ?? s.layerKey, op: s.op, at: at,
                                 lat: s.lat, lon: s.lon, state: stateOf(byFeature[k] ?? [], photos: photosOf[k] ?? []))
            }
            .sorted { $0.at > $1.at }
    }

    /// The rows grouped by local day, newest day first, for the My submissions list.
    static func byDay(_ rows: [RecentRow], calendar: Calendar = .current) -> [(day: Date, rows: [RecentRow])] {
        let groups = Dictionary(grouping: rows) { calendar.startOfDay(for: $0.at) }
        return groups.keys.sorted(by: >).map { ($0, groups[$0] ?? []) }
    }
}
