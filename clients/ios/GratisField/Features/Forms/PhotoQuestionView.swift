// SPDX-License-Identifier: AGPL-3.0-or-later
import AVFoundation
import PhotosUI
import SwiftUI
import UIKit

/// A photo question: thumbnails of what is kept on the phone, and the camera and the library to add more.
struct PhotoQuestionView: View {
    let label: String
    let ids: [String]
    let enabled: Bool
    /// Whether a held picture can be taken off; defaults to `enabled`. A draft's held photos stay removable when adding is off.
    var canRemove: Bool?
    let photos: PhotoSupport
    let questionKey: String
    /// The most pictures the question takes; nil is no limit.
    var maxCount: Int?
    /// Photos the record already holds on the portal for this question (an edit); they count toward the limit.
    var stored: Int = 0
    /// What is said when there are no pictures.
    var emptyKey: LocalizedStringKey = "form_no_photos"
    /// The answer path, so a screen opened from here closes if the question goes while it is open. Nil for the record's own photos.
    var path: String?
    /// The new list of ids and the device's facts about them.
    let onChange: ([String], [String: BlobFacts]) -> Void

    @State private var thumbs: [String: UIImage] = [:]
    @Environment(\.formPresenter) private var presenter
    @State private var message: String?

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s8) {
            if !label.isEmpty { Text(verbatim: label).font(FieldFont.label).foregroundStyle(Contour.ink) }
            if ids.isEmpty {
                Text(emptyKey).font(FieldFont.secondary).foregroundStyle(Contour.muted)
            } else {
                Text(verbatim: String(format: String(localized: "form_photo_count"), ids.count)).font(FieldFont.secondary).foregroundStyle(Contour.muted)
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: Spacing.s8) {
                        ForEach(ids, id: \.self) { id in tile(id) }
                    }
                }
            }
            if let message { Text(verbatim: message).font(FieldFont.caption).foregroundStyle(Contour.danger) }
            if enabled && remaining != 0 {
                HStack(spacing: Spacing.s12) {
                    if AVCaptureDevice.default(for: .video) != nil {
                        Button { openCamera() } label: { Label(String(localized: "form_add_photo"), systemImage: "camera") }
                            .buttonStyle(.bordered)
                    }
                    Button { openLibrary() } label: { Label(String(localized: "form_add_photo_gallery"), systemImage: "photo.on.rectangle") }
                        .buttonStyle(.bordered)
                }
            }
        }
        .task(id: ids) { await loadThumbs() }
    }

    /// The camera and the gallery are the form's to show (see `FormPresenter`).
    private func openCamera() {
        let initial = ids, cap = maxCount.map { $0 > 0 ? max(1, $0 - stored) : $0 }
        let photos = photos, key = questionKey, onChange = onChange
        presenter?.present(fullScreen: true, path: path) { close in
            AnyView(MultiShotCamera(initial: initial, maxCount: cap, photos: photos, questionKey: key,
                                    onChange: { newIds, newFacts in onChange(newIds, newFacts) },
                                    done: { close() }))
        }
    }

    private func openLibrary() {
        let limit = Self.pickLimit(remaining: remaining)
        // Where the pictures belong, remembered now: saving them takes time, and the entry may be gone by then.
        let scope = path.flatMap { p in presenter.map { (path: p, keys: $0.entryKeys(for: p)) } }
        presenter?.present(fullScreen: false, path: path) { close in
            AnyView(LibraryPicker(selectionLimit: limit) { results in
                close()
                if !results.isEmpty { Task { await addPicked(results, scope: scope) } }
            })
        }
    }

    /// Most pictures taken from one multi-pick, as on Android (`GalleryPhotoImporter.MAX_PICK`): a guard against a whole
    /// camera roll. A question that fits fewer lowers it.
    static let maxPick = 50

    static func pickLimit(remaining: Int?) -> Int { min(remaining ?? maxPick, maxPick) }

    /// How many more pictures fit; nil when the question has no limit.
    private var remaining: Int? { maxCount.flatMap { $0 > 0 ? max(0, $0 - stored - ids.count) : nil } }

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
            if canRemove ?? enabled {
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

    /// Library picks are read and kept one at a time, so a dozen large pictures are never in memory together, and a
    /// picture that cannot be read is reported instead of dropped silently.
    private func addPicked(_ results: [PHPickerResult], scope: (path: String, keys: [String: String])? = nil) async {
        message = nil
        var next = ids
        var facts: [String: BlobFacts] = [:]
        var failed = 0
        for result in results {
            guard let data = await LibraryPicker.load(result) else { failed += 1; continue }
            do {
                let added = try await photos.add(questionKey: questionKey, image: data)
                next.append(added.record.id)
                facts[added.record.id] = added.facts
            } catch {
                failed += 1
            }
        }
        if failed > 0 { message = String(localized: "form_photo_unreadable") }
        // The question's entry was removed while the pictures were being saved: they must not land in another entry.
        if let scope, let presenter, !presenter.isStillThere(path: scope.path, keys: scope.keys) {
            for id in facts.keys { await photos.remove(id) }
            return
        }
        if next != ids { onChange(next, facts) }
    }

    private func remove(_ id: String) async {
        await photos.remove(id)
        thumbs[id] = nil
        onChange(ids.filter { $0 != id }, [:])
    }
}

/// The photo library, several pictures at once. Needs no permission: the system shows only what the person picks.
struct LibraryPicker: UIViewControllerRepresentable {
    /// 0 is no limit.
    let selectionLimit: Int
    let done: ([PHPickerResult]) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(done) }

    func makeUIViewController(context: Context) -> PHPickerViewController {
        var config = PHPickerConfiguration()
        config.filter = .images
        config.selectionLimit = selectionLimit
        let picker = PHPickerViewController(configuration: config)
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ uiViewController: PHPickerViewController, context: Context) {}

    /// The bytes of one pick, nil when it cannot be read.
    static func load(_ result: PHPickerResult) async -> Data? {
        await withCheckedContinuation { cont in
            result.itemProvider.loadDataRepresentation(forTypeIdentifier: "public.image") { data, _ in cont.resume(returning: data) }
        }
    }

    final class Coordinator: NSObject, PHPickerViewControllerDelegate {
        let done: ([PHPickerResult]) -> Void
        init(_ done: @escaping ([PHPickerResult]) -> Void) { self.done = done }

        func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) { done(results) }
    }
}
