// SPDX-License-Identifier: AGPL-3.0-or-later
import QuickLook
import SwiftUI

/// Files made ready for the system preview. The preview picks how to show a file (a PDF, a picture, a voice note with
/// play controls) by its extension, so the file goes into a temporary folder under its own name.
enum PreviewFiles {
    static var folder: URL { FileManager.default.temporaryDirectory.appendingPathComponent("file-previews", isDirectory: true) }

    /// A file name that is safe to write, keeping its extension.
    static func safeName(_ name: String) -> String {
        let cleaned = name.replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: ":", with: "_")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return cleaned.isEmpty || cleaned == "." || cleaned == ".." ? "file" : cleaned
    }

    /// The types handed to the preview: documents, pictures, sound and plain data. The extension comes from whoever
    /// collected the record, so anything else is never opened. Same list as the Android app.
    static let allowedExtensions: Set<String> = [
        "pdf", "jpg", "jpeg", "png", "webp", "gif", "heic", "heif",
        "m4a", "mp3", "wav", "ogg", "aac", "3gp", "amr", "opus",
        "txt", "csv", "doc", "docx", "xls", "xlsx", "ppt", "pptx",
    ]

    static func isAllowed(_ name: String) -> Bool {
        allowedExtensions.contains((safeName(name) as NSString).pathExtension.lowercased())
    }

    static func write(_ data: Data, named name: String) -> URL? {
        guard isAllowed(name), let target = target(for: name) else { return nil }
        return (try? data.write(to: target, options: .atomic)) == nil ? nil : target
    }

    static func copy(of source: URL, named name: String) -> URL? {
        guard isAllowed(name), FileManager.default.fileExists(atPath: source.path), let target = target(for: name) else { return nil }
        return (try? FileManager.default.copyItem(at: source, to: target)) == nil ? nil : target
    }

    /// Each file gets a folder of its own, so two files with one name do not meet.
    private static func target(for name: String) -> URL? {
        let dir = folder.appendingPathComponent(UUID().uuidString, isDirectory: true)
        guard (try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)) != nil else { return nil }
        return dir.appendingPathComponent(safeName(name))
    }

    static func clear() { try? FileManager.default.removeItem(at: folder) }
}

/// The system's own preview (QuickLook) of one file.
struct QuickLookView: UIViewControllerRepresentable {
    let url: URL
    let onDone: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(url: url, onDone: onDone) }

    func makeUIViewController(context: Context) -> UINavigationController {
        let preview = QLPreviewController()
        preview.dataSource = context.coordinator
        preview.delegate = context.coordinator
        return UINavigationController(rootViewController: preview)
    }

    func updateUIViewController(_ controller: UINavigationController, context: Context) {}

    final class Coordinator: NSObject, QLPreviewControllerDataSource, QLPreviewControllerDelegate {
        let url: URL
        let onDone: () -> Void
        init(url: URL, onDone: @escaping () -> Void) { self.url = url; self.onDone = onDone }
        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem { url as NSURL }
        func previewControllerDidDismiss(_ controller: QLPreviewController) { onDone() }
    }
}

/// A file of an answer on the details sheet: its name, and a tap opens it in the preview.
struct FileOpenButton: View {
    let file: ReadoutFile
    let service: PhotoService
    @State private var opened: URL?
    @State private var loading = false
    @State private var failed = false

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s4) {
            Button {
                guard !loading else { return }
                loading = true
                failed = false
                Task {
                    let url = await service.open(file)
                    loading = false
                    if let url { opened = url } else { failed = true }
                }
            } label: {
                HStack(spacing: Spacing.s8) {
                    if loading { ProgressView() } else { Image(systemName: "doc.text.magnifyingglass") }
                    Text(verbatim: file.name).font(FieldFont.body).lineLimit(2).multilineTextAlignment(.leading)
                    Spacer(minLength: 0)
                }
                .foregroundStyle(Contour.accent)
                .frame(minHeight: Spacing.touchTarget)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("feature.file.open")
            if failed {
                Text("details_file_unavailable").font(FieldFont.secondary).foregroundStyle(Contour.danger)
                    .accessibilityIdentifier("feature.file.unavailable")
            }
        }
        .fullScreenCover(item: Binding(get: { opened.map(OpenedFile.init) }, set: { if $0 == nil { opened = nil } })) { item in
            QuickLookView(url: item.url) { opened = nil }.ignoresSafeArea()
        }
    }

    private struct OpenedFile: Identifiable { let url: URL; var id: URL { url } }
}
