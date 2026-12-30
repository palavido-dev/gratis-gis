import SwiftUI
import UIKit

/// Takes every touch on a hotspot picture and decides at touch down, by where the touch starts, who owns it.
///
/// A touch that starts within `reach` of a point belongs to that point: a drag moves it, a tap does nothing, and the form
/// behind it does not scroll (the recognizer begins at touch down, so the scroll view's own pan never starts). Any other
/// touch is not given to the drag recognizer at all, so the form scrolls from it as from any other place; a tap on it
/// places a point. SwiftUI has no way to say "this gesture only for touches that start here", which is why this is UIKit.
struct HotspotTouchLayer: UIViewRepresentable {
    /// The points, each as a fraction of the picture (0 to 1 across and down).
    var points: [CGPoint]
    var enabled: Bool
    /// A point is being dragged: its index and where the finger is, in the layer's own points.
    var onDrag: (Int, CGPoint) -> Void
    /// The finger lifted after a drag: the point's index and where it is as a fraction of the picture.
    var onDrop: (Int, CGPoint) -> Void
    /// A tap away from every point: where, as a fraction of the picture.
    var onTap: (CGPoint) -> Void
    /// The touch ended without a move (a tap on a point) or was cancelled: nothing to write.
    var onCancel: () -> Void
    /// One line per touch saying which recognizer took it (for the UI tests' notes).
    var onLog: (String) -> Void

    /// How close to a point's centre a touch has to start to belong to it: 22 pt, a 44 pt target around the 28 pt circle.
    /// Android uses the same 22 dp.
    static let reach: CGFloat = 22
    /// A touch that moves less than this is a tap.
    static let slop: CGFloat = 4

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.backgroundColor = .clear
        view.isAccessibilityElement = false
        // VoiceOver uses the SwiftUI markers and their actions, not this layer.
        view.accessibilityElementsHidden = true
        let grab = UILongPressGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.grabbed(_:)))
        grab.minimumPressDuration = 0
        grab.allowableMovement = .greatestFiniteMagnitude
        grab.cancelsTouchesInView = false
        grab.delegate = context.coordinator
        let tap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.tapped(_:)))
        tap.cancelsTouchesInView = false
        tap.delegate = context.coordinator
        view.addGestureRecognizer(grab)
        view.addGestureRecognizer(tap)
        context.coordinator.grabber = grab
        context.coordinator.tapper = tap
        return view
    }

    func updateUIView(_ view: UIView, context: Context) {
        context.coordinator.parent = self
        context.coordinator.grabber?.isEnabled = enabled
        context.coordinator.tapper?.isEnabled = enabled
    }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var parent: HotspotTouchLayer
        weak var grabber: UILongPressGestureRecognizer?
        weak var tapper: UITapGestureRecognizer?
        /// The point a grab holds, fixed when the touch begins so a redraw during the drag cannot switch points.
        private var held: Int?
        private var start: CGPoint = .zero

        init(_ parent: HotspotTouchLayer) { self.parent = parent }

        /// The point nearest to `at` that is within reach, if any.
        func nearest(_ at: CGPoint, in view: UIView) -> Int? {
            let size = view.bounds.size
            guard size.width > 0, size.height > 0 else { return nil }
            var best: (index: Int, distance: CGFloat)?
            for (i, p) in parent.points.enumerated() {
                let d = hypot(p.x * size.width - at.x, p.y * size.height - at.y)
                if d <= HotspotTouchLayer.reach, best == nil || d < best!.distance { best = (i, d) }
            }
            return best?.index
        }

        /// The decision. The grab recognizer is offered only touches that start on a point, the tap recognizer only the others.
        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            guard let view = gestureRecognizer.view else { return false }
            let onPoint = nearest(touch.location(in: view), in: view) != nil
            return gestureRecognizer === grabber ? onPoint : !onPoint
        }

        /// Never together: a touch is either on a point or it is not.
        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { false }

        @objc func grabbed(_ g: UILongPressGestureRecognizer) {
            guard let view = g.view else { return }
            let at = g.location(in: view)
            switch g.state {
            case .began:
                start = at
                held = nearest(at, in: view)
                parent.onLog("grab began on point \(held.map { String($0 + 1) } ?? "none") at \(Int(at.x)),\(Int(at.y))")
            case .changed:
                if let i = held, hypot(at.x - start.x, at.y - start.y) >= HotspotTouchLayer.slop { parent.onDrag(i, at) }
            case .ended:
                let size = view.bounds.size
                if let i = held, size.width > 0, size.height > 0, hypot(at.x - start.x, at.y - start.y) >= HotspotTouchLayer.slop {
                    parent.onLog("grab ended: point \(i + 1) dropped at \(Int(at.x)),\(Int(at.y))")
                    parent.onDrop(i, CGPoint(x: min(max(at.x / size.width, 0), 1), y: min(max(at.y / size.height, 0), 1)))
                } else {
                    parent.onLog("grab ended: a tap on a point, nothing changed")
                    parent.onCancel()
                }
                held = nil
            case .cancelled, .failed:
                parent.onLog("grab cancelled")
                held = nil
                parent.onCancel()
            default:
                break
            }
        }

        @objc func tapped(_ g: UITapGestureRecognizer) {
            guard g.state == .ended, let view = g.view, view.bounds.width > 0, view.bounds.height > 0 else { return }
            let at = g.location(in: view)
            parent.onLog("tap took the touch at \(Int(at.x)),\(Int(at.y)): placing a point")
            parent.onTap(CGPoint(x: at.x / view.bounds.width, y: at.y / view.bounds.height))
        }
    }
}
