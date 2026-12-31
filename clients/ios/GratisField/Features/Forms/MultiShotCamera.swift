// SPDX-License-Identifier: AGPL-3.0-or-later
import AVFoundation
import Combine
import SwiftUI
import UIKit

/// The camera session for a photo question. Stays open between shots (Android design 1j): snap, snap, snap, then Done.
@MainActor
final class CameraModel: NSObject, ObservableObject, AVCapturePhotoCaptureDelegate {
    let session = AVCaptureSession()
    private let output = AVCapturePhotoOutput()
    @Published private(set) var status = AVCaptureDevice.authorizationStatus(for: .video)
    @Published private(set) var problem: String?
    @Published private(set) var hasFlash = false
    @Published var flash: AVCaptureDevice.FlashMode = .off
    private var configured = false
    private var continuation: CheckedContinuation<Data?, Never>?

    func start() async {
        if status == .notDetermined {
            _ = await AVCaptureDevice.requestAccess(for: .video)
            status = AVCaptureDevice.authorizationStatus(for: .video)
        }
        guard status == .authorized else { return }
        if !configured { configure() }
        guard configured else { return }
        let s = session
        DispatchQueue.global(qos: .userInitiated).async { if !s.isRunning { s.startRunning() } }
    }

    func stop() {
        let s = session
        DispatchQueue.global(qos: .userInitiated).async { if s.isRunning { s.stopRunning() } }
    }

    private func configure() {
        session.beginConfiguration()
        session.sessionPreset = .photo
        guard let device = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back),
              let input = try? AVCaptureDeviceInput(device: device), session.canAddInput(input), session.canAddOutput(output) else {
            session.commitConfiguration()
            problem = String(localized: "camera_unavailable")
            return
        }
        session.addInput(input)
        session.addOutput(output)
        session.commitConfiguration()
        hasFlash = device.hasFlash
        configured = true
    }

    func cycleFlash() {
        switch flash {
        case .off: flash = .auto
        case .auto: flash = .on
        default: flash = .off
        }
    }

    /// One picture, as the camera's own bytes (JPEG or HEIC, upright by its orientation tag). Nil when it failed.
    func capture() async -> Data? {
        guard continuation == nil, configured else { return nil }
        let settings = AVCapturePhotoSettings()
        settings.flashMode = output.supportedFlashModes.contains(flash) ? flash : .off
        if let connection = output.connection(with: .video), connection.isVideoOrientationSupported {
            connection.videoOrientation = Self.orientation(UIDevice.current.orientation)
        }
        return await withCheckedContinuation { cont in
            continuation = cont
            output.capturePhoto(with: settings, delegate: self)
        }
    }

    /// The device turned one way means the picture is turned the other (landscape left is the home button on the right).
    static func orientation(_ d: UIDeviceOrientation) -> AVCaptureVideoOrientation {
        switch d {
        case .landscapeLeft: return .landscapeRight
        case .landscapeRight: return .landscapeLeft
        case .portraitUpsideDown: return .portraitUpsideDown
        default: return .portrait
        }
    }

    nonisolated func photoOutput(_ output: AVCapturePhotoOutput, didFinishProcessingPhoto photo: AVCapturePhoto, error: Error?) {
        let data = error == nil ? photo.fileDataRepresentation() : nil
        Task { @MainActor in
            self.continuation?.resume(returning: data)
            self.continuation = nil
        }
    }
}

private struct CameraPreview: UIViewRepresentable {
    let session: AVCaptureSession

    final class PreviewView: UIView {
        override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
        var preview: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }
    }

    func makeUIView(context: Context) -> PreviewView {
        let v = PreviewView()
        v.preview.session = session
        v.preview.videoGravity = .resizeAspectFill
        return v
    }

    func updateUIView(_ uiView: PreviewView, context: Context) {}
}

/// The camera for a photo question: a dark screen with Done and a photo count on top, the live position the picture
/// will carry, the pictures taken so far with delete, and the shutter. Each shot is kept at once (held on the phone
/// until the form is submitted), so Done never loses one.
struct MultiShotCamera: View {
    let initial: [String]
    let maxCount: Int?
    let photos: PhotoSupport
    let questionKey: String
    /// The new list of ids and the device's facts about what was added. Called after every shot or delete.
    let onChange: ([String], [String: BlobFacts]) -> Void
    let done: () -> Void

    @StateObject private var model = CameraModel()
    @State private var ids: [String]
    @State private var thumbs: [String: UIImage] = [:]
    @State private var fix: GpsFix?
    @State private var busy = false
    @State private var shots = 0
    @State private var message: String?
    @State private var hold: LocationHold?
    private let tick = Timer.publish(every: 1, on: .main, in: .common).autoconnect()

    init(initial: [String], maxCount: Int?, photos: PhotoSupport, questionKey: String,
         onChange: @escaping ([String], [String: BlobFacts]) -> Void, done: @escaping () -> Void) {
        self.initial = initial
        self.maxCount = maxCount
        self.photos = photos
        self.questionKey = questionKey
        self.onChange = onChange
        self.done = done
        _ids = State(initialValue: initial)
    }

    private var atLimit: Bool { maxCount.map { $0 > 0 && ids.count >= $0 } ?? false }

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            if model.status == .denied || model.status == .restricted {
                denied
            } else {
                CameraPreview(session: model.session).ignoresSafeArea()
                VStack(spacing: 0) {
                    topBar
                    Spacer()
                    controls
                }
            }
        }
        .task { await model.start() }
        .onAppear {
            hold = photos.environment.hold()
            fix = photos.environment.liveFix()
        }
        .onDisappear {
            model.stop()
            hold?.release()
            hold = nil
        }
        .onReceive(tick) { _ in fix = photos.environment.liveFix() }
        .task(id: ids) {
            for id in ids where thumbs[id] == nil {
                if let image = await photos.thumbnail(id) { thumbs[id] = image }
            }
        }
    }

    private var topBar: some View {
        HStack {
            Button(String(localized: "camera_done"), action: done)
                .buttonStyle(.borderedProminent)
                .tint(Contour.accent)
                .disabled(busy)
            Spacer()
            Text(verbatim: String(format: String(localized: "camera_photo_count"), ids.count))
                .font(FieldFont.rowTitle).foregroundStyle(.white)
            Spacer()
            if model.hasFlash {
                Button { model.cycleFlash() } label: {
                    Image(systemName: model.flash == .on ? "bolt.fill" : model.flash == .auto ? "bolt.badge.automatic" : "bolt.slash")
                        .font(.title3).foregroundStyle(.white).frame(width: 48, height: 48)
                }
                .accessibilityLabel(Text(model.flash == .on ? "camera_flash_on" : model.flash == .auto ? "camera_flash_auto" : "camera_flash_off"))
            }
        }
        .padding(Spacing.s12)
        .background(Color.black.opacity(0.4))
    }

    private var controls: some View {
        VStack(spacing: Spacing.s12) {
            Text(verbatim: stampText).font(FieldFont.mono).foregroundStyle(.white)
                .padding(.horizontal, Spacing.s12).padding(.vertical, Spacing.s4)
                .background(Color.black.opacity(0.5), in: Capsule())
            if let message { Text(verbatim: message).font(FieldFont.caption).foregroundStyle(.white).padding(Spacing.s8).background(Contour.danger, in: Capsule()) }
            else if shots > 0 { Text("camera_saved").font(FieldFont.caption).foregroundStyle(.white).id(shots) }
            if !ids.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: Spacing.s8) { ForEach(ids, id: \.self) { tile($0) } }.padding(.horizontal, Spacing.s12)
                }
            }
            // Three equal zones as on Android: the shutter in the middle, Retake (delete the last shot) on the right.
            HStack(spacing: Spacing.s8) {
                Color.clear.frame(maxWidth: .infinity, minHeight: 56)
                Button { shoot() } label: {
                    ZStack {
                        Circle().stroke(.white, lineWidth: 4).frame(width: 78, height: 78)
                        Circle().fill(.white).frame(width: 62, height: 62).opacity(busy || atLimit ? 0.4 : 1)
                    }
                }
                .disabled(busy || atLimit || !modelReady)
                .accessibilityLabel(Text("camera_shutter"))
                HStack {
                    if let last = ids.last {
                        Button { Task { await remove(last) } } label: {
                            Text("camera_retake").foregroundStyle(.white).frame(minHeight: 56)
                        }
                        .disabled(busy)
                        .accessibilityIdentifier("camera.retake")
                    }
                }
                .frame(maxWidth: .infinity, alignment: .trailing)
            }
            .padding(.horizontal, Spacing.s16)
            .padding(.bottom, Spacing.s16)
        }
        .padding(.top, Spacing.s8)
        .background(Color.black.opacity(0.4))
    }

    private var modelReady: Bool { model.problem == nil }

    private var stampText: String {
        guard let fix else { return String(localized: "camera_stamp_no_fix") }
        var t = String(format: "%.5f, %.5f", locale: Locale(identifier: "en_US_POSIX"), fix.lat, fix.lon)
        if let a = fix.accuracyM { t += String(format: "  ±%.0f m", locale: Locale(identifier: "en_US_POSIX"), a) }
        return t
    }

    private func tile(_ id: String) -> some View {
        ZStack(alignment: .topTrailing) {
            Group {
                if let image = thumbs[id] { Image(uiImage: image).resizable().scaledToFill() } else { Color.gray.opacity(0.4) }
            }
            .frame(width: 64, height: 64)
            .clipShape(RoundedRectangle(cornerRadius: Radius.sm))
            Button { Task { await remove(id) } } label: {
                Image(systemName: "xmark.circle.fill").symbolRenderingMode(.palette).foregroundStyle(.white, .black.opacity(0.7))
                    .frame(width: 32, height: 32)
            }
            .accessibilityLabel(Text("camera_delete"))
        }
    }

    private var denied: some View {
        VStack(spacing: Spacing.s16) {
            Text("camera_permission_body").foregroundStyle(.white).multilineTextAlignment(.center)
            Button(String(localized: "capture_settings_open")) {
                if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
            }
            .buttonStyle(.borderedProminent)
            Button(String(localized: "camera_done"), action: done).buttonStyle(.bordered)
        }
        .padding(Spacing.s16)
    }

    private func shoot() {
        busy = true
        message = nil
        Task {
            defer { busy = false }
            guard let data = await model.capture() else { message = String(localized: "camera_save_failed"); return }
            // The fix and the time at the moment of the shot, not when the file finished saving.
            let at = Date()
            let live = photos.environment.liveFix()
            do {
                let added = try await photos.add(questionKey: questionKey, image: data, source: .camera(fix: live, takenAt: at))
                ids.append(added.record.id)
                shots += 1
                onChange(ids, [added.record.id: added.facts])
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
            } catch {
                message = String(localized: "camera_save_failed")
            }
        }
    }

    private func remove(_ id: String) async {
        await photos.remove(id)
        thumbs[id] = nil
        ids.removeAll { $0 == id }
        onChange(ids, [:])
    }
}
