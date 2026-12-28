// SPDX-License-Identifier: AGPL-3.0-or-later
import AVFoundation
import AVKit
import SwiftUI
import UIKit

/// What a video may take; the same numbers as Android's `VideoLimits`, so both phones keep or refuse the same clip.
enum VideoLimits {
    static let defaultSeconds = 60
    /// The portal refuses an attachment over 25 MB, so the recorder stops a little under that.
    static let sizeLimit: Int64 = PhotoSupport.maxFileBytes - 1024 * 1024
    /// About 720p H.264 at this bit rate.
    static let videoBitRate = 2_500_000
    /// Free space that must be left after a full clip.
    static let spareBytes: Int64 = 20 * 1024 * 1024

    static func seconds(_ maxSeconds: Int?) -> Int { min(max(maxSeconds ?? defaultSeconds, 1), 600) }

    /// The most a clip may weigh: the question's own cap when it sets one, never above the portal's 25 MB.
    static func cap(_ maxBytes: Int64?) -> Int64 { PhotoSupport.fileLimit(maxBytes) }

    /// Where the recorder stops: a little under `cap`, so the finished file is never over what the form allows.
    static func limit(_ maxBytes: Int64?) -> Int64 {
        let c = cap(maxBytes)
        return max(c - 1024 * 1024, c / 2)
    }

    /// The most a clip of `seconds` can take: the bit rate (plus sound) with a margin, never more than `limit`.
    static func mostBytes(_ seconds: Int, limit: Int64 = sizeLimit) -> Int64 {
        min(limit, Int64(videoBitRate + 160_000) / 8 * Int64(seconds) * 12 / 10 + 2 * 1024 * 1024)
    }

    /// Room for the recording AND the second copy that repackaging writes before the original is removed (Android needs one
    /// copy, so its number is smaller on purpose).
    static func hasRoom(free: Int64, seconds: Int, limit: Int64 = sizeLimit) -> Bool { free >= 2 * mostBytes(seconds, limit: limit) + spareBytes }

    /// The video angle (degrees) for the way the phone is held, read from the sensor, so the clip is turned correctly with
    /// the rotation lock on. Nil when the phone lies flat or the sensor has no answer.
    static func angle(for orientation: UIDeviceOrientation) -> CGFloat? {
        switch orientation {
        case .portrait: return 90
        case .portraitUpsideDown: return 270
        case .landscapeLeft: return 0
        case .landscapeRight: return 180
        default: return nil
        }
    }

    /// A finished recording is kept when it has content and it ended without an error, or with one that still left a
    /// playable file (the size or time limit, a call, the screen locking).
    static func keep(length: Int64, error: Error?) -> Bool {
        guard length > 0 else { return false }
        guard let error else { return true }
        return ((error as NSError).userInfo[AVErrorRecordingSuccessfullyFinishedKey] as? Bool) == true
    }

    /// The name of a clip, as on Android: `video-<UTC time>-<4 characters>.mp4`.
    static func fileName(at date: Date, suffix: String, ext: String = "mp4") -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "UTC")
        f.dateFormat = "yyyyMMdd-HHmmss"
        return "video-\(f.string(from: date))-\(suffix).\(ext)"
    }
}

/// The camera, as a view.
private struct CameraPreview: UIViewRepresentable {
    let session: AVCaptureSession

    final class Layer: UIView {
        override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
    }

    func makeUIView(context: Context) -> Layer {
        let view = Layer()
        (view.layer as? AVCaptureVideoPreviewLayer)?.session = session
        (view.layer as? AVCaptureVideoPreviewLayer)?.videoGravity = .resizeAspect
        return view
    }

    func updateUIView(_ view: Layer, context: Context) {}
}

/// Records one clip at a time into a temporary MP4 (H.264, 720p when the camera can, AAC sound).
@MainActor
final class VideoCapture: NSObject, ObservableObject, AVCaptureFileOutputRecordingDelegate {
    let session = AVCaptureSession()
    private let output = AVCaptureMovieFileOutput()
    private var configured = false
    @Published var recording = false
    @Published var hasSound = true
    @Published var failed = false
    /// Called once a recording has finished: the file (a QuickTime movie in the pending folder) and when it began, when it is worth keeping.
    var finished: (((URL, Date)?) -> Void)?
    private var startedAt = Date()
    private var rotation: AnyObject?
    private var observers: [NSObjectProtocol] = []
    /// Held while a recording runs, so a clip is still written and handed over if the screen is gone first.
    private static var running: Set<VideoCapture> = []

    func configure(sound: Bool) {
        guard !configured else { return }
        configured = true
        session.beginConfiguration()
        session.sessionPreset = session.canSetSessionPreset(.hd1280x720) ? .hd1280x720 : .high
        let device = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back)
            ?? AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .front)
        guard let device, let input = try? AVCaptureDeviceInput(device: device), session.canAddInput(input), session.canAddOutput(output) else {
            session.commitConfiguration()
            failed = true
            return
        }
        session.addInput(input)
        // From iOS 17 the system says which way is up for the way the phone is held, with the rotation lock on too.
        if #available(iOS 17.0, *) { rotation = AVCaptureDevice.RotationCoordinator(device: device, previewLayer: nil) }
        hasSound = false
        if sound, let mic = AVCaptureDevice.default(for: .audio), let micInput = try? AVCaptureDeviceInput(device: mic), session.canAddInput(micInput) {
            session.addInput(micInput)
            hasSound = true
        }
        session.addOutput(output)
        session.commitConfiguration()
        // A call or another app taking the camera ends the recording and keeps what there is.
        observers.append(NotificationCenter.default.addObserver(forName: AVCaptureSession.wasInterruptedNotification, object: session, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.stop() }
        })
        observers.append(NotificationCenter.default.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.stop() }
        })
    }

    func startSession() {
        UIDevice.current.beginGeneratingDeviceOrientationNotifications()
        let s = session
        DispatchQueue.global(qos: .userInitiated).async { if !s.isRunning { s.startRunning() } }
    }

    func stopSession() {
        stop()
        UIDevice.current.endGeneratingDeviceOrientationNotifications()
        observers.forEach { NotificationCenter.default.removeObserver($0) }
        observers = []
        let s = session
        DispatchQueue.global(qos: .userInitiated).async { if s.isRunning { s.stopRunning() } }
    }

    /// False when there is not room for a whole clip.
    func start(seconds: Int, limit: Int64, sidecar: VideoPending.Sidecar) -> Bool {
        guard !recording, configured, !failed else { return false }
        let free = (try? FileManager.default.temporaryDirectory.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]))?
            .volumeAvailableCapacityForImportantUsage ?? 0
        guard let url = try? VideoPending.newOriginal() else { failed = true; return false }
        guard VideoLimits.hasRoom(free: free, seconds: seconds, limit: limit) else { return false }
        output.maxRecordedDuration = CMTime(seconds: Double(seconds), preferredTimescale: 600)
        output.maxRecordedFileSize = limit
        if let connection = output.connection(with: .video) {
            setUpright(connection)
            if connection.isVideoStabilizationSupported { connection.preferredVideoStabilizationMode = .auto }
            // H.264 at about 2.5 Mbps, each setting passed only when the recorder says it takes it.
            let keys = output.supportedOutputSettingsKeys(for: connection)
            var settings: [String: Any] = [:]
            if keys.contains(AVVideoCodecKey), output.availableVideoCodecTypes.contains(.h264) { settings[AVVideoCodecKey] = AVVideoCodecType.h264 }
            if keys.contains(AVVideoCompressionPropertiesKey) { settings[AVVideoCompressionPropertiesKey] = [AVVideoAverageBitRateKey: VideoLimits.videoBitRate] }
            if !settings.isEmpty { output.setOutputSettings(settings, for: connection) }
        }
        startedAt = Date()
        // What the form was when the recording began, beside the file: after a kill the clip is finished and delivered at the
        // next launch. Without it the recording still runs (it would then wait in the folder, unclaimed).
        var note = sidecar
        note.started = startedAt
        VideoPending.write(note, for: url)
        recording = true
        Self.running.insert(self)
        output.startRecording(to: url, recordingDelegate: self)
        return true
    }

    func stop() {
        if output.isRecording { output.stopRecording() }
    }

    /// The clip is turned the way the screen is, so it plays the right way up on the web as well.
    private func setUpright(_ connection: AVCaptureConnection) {
        if #available(iOS 17.0, *), let coordinator = rotation as? AVCaptureDevice.RotationCoordinator {
            let angle = coordinator.videoRotationAngleForHorizonLevelCapture
            if connection.isVideoRotationAngleSupported(angle) { connection.videoRotationAngle = angle }
            return
        }
        // Before iOS 17: the device orientation (with Portrait Orientation Lock on it stays portrait, so a landscape clip
        // taken then is stored upright-portrait; a known limit on iOS 16, noted in the PR); the screen's orientation is
        // the fallback.
        let interface = UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.interfaceOrientation }.first ?? .portrait
        let fallback: CGFloat
        switch interface {
        case .landscapeRight: fallback = 0
        case .landscapeLeft: fallback = 180
        case .portraitUpsideDown: fallback = 270
        default: fallback = 90
        }
        let angle = VideoLimits.angle(for: UIDevice.current.orientation) ?? fallback
        if connection.isVideoOrientationSupported {
            let o: AVCaptureVideoOrientation
            switch angle {
            case 0: o = .landscapeRight
            case 180: o = .landscapeLeft
            case 270: o = .portraitUpsideDown
            default: o = .portrait
            }
            connection.videoOrientation = o
        }
    }

    nonisolated func fileOutput(_ output: AVCaptureFileOutput, didFinishRecordingTo outputFileURL: URL, from connections: [AVCaptureConnection], error: Error?) {
        let length = (try? FileManager.default.attributesOfItem(atPath: outputFileURL.path)[.size] as? NSNumber)?.int64Value ?? 0
        let keep = VideoLimits.keep(length: length, error: error)
        if !keep { try? FileManager.default.removeItem(at: outputFileURL) }
        Task { @MainActor in
            self.recording = false
            self.finished?(keep ? (outputFileURL, self.startedAt) : nil)
            Self.running.remove(self)
        }
    }
}

/// Record clips: Record, Stop, then each is kept for the question (MP4, as on Android). Leaving in any way stops the
/// recording and keeps what was recorded.
struct VideoRecorderSheet: View {
    let maxSeconds: Int?
    /// The question's own cap on one clip, when it sets one.
    var maxBytes: Int64?
    /// How many clips the question takes and how many it holds now: a full question asks before it records again.
    var room = 1
    var held = 0
    /// A finished clip: its file in the temporary folder (the MP4, or the QuickTime recording itself when it could not be
    /// repackaged), the name and type it is kept under, and the original recording, which the receiver removes once the
    /// clip is safely kept. Called once for each clip, also when the sheet is already closing.
    let clip: (URL, String, String, URL) -> Void
    /// What the form is, written beside each recording so a clip that is not delivered can be finished at the next launch.
    let sidecar: () -> VideoPending.Sidecar
    let close: () -> Void

    @StateObject private var capture = VideoCapture()
    @State private var seconds = 0
    @State private var problem: String?
    @State private var cameraDenied = false
    @State private var micAsked = false
    /// Done was tapped while a recording ran: the sheet closes when the clip has been written.
    @State private var closeWhenSaved = false
    /// Clips being repackaged, and the retake question.
    @State private var processing = 0
    @State private var confirmRetake = false
    private let tick = Timer.publish(every: 1, on: .main, in: .common).autoconnect()
    private var limit: Int { VideoLimits.seconds(maxSeconds) }

    var body: some View {
        NavigationStack {
            VStack(spacing: Spacing.s16) {
                if cameraDenied {
                    Text("video_permission_body")
                    Button(String(localized: "capture_settings_open")) {
                        if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                    }.buttonStyle(.bordered)
                } else {
                    CameraPreview(session: capture.session).frame(height: 260).accessibilityHidden(true)
                    Text(verbatim: capture.recording
                         ? String(format: String(localized: "video_recording"), seconds, limit)
                         : String(format: String(localized: "video_ready"), limit))
                        .font(FieldFont.rowTitle)
                        .accessibilityIdentifier("video.status")
                    if micAsked && !capture.hasSound {
                        Text("video_no_sound").font(FieldFont.caption).foregroundStyle(Contour.muted).accessibilityIdentifier("video.nosound")
                    }
                    let full = room > 0 && held >= room
                    Button(capture.recording ? String(localized: "video_stop") : String(localized: full ? "video_retake" : "video_record")) {
                        if !capture.recording && full { confirmRetake = true } else { toggle() }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(processing > 0)
                    .accessibilityIdentifier("video.toggle")
                }
                if let problem { Text(verbatim: problem).font(FieldFont.caption).foregroundStyle(Contour.danger).accessibilityIdentifier("video.problem") }
                Spacer()
            }
            .padding(Spacing.s16)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(String(localized: "camera_done")) { leave() }.disabled(processing > 0).accessibilityIdentifier("video.done")
                }
            }
            // Not while recording, and not while a clip is being repackaged: the clip is handed over first.
            .interactiveDismissDisabled(capture.recording || processing > 0)
        }
        .task { await prepare() }
        .onAppear {
            capture.finished = { result in
                guard let (original, started) = result else {
                    problem = String(localized: "video_save_failed")
                    if closeWhenSaved { close() }
                    return
                }
                Task { await keep(original, started) }
            }
        }
        .alert(Text("video_retake_title"), isPresented: $confirmRetake) {
            Button(String(localized: "video_retake")) { toggle() }
            Button(String(localized: "video_keep"), role: .cancel) {}
        } message: { Text("video_retake_body") }
        .onDisappear { capture.stopSession() }
        .onReceive(tick) { _ in
            guard capture.recording else { return }
            seconds += 1
        }
    }

    private func prepare() async {
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized: break
        case .notDetermined:
            if !(await AVCaptureDevice.requestAccess(for: .video)) { cameraDenied = true; return }
        default: cameraDenied = true; return
        }
        // The microphone is asked once, after the camera: a refusal records without sound.
        var sound = AVCaptureDevice.authorizationStatus(for: .audio) == .authorized
        if AVCaptureDevice.authorizationStatus(for: .audio) == .notDetermined { sound = await AVCaptureDevice.requestAccess(for: .audio) }
        micAsked = true
        capture.configure(sound: sound)
        if capture.failed { problem = String(localized: "video_unavailable"); return }
        capture.startSession()
    }

    /// The recording becomes an MP4 and goes to the form. The original stays where it is until the receiver has kept the
    /// clip. When repackaging fails the QuickTime recording itself is kept (type video/quicktime, a .mov name): a clip that
    /// is not an MP4 is better than a lost one.
    private func keep(_ original: URL, _ started: Date) async {
        processing += 1
        defer { processing -= 1 }
        let suffix = String(UUID().uuidString.prefix(4)).lowercased()
        if let mp4 = try? await VideoPending.repackage(original) {
            problem = nil
            clip(mp4, VideoLimits.fileName(at: started, suffix: suffix), "video/mp4", original)
        } else if let link = VideoPending.link(original) {
            problem = nil
            clip(link, VideoLimits.fileName(at: started, suffix: suffix, ext: "mov"), "video/quicktime", original)
        } else {
            problem = String(localized: "video_save_failed")
            return
        }
        if closeWhenSaved { close() }
    }

    private func toggle() {
        if capture.recording { capture.stop(); return }
        problem = nil
        seconds = 0
        if !capture.start(seconds: limit, limit: VideoLimits.limit(maxBytes), sidecar: sidecar()) { problem = String(localized: capture.failed ? "video_unavailable" : "video_no_space") }
    }

    /// Done: a recording in progress is stopped first, and its clip is kept before the sheet closes.
    private func leave() {
        if capture.recording { closeWhenSaved = true; capture.stop() } else { close() }
    }
}

/// Plays a stored clip. The stored file has no extension, so it is played from a copy named `.mp4`.
struct VideoPlayerSheet: View {
    let source: URL
    @State private var player: AVPlayer?
    @State private var copy: URL?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Group {
                if let player { VideoPlayer(player: player) } else { ProgressView() }
            }
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(String(localized: "video_close")) { dismiss() }.accessibilityIdentifier("video.play.close") } }
        }
        .task {
            let url = FileManager.default.temporaryDirectory.appendingPathComponent("play-\(UUID().uuidString).mp4")
            if (try? FileManager.default.copyItem(at: source, to: url)) != nil {
                copy = url
                let p = AVPlayer(url: url)
                player = p
                p.play()
            }
        }
        .onDisappear {
            player?.pause()
            if let copy { try? FileManager.default.removeItem(at: copy) }
        }
    }
}
