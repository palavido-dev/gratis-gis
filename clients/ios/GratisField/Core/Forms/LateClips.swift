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
