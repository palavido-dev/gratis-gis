// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// A recording that finishes after the form of its record was closed (Android `LateClips`). The record's stored draft
/// (a new record) or kept edit (an edit) takes the clip, so reopening the record shows it. With nowhere to put it the
/// clip is removed and the person is told; after a sign-out it stays with its account like that account's other held
/// files. A clip never goes to another record or question than the one it started on. When the same record has been
/// reopened meanwhile, the open form takes the clip itself (`OpenRecords`), never the stored draft behind it, where the
/// open form's next save would overwrite it.
enum LateClips {
    /// How many entries each repeating group on `path` held in `response` right now. Empty for a question outside any entry.
    static func entryCounts(_ response: JSONObject, path: String) -> [String: Int] {
        guard let steps = ResponsePath.parse(path) else { return [:] }
        var out: [String: Int] = [:]
        var prefix = ""
        for step in steps {
            if let index = step.index {
                let group = prefix + step.id
                out[group] = ResponsePath.entryCount(response, group)
                prefix = "\(group)[\(index)]."
            } else {
                prefix += step.id
            }
        }
        return out
    }

    /// The id of the entry on each group of `path` in `ids`, by group path: what a recording remembers of where it began.
    static func entryKeys(_ ids: [String: [String]], path: String) -> [String: String] {
        guard let steps = ResponsePath.parse(path) else { return [:] }
        var out: [String: String] = [:]
        var prefix = ""
        for step in steps {
            if let index = step.index {
                let group = prefix + step.id
                if let id = EntryIds.idAt(ids, group, index) { out[group] = id }
                prefix = "\(group)[\(index)]."
            } else {
                prefix += step.id
            }
        }
        return out
    }

    /// Where a clip can go in answers. `gone`: its entry is no longer there. `unproven`: the entry cannot be told apart.
    enum ClipResult: Equatable {
        case put(JSONObject)
        case gone
        case unproven
    }

    /// Put `blobId` into `answers` for the question at `path`. A question inside an entry is found by the entry's id in
    /// `storedIds` (the ids kept beside the answers), wherever the entry is now. When the stored answers have no ids the
    /// entry cannot be told from another one, so nothing is guessed: `unproven`, and the file stays. When the ids are there
    /// and the entry's is not, the entry was removed: `gone`. A recording made without ids (a test, or an older build) falls
    /// back to the count rule of `withClip`.
    static func place(_ answers: JSONObject, storedIds: [String: [String]], path: String, counts: [String: Int],
                      entryKeys: [String: String], blobId: String) -> ClipResult {
        if !path.contains("[") || entryKeys.isEmpty {
            return withClip(answers, path: path, counts: counts, blobId: blobId).map { .put($0) } ?? .gone
        }
        switch resolve(answers, storedIds: storedIds, path: path, entryKeys: entryKeys) {
        case .gone: return .gone
        case .unproven: return .unproven
        case .at(let now):
            let have = AnswerCodec.toBlobIds(ResponsePath.get(answers, now))
            if have.contains(blobId) { return .put(answers) }
            let next = ResponsePath.set(answers, now, AnswerCodec.fromBlobIds(have + [blobId]))
            return AnswerCodec.toBlobIds(ResponsePath.get(next, now)).contains(blobId) ? .put(next) : .gone
        }
    }

    /// Where a clip goes in stored answers (a draft or a kept edit). Only ids of the recording's own family (the same
    /// lineage token) can say its entry was removed. No ids, or ids of another family (an older draft, or one stored by
    /// another opening), prove nothing: `unproven`, and the file stays.
    static func placeStored(_ answers: JSONObject, storedIds: [String: [String]], storedLineage: String?, lineage: String?, path: String,
                            counts: [String: Int], entryKeys: [String: String], blobId: String) -> ClipResult {
        if !path.contains("[") || entryKeys.isEmpty {
            return place(answers, storedIds: storedIds, path: path, counts: counts, entryKeys: entryKeys, blobId: blobId)
        }
        guard let lineage, lineage == storedLineage else { return .unproven }
        return place(answers, storedIds: storedIds, path: path, counts: counts, entryKeys: entryKeys, blobId: blobId)
    }

    /// Where a clip goes in the form that is open now. When this form's ids are of the recording's own family (the same
    /// lineage token: the same opening, or an opening that read that opening's stored ids) the entry is found by id, and
    /// only then can it be gone. Ids of another family prove nothing about an entry the recording knew, so the clip goes
    /// in by position only when this opening made its ids (it loaded none: an opening that loaded stored ids means an
    /// earlier opening saved the record, maybe with entries swapped), no entry was added or removed in this opening and
    /// each group has the number of entries it had when the recording began; otherwise it is `unproven` and the file stays.
    static func placeInOpen(_ snap: FormSnapshot, path: String, counts: [String: Int], entryKeys: [String: String], lineage: String?,
                            blobId: String) -> ClipResult {
        if !path.contains("[") || entryKeys.isEmpty || (lineage != nil && lineage == snap.entryLineage) {
            return place(snap.response, storedIds: snap.entryIds, path: path, counts: counts, entryKeys: entryKeys, blobId: blobId)
        }
        if snap.entryIdsLoaded || snap.entriesChanged || counts.isEmpty { return .unproven }
        for (group, count) in counts where ResponsePath.entryCount(snap.response, group) != count { return .unproven }
        return place(snap.response, storedIds: [:], path: path, counts: counts, entryKeys: [:], blobId: blobId)
    }

    /// Where a question's path points now.
    enum Resolved: Equatable {
        case at(String)
        case gone
        case unproven
    }

    /// The path of the question at `path` as it is now in `answers`, finding each entry on it by its id in `storedIds`
    /// (see `place`). A path with no entry on it, or a recording made without ids, stays as it is.
    static func resolve(_ answers: JSONObject, storedIds: [String: [String]], path: String, entryKeys: [String: String]) -> Resolved {
        if !path.contains("[") || entryKeys.isEmpty { return .at(path) }
        if storedIds.isEmpty { return .unproven }
        guard let steps = ResponsePath.parse(path) else { return .gone }
        var then = ""   // the path as it was when the recording began
        var now = ""    // the same path in the answers now
        for step in steps {
            guard let index = step.index else { now += step.id; continue }
            let group = then + step.id
            guard let id = entryKeys[group] else { return .unproven }
            let here = now + step.id
            guard let list = storedIds[here] else { return .gone }
            // Ids that do not match the entries there are cannot be trusted to name one.
            if list.count != ResponsePath.entryCount(answers, here) { return .unproven }
            guard let at = list.firstIndex(of: id) else { return .gone }
            then = "\(group)[\(index)]."
            now = "\(here)[\(at)]."
        }
        return .at(now)
    }

    /// `answers` with `blobId` added to the question's answer, or nil when it must not go in: a question inside an entry
    /// of a repeating group only when every group on its path still has the number of entries it had when the recording
    /// started (an index alone can point at another entry once one was removed).
    static func withClip(_ answers: JSONObject, path: String, counts: [String: Int], blobId: String) -> JSONObject? {
        for (group, count) in counts where ResponsePath.entryCount(answers, group) != count { return nil }
        let have = AnswerCodec.toBlobIds(ResponsePath.get(answers, path))
        if have.contains(blobId) { return answers }
        let next = ResponsePath.set(answers, path, AnswerCodec.fromBlobIds(have + [blobId]))
        // A path that leads nowhere changes nothing: then the clip has not been put anywhere.
        return AnswerCodec.toBlobIds(ResponsePath.get(next, path)).contains(blobId) ? next : nil
    }
}

/// The forms that are open now, by record, so a clip that finishes after its form was left can go to the same record's
/// form if it was reopened meanwhile.
@MainActor
final class OpenRecords {
    static let shared = OpenRecords()

    private struct Entry { weak var model: FormCaptureModel? }
    private var open: [String: Entry] = [:]

    nonisolated static func key(collectionId: String, dataLayerId: String, layerKey: String, globalId: String) -> String {
        "\(collectionId)/\(dataLayerId)/\(layerKey)/\(globalId)"
    }

    func register(_ key: String, _ model: FormCaptureModel) { open[key] = Entry(model: model) }

    func unregister(_ key: String, _ model: FormCaptureModel) {
        if open[key]?.model === model { open[key] = nil }
    }

    func model(for key: String) -> FormCaptureModel? { open[key]?.model }

    // MARK: clips still being saved

    private var saving: [String: Int] = [:]

    /// A recording of this record has stopped and is being saved. Every start is paired with an end.
    func clipStarted(_ key: String) { saving[key, default: 0] += 1 }

    func clipEnded(_ key: String) {
        let left = (saving[key] ?? 1) - 1
        saving[key] = left > 0 ? left : nil
    }

    /// Wait until no clip of this record is being saved, for at most `seconds`. A form calls this before it leaves or
    /// submits, so a clip just recorded arrives in an open form (Android `awaitShots`).
    func pendingClips(_ key: String) -> Int { saving[key] ?? 0 }

    func awaitClips(_ key: String, seconds: Double = 10) async {
        let deadline = Date().addingTimeInterval(seconds)
        while (saving[key] ?? 0) > 0, Date() < deadline { try? await Task.sleep(nanoseconds: 50_000_000) }
    }
}
