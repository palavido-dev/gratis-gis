// SPDX-License-Identifier: AGPL-3.0-or-later
import MapLibre
import SwiftUI

/// What the map screen binds to: the loaded collection, which layers are on, and the basemap in force.
@MainActor
final class MapViewModel: ObservableObject {
    enum State: Equatable { case loading, noCollection, ready(MapContent) }

    @Published private(set) var state: State = .loading
    @Published private(set) var visible: Set<String> = []
    /// Where the view is looking, so a prepared package that covers it can win over the online basemap.
    @Published var center: LatLon?

    private let collectionId: String
    private let repository: MapRepository

    init(collectionId: String, repository: MapRepository) {
        self.collectionId = collectionId
        self.repository = repository
    }

    func load() async {
        guard let content = await repository.load(collectionId: collectionId) else {
            state = .noCollection
            return
        }
        visible = Set(content.layers.filter(\.visible).map(\.id))
        state = .ready(content)
    }

    func choice(online: Bool, content: MapContent) -> BasemapChoice {
        chooseBasemap(online: online, packages: content.packages, center: center ?? content.bounds.map(Self.centre),
                      onlineBasemap: content.onlineBasemap)
    }

    static func centre(_ b: [Double]) -> LatLon {
        LatLon(lat: (b[1] + b[3]) / 2, lon: (b[0] + b[2]) / 2)
    }
}

/// One collection's map: its downloaded layers over an offline package or the web map's basemap.
struct MapScreen: View {
    @StateObject private var model: MapViewModel
    @StateObject private var connectivity = ConnectivityMonitor()

    init(collectionId: String, repository: MapRepository) {
        _model = StateObject(wrappedValue: MapViewModel(collectionId: collectionId, repository: repository))
    }

    var body: some View {
        Group {
            switch model.state {
            case .loading:
                ZStack { Contour.surface0.ignoresSafeArea(); ProgressView() }
                    .accessibilityLabel(Text("map_loading"))
            case .noCollection:
                VStack { Text("map_no_collection").font(FieldFont.body).foregroundStyle(Contour.muted).padding(Spacing.gutter) }
                    .frame(maxWidth: .infinity, maxHeight: .infinity).background(Contour.surface0)
            case .ready(let content):
                let choice = model.choice(online: connectivity.online, content: content)
                ZStack(alignment: .top) {
                    MapLibreView(content: content, choice: choice, visible: model.visible) { model.center = $0 }
                        .ignoresSafeArea(edges: .bottom)
                    VStack(spacing: Spacing.s8) {
                        if !connectivity.online {
                            Banner("map_offline", tone: .warn, systemImage: "icloud.slash")
                        }
                        if choice == .noBasemapHere {
                            Banner("map_no_basemap_here", tone: .info, systemImage: "map")
                        }
                    }
                    .padding(Spacing.s12)
                }
            }
        }
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .task { await model.load() }
    }

    private var title: Text {
        if case .ready(let content) = model.state { return Text(verbatim: content.title) }
        return Text("screen_map")
    }
}

/// MapLibre Native in SwiftUI. The style (basemap) is replaced when the choice changes; the collection's layers
/// are added again each time a style finishes loading, so a basemap swap never loses them.
struct MapLibreView: UIViewRepresentable {
    let content: MapContent
    let choice: BasemapChoice
    let visible: Set<String>
    let onCenterChange: (LatLon) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> MLNMapView {
        let view = MLNMapView(frame: .zero)
        view.delegate = context.coordinator
        view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.automaticallyAdjustsContentInset = false
        context.coordinator.apply(choice: choice, to: view)
        return view
    }

    func updateUIView(_ view: MLNMapView, context: Context) {
        let c = context.coordinator
        c.parent = self
        if c.appliedChoiceKey != choice.key { c.apply(choice: choice, to: view) }
        c.applyVisibility(on: view)
    }

    final class Coordinator: NSObject, MLNMapViewDelegate {
        var parent: MapLibreView
        var appliedChoiceKey: String?
        private var fitted = false

        init(_ parent: MapLibreView) { self.parent = parent }

        func apply(choice: BasemapChoice, to view: MLNMapView) {
            appliedChoiceKey = choice.key
            switch choice {
            case .offline(let pkg):
                view.styleJSON = BasemapStyles.offline(pkg)
            case .online(let b):
                if let url = b.styleUrl, let styleUrl = URL(string: url) {
                    view.styleURL = styleUrl
                } else {
                    view.styleJSON = BasemapStyles.onlineRaster(b)
                }
            case .noBasemapHere:
                view.styleJSON = BasemapStyles.blank()
            }
        }

        func mapView(_ mapView: MLNMapView, didFinishLoading style: MLNStyle) {
            install(layers: parent.content, on: style)
            applyVisibility(on: mapView)
            if !fitted, let b = parent.content.bounds, b.count == 4 {
                fitted = true
                let bounds = MLNCoordinateBounds(sw: CLLocationCoordinate2D(latitude: b[1], longitude: b[0]),
                                                 ne: CLLocationCoordinate2D(latitude: b[3], longitude: b[2]))
                mapView.setVisibleCoordinateBounds(bounds, edgePadding: UIEdgeInsets(top: 60, left: 40, bottom: 40, right: 40), animated: false)
            }
        }

        func mapView(_ mapView: MLNMapView, regionDidChangeAnimated animated: Bool) {
            let c = mapView.centerCoordinate
            parent.onCenterChange(LatLon(lat: c.latitude, lon: c.longitude))
        }

        func applyVisibility(on view: MLNMapView) {
            guard let style = view.style else { return }
            for spec in parent.content.layers {
                let on = parent.visible.contains(spec.id)
                for id in spec.styleLayerIds { style.layer(withIdentifier: id)?.isVisible = on }
            }
        }

        /// The collection's layers, bottom of the stack first (index 0 is the top of the web map's stack).
        private func install(layers content: MapContent, on style: MLNStyle) {
            for spec in content.layers.reversed() {
                let text = content.geoJson[spec.id] ?? "{\"type\":\"FeatureCollection\",\"features\":[]}"
                let source: MLNShapeSource
                if let shape = try? MLNShape(data: Data(text.utf8), encoding: String.Encoding.utf8.rawValue) {
                    source = MLNShapeSource(identifier: spec.sourceId, shape: shape, options: nil)
                } else {
                    source = MLNShapeSource(identifier: spec.sourceId, features: [], options: nil)
                }
                style.addSource(source)
                let color = UIColor(hex: spec.color)
                switch spec.kind {
                case .polygon:
                    let fill = MLNFillStyleLayer(identifier: spec.fillId, source: source)
                    fill.fillColor = NSExpression(forConstantValue: color)
                    fill.fillOpacity = NSExpression(forConstantValue: LayerStyle.polygonFillOpacity)
                    style.addLayer(fill)
                    let outline = MLNLineStyleLayer(identifier: spec.outlineId, source: source)
                    outline.lineColor = NSExpression(forConstantValue: color)
                    outline.lineWidth = NSExpression(forConstantValue: LayerStyle.polygonOutlineWidth)
                    style.addLayer(outline)
                case .line:
                    let line = MLNLineStyleLayer(identifier: spec.lineId, source: source)
                    line.lineColor = NSExpression(forConstantValue: color)
                    line.lineWidth = NSExpression(forConstantValue: LayerStyle.lineWidth)
                    line.lineCap = NSExpression(forConstantValue: "round")
                    line.lineJoin = NSExpression(forConstantValue: "round")
                    style.addLayer(line)
                case .point:
                    let circle = MLNCircleStyleLayer(identifier: spec.circleId, source: source)
                    circle.circleColor = NSExpression(forConstantValue: color)
                    circle.circleRadius = NSExpression(forConstantValue: LayerStyle.pointRadius)
                    circle.circleStrokeColor = NSExpression(forConstantValue: UIColor(hex: LayerStyle.strokeColor))
                    circle.circleStrokeWidth = NSExpression(forConstantValue: LayerStyle.pointStroke)
                    style.addLayer(circle)
                }
            }
        }
    }
}

extension UIColor {
    /// `#rrggbb`.
    convenience init(hex: String) {
        let s = hex.hasPrefix("#") ? String(hex.dropFirst()) : hex
        let v = UInt32(s, radix: 16) ?? 0
        self.init(red: CGFloat((v >> 16) & 0xff) / 255, green: CGFloat((v >> 8) & 0xff) / 255, blue: CGFloat(v & 0xff) / 255, alpha: 1)
    }
}
