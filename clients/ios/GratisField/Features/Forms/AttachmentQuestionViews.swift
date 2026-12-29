// SPDX-License-Identifier: AGPL-3.0-or-later
import AVFoundation
import Combine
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
    /// What the files are stored under: the question's id, or the entry's own id for a question inside an entry.
    var fileKey: String?
    /// How many files the record already holds on the portal (an edit); they are listed under the question.
    var storedCount = 0
    /// Where the answer lives in the response, and the response now: a recording that ends after the form was left needs both.
    var path = ""
    var response: () -> JSONObject = { [:] }
    /// The stable ids of the form's entries now, so a recording remembers its entry by id.
    var entryIds: () -> [String: [String]] = { [:] }
    /// The family token of those ids (see `EntryIds.newLineage`), remembered by a recording with its entry ids.
    var entryLineage: () -> String = { "" }
    let onChange: ([String], [String: BlobFacts]) -> Void

    @State private var facts: [String: BlobFacts] = [:]
    @State private var message: String?
    @State private var showPicker = false
    /// The recording in progress: what the form looked like when it started, kept as a plain value that the recorder's
    /// completion closes over (this view's own state is gone once the form has been left).
    @State private var run: RecorderRun?
    @State private var showPad = false
    @State private var confirmClear = false
    /// A video recording is open, and a stored clip is being played.
    @State private var filming: RecorderRun?
    @State private var playing: URL?
    @State private var confirmRetake = false
    /// The clips the question holds now, kept up to date as clips are added (the recorder outlives the view's own copy of `ids`).
    @State private var latest: [String] = []
    @State private var confirmDelete: String?

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s8) {
            Text(verbatim: label).font(FieldFont.label).foregroundStyle(Contour.ink)
            if ids.isEmpty && storedCount == 0 {
                Text(emptyKey).font(FieldFont.secondary).foregroundStyle(Contour.muted)
            } else {
                if question.kind != .signature {
                    Text(verbatim: String(format: countKey, ids.count)).font(FieldFont.secondary).foregroundStyle(Contour.muted)
                }
                ForEach(ids, id: \.self) { id in row(id) }
            }
            if let message { Text(verbatim: message).font(FieldFont.caption).foregroundStyle(Contour.danger) }
            if enabled { controls }
        }
        .task(id: ids) { facts = await photos.facts(ids) }
        .onAppear { latest = ids }
        .onChange(of: ids) { latest = $0 }
        // The importer's addresses stay usable after the callback while access is held, so the files are read off the main
        // thread, inside the access window (an iCloud file is brought down first and the screen does not freeze).
        .fileImporter(isPresented: $showPicker, allowedContentTypes: FileAcceptFilter.types(question.accept), allowsMultipleSelection: true) { result in
            switch result {
            case .success(let urls):
                let held = urls.map { ($0, $0.startAccessingSecurityScopedResource()) }
                let cap = PhotoSupport.fileLimit(question.maxBytes)
                Task {
                    let picked = await Task.detached(priority: .userInitiated) { Self.read(urls, cap: cap) }.value
                    for (url, scoped) in held where scoped { url.stopAccessingSecurityScopedResource() }
                    await addPicked(picked)
                }
            case .failure(let error):
                message = error.localizedDescription
            }
        }
        .resignKeyboard(whenTrue: run != nil)
        .sheet(item: $run) { started in
            let entryKeys = started.entryKeys
            let lineage = started.lineage
            let support = photos
            AudioRecorderSheet(maxSeconds: question.maxDurationSec) { data, name in
                run = nil
                // From here until the clip is in the form or its draft, the form waits for it before it leaves or sends.
                if let data, let name {
                    let key = support.recordKey
                    OpenRecords.shared.clipStarted(key)
                    Task {
                        await add(data, name, "audio/mp4", entryKeys: entryKeys, lineage: lineage)
                        OpenRecords.shared.clipEnded(key)
                    }
                }
            }
        }
        .resignKeyboard(whenTrue: filming != nil)
        .sheet(item: $filming) { started in
            let entryKeys = started.entryKeys
            let lineage = started.lineage
            let support = photos
            VideoRecorderSheet(maxSeconds: question.maxDurationSec, maxBytes: question.maxBytes, room: videoRoom, held: latest.count, clip: { url, name, mime, original in
                // From here until the clip is in the form or its draft, the form waits for it before it leaves or sends.
                let key = support.recordKey
                OpenRecords.shared.clipStarted(key)
                Task {
                    await addClip(url, name, mime: mime, original: original, entryKeys: entryKeys, lineage: lineage)
                    OpenRecords.shared.clipEnded(key)
                }
            }, sidecar: {
                support.videoSidecar(questionKey: fileKey ?? question.id, path: path, entryKeys: entryKeys, lineage: lineage, maxBytes: question.maxBytes)
            }, close: { filming = nil })
        }
        .sheet(item: Binding(get: { playing.map { PlayedClip(url: $0) } }, set: { if $0 == nil { playing = nil } })) { clip in
            VideoPlayerSheet(source: clip.url)
        }
        .alert(Text("video_retake_title"), isPresented: $confirmRetake) {
            Button(String(localized: "video_retake")) { startFilming() }
            Button(String(localized: "video_keep"), role: .cancel) {}
        } message: { Text("video_retake_body") }
        .alert(Text("video_delete_title"), isPresented: Binding(get: { confirmDelete != nil }, set: { if !$0 { confirmDelete = nil } })) {
            Button(String(localized: "form_remove_photo"), role: .destructive) {
                if let id = confirmDelete { confirmDelete = nil; Task { await remove(id) } }
            }
            Button(String(localized: "video_keep"), role: .cancel) { confirmDelete = nil }
        } message: { Text("video_delete_body") }
        .resignKeyboard(whenTrue: showPad)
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

    /// How many more clips the question takes: its cap less the clips the record already holds.
    private var videoRoom: Int { max(question.maxCount ?? 1, 1) - storedCount }

    private func startFilming() {
        filming = RecorderRun(entryKeys: LateClips.entryKeys(entryIds(), path: path), lineage: entryLineage().isEmpty ? nil : entryLineage())
    }

    private var countKey: String {
        switch question.kind {
        case .audio: return String(localized: "form_audio_count")
        case .video: return String(localized: "form_video_count")
        default: return String(localized: "form_file_count")
        }
    }

    private var emptyKey: LocalizedStringKey {
        switch question.kind {
        case .signature: return "form_no_signature"
        case .audio: return "form_no_audio"
        case .video: return "form_no_video"
        default: return "form_no_files"
        }
    }

    /// How many more recordings or files the question takes: its author's `maxCount` less what the record already holds, or
    /// nil for any (the portal refuses a record over an explicit `maxCount` and sets none otherwise). A record already over
    /// it still opens and its files can still be removed.
    private var room: Int? { Self.room(kind: question.kind, maxCount: question.maxCount, stored: storedCount) }

    static func room(kind: QuestionKind, maxCount: Int?, stored: Int) -> Int? {
        guard kind == .audio || kind == .file, let cap = maxCount else { return nil }
        return max(max(cap, 1) - stored, 0)
    }

    private var full: Bool { room.map { ids.count >= $0 } ?? false }

    @ViewBuilder private var controls: some View {
        switch question.kind {
        case .signature:
            Button { if ids.isEmpty { showPad = true } else { confirmClear = true } } label: {
                Label(String(localized: ids.isEmpty ? "form_sign_save" : "form_clear"), systemImage: ids.isEmpty ? "signature" : "xmark")
            }
            .buttonStyle(.bordered)
        case .audio:
            Button { run = RecorderRun(entryKeys: LateClips.entryKeys(entryIds(), path: path),
                                                lineage: entryLineage().isEmpty ? nil : entryLineage()) } label: { Label(String(localized: "form_record_audio"), systemImage: "mic") }
                .buttonStyle(.bordered).disabled(full)
            if full { Text("audio_limit_reached").font(FieldFont.caption).foregroundStyle(Contour.muted).accessibilityIdentifier("audio.full") }
        case .video:
            // The question holds its author's maxCount (one when unset), counting a clip the record already has: a clip
            // over that is refused when the record is sent. A saved clip that fills it is removed first.
            if videoRoom <= 0 {
                Text("video_full_stored").font(FieldFont.caption).foregroundStyle(Contour.muted).accessibilityIdentifier("video.full")
            } else if ids.count > videoRoom {
                // Over the limit (a recovered or web-added clip made it so): nothing is deleted for the person, who removes one first.
                Text("video_over_limit").font(FieldFont.caption).foregroundStyle(Contour.muted).accessibilityIdentifier("video.over")
            } else {
                Button { if ids.count >= videoRoom { confirmRetake = true } else { startFilming() } } label: {
                    Label(String(localized: ids.isEmpty ? "form_record_video" : ids.count >= videoRoom ? "video_retake" : "form_record_video_again"), systemImage: "video")
                }
                .buttonStyle(.bordered)
                .accessibilityIdentifier("form.blob.add.\(path)")
            }
        default:
            Button { showPicker = true } label: { Label(String(localized: "form_add_file"), systemImage: "doc.badge.plus") }
                .buttonStyle(.bordered).disabled(full)
            if full { Text("form_file_limit").font(FieldFont.caption).foregroundStyle(Contour.muted).accessibilityIdentifier("form.file.full") }
        }
    }

    private func row(_ id: String) -> some View {
        HStack {
            if question.kind == .signature, let data = photos.store.data(id), let image = UIImage(data: data) {
                Image(uiImage: image).resizable().scaledToFit().frame(maxWidth: .infinity, maxHeight: 96, alignment: .leading)
                    .background(Color.white).clipShape(RoundedRectangle(cornerRadius: Radius.sm))
            } else {
                if question.kind == .video {
                    VideoTile(file: photos.store.url(id))
                } else {
                    Image(systemName: question.kind == .audio ? "waveform" : "doc")
                }
                Text(verbatim: facts[id]?.fileName ?? "").font(FieldFont.body).lineLimit(1)
            }
            Spacer()
            if question.kind == .video {
                Button { playing = photos.store.url(id) } label: { Image(systemName: "play.circle") }
                    .accessibilityLabel(Text("video_play"))
                    .accessibilityIdentifier("video.play.\(id)")
            }
            if enabled && question.kind != .signature {
                Button { if question.kind == .video { confirmDelete = id } else { Task { await remove(id) } } } label: { Image(systemName: "xmark.circle.fill") }
                    .accessibilityLabel(Text("form_remove_photo"))
            }
        }
    }

    private func add(_ data: Data, _ name: String, _ mime: String, entryKeys: [String: String] = [:],
                     lineage: String? = nil) async {
        message = nil
        do {
            let added = try await photos.addFile(questionKey: fileKey ?? question.id, data: data, fileName: name, mimeType: mime, limit: question.maxBytes)
            // The form was left while the clip was saving: it goes to the same record's open form, its stored draft or kept edit.
            let formOpen = await photos.formIsOpen()
            if (question.kind == .audio || question.kind == .video), !formOpen {
                _ = await photos.addLateClip(added.record.id, facts: added.facts, path: path, entryKeys: entryKeys, lineage: lineage)
                return
            }
            onChange(ids + [added.record.id], [added.record.id: added.facts])
        } catch { message = error.localizedDescription }
    }

    /// A recorded video, moved into the store. A question that holds a limited number of clips drops the oldest only
    /// once the new one is saved (a retake never leaves the question empty).
    private func addClip(_ url: URL, _ name: String, mime: String, original: URL, entryKeys: [String: String], lineage: String?) async {
        message = nil
        do {
            let added = try await photos.addFile(questionKey: fileKey ?? question.id, movingFile: url, fileName: name, mimeType: mime, limit: question.maxBytes,
                                              id: VideoPending.readSidecar(for: original)?.blobId)
            // The recording and its note go only once the clip is in the answer: until then a failure (or the app ending)
            // leaves them in the pending folder, and the next launch delivers the clip under the same id.
            let formOpen = await photos.formIsOpen()
            if !formOpen {
                _ = await photos.addLateClip(added.record.id, facts: added.facts, path: path, entryKeys: entryKeys, lineage: lineage,
                                             notAdded: String(localized: "video_not_added"))
                VideoPending.discard(original)
                return
            }
            // The clips the question holds now, not the ones it held when the recorder opened: a second clip recorded
            // without closing the recorder must not drop the first.
            var all = latest + [added.record.id]
            let room = videoRoom
            if room > 0, all.count > room {
                let surplus = all.count - room
                for old in all.prefix(surplus) { await photos.remove(old) }
                all = Array(all.dropFirst(surplus))
            }
            latest = all
            onChange(all, [added.record.id: added.facts])
            VideoPending.discard(original)
        } catch is FileTooLargeError {
            // Over the cap: there is nothing to try again.
            VideoPending.discard(original)
            message = FileTooLargeError(limitBytes: PhotoSupport.fileLimit(question.maxBytes)).localizedDescription
        } catch { message = error.localizedDescription }
    }

    /// A chosen file as read while its access is held by the caller: its bytes and name, or why it could not be used.
    struct Picked { var name: String; var mime: String; var data: Data?; var problem: String? }

    static func read(_ urls: [URL], cap: Int64) -> [Picked] {
        urls.map { url in
            let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
            if let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize, Int64(size) > cap {
                return Picked(name: url.lastPathComponent, mime: mime, data: nil, problem: FileTooLargeError(limitBytes: cap).localizedDescription)
            }
            do {
                // Read through a coordinator, so a file that is still in the cloud is brought down first.
                var coordinationError: NSError?
                var data: Data?
                var readError: Error?
                NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: &coordinationError) { readable in
                    do { data = try Data(contentsOf: readable) } catch { readError = error }
                }
                if let e = coordinationError ?? readError.map({ $0 as NSError }) { throw e }
                return Picked(name: url.lastPathComponent, mime: mime, data: data, problem: data == nil ? String(localized: "form_photo_unreadable") : nil)
            } catch {
                return Picked(name: url.lastPathComponent, mime: mime, data: nil, problem: String(localized: "form_photo_unreadable"))
            }
        }
    }

    private func addPicked(_ picked: [Picked]) async {
        message = nil
        // One answer from the ids before the loop: `ids` here is the value at the time the sheet opened.
        var added: [String] = []
        var facts: [String: BlobFacts] = [:]
        // Only as many as the question still takes; the rest are left out, and the person is told.
        var picked = picked
        if let room, picked.count > max(room - ids.count, 0) {
            picked = Array(picked.prefix(max(room - ids.count, 0)))
            message = String(localized: "form_file_limit")
        }
        for file in picked {
            guard let data = file.data else { message = file.problem; continue }
            do {
                let saved = try await photos.addFile(questionKey: fileKey ?? question.id, data: data, fileName: file.name, mimeType: file.mime, limit: question.maxBytes)
                added.append(saved.record.id)
                facts[saved.record.id] = saved.facts
            } catch { message = error.localizedDescription }
        }
        if !added.isEmpty { onChange(ids + added, facts) }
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
            let added = try await photos.addFile(questionKey: fileKey ?? question.id, data: png, fileName: "signature.png", mimeType: "image/png", limit: question.maxBytes)
            for id in ids { await photos.remove(id) }
            onChange([added.record.id], [added.record.id: added.facts])
        } catch { message = error.localizedDescription }
    }
}

/// A file question's `accept` filter (extensions and MIME types, as on the web) as the picker's types. Empty, or
/// anything the system does not know, lets any file through (Android `AcceptFilter`).
enum FileAcceptFilter {
    static func types(_ accept: String?) -> [UTType] {
        let parts = (accept ?? "").split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces).lowercased() }.filter { !$0.isEmpty }
        var out: [UTType] = []
        for p in parts {
            let type: UTType?
            switch p {
            case "image/*": type = .image
            case "audio/*": type = .audio
            case "video/*": type = .movie
            case "text/*": type = .text
            case _ where p.contains("/"): type = UTType(mimeType: p)
            case _ where p.hasPrefix("."): type = UTType(filenameExtension: String(p.dropFirst()))
            default: type = nil
            }
            guard let type, !type.isDynamic else {
                if p.hasPrefix(".") || p.contains("/") { return [.item] }
                continue
            }
            if !out.contains(type) { out.append(type) }
        }
        return out.isEmpty ? [.item] : out
    }
}

/// Draw a signature with a finger. Saved as a PNG on white.
struct SignaturePadSheet: View {
    let done: (Data?) -> Void
    @State private var strokes: [[CGPoint]] = []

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
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(String(localized: "capture_cancel")) { done(nil) } } }
            .interactiveDismissDisabled()
        }
    }

    private func render() -> Data? { Self.render(strokes: strokes) }

    /// The picture is cropped to the ink with a margin, so the small preview shows the signature large, whatever the
    /// pad was.
    static func render(strokes: [[CGPoint]]) -> Data? {
        let points = strokes.flatMap { $0 }
        guard let minX = points.map(\.x).min(), let maxX = points.map(\.x).max(),
              let minY = points.map(\.y).min(), let maxY = points.map(\.y).max() else { return nil }
        let margin: CGFloat = 16
        let box = CGRect(x: minX - margin, y: minY - margin,
                         width: max(maxX - minX + 2 * margin, 120), height: max(maxY - minY + 2 * margin, 60))
        return UIGraphicsImageRenderer(size: box.size).image { ctx in
            ctx.cgContext.translateBy(x: -box.minX, y: -box.minY)
            UIColor.white.setFill()
            ctx.fill(box)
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

/// A stored clip being played.
struct PlayedClip: Identifiable {
    let url: URL
    var id: String { url.path }
}

/// One recording in progress: the id of the entry it began in on each group (so it finds that entry again wherever it is later).
struct RecorderRun: Identifiable {
    let id = UUID()
    var entryKeys: [String: String] = [:]
    /// The family token of the ids `entryKeys` came from.
    var lineage: String?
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
                    Button(String(localized: "capture_settings_open")) {
                        if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                    }.buttonStyle(.bordered)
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
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(String(localized: "camera_done")) { if recorder != nil { finish() } else { cancel() } } } }
            .interactiveDismissDisabled(recorder != nil)
        }
        .onDisappear { if recorder != nil { finish() } else { try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation) } }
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
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "UTC")
        f.dateFormat = "yyyyMMdd-HHmmss"
        done(data, "audio-\(f.string(from: Date()))-\(UUID().uuidString.prefix(4).lowercased()).m4a")
    }

    private func cancel() {
        recorder?.stop()
        recorder = nil
        if let url = file { try? FileManager.default.removeItem(at: url) }
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        done(nil, nil)
    }
}

/// The files a record already holds for a question: each by name, with a Remove that asks first (Android `StoredFiles`).
/// A file only leaves the record when the edit is saved.
struct StoredFilesView: View {
    let path: String
    let names: [String]
    let enabled: Bool
    let onRemove: (Int) -> Void
    @State private var asking: Int?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(names.enumerated()), id: \.offset) { index, name in
                HStack {
                    Text(verbatim: name).font(FieldFont.body).foregroundStyle(Contour.ink).frame(maxWidth: .infinity, alignment: .leading)
                    if enabled {
                        Button { asking = index } label: { Text("form_stored_remove").frame(minHeight: Spacing.touchTarget) }
                            .accessibilityIdentifier("form.stored.remove.\(path).\(index)")
                    }
                }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("form.stored.\(path).\(index)")
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("form.stored.\(path)")
        .alert(Text("form_stored_remove_title"), isPresented: Binding(get: { asking != nil }, set: { if !$0 { asking = nil } }),
               presenting: asking) { index in
            Button(String(localized: "form_stored_remove"), role: .destructive) { asking = nil; onRemove(index) }
            Button(String(localized: "form_discard_keep"), role: .cancel) { asking = nil }
        } message: { _ in Text("form_stored_remove_message") }
    }
}

/// A stored clip's first frame and length, read once from the file.
struct VideoTile: View {
    let file: URL
    @State private var frame: UIImage?
    @State private var length: Int?

    var body: some View {
        HStack(spacing: Spacing.s8) {
            if let frame {
                Image(uiImage: frame).resizable().scaledToFit().frame(height: 48).clipShape(RoundedRectangle(cornerRadius: Radius.sm))
            } else {
                Image(systemName: "video")
            }
            if let length { Text(verbatim: String(format: String(localized: "video_length"), length)).font(FieldFont.caption).foregroundStyle(Contour.muted) }
        }
        .task(id: file) {
            let facts = await VideoFacts.load(file)
            frame = facts.frame
            length = VideoFacts.wholeSeconds(facts.seconds)
        }
    }
}
