// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// The entry screen teal, used in light and dark alike: the picture and its wash do not follow the phone's theme.
let entryTeal = Color(red: 0x0B / 255, green: 0x6E / 255, blue: 0x69 / 255)
let entryTrack = Color(red: 0x5E / 255, green: 0xEA / 255, blue: 0xD4 / 255)

/// Where the picture sits: scaled so it always fills the screen (never stretched), then moved so the river that carries the
/// track lands in the top third, clear of the logo, the name and the buttons. The same numbers as Android's `EntryFrame`.
struct EntryFrame {
    static let imageW: CGFloat = 704
    static let imageH: CGFloat = 1440
    static let anchorX: CGFloat = 0.838
    static let anchorY: CGFloat = 0.245
    /// A channel of the delta in the picture, from the edge of the frame in to where the river widens (fractions of the image).
    static let track: [(CGFloat, CGFloat)] = [
        (0.455, 0.245), (0.452, 0.255), (0.454, 0.264), (0.464, 0.272),
        (0.482, 0.278), (0.501, 0.286), (0.518, 0.295), (0.522, 0.302),
        (0.515, 0.308), (0.513, 0.316), (0.521, 0.325), (0.529, 0.335),
        (0.539, 0.344), (0.554, 0.352), (0.566, 0.361), (0.565, 0.371),
        (0.554, 0.381), (0.547, 0.389), (0.556, 0.394), (0.575, 0.393),
        (0.595, 0.389), (0.615, 0.384), (0.634, 0.380), (0.646, 0.383),
        (0.646, 0.391), (0.637, 0.401), (0.628, 0.410), (0.624, 0.420),
        (0.622, 0.430), (0.627, 0.438), (0.642, 0.440), (0.662, 0.437),
        (0.682, 0.432), (0.702, 0.427), (0.719, 0.428), (0.728, 0.435),
        (0.735, 0.445), (0.749, 0.452), (0.768, 0.457), (0.788, 0.462),
        (0.805, 0.469), (0.815, 0.478), (0.816, 0.488), (0.815, 0.498),
        (0.810, 0.508), (0.804, 0.517), (0.800, 0.527), (0.800, 0.537),
        (0.804, 0.547), (0.816, 0.556), (0.831, 0.562), (0.838, 0.565),
    ]

    let drawW: CGFloat
    let drawH: CGFloat
    let x0: CGFloat
    let y0: CGFloat

    init(size: CGSize) {
        let scale = max(size.width / Self.imageW, size.height / Self.imageH) * 1.25
        drawW = Self.imageW * scale
        drawH = Self.imageH * scale
        // Image point (anchorX, anchorY) goes to 95% across and 8% down; then clamped so no edge shows.
        x0 = min(0, max(size.width - drawW, size.width * 0.95 - Self.anchorX * drawW))
        y0 = min(0, max(size.height - drawH, size.height * 0.08 - Self.anchorY * drawH))
    }

    func point(_ fx: CGFloat, _ fy: CGFloat) -> CGPoint { CGPoint(x: x0 + fx * drawW, y: y0 + fy * drawH) }
}

/// A smooth line through points (Catmull-Rom turned into cubic curves).
private struct TrackShape: Shape {
    let points: [CGPoint]

    func path(in rect: CGRect) -> Path {
        var path = Path()
        guard let first = points.first else { return path }
        path.move(to: first)
        for i in 0..<(points.count - 1) {
            let p0 = points[max(i - 1, 0)], p1 = points[i], p2 = points[i + 1], p3 = points[min(i + 2, points.count - 1)]
            path.addCurve(
                to: p2,
                control1: CGPoint(x: p1.x + (p2.x - p0.x) / 6, y: p1.y + (p2.y - p0.y) / 6),
                control2: CGPoint(x: p2.x - (p3.x - p1.x) / 6, y: p2.y - (p3.y - p1.y) / 6))
        }
        return path
    }
}

/// The picture behind the sign-in screen: a public-domain USGS NAIP aerial photo of the Wax Lake Delta (Louisiana), washed in
/// the brand teal, with a track drawing itself along one of its channels. The photo is bundled, so it shows with no connection.
struct EntryBackdrop: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var progress: CGFloat = 0
    @State private var pinShown = false

    var body: some View {
        GeometryReader { geo in
            let frame = EntryFrame(size: geo.size)
            let pts = EntryFrame.track.map { frame.point($0.0, $0.1) }
            ZStack(alignment: .topLeading) {
                Image("EntryAerial")
                    .resizable()
                    .frame(width: frame.drawW, height: frame.drawH)
                    .saturation(0.3)
                    .offset(x: frame.x0, y: frame.y0)
                LinearGradient(stops: [
                    .init(color: Color(red: 0x06 / 255, green: 0x4E / 255, blue: 0x49 / 255).opacity(0.50), location: 0),
                    .init(color: Color(red: 0x08 / 255, green: 0x5C / 255, blue: 0x56 / 255).opacity(0.58), location: 0.55),
                    .init(color: Color(red: 0x04 / 255, green: 0x32 / 255, blue: 0x2F / 255).opacity(0.88), location: 1),
                ], startPoint: .top, endPoint: .bottom)
                TrackShape(points: pts)
                    .trim(from: 0, to: progress)
                    .stroke(entryTrack.opacity(0.9), style: StrokeStyle(lineWidth: 3, lineCap: .round, lineJoin: .round))
                if pinShown, let end = pts.last {
                    Circle().fill(entryTrack.opacity(0.25)).frame(width: 28, height: 28).position(end)
                    Circle().fill(entryTrack).frame(width: 12, height: 12).position(end)
                }
            }
            .frame(width: geo.size.width, height: geo.size.height, alignment: .topLeading)
            .clipped()
        }
        .ignoresSafeArea()
        .accessibilityHidden(true)
        .onAppear {
            if reduceMotion {
                progress = 1
                pinShown = true
            } else {
                withAnimation(.easeInOut(duration: 2.6).delay(0.5)) { progress = 1 }
                DispatchQueue.main.asyncAfter(deadline: .now() + 3.1) { pinShown = true }
            }
        }
    }
}

/// Rings that ripple out of the logo like a GPS fix and fade before they reach the name. A single faint ring, still, under
/// Reduce Motion. Sized past the logo's edges, so put it behind the logo with a larger frame.
struct GPSPulse: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// The logo's edge length; the rings grow from there.
    let logo: CGFloat
    private let reach: CGFloat = 46
    private let period = 3.6

    var body: some View {
        if reduceMotion {
            Circle().stroke(entryTrack.opacity(0.25), lineWidth: 2).frame(width: logo + reach * 0.7, height: logo + reach * 0.7)
        } else {
            TimelineView(.animation) { context in
                let t = context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: period) / period
                ZStack {
                    ForEach(0..<3, id: \.self) { i in
                        let p = (t + Double(i) / 3).truncatingRemainder(dividingBy: 1)
                        Circle()
                            .stroke(entryTrack.opacity((1 - p) * (1 - p) * 0.7), lineWidth: 2)
                            .frame(width: logo + 2 * reach * p, height: logo + 2 * reach * p)
                    }
                }
            }
        }
    }
}
