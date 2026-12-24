// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// A bar over the bottom of the app for a few seconds after a record is saved: "Saved" and Undo. Undo drops the record
/// only while it is still waiting in the queue; once it is on its way the bar says so and leaves it alone.
struct UndoCaptureBar: View {
    @EnvironmentObject private var app: AppModel
    @State private var tooLate = false

    var body: some View {
        Group {
            if let capture = app.lastCapture {
                VStack(alignment: .leading, spacing: Spacing.s4) {
                HStack(spacing: Spacing.s12) {
                    Text(tooLate ? "undo_capture_too_late" : "undo_capture_saved")
                        .font(FieldFont.secondary)
                        .foregroundStyle(Color.white)
                    if !tooLate {
                        Button("undo_capture_action") {
                            Task { if await app.undoLastCapture() == false { tooLate = true } }
                        }
                        .font(FieldFont.rowTitle)
                        .foregroundStyle(Color.white)
                        .accessibilityIdentifier("capture.undo_save")
                    }
                }
                if !capture.leftBlank.isEmpty, !tooLate {
                    Text(String(format: String(localized: "undo_capture_left_blank"), capture.leftBlank.joined(separator: ", ")))
                        .font(FieldFont.caption)
                        .foregroundStyle(Color.white)
                        .accessibilityIdentifier("capture.left_blank")
                }
                }
                .padding(.horizontal, Spacing.s16)
                .padding(.vertical, Spacing.s12)
                .background(Color.black.opacity(0.85), in: RoundedRectangle(cornerRadius: 12))
                // Above the map's Add and capture buttons along the bottom edge.
                .padding(.bottom, 104)
                .accessibilityIdentifier("capture.saved_bar")
                .accessibilityElement(children: .contain)
                .task(id: capture) {
                    tooLate = false
                    // The window runs from the save, so a screen rebuilt later shows nothing old.
                    let left = LastCapture.window - Date().timeIntervalSince(capture.at)
                    if left > 0 { try? await Task.sleep(nanoseconds: UInt64(left * 1_000_000_000)) }
                    if !Task.isCancelled, app.lastCapture == capture { app.lastCapture = nil }
                }
                .transition(.opacity)
            }
        }
        .animation(.default, value: app.lastCapture)
    }
}
