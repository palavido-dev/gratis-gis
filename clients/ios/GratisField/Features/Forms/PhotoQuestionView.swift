// SPDX-License-Identifier: AGPL-3.0-or-later
import PhotosUI
import SwiftUI
import UIKit

/// A photo question: thumbnails of what is kept on the phone, and the camera and the library to add more.
struct PhotoQuestionView: View {
    let label: String
    let ids: [String]
    let enabled: Bool
    let photos: PhotoSupport
    let questionKey: String
    /// The new list of ids and the device's facts about them.
    let onChange: ([String], [String: BlobFacts]) -> Void

    @State private var thumbs: [String: UIImage] = [:]
    @State private var showCamera = false
    @State private var showLibrary = false
    @State private var message: String?

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s8) {
            Text(verbatim: label).font(FieldFont.label).foregroundStyle(Contour.ink)
            if ids.isEmpty {
                Text("form_no_photos").font(FieldFont.secondary).foregroundStyle(Contour.muted)
            } else {
                Text(verbatim: String(format: String(localized: "form_photo_count"), ids.count)).font(FieldFont.secondary).foregroundStyle(Contour.muted)
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: Spacing.s8) {
                        ForEach(ids, id: \.self) { id in tile(id) }
                    }
                }
            }
            if let message { Text(verbatim: message).font(FieldFont.caption).foregroundStyle(Contour.danger) }
            if enabled {
                HStack(spacing: Spacing.s12) {
                    if UIImagePickerController.isSourceTypeAvailable(.camera) {
                        Button { showCamera = true } label: { Label(String(localized: "form_add_photo"), systemImage: "camera") }
                            .buttonStyle(.bordered)
                    }
                    Button { showLibrary = true } label: { Label(String(localized: "form_add_photo_gallery"), systemImage: "photo.on.rectangle") }
                        .buttonStyle(.bordered)
                }
            }
        }
        .task(id: ids) { await loadThumbs() }
        .fullScreenCover(isPresented: $showCamera) {
            CameraPicker { data in
                showCamera = false
                if let data { Task { await add([data]) } }
            }
            .ignoresSafeArea()
        }
        .sheet(isPresented: $showLibrary) {
            LibraryPicker { datas in
                showLibrary = false
                if !datas.isEmpty { Task { await add(datas) } }
            }
        }
    }

    private func tile(_ id: String) -> some View {
        ZStack(alignment: .topTrailing) {
            Group {
                if let image = thumbs[id] {
                    Image(uiImage: image).resizable().scaledToFill()
                } else {
                    Contour.surface2
                }
            }
            .frame(width: 84, height: 84)
            .clipShape(RoundedRectangle(cornerRadius: Radius.md))
            if enabled {
                Button { Task { await remove(id) } } label: {
                    Image(systemName: "xmark.circle.fill").symbolRenderingMode(.palette).foregroundStyle(.white, .black.opacity(0.6))
                }
                .accessibilityLabel(Text("form_remove_photo"))
                .padding(4)
            }
        }
    }

    private func loadThumbs() async {
        for id in ids where thumbs[id] == nil {
            if let image = await photos.thumbnail(id) { thumbs[id] = image }
        }
    }

    private func add(_ images: [Data]) async {
        message = nil
        var next = ids
        var facts: [String: BlobFacts] = [:]
        for data in images {
            do {
                let added = try await photos.add(questionKey: questionKey, image: data)
                next.append(added.record.id)
                facts[added.record.id] = added.facts
            } catch {
                message = error.localizedDescription
            }
        }
        if next != ids { onChange(next, facts) }
    }

    private func remove(_ id: String) async {
        await photos.remove(id)
        thumbs[id] = nil
        onChange(ids.filter { $0 != id }, [:])
    }
}

/// The camera, as the system's own picker. A cancelled capture returns nil.
struct CameraPicker: UIViewControllerRepresentable {
    let done: (Data?) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(done) }

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) {}

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let done: (Data?) -> Void
        init(_ done: @escaping (Data?) -> Void) { self.done = done }

        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            done((info[.originalImage] as? UIImage)?.jpegData(compressionQuality: 1))
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { done(nil) }
    }
}

/// The photo library, several pictures at once. Needs no permission: the system shows only what the person picks.
struct LibraryPicker: UIViewControllerRepresentable {
    let done: ([Data]) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(done) }

    func makeUIViewController(context: Context) -> PHPickerViewController {
        var config = PHPickerConfiguration()
        config.filter = .images
        config.selectionLimit = 0
        let picker = PHPickerViewController(configuration: config)
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ uiViewController: PHPickerViewController, context: Context) {}

    final class Coordinator: NSObject, PHPickerViewControllerDelegate {
        let done: ([Data]) -> Void
        init(_ done: @escaping ([Data]) -> Void) { self.done = done }

        func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
            let group = DispatchGroup()
            var datas: [(Int, Data)] = []
            let lock = NSLock()
            for (i, r) in results.enumerated() {
                group.enter()
                r.itemProvider.loadDataRepresentation(forTypeIdentifier: "public.image") { data, _ in
                    if let data { lock.lock(); datas.append((i, data)); lock.unlock() }
                    group.leave()
                }
            }
            group.notify(queue: .main) { [done] in done(datas.sorted { $0.0 < $1.0 }.map(\.1)) }
        }
    }
}
