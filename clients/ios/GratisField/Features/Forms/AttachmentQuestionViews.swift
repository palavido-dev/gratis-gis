// SPDX-License-Identifier: AGPL-3.0-or-later
import AVFoundation
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// A signature, audio or file question: the files kept on the phone for it, and the way to add one. The answer is
/// the list of file ids, as for a photo. Files wait on the phone until the form is submitted.
struct AttachmentQuestionView: View {
    let question: FormQuestion
    let label: String
    let ids: [String]
    let enabled: Bool
    let photos: PhotoSupport
    let onChange: ([String], [String: BlobFacts]) -> Void

    @State private var facts: [String: BlobFacts] = [:]
    @State private var message: String?
    @State private var showPicker = false
    @State private var showRecorder = false
    @State private var showPad = false
    @State private var confirmClear = false

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s8) {
            Text(verbatim: label).font(FieldFont.label).foregroundStyle(Contour.ink)
            if ids.isEmpty {
                Text(emptyKey).font(FieldFont.secondary).foregroundStyle(Contour.muted)
            } else {
                if question.kind != .signature {
                    Text(verbatim: String(format: String(localized: countKey), ids.count)).font(FieldFont.secondary).foregroundStyle(Contour.muted)
                }
                ForEach(ids, id: \.self) { id in row(id) }
            }
            if let message { Text(verbatim: message).font(FieldFont.caption).foregroundStyle(Contour.danger) }
            if enabled { controls }
        }
        .task(id: ids) { facts = await photos.facts(ids) }
        .sheet(isPresented: $showPicker) {
            DocumentPicker { urls in
                showPicker = false
                Task { await addPicked(urls) }
            }
        }
        .sheet(isPresented: $showRecorder) {
            AudioRecorderSheet(maxSeconds: question.maxDurationSec) { data, name in
                showRecorder = false
                if let data, let name { Task { await add(data, name, "audio/mp4") } }
            }
        }
        .sheet(isPresented: $showPad) {
            SignaturePadSheet { png in
                showPad = false
                if let png { Task { await replaceSignature(png) } }
            }
        }
        .confirmationDialog(String(localized: "form_signature_clear_title"), isPresented: $confirmClear, titleVisibility: .visible) {
            Button(String(localized: "form_clear"), role: .destructive) { Task { await clearAll() } }
            Button(String(localized: "camera_done"), role: .cancel) {}
        } message: { Text("form_signature_clear_message") }
    }

    private var emptyKey: LocalizedStringKey {
        switch question.kind {
        case .signature: return "form_no_signature"
        case .audio: return "form_no_audio"
        default: return "form_no_files"
        }
    }

    private var countKey: String { question.kind == .audio ? "form_audio_count" : "form_file_count" }

    @ViewBuilder private var controls: some View {
        switch question.kind {
        case .signature:
            Button { if ids.isEmpty { showPad = true } else { confirmClear = true } } label: {
                Label(String(localized: ids.isEmpty ? "form_sign_save" : "form_clear"), systemImage: ids.isEmpty ? "signature" : "xmark")
            }
            .buttonStyle(.bordered)
        case .audio:
            Button { showRecorder = true } label: { Label(String(localized: "form_record_audio"), systemImage: "mic") }.buttonStyle(.bordered)
        default:
            Button { showPicker = true } label: { Label(String(localized: "form_add_file"), systemImage: "doc.badge.plus") }.buttonStyle(.bordered)
        }
    }

    private func row(_ id: String) -> some View {
        HStack {
            if question.kind == .signature, let data = photos.store.data(id), let image = UIImage(data: data) {
                Image(uiImage: image).resizable().scaledToFit().frame(height: 60)
                    .background(Color.white).clipShape(RoundedRectangle(cornerRadius: Radius.sm))
            } else {
                Image(systemName: question.kind == .audio ? "waveform" : "doc")
                Text(verbatim: facts[id]?.fileName ?? "").font(FieldFont.body).lineLimit(1)
            }
            Spacer()
            if enabled && question.kind != .signature {
                Button { Task { await remove(id) } } label: { Image(systemName: "xmark.circle.fill") }
                    .accessibilityLabel(Text("form_remove_photo"))
            }
        }
    }

    private func add(_ data: Data, _ name: String, _ mime: String) async {
        message = nil
        do {
            let added = try await photos.addFile(questionKey: question.id, data: data, fileName: name, mimeType: mime, limit: question.maxBytes)
            onChange(ids + [added.record.id], [added.record.id: added.facts])
        } catch { message = error.localizedDescription }
    }

    private func addPicked(_ urls: [URL]) async {
        for url in urls {
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            guard let data = try? Data(contentsOf: url) else { message = String(localized: "form_photo_unreadable"); continue }
            let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
            await add(data, url.lastPathComponent, mime)
        }
    }

    private func remove(_ id: String) async {
        await photos.remove(id)
        onChange(ids.filter { $0 != id }, [:])
    }

    private func clearAll() async {
        for id in ids { await photos.remove(id) }
        onChange([], [:])
    }

    private func replaceSignature(_ png: Data) async {
        message = nil
        do {
            let added = try await photos.addFile(questionKey: question.id, data: png, fileName: "signature.png", mimeType: "image/png", limit: question.maxBytes)
            for id in ids { await photos.remove(id) }
            onChange([added.record.id], [added.record.id: added.facts])
        } catch { message = error.localizedDescription }
    }
}

/// The system's file picker. The files are copied out so they can be read after the picker closes.
struct DocumentPicker: UIViewControllerRepresentable {
    let done: ([URL]) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(done) }

    func makeUIViewController(context: Context) -> UIDocumentPickerViewController {
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.item], asCopy: true)
        picker.allowsMultipleSelection = true
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ uiViewController: UIDocumentPickerViewController, context: Context) {}

    final class Coordinator: NSObject, UIDocumentPickerDelegate {
        let done: ([URL]) -> Void
        init(_ done: @escaping ([URL]) -> Void) { self.done = done }
        func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) { done(urls) }
        func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) { done([]) }
    }
}

/// Draw a signature with a finger. Saved as a PNG on white.
struct SignaturePadSheet: View {
    let done: (Data?) -> Void
    @State private var strokes: [[CGPoint]] = []
    @State private var size = CGSize(width: 320, height: 200)

    var body: some View {
        NavigationStack {
            VStack(spacing: Spacing.s16) {
                Canvas { context, _ in
                    for stroke in strokes {
                        var path = Path()
                        path.addLines(stroke)
                        context.stroke(path, with: .color(.black), style: StrokeStyle(lineWidth: 3, lineCap: .round, lineJoin: .round))
                    }
                }
                .background(Color.white)
                .overlay(RoundedRectangle(cornerRadius: Radius.md).stroke(Contour.muted.opacity(0.5)))
                .frame(height: 240)
                .background(GeometryReader { g in Color.clear.onAppear { size = g.size } })
                .gesture(DragGesture(minimumDistance: 0)
                    .onChanged { v in
                        if v.translation == .zero { strokes.append([v.location]) } else if !strokes.isEmpty { strokes[strokes.count - 1].append(v.location) }
                    })
                HStack {
                    Button(String(localized: "form_clear")) { strokes = [] }.buttonStyle(.bordered)
                    Spacer()
                    Button(String(localized: "form_sign_save")) { done(render()) }.buttonStyle(.borderedProminent)
                        .disabled(strokes.allSatisfy { $0.count < 2 })
                }
                Spacer()
            }
            .padding(Spacing.s16)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(String(localized: "camera_done")) { done(nil) } } }
        }
    }

    private func render() -> Data? {
        let canvas = size
        return UIGraphicsImageRenderer(size: canvas).image { ctx in
            UIColor.white.setFill()
            ctx.fill(CGRect(origin: .zero, size: canvas))
            UIColor.black.setStroke()
            for stroke in strokes {
                let path = UIBezierPath()
                path.lineWidth = 3
                path.lineCapStyle = .round
                path.lineJoinStyle = .round
                guard let first = stroke.first else { continue }
                path.move(to: first)
                for p in stroke.dropFirst() { path.addLine(to: p) }
                path.stroke()
            }
        }.pngData()
    }
}

/// Record a clip: Record, Stop, then it is kept for the question (AAC in an m4a, as on Android).
struct AudioRecorderSheet: View {
    let maxSeconds: Int?
    let done: (Data?, String?) -> Void

    @State private var recorder: AVAudioRecorder?
    @State private var file: URL?
    @State private var seconds = 0
    @State private var problem: String?
    @State private var denied = false
    private let tick = Timer.publish(every: 1, on: .main, in: .common).autoconnect()

    var body: some View {
        NavigationStack {
            VStack(spacing: Spacing.s16) {
                if denied {
                    Text("audio_permission_body")
                } else {
                    Text(verbatim: recorder != nil ? String(format: String(localized: "audio_recording"), seconds) : String(localized: "audio_ready"))
                        .font(FieldFont.rowTitle)
                    Button(recorder != nil ? String(localized: "audio_stop") : String(localized: "audio_record")) { toggle() }
                        .buttonStyle(.borderedProminent)
                }
                if let problem { Text(verbatim: problem).font(FieldFont.caption).foregroundStyle(Contour.danger) }
                Spacer()
            }
            .padding(Spacing.s16)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(String(localized: "camera_done")) { cancel() } } }
        }
        .onReceive(tick) { _ in
            guard recorder != nil else { return }
            seconds += 1
            if let max = maxSeconds, max > 0, seconds >= max { toggle() }
        }
    }

    private func toggle() {
        if recorder != nil { finish(); return }
        AVAudioSession.sharedInstance().requestRecordPermission { granted in
            DispatchQueue.main.async { if granted { start() } else { denied = true } }
        }
    }

    private func start() {
        do {
            try AVAudioSession.sharedInstance().setCategory(.playAndRecord, mode: .default)
            try AVAudioSession.sharedInstance().setActive(true)
            let url = FileManager.default.temporaryDirectory.appendingPathComponent("rec-\(UUID().uuidString).m4a")
            let settings: [String: Any] = [
                AVFormatIDKey: Int(kAudioFormatMPEG4AAC), AVSampleRateKey: 44_100, AVNumberOfChannelsKey: 1, AVEncoderBitRateKey: 64_000,
            ]
            let r = try AVAudioRecorder(url: url, settings: settings)
            guard r.record() else { throw NSError(domain: "audio", code: 1) }
            file = url
            recorder = r
            seconds = 0
            problem = nil
        } catch {
            problem = String(localized: "audio_unavailable")
        }
    }

    private func finish() {
        recorder?.stop()
        recorder = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        guard let url = file, let data = try? Data(contentsOf: url), !data.isEmpty else {
            problem = String(localized: "audio_save_failed")
            return
        }
        try? FileManager.default.removeItem(at: url)
        let f = DateFormatter()
        f.dateFormat = "yyyyMMdd-HHmmss"
        done(data, "audio-\(f.string(from: Date())).m4a")
    }

    private func cancel() {
        recorder?.stop()
        recorder = nil
        if let url = file { try? FileManager.default.removeItem(at: url) }
        done(nil, nil)
    }
}
