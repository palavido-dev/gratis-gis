// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// The palette's contrast ratios, asserted, so a colour change cannot silently
/// make the app harder to read in sun. Same thresholds as the Android
/// ContrastTest: 7:1 for body text, 4.5:1 for secondary text and status text
/// on its own tint, 3:1 for the accent as an icon or a fill.
final class ThemeTests: XCTestCase {
    private func linear(_ v: Double) -> Double { v <= 0.03928 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4) }

    private func luminance(_ hex: UInt32) -> Double {
        let r = Double((hex >> 16) & 0xFF) / 255, g = Double((hex >> 8) & 0xFF) / 255, b = Double(hex & 0xFF) / 255
        return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
    }

    private func ratio(_ a: UInt32, _ b: UInt32) -> Double {
        let la = luminance(a), lb = luminance(b)
        return (max(la, lb) + 0.05) / (min(la, lb) + 0.05)
    }

    /// `fg` at `alpha` laid over `bg`, as one opaque colour.
    private func tint(_ fg: UInt32, over bg: UInt32, alpha: Double) -> UInt32 {
        func channel(_ shift: UInt32) -> UInt32 {
            let f = Double((fg >> shift) & 0xFF), b = Double((bg >> shift) & 0xFF)
            return UInt32((f * alpha + b * (1 - alpha)).rounded()) << shift
        }
        return channel(16) | channel(8) | channel(0)
    }

    private func check(_ name: String, _ c: ContourPalette) {
        for bg in [c.surface0, c.surface1, c.surface2] {
            XCTAssertGreaterThanOrEqual(ratio(c.ink, bg), 7.0, "\(name) ink on \(String(bg, radix: 16))")
            XCTAssertGreaterThanOrEqual(ratio(c.muted, bg), 4.5, "\(name) muted on \(String(bg, radix: 16))")
        }
        let statuses: [(String, UInt32)] = [("success", c.success), ("warn", c.warn), ("danger", c.danger), ("info", c.info)]
        for (label, fg) in statuses {
            XCTAssertGreaterThanOrEqual(ratio(fg, c.surface1), 4.5, "\(name) \(label) on surface1")
            let t = tint(fg, over: c.surface1, alpha: c.tintAlpha)
            XCTAssertGreaterThanOrEqual(ratio(fg, t), 4.5, "\(name) \(label) on its tint")
        }
        XCTAssertGreaterThanOrEqual(ratio(c.accentInk, c.accent), 4.5, "\(name) accent ink on accent")
        XCTAssertGreaterThanOrEqual(ratio(c.accent, c.surface1), 4.5, "\(name) accent on surface1")
        XCTAssertGreaterThanOrEqual(ratio(c.accent, c.surface0), 3.0, "\(name) accent on surface0")
        XCTAssertGreaterThanOrEqual(ratio(c.accent, c.surface2), 3.0, "\(name) accent on surface2")
    }

    func testLightPaletteReadsOutdoors() { check("light", .light) }
    func testDarkPaletteReadsOutdoors() { check("dark", .dark) }

    func testSpacingIsOnTheScale() {
        let scale: [CGFloat] = [4, 8, 12, 16, 24, 32, 48, 64]
        XCTAssertEqual([Spacing.s4, Spacing.s8, Spacing.s12, Spacing.s16, Spacing.s24, Spacing.s32, Spacing.s48, Spacing.s64], scale)
        XCTAssertGreaterThanOrEqual(Spacing.touchTarget, 44)
        XCTAssertEqual(Spacing.commitButton, 56)
    }
}
