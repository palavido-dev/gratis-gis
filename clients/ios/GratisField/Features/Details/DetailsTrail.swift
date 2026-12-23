// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// The records a details sheet was reached through, nearest last: a sample opened from its visit, opened from its site is
/// Site, Visit. Back goes one step up and keeps the rest, so Sample, Back to Visit, Back to Site works (Android nests
/// `FeatureRef.parent` the same way).
struct DetailsTrail: Equatable {
    struct Step: Equatable {
        let layerId: String
        let globalId: String
        let title: String
    }

    var steps: [Step] = []

    static let empty = DetailsTrail()

    /// The trail for a related record opened from `step`.
    func opening(from step: Step) -> DetailsTrail { DetailsTrail(steps: steps + [step]) }

    /// The record Back goes to, and the trail that record is shown with; nil at the top.
    var back: (step: Step, rest: DetailsTrail)? {
        guard let last = steps.last else { return nil }
        return (last, DetailsTrail(steps: Array(steps.dropLast())))
    }

    /// Back's label: the parent's title.
    var parentTitle: String? { steps.last?.title }
}
