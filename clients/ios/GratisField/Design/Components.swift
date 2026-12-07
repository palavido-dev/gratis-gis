// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// The shared kit, the same parts as the Android `Components.kt`: 48pt targets,
/// 56pt for the actions used on every record, 13pt the smallest text, status
/// carried by an icon and a word as well as a colour.

/// What a chip or banner is saying. Colour is never the only signal: callers
/// pair a tone with an icon and a word.
enum FieldTone {
    case neutral, success, warn, danger, info

    var text: Color {
        switch self {
        case .neutral: return Contour.ink
        case .success: return Contour.success
        case .warn: return Contour.warn
        case .danger: return Contour.danger
        case .info: return Contour.info
        }
    }

    /// An opaque-looking tint of the status colour over the surface.
    var fill: Color {
        self == .neutral ? Contour.surface2 : text.opacity(0.12)
    }

    var border: Color {
        self == .neutral ? Contour.border : text.opacity(0.4)
    }
}

/// The one filled action on a screen: Submit, Next, Add Point. 56pt tall.
struct PrimaryButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(FieldFont.rowTitle)
            .foregroundStyle(Contour.accentInk)
            .frame(maxWidth: .infinity, minHeight: Spacing.commitButton)
            .padding(.horizontal, 20)
            .background(Contour.accent.opacity(isEnabled ? (configuration.isPressed ? 0.85 : 1) : 0.4),
                        in: RoundedRectangle(cornerRadius: Radius.md))
    }
}

/// An outlined action beside a primary one: Back, Save draft, Update. 56pt tall.
struct SecondaryButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(FieldFont.rowTitle)
            .foregroundStyle(Contour.accent.opacity(isEnabled ? 1 : 0.4))
            .frame(maxWidth: .infinity, minHeight: Spacing.commitButton)
            .padding(.horizontal, 20)
            .background(configuration.isPressed ? Contour.surface2 : Color.clear,
                        in: RoundedRectangle(cornerRadius: Radius.md))
            .overlay(RoundedRectangle(cornerRadius: Radius.md).stroke(Contour.border, lineWidth: 1.5))
    }
}

/// An outlined action that throws something away: Discard, Sign out, Remove.
/// Always confirmed by the caller.
struct DangerButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(FieldFont.rowTitle)
            .foregroundStyle(Contour.danger)
            .frame(maxWidth: .infinity, minHeight: Spacing.commitButton)
            .padding(.horizontal, 20)
            .background(configuration.isPressed ? Contour.danger.opacity(0.12) : Color.clear,
                        in: RoundedRectangle(cornerRadius: Radius.md))
            .overlay(RoundedRectangle(cornerRadius: Radius.md).stroke(Contour.danger, lineWidth: 1.5))
    }
}

/// A message bar: an icon, a sentence, an optional action. Offline notices,
/// warnings, errors.
struct Banner<Action: View>: View {
    let text: LocalizedStringKey
    let tone: FieldTone
    let systemImage: String
    var verbatim: String? = nil
    @ViewBuilder var action: () -> Action

    var body: some View {
        HStack(spacing: Spacing.s12) {
            Image(systemName: systemImage).foregroundStyle(tone.text).accessibilityHidden(true)
            Group {
                if let verbatim { Text(verbatim: verbatim) } else { Text(text) }
            }
            .font(FieldFont.secondary).foregroundStyle(Contour.ink)
            .frame(maxWidth: .infinity, alignment: .leading)
            action()
        }
        .padding(Spacing.s12)
        .background(tone.fill, in: RoundedRectangle(cornerRadius: Radius.lg))
        .overlay(RoundedRectangle(cornerRadius: Radius.lg).stroke(tone.border, lineWidth: 1))
        .accessibilityElement(children: .combine)
    }
}

extension Banner where Action == EmptyView {
    /// Runtime text (server or system errors): shown as is, never looked up as a string key.
    init(verbatim text: String, tone: FieldTone, systemImage: String) {
        self.init(text: LocalizedStringKey(""), tone: tone, systemImage: systemImage, verbatim: text) { EmptyView() }
    }

    init(_ text: LocalizedStringKey, tone: FieldTone, systemImage: String) {
        self.init(text: text, tone: tone, systemImage: systemImage) { EmptyView() }
    }
}

/// A small status pill: an icon and a word, tinted by tone.
struct StatusChip: View {
    let text: LocalizedStringKey
    let tone: FieldTone
    var systemImage: String?

    var body: some View {
        HStack(spacing: Spacing.s4) {
            if let systemImage { Image(systemName: systemImage).accessibilityHidden(true) }
            Text(text)
        }
        .font(FieldFont.caption.weight(.medium))
        .foregroundStyle(tone.text)
        .padding(.horizontal, Spacing.s8).padding(.vertical, Spacing.s4)
        .background(tone.fill, in: Capsule())
        .overlay(Capsule().stroke(tone.border, lineWidth: 1))
    }
}

/// A row in a list, as in the PWA catalog: a title (two lines at most), a meta
/// line, and a chevron when it opens something. At least 72pt tall.
struct FieldListRow: View {
    let title: String
    var meta: String?
    var showsChevron = true

    var body: some View {
        HStack(spacing: Spacing.s16) {
            VStack(alignment: .leading, spacing: Spacing.s4) {
                Text(title).font(FieldFont.rowTitle).foregroundStyle(Contour.ink).lineLimit(2)
                if let meta { Text(meta).font(FieldFont.secondary).foregroundStyle(Contour.muted) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if showsChevron {
                Image(systemName: "chevron.right").foregroundStyle(Contour.muted).accessibilityHidden(true)
            }
        }
        .padding(.horizontal, Spacing.gutter).padding(.vertical, Spacing.s12)
        .frame(minHeight: 72)
        .contentShape(Rectangle())
    }
}
