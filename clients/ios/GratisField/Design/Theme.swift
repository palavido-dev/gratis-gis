// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI
import UIKit

/// The field palette, the same values as the Android app's `ContourColors`
/// (clients/android core/design Color.kt), which are the PWA's `.field-theme`:
/// grey with no blue cast, pure black behind dark content, one saturated teal
/// for everything tappable. Two deliberate differences from the PWA, both for
/// sunlight: secondary text is darker and borders a step stronger.
///
/// Hex values are plain integers so the contrast tests can compute from them.
struct ContourPalette {
    let surface0, surface1, surface2: UInt32
    let ink, muted, accent, accentInk: UInt32
    let success, warn, danger, info: UInt32
    let border, contour, index: UInt32
    let tintAlpha: Double

    static let light = ContourPalette(
        surface0: 0xF2F2F7, surface1: 0xFFFFFF, surface2: 0xE5E5EA,
        ink: 0x000000, muted: 0x55555C, accent: 0x0B7A71, accentInk: 0xFFFFFF,
        success: 0x20654B, warn: 0x915612, danger: 0x9F232D, info: 0x185C81,
        border: 0xC6C6C8, contour: 0x8A5E38, index: 0x36404E, tintAlpha: 0.12)

    static let dark = ContourPalette(
        surface0: 0x000000, surface1: 0x1C1C1E, surface2: 0x2C2C2E,
        ink: 0xFFFFFF, muted: 0xA1A1A8, accent: 0x14B8A6, accentInk: 0x000000,
        success: 0x79C3A5, warn: 0xE7B15F, danger: 0xE28389, info: 0x79BDE2,
        border: 0x38383A, contour: 0xD1B594, index: 0xC3CBD5, tintAlpha: 0.15)
}

extension UIColor {
    convenience init(hex: UInt32, alpha: Double = 1) {
        self.init(red: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255,
                  blue: CGFloat(hex & 0xFF) / 255, alpha: alpha)
    }
}

/// Light and dark values behind one `Color`, resolved by the system trait.
private func dynamic(_ light: UInt32, _ dark: UInt32) -> Color {
    Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? UIColor(hex: dark) : UIColor(hex: light) })
}

/// Colour tokens. Use these, not literals, so web, Android and iOS agree.
enum Contour {
    static let surface0 = dynamic(ContourPalette.light.surface0, ContourPalette.dark.surface0)
    static let surface1 = dynamic(ContourPalette.light.surface1, ContourPalette.dark.surface1)
    static let surface2 = dynamic(ContourPalette.light.surface2, ContourPalette.dark.surface2)
    static let ink = dynamic(ContourPalette.light.ink, ContourPalette.dark.ink)
    static let muted = dynamic(ContourPalette.light.muted, ContourPalette.dark.muted)
    static let accent = dynamic(ContourPalette.light.accent, ContourPalette.dark.accent)
    static let accentInk = dynamic(ContourPalette.light.accentInk, ContourPalette.dark.accentInk)
    static let success = dynamic(ContourPalette.light.success, ContourPalette.dark.success)
    static let warn = dynamic(ContourPalette.light.warn, ContourPalette.dark.warn)
    static let danger = dynamic(ContourPalette.light.danger, ContourPalette.dark.danger)
    static let info = dynamic(ContourPalette.light.info, ContourPalette.dark.info)
    static let border = dynamic(ContourPalette.light.border, ContourPalette.dark.border)
    static let contour = dynamic(ContourPalette.light.contour, ContourPalette.dark.contour)
    static let index = dynamic(ContourPalette.light.index, ContourPalette.dark.index)
}

/// The spacing scale: 4, 8, 12, 16, 24, 32, 48, 64. No freelance values.
enum Spacing {
    static let s4: CGFloat = 4
    static let s8: CGFloat = 8
    static let s12: CGFloat = 12
    static let s16: CGFloat = 16
    static let s24: CGFloat = 24
    static let s32: CGFloat = 32
    static let s48: CGFloat = 48
    static let s64: CGFloat = 64
    /// Screen gutter.
    static let gutter: CGFloat = 16
    /// Space between neighbouring tap targets, so a gloved thumb does not hit the wrong one.
    static let tapGap: CGFloat = 8
    /// Minimum touch target everywhere.
    static let touchTarget: CGFloat = 48
    /// Actions used on every record: Submit, Next, Add Point.
    static let commitButton: CGFloat = 56
    /// The Add button and the map's round controls.
    static let fab: CGFloat = 56
}

/// Radii: sm 4, md 8 (buttons, inputs), lg 12 (cards), xl 16 (sheets).
enum Radius {
    static let sm: CGFloat = 4
    static let md: CGFloat = 8
    static let lg: CGFloat = 12
    static let xl: CGFloat = 16
}

/// The type ladder. The Android app and the PWA use 13, 15, 17, 22, 28, 34, which
/// are exactly iOS's own text styles at the default size, so these map onto
/// them and Dynamic Type scales them for free. Nothing is smaller than 13 and
/// nothing is a thin weight.
enum FieldFont {
    static let display = Font.largeTitle.weight(.bold)      // 34, Collections title
    static let headline = Font.title.weight(.bold)          // 28, screen titles
    static let title = Font.title2.weight(.semibold)        // 22, section and page titles
    static let rowTitle = Font.headline                     // 17 semibold: row title, buttons
    static let body = Font.body                             // 17: form values, paragraphs
    static let label = Font.subheadline.weight(.semibold)   // 15 semibold: field labels
    static let secondary = Font.subheadline                 // 15: secondary lines
    static let caption = Font.footnote                      // 13: captions, helper text, chips
    /// Coordinates, accuracy and counts: tabular figures so numbers do not jitter as they update.
    static let mono = Font.system(.subheadline, design: .monospaced).weight(.medium).monospacedDigit()
}
