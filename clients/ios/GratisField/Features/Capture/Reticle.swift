// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// The crosshair over the map, as Android draws it: a white outer ring, an accent ring and dot, and four ticks, 72 pt
/// across. The white ring and a dark edge on it keep it readable on light and dark basemaps alike. Never takes touches.
struct Reticle: View {
    var snapped = false

    /// Magenta while the pin would snap to a feature (Android `SnapMarker`).
    static let snapColour = Color(red: 0xD9 / 255, green: 0x46 / 255, blue: 0xEF / 255)

    var body: some View {
        let accent = snapped ? Self.snapColour : Contour.accent
        Canvas { context, size in
            let c = CGPoint(x: size.width / 2, y: size.height / 2)
            let r = min(size.width, size.height) / 2
            func ring(_ radius: CGFloat) -> Path { Path(ellipseIn: CGRect(x: c.x - radius, y: c.y - radius, width: radius * 2, height: radius * 2)) }
            // A dark edge on both sides of the white ring, so it shows on pale ground too.
            context.stroke(ring(r - 2), with: .color(.black.opacity(0.55)), lineWidth: 6)
            context.stroke(ring(r - 2), with: .color(.white), lineWidth: 4)
            context.stroke(ring(r - 8), with: .color(.black.opacity(0.45)), lineWidth: 4)
            context.stroke(ring(r - 8), with: .color(accent), lineWidth: 2)
            context.fill(ring(4), with: .color(.black.opacity(0.45)))
            context.fill(ring(3), with: .color(accent))
            for (dx, dy) in [(0.0, -1.0), (0.0, 1.0), (-1.0, 0.0), (1.0, 0.0)] {
                var tick = Path()
                tick.move(to: CGPoint(x: c.x + dx * (r - 14), y: c.y + dy * (r - 14)))
                tick.addLine(to: CGPoint(x: c.x + dx * r, y: c.y + dy * r))
                context.stroke(tick, with: .color(.black.opacity(0.45)), lineWidth: 4)
                context.stroke(tick, with: .color(accent), lineWidth: 2)
            }
        }
        .frame(width: 72, height: 72)
        .accessibilityElement()
        .accessibilityLabel(Text("capture_reticle"))
        .accessibilityIdentifier("capture.reticle")
        .allowsHitTesting(false)
    }
}
