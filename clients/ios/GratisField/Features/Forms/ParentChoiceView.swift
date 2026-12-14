// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// Asks which parent a placed record belongs to when its location does not decide it: the point is in no parent, in
/// several, or it moved out of its parent. Never guesses. With `currentLabel`, a moved point can keep that parent.
struct ParentChoiceView: View {
    let parentName: String
    let choice: ParentChoice
    var currentLabel: String?
    let onPick: (ParentCandidate) -> Void
    let onKeepCurrent: () -> Void
    let onCancel: () -> Void

    private var moved: Bool { choice.reason == .moved }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    ForEach(Array(choice.candidates.enumerated()), id: \.offset) { _, c in
                        Button { onPick(c) } label: {
                            HStack {
                                Text(moved ? String(format: String(localized: "parent_choice_now_inside"), c.label) : c.label)
                                Spacer()
                                if let d = c.distanceM { Text(ParentChoices.distanceText(d)).foregroundStyle(.secondary) }
                            }
                        }
                        .accessibilityIdentifier("parentChoice.pick")
                    }
                } header: { Text(explanation).textCase(nil) }
                if moved {
                    Section {
                        Button(currentLabel.map { String(format: String(localized: "parent_choice_keep"), $0) }
                               ?? String(localized: "parent_choice_keep_current"), action: onKeepCurrent)
                            .accessibilityIdentifier("parentChoice.keep")
                    }
                }
            }
            .navigationTitle(String(format: String(localized: "parent_choice_title"), parentName))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(String(localized: "parent_choice_back"), action: onCancel).accessibilityIdentifier("parentChoice.back")
                }
            }
        }
    }

    private var explanation: String {
        switch choice.reason {
        case .several: return String(format: String(localized: "parent_choice_several"), parentName)
        case .moved: return String(format: String(localized: "parent_choice_moved"), parentName)
        case .none: return String(format: String(localized: "parent_choice_none"), parentName)
        }
    }
}
