// SPDX-License-Identifier: AGPL-3.0-or-later
import MapLibre
import SwiftUI

/// What the map screen binds to: the loaded collection, which layers are on, and the basemap in force.
@MainActor
final class MapViewModel: ObservableObject {
    enum State: Equatable { case loading, noCollection, ready(MapContent) }

    @Published private(set) var state: State = .loading
    @Published private(set) var visible: Set<String> = []
    /// The org's basemap library, once read, and the one the person picked (nil: the web map's own).
    @Published private(set) var basemapOptions: [BasemapOption] = []
    @Published private(set) var pickedBasemapId: String?
    /// Where the view is looking, so a prepared package that covers it can win over the online basemap.
    @Published var center: LatLon?
    /// A request to move the camera to a box; the view acts on each new one once.
    @Published private(set) var zoomRequest: ZoomRequest?

    struct ZoomRequest: Equatable {
        let id = UUID()
        let bounds: [Double]
    }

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
        basemapOptions = content.basemapOptions
        state = .ready(content)
        if let mapId = content.mapId, let fresh = await repository.refreshBasemapOptions(mapId: mapId) {
            basemapOptions = fresh
            if let id = pickedBasemapId, !fresh.contains(where: { $0.id == id }) { pickedBasemapId = nil }
        }
    }

    /// Pick a basemap from the library, or tap the picked one again to go back to the web map's own.
    func pickBasemap(_ id: String) {
        pickedBasemapId = pickedBasemapId == id ? nil : id
    }

    func setVisible(_ id: String, _ on: Bool) {
        if on { visible.insert(id) } else { visible.remove(id) }
    }

    /// Move the camera to a layer's features. Nothing happens for a layer that has none.
    func zoom(to spec: MapLayerSpec, content: MapContent) {
        guard let text = content.geoJson[spec.id], let collection = JSONValue.parse(text),
              let b = GeoBounds.ofFeatures(collection["features"]?.arrayValue ?? []) else { return }
        zoomRequest = ZoomRequest(bounds: b)
    }

    func choice(online: Bool, content: MapContent) -> BasemapChoice {
        chooseBasemap(online: online, packages: content.packages, center: center ?? content.bounds.map(Self.centre),
                      onlineBasemap: content.onlineBasemap,
                      picked: basemapOptions.first(where: { $0.id == pickedBasemapId })?.basemap)
    }

    static func centre(_ b: [Double]) -> LatLon {
        LatLon(lat: (b[1] + b[3]) / 2, lon: (b[0] + b[2]) / 2)
    }
}

/// One collection's map: its downloaded layers over an offline package or the web map's basemap.
struct MapScreen: View {
    @StateObject private var model: MapViewModel
    @StateObject private var connectivity = ConnectivityMonitor()
    @State private var showLayers = false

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
                    MapLibreView(content: content, choice: choice, visible: model.visible, zoomRequest: model.zoomRequest) { model.center = $0 }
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
        .toolbar {
            if case .ready = model.state {
                ToolbarItem(placement: .navigationBarTrailing) {
                    Button { showLayers = true } label: { Image(systemName: "square.3.layers.3d") }
                        .accessibilityLabel(Text("map_layers"))
                }
            }
        }
        .sheet(isPresented: $showLayers) {
            if case .ready(let content) = model.state {
                LayersSheet(content: content, model: model)
                    .presentationDetents([.medium, .large])
            }
        }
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
    let zoomRequest: MapViewModel.ZoomRequest?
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
        if let request = zoomRequest, request.id != c.handledZoomId, request.bounds.count == 4 {
            c.handledZoomId = request.id
            let b = request.bounds
            let box = MLNCoordinateBounds(sw: CLLocationCoordinate2D(latitude: b[1], longitude: b[0]),
                                          ne: CLLocationCoordinate2D(latitude: b[3], longitude: b[2]))
            view.setVisibleCoordinateBounds(box, edgePadding: UIEdgeInsets(top: 60, left: 40, bottom: 40, right: 40), animated: true)
        }
    }

    final class Coordinator: NSObject, MLNMapViewDelegate {
        var parent: MapLibreView
        var appliedChoiceKey: String?
        var handledZoomId: UUID?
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
            MapLayerInstaller.install(parent.content, on: style)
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

/// The layers of the collection: show or hide each, or move the map to it. Mirrors Android's Layers tab.
struct LayersSheet: View {
    let content: MapContent
    @ObservedObject var model: MapViewModel
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                ForEach(content.layers, id: \.id) { spec in
                    HStack(spacing: Spacing.s12) {
                        Circle().fill(Color(UIColor(hex: spec.paint.swatchColor(spec.kind)))).frame(width: 14, height: 14)
                            .accessibilityHidden(true)
                        Toggle(isOn: Binding(get: { model.visible.contains(spec.id) }, set: { model.setVisible(spec.id, $0) })) {
                            Text(verbatim: spec.title).font(FieldFont.rowTitle).foregroundStyle(Contour.ink)
                        }
                        Button {
                            model.zoom(to: spec, content: content)
                            dismiss()
                        } label: {
                            Image(systemName: "scope")
                        }
                        .buttonStyle(.borderless)
                        .accessibilityLabel(Text(verbatim: String(format: String(localized: "map_layer_zoom_to"), spec.title)))
                    }
                }
                if !model.basemapOptions.isEmpty {
                    Section("map_basemaps") {
                        ForEach(model.basemapOptions, id: \.id) { option in
                            Button {
                                model.pickBasemap(option.id)
                            } label: {
                                HStack {
                                    Text(verbatim: option.label).font(FieldFont.rowTitle).foregroundStyle(Contour.ink)
                                    Spacer()
                                    if model.pickedBasemapId == option.id {
                                        Image(systemName: "checkmark").foregroundStyle(Contour.info).accessibilityHidden(true)
                                    }
                                }
                            }
                            .accessibilityAddTraits(model.pickedBasemapId == option.id ? .isSelected : [])
                        }
                    }
                }
            }
            .navigationTitle("map_layers")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("offline_dismiss") { dismiss() } }
            }
        }
    }
}
