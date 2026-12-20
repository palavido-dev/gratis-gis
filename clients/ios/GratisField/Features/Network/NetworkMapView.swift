// SPDX-License-Identifier: AGPL-3.0-or-later
import MapLibre
import SwiftUI
import UIKit

/// A request to bring one spot into view. A new `serial` asks again for the same spot.
struct MapFocus: Equatable {
    let lat: Double
    let lon: Double
    let serial: Int
}

/// A tap on the network map: where, and how far from it a pipe may be (more when zoomed out).
struct NetworkTap: Equatable {
    let lat: Double
    let lon: Double
    let reachMetres: Double
}

/// The network on a plain background: pipes as lines, valves as dots, the answer of a trace on top in a heavier colour
/// and the valves to close in red. A tap anywhere calls `onTap`. There is no basemap on purpose: the network works the
/// same with no connection.
struct NetworkMapView: UIViewRepresentable {
    let geometry: NetworkGeometry
    let highlightJson: String?
    let closeJson: String?
    let tap: NetworkTap?
    let focus: MapFocus?
    let onTap: (NetworkTap) -> Void

    static let emptyCollection = "{\"type\":\"FeatureCollection\",\"features\":[]}"
    /// A tap finds a pipe within this many points of the finger, but never closer than 15 m nor farther than 250 m.
    static let reachPoints = 40.0
    static let minReachMetres = 15.0
    static let maxReachMetres = 250.0

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> MLNMapView {
        let view = MLNMapView(frame: .zero)
        view.delegate = context.coordinator
        view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.styleJSON = BasemapStyles.blank()
        let recognizer = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.tapped(_:)))
        recognizer.delegate = context.coordinator
        for other in view.gestureRecognizers ?? [] {
            if let t = other as? UITapGestureRecognizer, t.numberOfTapsRequired >= 2 { recognizer.require(toFail: t) }
        }
        view.addGestureRecognizer(recognizer)
        return view
    }

    func updateUIView(_ view: MLNMapView, context: Context) {
        let c = context.coordinator
        c.parent = self
        if let style = view.style { c.update(style, on: view) }
    }

    final class Coordinator: NSObject, MLNMapViewDelegate, UIGestureRecognizerDelegate {
        var parent: NetworkMapView
        private var fitted = false
        private var drawnPipes = ""
        private var drawnValves = ""
        private var drawnHighlight = ""
        private var drawnClose = ""
        private var drawnTap: NetworkTap?
        private var handledFocus = 0

        init(_ parent: NetworkMapView) { self.parent = parent }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }

        private func shape(_ text: String) -> MLNShape {
            (try? MLNShape(data: Data(text.utf8), encoding: String.Encoding.utf8.rawValue)) ?? MLNShapeCollection(shapes: [])
        }

        func mapView(_ mapView: MLNMapView, didFinishLoading style: MLNStyle) {
            drawnPipes = parent.geometry.pipes
            drawnValves = parent.geometry.valves
            style.addSource(MLNShapeSource(identifier: "net-pipes", shape: shape(parent.geometry.pipes), options: nil))
            style.addSource(MLNShapeSource(identifier: "net-valves", shape: shape(parent.geometry.valves), options: nil))
            style.addSource(MLNShapeSource(identifier: "net-highlight", shape: shape(NetworkMapView.emptyCollection), options: nil))
            style.addSource(MLNShapeSource(identifier: "net-close", shape: shape(NetworkMapView.emptyCollection), options: nil))
            style.addSource(MLNShapeSource(identifier: "net-tap", shape: shape(NetworkMapView.emptyCollection), options: nil))
            func line(_ id: String, _ source: String, _ colour: UIColor, _ width: Double) -> MLNLineStyleLayer {
                let layer = MLNLineStyleLayer(identifier: id, source: style.source(withIdentifier: source)!)
                layer.lineColor = NSExpression(forConstantValue: colour)
                layer.lineWidth = NSExpression(forConstantValue: width)
                layer.lineCap = NSExpression(forConstantValue: NSValue(mlnLineCap: .round))
                layer.lineJoin = NSExpression(forConstantValue: NSValue(mlnLineJoin: .round))
                return layer
            }
            func dot(_ id: String, _ source: String, _ colour: UIColor, radius: Double, stroke: Double, ring: Bool = false) -> MLNCircleStyleLayer {
                let layer = MLNCircleStyleLayer(identifier: id, source: style.source(withIdentifier: source)!)
                layer.circleRadius = NSExpression(forConstantValue: radius)
                layer.circleColor = NSExpression(forConstantValue: ring ? UIColor.clear : colour)
                layer.circleStrokeColor = NSExpression(forConstantValue: ring ? colour : UIColor.white)
                layer.circleStrokeWidth = NSExpression(forConstantValue: stroke)
                return layer
            }
            style.addLayer(line("net-pipes-line", "net-pipes", UIColor(red: 0.357, green: 0.498, blue: 0.659, alpha: 1), 1.6))
            style.addLayer(line("net-highlight-line", "net-highlight", UIColor(red: 0.941, green: 0.541, blue: 0, alpha: 1), 5))
            let valves = dot("net-valves-dot", "net-valves", UIColor(red: 0.169, green: 0.227, blue: 0.290, alpha: 1), radius: 3.5, stroke: 1)
            valves.minimumZoomLevel = 13
            style.addLayer(valves)
            style.addLayer(dot("net-close-dot", "net-close", UIColor(red: 0.839, green: 0.157, blue: 0.157, alpha: 1), radius: 9, stroke: 2.5))
            style.addLayer(dot("net-tap-ring", "net-tap", UIColor(red: 0.12, green: 0.12, blue: 0.12, alpha: 1), radius: 11, stroke: 3, ring: true))
            frameOnce(mapView)
            update(style, on: mapView)
        }

        /// Frame the network once. The style can finish loading before the view has its size, so it waits for one.
        private func frameOnce(_ view: MLNMapView, attempt: Int = 0) {
            guard !fitted else { return }
            if view.bounds.width < 50 || view.bounds.height < 50 {
                if attempt < 40 {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { [weak self, weak view] in
                        if let self, let view { self.frameOnce(view, attempt: attempt + 1) }
                    }
                } else { fitted = true }
                return
            }
            fitted = true
            guard let b = parent.geometry.bounds else { return }
            if b[2] - b[0] > 1e-5 || b[3] - b[1] > 1e-5 {
                let box = MLNCoordinateBounds(sw: CLLocationCoordinate2D(latitude: b[1], longitude: b[0]),
                                              ne: CLLocationCoordinate2D(latitude: b[3], longitude: b[2]))
                view.setVisibleCoordinateBounds(box, edgePadding: UIEdgeInsets(top: 40, left: 40, bottom: 40, right: 40), animated: false)
            } else {
                view.setCenter(CLLocationCoordinate2D(latitude: (b[1] + b[3]) / 2, longitude: (b[0] + b[2]) / 2), zoomLevel: 17, animated: false)
            }
        }

        /// Bring the answer, the red valves, the tap ring and the camera in line with what the screen says now.
        func update(_ style: MLNStyle, on view: MLNMapView) {
            // A newer copy of the network replaces the drawing.
            if parent.geometry.pipes != drawnPipes, let source = style.source(withIdentifier: "net-pipes") as? MLNShapeSource {
                drawnPipes = parent.geometry.pipes
                source.shape = shape(drawnPipes)
            }
            if parent.geometry.valves != drawnValves, let source = style.source(withIdentifier: "net-valves") as? MLNShapeSource {
                drawnValves = parent.geometry.valves
                source.shape = shape(drawnValves)
            }
            let highlight = parent.highlightJson ?? NetworkMapView.emptyCollection
            if highlight != drawnHighlight, let source = style.source(withIdentifier: "net-highlight") as? MLNShapeSource {
                drawnHighlight = highlight
                source.shape = shape(highlight)
            }
            let close = parent.closeJson ?? NetworkMapView.emptyCollection
            if close != drawnClose, let source = style.source(withIdentifier: "net-close") as? MLNShapeSource {
                drawnClose = close
                source.shape = shape(close)
            }
            if parent.tap != drawnTap, let source = style.source(withIdentifier: "net-tap") as? MLNShapeSource {
                drawnTap = parent.tap
                if let t = parent.tap {
                    source.shape = MLNPointFeature().then { $0.coordinate = CLLocationCoordinate2D(latitude: t.lat, longitude: t.lon) }
                } else {
                    source.shape = shape(NetworkMapView.emptyCollection)
                }
            }
            if let f = parent.focus, f.serial != handledFocus {
                handledFocus = f.serial
                view.setCenter(CLLocationCoordinate2D(latitude: f.lat, longitude: f.lon), zoomLevel: 18, animated: true)
            }
        }

        @objc func tapped(_ gesture: UITapGestureRecognizer) {
            guard gesture.state == .ended, let view = gesture.view as? MLNMapView else { return }
            let coordinate = view.convert(gesture.location(in: view), toCoordinateFrom: view)
            let perPoint = view.metersPerPoint(atLatitude: coordinate.latitude)
            let reach = min(NetworkMapView.maxReachMetres, max(NetworkMapView.minReachMetres, perPoint * NetworkMapView.reachPoints))
            parent.onTap(NetworkTap(lat: coordinate.latitude, lon: coordinate.longitude, reachMetres: reach))
        }
    }
}

private extension MLNPointFeature {
    func then(_ configure: (MLNPointFeature) -> Void) -> MLNPointFeature {
        configure(self)
        return self
    }
}
