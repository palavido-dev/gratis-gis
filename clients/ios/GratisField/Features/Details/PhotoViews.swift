// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// How the details sheet finds and shows a feature's pictures. Built once by the app and handed down through the
/// environment, so the sheet stays a plain view of a `FeatureDetails`.
struct PhotoService {
    let find: (_ context: PhotoContext, _ online: Bool) async -> [FeaturePhoto]
    let image: (_ photo: FeaturePhoto, _ maxEdge: CGFloat) async -> UIImage?
    /// Delete one picture: a file still on this phone goes at once; a layer attachment is queued for the portal.
    /// True when it went; false when the picture is being sent right now and stays.
    var delete: (_ context: PhotoContext, _ photo: FeaturePhoto) async -> Bool = { _, _ in true }
    /// A file of an answer (PDF, voice note, signature) as a file on this phone the system preview can open; nil when
    /// it cannot be had (offline and never opened, refused).
    var open: (_ file: ReadoutFile) async -> URL? = { _ in nil }
    /// Sentences from deletes the portal refused since the sheet was last open (read once, then forgotten).
    var refusals: (_ context: PhotoContext) async -> [String] = { _ in [] }
}

private struct PhotoServiceKey: EnvironmentKey { static let defaultValue: PhotoService? = nil }

extension EnvironmentValues {
    var photoService: PhotoService? {
        get { self[PhotoServiceKey.self] }
        set { self[PhotoServiceKey.self] = newValue }
    }
}

/// The feature's pictures as a row of thumbnails under its header; a tap opens the larger view. Found after the sheet is
/// up: reading the portal for attachments can take a while on a poor link.
struct DetailsPhotosView: View {
    let context: PhotoContext
    /// Handed in with the details, because the sheet does not always inherit the app's environment.
    var given: PhotoService?
    @Environment(\.photoService) private var inherited
    private var service: PhotoService? { given ?? inherited }
    @State private var photos: [FeaturePhoto] = []
    @State private var viewing: ViewerStart?
    /// What the note under the strip says: a portal refusal, or a plain notice such as "this photo was just sent". Shown
    /// inline (as Android does) because an alert cannot appear behind the open photo viewer.
    @State private var alertText: String?
    /// Whether each tile's picture came (true) or could not be read (false); a tile still loading is absent.
    @State private var results: [String: Bool] = [:]

    /// Tells a picture that loaded from one that failed, so a test (and VoiceOver users' tools) can tell them apart.
    static func tileId(_ index: Int, _ result: Bool?) -> String {
        switch result {
        case .some(true): return "feature.photo.loaded.\(index)"
        case .some(false): return "feature.photo.failed.\(index)"
        case .none: return "feature.photo.\(index)"
        }
    }

    private struct ViewerStart: Identifiable { let index: Int; var id: Int { index } }

    var body: some View {
        // Always one real view (a hairline), so the task below runs even while there is no strip: a task on an empty
        // Group never starts.
        VStack(spacing: 0) {
            Color.clear.frame(height: 1).accessibilityHidden(true)
            if !photos.isEmpty, let service {
                VStack(alignment: .leading, spacing: Spacing.s8) {
                    Text(verbatim: String(format: String(localized: "details_photos"), photos.count))
                        .font(FieldFont.secondary).foregroundStyle(Contour.muted)
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: Spacing.s8) {
                            ForEach(Array(photos.enumerated()), id: \.element.id) { index, photo in
                                Button { viewing = ViewerStart(index: index) } label: {
                                    PhotoTile(photo: photo, edge: 88, maxEdge: 320, service: service) { results[photo.id] = $0 }
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel(Text(verbatim: String(format: String(localized: "details_photo_cd"), index + 1, photos.count)))
                                .accessibilityIdentifier(Self.tileId(index, results[photo.id]))
                            }
                        }
                    }
                }
                .padding(.horizontal, Spacing.s16).padding(.bottom, Spacing.s12)
                .accessibilityIdentifier("feature.photos")
                .fullScreenCover(item: $viewing) { start in
                    PhotoViewer(photos: photos, start: start.index, service: service, onClose: { viewing = nil }) { photo in
                        photos.removeAll { $0.id == photo.id }
                        if photos.isEmpty { viewing = nil }
                        Task {
                            // Being sent this very moment: it stays, so show it again.
                            if await !service.delete(context, photo) {
                                photos = await service.find(context, true)
                                alertText = String(localized: "details_photo_sending")
                                viewing = nil
                            }
                        }
                    }
                }
            }
            if let alertText {
                Text(verbatim: alertText)
                    .font(FieldFont.secondary).foregroundStyle(Contour.danger)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, Spacing.s16).padding(.bottom, Spacing.s12)
                    .accessibilityIdentifier("feature.photos.message")
            }
        }
        .task(id: context) {
            guard let service else { return }
            alertText = nil
            // Asked whatever the path monitor says (it can read "unsatisfied" on a runner that is reachable): an offline phone just gets no answer.
            let refused = await service.refusals(context)
            photos = await service.find(context, true)
            if !refused.isEmpty { alertText = String(format: String(localized: "details_photo_delete_refused"), refused.joined(separator: "; ")) }
        }
    }
}

/// One picture, square, cropped to fill; a "!" when it cannot be read (offline and never opened).
struct PhotoTile: View {
    let photo: FeaturePhoto
    let edge: CGFloat
    let maxEdge: CGFloat
    let service: PhotoService
    var onResult: (Bool) -> Void = { _ in }
    @State private var image: UIImage?
    @State private var done = false

    var body: some View {
        ZStack {
            Rectangle().fill(Contour.muted.opacity(0.15))
            if let image {
                Image(uiImage: image).resizable().scaledToFill()
            } else if done {
                Text(verbatim: "!").font(FieldFont.title).foregroundStyle(Contour.muted)
            }
        }
        .frame(width: edge, height: edge)
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .task(id: photo.id) {
            image = await service.image(photo, maxEdge)
            done = true
            onResult(image != nil)
        }
    }
}

/// Which picture a step from `page` lands on, or nil at either end (there is nothing past the first or last).
enum PhotoPaging {
    static func target(page: Int, count: Int, delta: Int) -> Int? {
        let next = page + delta
        return next >= 0 && next < count && count > 1 ? next : nil
    }

    /// The page to show for a list of `count` pictures: the one asked for if it is still there, else the nearest that is
    /// (the last one after the last picture was deleted, 0 for an empty list). The pager's selection goes through this on
    /// every pass, so it never names a picture that has just been removed (the iOS 27 SDK may crash on that).
    static func clamped(page: Int, count: Int) -> Int {
        min(max(page, 0), max(count - 1, 0))
    }
}

/// The larger view: swipe between the pictures, double-tap to zoom, Close to leave.
struct PhotoViewer: View {
    let photos: [FeaturePhoto]
    let service: PhotoService
    let onClose: () -> Void
    /// Called after the person confirms; nil when pictures cannot be deleted here.
    let onDelete: ((FeaturePhoto) -> Void)?
    @State private var page: Int
    @State private var confirmDelete = false
    /// Whether the picture on screen is zoomed in; the arrows step aside then, as on Android.
    @State private var zoomed = false

    init(photos: [FeaturePhoto], start: Int, service: PhotoService, onClose: @escaping () -> Void, onDelete: ((FeaturePhoto) -> Void)? = nil) {
        self.photos = photos
        self.service = service
        self.onClose = onClose
        self.onDelete = onDelete
        _page = State(initialValue: PhotoPaging.clamped(page: start, count: photos.count))
    }

    /// The pager's selection: always a picture that exists.
    private var shownPage: Binding<Int> {
        Binding(get: { PhotoPaging.clamped(page: page, count: photos.count) }, set: { page = $0 })
    }

    @ViewBuilder
    private func stepButton(delta: Int, symbol: String, id: String, label: LocalizedStringKey) -> some View {
        let target = PhotoPaging.target(page: page, count: photos.count, delta: delta)
        Button {
            if let target { withAnimation { page = target } }
        } label: {
            Image(systemName: symbol).font(.title2.weight(.semibold)).foregroundStyle(.white)
                .frame(width: Spacing.touchTarget, height: Spacing.touchTarget)
                .background(Color.black.opacity(0.35), in: Circle())
        }
        .opacity(target == nil ? 0 : 1)
        .disabled(target == nil)
        .accessibilityHidden(target == nil)
        .accessibilityLabel(Text(label))
        .accessibilityIdentifier(id)
    }

    var body: some View {
        ZStack(alignment: .top) {
            Color.black.ignoresSafeArea()
            // The selection is clamped on the way in, so in the pass where a picture has just been deleted it already
            // names one that exists; waiting for `onChange` below left one pass pointing past the end of the list.
            if !photos.isEmpty {
                TabView(selection: shownPage) {
                    ForEach(Array(photos.enumerated()), id: \.element.id) { index, photo in
                        ZoomablePhoto(photo: photo, service: service, onZoom: { if page == index { zoomed = $0 } }).tag(index)
                    }
                }
                .tabViewStyle(.page(indexDisplayMode: .never))
                .ignoresSafeArea()
            }
            // Arrows beside the swipe, so moving on is easy to find and works for anyone who cannot swipe.
            if photos.count > 1 && !zoomed {
                HStack {
                    stepButton(delta: -1, symbol: "chevron.left", id: "feature.photo.previous", label: "details_photo_previous")
                    Spacer()
                    stepButton(delta: 1, symbol: "chevron.right", id: "feature.photo.next", label: "details_photo_next")
                }
                .padding(.horizontal, Spacing.s8)
                .frame(maxHeight: .infinity)
            }
            ZStack {
                Text(verbatim: "\(page + 1) / \(photos.count)").font(FieldFont.title).foregroundStyle(.white)
                HStack {
                    if let onDelete, photos.indices.contains(page), photos[page].deletable {
                        Button { confirmDelete = true } label: {
                            Text("details_photo_delete").font(FieldFont.rowTitle).foregroundStyle(Contour.danger)
                                .frame(minHeight: Spacing.touchTarget).padding(.horizontal, Spacing.s12)
                        }
                        .accessibilityIdentifier("feature.photo.delete")
                        .confirmationDialog("details_photo_delete_title", isPresented: $confirmDelete, titleVisibility: .visible) {
                            Button("details_photo_delete", role: .destructive) {
                                if photos.indices.contains(page) { onDelete(photos[page]) }
                            }
                            Button("details_close", role: .cancel) {}
                        } message: { Text("details_photo_delete_body") }
                    }
                    Spacer()
                    Button(action: onClose) {
                        Text("details_close").font(FieldFont.rowTitle).foregroundStyle(.white)
                            .frame(minHeight: Spacing.touchTarget).padding(.horizontal, Spacing.s12)
                    }
                    .accessibilityIdentifier("feature.photo.close")
                }
            }
            .padding(.horizontal, Spacing.s8)
        }
        // A container, so the buttons inside keep their own identifiers instead of taking this one.
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("feature.photo.viewer")
        .onChange(of: photos.count) { count in page = PhotoPaging.clamped(page: page, count: count) }
    }
}

private struct ZoomablePhoto: View {
    let photo: FeaturePhoto
    let service: PhotoService
    var onZoom: (Bool) -> Void = { _ in }
    @State private var image: UIImage?
    @State private var done = false
    @State private var scale: CGFloat = 1
    @State private var pinch: CGFloat = 1
    @State private var offset: CGSize = .zero
    @State private var drag: CGSize = .zero

    var body: some View {
        GeometryReader { box in
            ZStack {
                if let image {
                    Image(uiImage: image).resizable().scaledToFit()
                        .frame(width: box.size.width, height: box.size.height)
                        .scaleEffect(max(1, scale * pinch))
                        .offset(x: offset.width + drag.width, y: offset.height + drag.height)
                        .gesture(
                            MagnificationGesture()
                                .onChanged { pinch = $0 }
                                .onEnded { value in
                                    scale = min(max(scale * value, 1), 5)
                                    pinch = 1
                                    if scale == 1 { offset = .zero }
                                }
                        )
                        .simultaneousGesture(
                            // Dragging pans only while zoomed in. At 1x the gesture is not attached at all: even a drag
                            // that does nothing takes the touch from the pager, so the swipe between pictures stopped.
                            DragGesture()
                                .onChanged { if scale > 1 { drag = $0.translation } }
                                .onEnded { value in
                                    if scale > 1 { offset = CGSize(width: offset.width + value.translation.width, height: offset.height + value.translation.height) }
                                    drag = .zero
                                },
                            including: scale > 1 ? .all : .subviews
                        )
                        .onTapGesture(count: 2) {
                            withAnimation { scale = scale > 1 ? 1 : 2.5; offset = .zero }
                        }
                } else if done {
                    Text("details_photo_unavailable").font(FieldFont.body).foregroundStyle(.white).multilineTextAlignment(.center).padding(Spacing.s24)
                } else {
                    ProgressView().tint(.white)
                }
            }
            .frame(width: box.size.width, height: box.size.height)
        }
        .task(id: photo.id) {
            image = await service.image(photo, 2048)
            done = true
        }
        .onChange(of: scale) { onZoom($0 > 1) }
    }
}
