// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// The short confirmation `AppModel.showNotice` sets ("Draft saved"), over the bottom of whatever screen is showing.
/// VoiceOver hears it through the announcement the model posts, so the bar itself is not a second stop.
struct NoticeBar: View {
    @EnvironmentObject private var app: AppModel

    var body: some View {
        Group {
            if let text = app.notice {
                Text(verbatim: text)
                    .font(FieldFont.rowTitle)
                    .foregroundStyle(Color.white)
                    .padding(.horizontal, Spacing.s16)
                    .padding(.vertical, Spacing.s12)
                    .background(Color.black.opacity(0.85), in: RoundedRectangle(cornerRadius: 12))
                    // Above the map's Add and capture buttons along the bottom edge.
                    .padding(.bottom, 104)
                    .accessibilityIdentifier("app.notice")
                    .transition(.opacity)
            }
        }
        .animation(.default, value: app.notice)
        .allowsHitTesting(false)
    }
}
