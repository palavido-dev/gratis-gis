// SPDX-License-Identifier: AGPL-3.0-or-later
import AVFoundation
import SwiftUI
import UIKit

/// The barcode question: the code as text (typed or scanned), and a Scan button that opens the camera.
struct BarcodeQuestionView: View {
    let question: FormQuestion
    let label: String
    let stored: String
    let raw: String?
    let enabled: Bool
    /// The answer path, so the scanner closes if the question goes while it is open.
    var path: String?
    let onText: (String) -> Void
    @Environment(\.formPresenter) private var presenter

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s4) {
            TextQuestionViewField(label: label, text: raw ?? stored, enabled: enabled, onText: onText)
            if enabled && AVCaptureDevice.default(for: .video) != nil {
                Button { openScanner() } label: { Label(String(localized: "form_scan"), systemImage: "barcode.viewfinder") }
                    .buttonStyle(.bordered)
            }
        }
    }

    /// The scanner is the form's to show (see `FormPresenter`).
    private func openScanner() {
        let formats = BarcodeFormats.types(for: question.formats), names = question.formats, onText = onText
        presenter?.present(fullScreen: true, path: path) { close in
            AnyView(ScannerScreen(formats: formats, names: names) { text in
                close()
                if let text { onText(text) }
            })
        }
    }
}

private struct TextQuestionViewField: View {
    let label: String
    let text: String
    let enabled: Bool
    let onText: (String) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s4) {
            Text(verbatim: label).font(FieldFont.label).foregroundStyle(Contour.ink)
            TextField("", text: Binding(get: { text }, set: { onText($0) }))
                .textFieldStyle(.roundedBorder)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .disabled(!enabled)
        }
    }
}

/// The form's format names (`qr`, `ean13`, ...) as the system's barcode types. Empty reads any the system knows.
enum BarcodeFormats {
    static let names: [String: [AVMetadataObject.ObjectType]] = [
        "qr": [.qr], "aztec": [.aztec], "code128": [.code128], "code39": [.code39], "code93": [.code93], "datamatrix": [.dataMatrix],
        "ean13": [.ean13], "ean8": [.ean8], "itf": [.interleaved2of5, .itf14], "pdf417": [.pdf417], "upce": [.upce],
        "upca": [.ean13], "codabar": [.codabar],
    ]

    static func types(for formats: [String]) -> [AVMetadataObject.ObjectType] {
        let wanted = formats.compactMap { names[$0.lowercased()] }.flatMap { $0 }
        if !wanted.isEmpty { return Array(Set(wanted)) }
        return [.qr, .aztec, .code128, .code39, .code93, .codabar, .dataMatrix, .ean13, .ean8, .interleaved2of5, .itf14, .pdf417, .upce]
    }

    /// iOS reads a UPC-A as a 13 digit EAN-13 with a leading 0; Android gives the 12 digits when UPC-A is allowed.
    static func normalised(_ code: String, type: AVMetadataObject.ObjectType, formats: [String]) -> String {
        let lower = formats.map { $0.lowercased() }
        guard type == .ean13, code.count == 13, code.hasPrefix("0"), lower.isEmpty || lower.contains("upca") else { return code }
        return String(code.dropFirst())
    }
}

struct ScannerScreen: View {
    let formats: [AVMetadataObject.ObjectType]
    var names: [String] = []
    let done: (String?) -> Void

    var body: some View {
        ZStack(alignment: .topTrailing) {
            if AVCaptureDevice.authorizationStatus(for: .video) == .denied || AVCaptureDevice.authorizationStatus(for: .video) == .restricted {
                VStack(spacing: Spacing.s16) {
                    Text("camera_permission_body").foregroundStyle(.white).multilineTextAlignment(.center)
                    Button(String(localized: "capture_settings_open")) {
                        if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                    }.buttonStyle(.borderedProminent)
                }
                .padding(Spacing.s16)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Color.black.ignoresSafeArea())
            } else {
                ScannerView(formats: formats, names: names, done: done).ignoresSafeArea()
            }
            Button { done(nil) } label: { Image(systemName: "xmark.circle.fill").font(.largeTitle).symbolRenderingMode(.palette).foregroundStyle(.white, .black.opacity(0.5)) }
                .padding(Spacing.s16)
                .accessibilityLabel(Text("barcode_cancel"))
        }
    }
}

struct ScannerView: UIViewControllerRepresentable {
    let formats: [AVMetadataObject.ObjectType]
    let names: [String]
    let done: (String?) -> Void

    func makeUIViewController(context: Context) -> ScannerController { ScannerController(formats: formats, names: names, done: done) }
    func updateUIViewController(_ uiViewController: ScannerController, context: Context) {}
}

final class ScannerController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    private let session = AVCaptureSession()
    private let formats: [AVMetadataObject.ObjectType]
    private let names: [String]
    private let done: (String?) -> Void
    private var finished = false

    init(formats: [AVMetadataObject.ObjectType], names: [String], done: @escaping (String?) -> Void) {
        self.formats = formats
        self.names = names
        self.done = done
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        guard let device = AVCaptureDevice.default(for: .video), let input = try? AVCaptureDeviceInput(device: device),
              session.canAddInput(input) else { return }
        session.addInput(input)
        let output = AVCaptureMetadataOutput()
        guard session.canAddOutput(output) else { return }
        session.addOutput(output)
        output.setMetadataObjectsDelegate(self, queue: .main)
        output.metadataObjectTypes = formats.filter { output.availableMetadataObjectTypes.contains($0) }
        let preview = AVCaptureVideoPreviewLayer(session: session)
        preview.videoGravity = .resizeAspectFill
        preview.frame = view.bounds
        view.layer.addSublayer(preview)
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        view.layer.sublayers?.forEach { $0.frame = view.bounds }
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        DispatchQueue.global(qos: .userInitiated).async { [session] in session.startRunning() }
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        session.stopRunning()
    }

    func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput objects: [AVMetadataObject], from connection: AVCaptureConnection) {
        guard !finished, let hit = objects.compactMap({ $0 as? AVMetadataMachineReadableCodeObject }).first,
              let code = hit.stringValue, !code.isEmpty else { return }
        finished = true
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        done(BarcodeFormats.normalised(code, type: hit.type, formats: names))
    }
}
