// SPDX-License-Identifier: AGPL-3.0-or-later
import ImageIO
import SwiftUI
import UIKit

/// Turns strokes (over an optional picture) into the data URL that is saved, and a saved data URL back into a picture.
/// Strokes are fractions (0 to 1) of the canvas from its left and top edges, so a size change keeps them in place.
enum SketchRender {
    private static let ink = UIColor(red: 0x11 / 255.0, green: 0x18 / 255.0, blue: 0x27 / 255.0, alpha: 1)

    /// A string past any limit, returned when a picture could not be encoded, so the caller refuses it and never saves nothing.
    static let failed = SketchBudget.encodingFailed

    static func render(width: Int, aspect: Double, background: UIImage?, fitBackground: Bool, strokes: [[CGPoint]], jpeg: Bool) -> String {
        let w = CGFloat(width)
        let h = max(1, (w / CGFloat(aspect)).rounded())
        let rect = CGRect(x: 0, y: 0, width: w, height: h)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        // A JPEG has no see-through, so a drawing saved that way is on white; a PNG keeps what is not drawn clear.
        format.opaque = jpeg
        let image = UIGraphicsImageRenderer(size: rect.size, format: format).image { ctx in
            let c = ctx.cgContext
            if jpeg {
                UIColor.white.setFill()
                c.fill(rect)
            }
            // The author's picture is stretched under the strokes, as the web does; a saved drawing keeps its own shape.
            if let background {
                background.draw(in: fitBackground ? SketchBudget.fit(background.size.width, background.size.height, in: w, h) : rect)
            }
            let pen = SketchBudget.penWidth(w)
            c.setLineWidth(pen)
            c.setLineCap(.round)
            c.setLineJoin(.round)
            ink.setStroke()
            ink.setFill()
            for stroke in strokes {
                guard let first = stroke.first else { continue }
                if stroke.count == 1 {
                    c.fillEllipse(in: CGRect(x: first.x * w - pen / 2, y: first.y * h - pen / 2, width: pen, height: pen))
                } else {
                    c.beginPath()
                    c.move(to: CGPoint(x: first.x * w, y: first.y * h))
                    for p in stroke.dropFirst() { c.addLine(to: CGPoint(x: p.x * w, y: p.y * h)) }
                    c.strokePath()
                }
            }
        }
        guard let data = jpeg ? image.jpegData(compressionQuality: 0.85) : image.pngData() else { return failed }
        return "data:image/\(jpeg ? "jpeg" : "png");base64," + data.base64EncodedString()
    }

    /// The picture inside a saved data URL, read size first and refused past 40 million pixels; nil when it is not a picture.
    static func decode(_ dataUrl: String, maxEdge: Int) -> UIImage? {
        guard dataUrl.hasPrefix("data:image/"), let comma = dataUrl.firstIndex(of: ","),
              let data = Data(base64Encoded: String(dataUrl[dataUrl.index(after: comma)...]), options: .ignoreUnknownCharacters),
              let source = CGImageSourceCreateWithData(data as CFData, nil),
              let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let pw = props[kCGImagePropertyPixelWidth] as? Int, let ph = props[kCGImagePropertyPixelHeight] as? Int,
              pw > 0, ph > 0, pw * ph <= 40_000_000 else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxEdge,
        ]
        guard let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        return UIImage(cgImage: cg)
    }
}

/// A sketch, as on the web and Android: the answer is one picture as a data URL (see `SketchBudget` for what is saved and the
/// limits). The question shows the saved drawing (or says there is none) with Draw / Edit and Clear. Drawing happens on a
/// full screen of its own with Undo, Clear and Done; Back asks before dropping strokes that were not saved. Nothing is
/// encoded until Done, and opening the screen and leaving without drawing saves nothing, so the stored picture is kept.
/// A saved drawing the phone cannot read is never drawn over: it can only be left as it is or cleared.
struct SketchQuestionView: View {
    let question: FormQuestion
    let path: String
    let label: String
    let stored: JSONValue?
    let enabled: Bool
    /// The inline pictures the whole record holds, in characters; this sketch's own are taken off before the limits apply.
    let recordChars: Int
    let onChange: (JSONValue?) -> Void

    @State private var picture: UIImage?
    @State private var settled = false
    @Environment(\.formPresenter) private var presenter
    @State private var askClear = false

    private var answer: String? {
        if case .string(let s)? = stored, !s.isEmpty { return s }
        return nil
    }

    var body: some View {
        let aspect = SketchBudget.aspect(question.aspectRatio)
        // A saved drawing that could not be read cannot be edited, because the new strokes would replace it with nothing.
        let unreadable = answer != nil && settled && picture == nil
        VStack(alignment: .leading, spacing: Spacing.s8) {
            Text(verbatim: label).font(FieldFont.label).foregroundStyle(Contour.ink)
            ZStack {
                if let picture {
                    // Fitted, not stretched: the author may have changed the shape since this was drawn.
                    Image(uiImage: picture).resizable().scaledToFit()
                        .accessibilityLabel(Text("form_sketch_desc"))
                        .accessibilityIdentifier("form.sketch.picture.\(path)")
                } else if answer != nil {
                    Text("form_sketch_desc").font(FieldFont.body).foregroundStyle(Contour.ink)
                        .accessibilityIdentifier("form.sketch.picture.\(path)")
                } else {
                    Text("form_sketch_empty").font(FieldFont.caption).foregroundStyle(Contour.muted)
                        .accessibilityIdentifier("form.sketch.empty.\(path)")
                }
            }
            .frame(maxWidth: .infinity)
            .aspectRatio(CGFloat(aspect), contentMode: .fit)
            .overlay(Rectangle().stroke(Contour.border, lineWidth: 1))
            // A container keeps its own id and lets the ids inside it (the picture) through; a bare id would replace them.
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("form.sketch.preview.\(path)")
            if unreadable {
                Text("form_sketch_cannot_edit").font(FieldFont.caption).foregroundStyle(Contour.muted)
                    .accessibilityIdentifier("form.sketch.cannot_edit.\(path)")
            }
            if enabled {
                HStack(spacing: Spacing.s8) {
                    if !unreadable && (answer == nil || settled) {
                        Button { openDrawing() } label: { Text(answer == nil ? "form_sketch_draw" : "form_sketch_edit") }
                            .buttonStyle(.borderedProminent)
                            .accessibilityIdentifier("form.sketch.open.\(path)")
                    }
                    if answer != nil {
                        Button("form_sketch_clear") { askClear = true }
                            .accessibilityIdentifier("form.sketch.clear.\(path)")
                    }
                }
            }
        }
        // A container keeps its own id and lets the ids inside it through.
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("form.input.\(path)")
        .task(id: answer ?? "") {
            settled = false
            if let answer {
                picture = await Task.detached(priority: .userInitiated) { SketchRender.decode(answer, maxEdge: FormPictures.displayEdge) }.value
            } else {
                picture = nil
            }
            settled = true
        }
        .alert("form_sketch_clear_title", isPresented: $askClear) {
            Button("form_sketch_clear", role: .destructive) { askClear = false; onChange(nil) }
                .accessibilityIdentifier("form.sketch.clear_confirm.\(path)")
            Button("form_sketch_keep_it", role: .cancel) { askClear = false }
        } message: {
            Text("form_sketch_clear_body")
        }
    }

    /// The drawing screen is the form's to show (see `FormPresenter`), so asking again always presents again.
    private func openDrawing() {
        let aspect = SketchBudget.aspect(question.aspectRatio)
        let question = question, path = path, answer = answer, otherChars = max(0, recordChars - (answer?.count ?? 0))
        let onChange = onChange
        presenter?.present(fullScreen: true, path: path) { close in
            AnyView(SketchDrawingView(question: question, path: path, aspect: aspect, answer: answer,
                                      otherChars: otherChars,
                                      oneMax: SketchBudget.oneMaxFor(question.maxBytes),
                                      onSave: { url in onChange(.string(url)); close() },
                                      onClose: { close() }))
        }
    }
}

/// The drawing screen. The strokes live in this view's state, so turning the phone keeps them; an unfinished drawing is
/// not written anywhere, so closing the app drops it (the last saved drawing stays). Nothing can be drawn or saved until
/// the picture behind it has loaded, or Done could save the new strokes alone over the old drawing.
private struct SketchDrawingView: View {
    let question: FormQuestion
    let path: String
    let aspect: Double
    let answer: String?
    let otherChars: Int
    let oneMax: Int
    let onSave: (String) -> Void
    let onClose: () -> Void

    private enum Prompt { case discard, tooDetailed, recordFull, failed }
    private static let ink = Color(red: 0x11 / 255.0, green: 0x18 / 255.0, blue: 0x27 / 255.0)
    /// A move closer than this many points to the last point is dropped: it adds nothing to the line.
    private static let minStep: CGFloat = 1.5

    @State private var strokes: [[CGPoint]] = []
    @State private var inStroke = false
    @State private var background: UIImage?
    @State private var settled = false
    @State private var busy = false
    @State private var prompt: Prompt?

    private var unreadable: Bool { answer != nil && settled && background == nil }
    private var ready: Bool { settled && !unreadable }

    var body: some View {
        VStack(spacing: Spacing.s12) {
            // Two rows, so that Done always has room whatever the language or text size; the words around it are what shrink.
            HStack(spacing: Spacing.s8) {
                Button("form_sketch_discard") { requestClose() }
                    .accessibilityIdentifier("form.sketch.back.\(path)")
                Spacer()
                Button { done() } label: {
                    if busy { ProgressView() } else { Text("form_sketch_done") }
                }
                .buttonStyle(.borderedProminent).disabled(!ready || busy)
                .layoutPriority(1)
                .accessibilityIdentifier("form.sketch.done.\(path)")
            }
            HStack(spacing: Spacing.s8) {
                Button("form_sketch_undo") { _ = strokes.popLast() }
                    .disabled(strokes.isEmpty || busy)
                    .accessibilityIdentifier("form.sketch.undo.\(path)")
                Spacer()
                Button("form_sketch_clear") { strokes = [] }
                    .disabled(strokes.isEmpty || busy)
                    .layoutPriority(1)
                    .accessibilityIdentifier("form.sketch.clear_strokes.\(path)")
            }
            if unreadable {
                Text("form_sketch_cannot_edit").font(FieldFont.body).foregroundStyle(Contour.ink)
                    .accessibilityIdentifier("form.sketch.cannot_edit_open.\(path)")
            }
            if answer == nil, question.backgroundImageUrl != nil, background == nil, settled {
                Text("form_sketch_background_missing").font(FieldFont.caption).foregroundStyle(Contour.muted)
                    .accessibilityIdentifier("form.sketch.background_missing.\(path)")
            }
            // Strokes are fractions of the canvas from its left edge, so the canvas is never mirrored.
            canvas.environment(\.layoutDirection, .leftToRight)
            Spacer(minLength: 0)
        }
        .padding(Spacing.s12)
        .background(Contour.surface0.ignoresSafeArea())
        .task(id: "\(answer ?? "")|\(question.backgroundImageUrl ?? "")") {
            settled = false
            if let answer {
                background = await Task.detached(priority: .userInitiated) { SketchRender.decode(answer, maxEdge: 1600) }.value
            } else if let url = question.backgroundImageUrl {
                // Never wait long on a slow or silent server: past this the drawing goes ahead without the picture.
                background = await MapRepository.withTimeout(12) { await FormPictures.shared.image(url, maxEdge: 1600) } ?? nil
            }
            settled = true
        }
        .alert(promptTitle, isPresented: Binding(get: { prompt != nil }, set: { if !$0 { prompt = nil } })) {
            Button("form_sketch_keep", role: .cancel) { prompt = nil }
            Button("form_sketch_discard", role: .destructive) { prompt = nil; onClose() }
        } message: {
            Text(promptMessage)
        }
    }

    private var canvas: some View {
        GeometryReader { geo in
            Canvas { ctx, size in
                if let background {
                    // A saved drawing keeps its own shape; the author's picture is stretched, as on the web.
                    let rect = answer != nil
                        ? SketchBudget.fit(background.size.width, background.size.height, in: size.width, size.height)
                        : CGRect(origin: .zero, size: size)
                    ctx.draw(Image(uiImage: background), in: rect)
                }
                let pen = SketchBudget.penWidth(size.width)
                for stroke in strokes {
                    guard let first = stroke.first else { continue }
                    if stroke.count == 1 {
                        let dot = CGRect(x: first.x * size.width - pen / 2, y: first.y * size.height - pen / 2, width: pen, height: pen)
                        ctx.fill(Path(ellipseIn: dot), with: .color(Self.ink))
                    } else {
                        var line = Path()
                        line.move(to: CGPoint(x: first.x * size.width, y: first.y * size.height))
                        for p in stroke.dropFirst() { line.addLine(to: CGPoint(x: p.x * size.width, y: p.y * size.height)) }
                        ctx.stroke(line, with: .color(Self.ink), style: StrokeStyle(lineWidth: pen, lineCap: .round, lineJoin: .round))
                    }
                }
            }
            .background(Color.white)
            .contentShape(Rectangle())
            .allowsHitTesting(ready)
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { g in
                        guard ready, geo.size.width > 0, geo.size.height > 0 else { return }
                        let p = CGPoint(x: min(1, max(0, g.location.x / geo.size.width)), y: min(1, max(0, g.location.y / geo.size.height)))
                        if inStroke, let last = strokes.last?.last {
                            let dx = (p.x - last.x) * geo.size.width, dy = (p.y - last.y) * geo.size.height
                            if (dx * dx + dy * dy).squareRoot() >= Self.minStep { strokes[strokes.count - 1].append(p) }
                        } else {
                            strokes.append([p])
                            inStroke = true
                        }
                    }
                    .onEnded { _ in inStroke = false }
            )
        }
        .aspectRatio(CGFloat(aspect), contentMode: .fit)
        .overlay(Rectangle().stroke(Contour.border, lineWidth: 1))
        .accessibilityLabel(Text("form_sketch_canvas"))
        .accessibilityIdentifier("form.sketch.canvas.\(path)")
    }

    private var promptTitle: LocalizedStringKey { prompt == .discard ? "form_sketch_discard_title" : "form_sketch_desc" }

    private var promptMessage: LocalizedStringKey {
        switch prompt {
        case .discard, nil: return "form_sketch_discard_body"
        case .tooDetailed: return "form_sketch_too_detailed"
        case .recordFull: return "form_sketch_record_full"
        case .failed: return "form_sketch_failed"
        }
    }

    private func requestClose() {
        if strokes.isEmpty { onClose() } else { prompt = .discard }
    }

    private func done() {
        guard ready, !strokes.isEmpty else { if strokes.isEmpty { onClose() }; return }
        // A JPEG, or a picture behind it, is what lets a drawing be saved as a JPEG; a plain line sketch stays a PNG.
        let photoBehind = question.backgroundImageUrl != nil || answer?.hasPrefix("data:image/jpeg") == true
        let drawn = strokes, bg = background, ratio = aspect, other = otherChars, cap = oneMax, fit = answer != nil
        busy = true
        Task {
            let outcome = await Task.detached(priority: .userInitiated) {
                SketchBudget.export(hasBackground: photoBehind, otherChars: other, oneMax: cap) { width, jpeg in
                    SketchRender.render(width: width, aspect: ratio, background: bg, fitBackground: fit, strokes: drawn, jpeg: jpeg)
                }
            }.value
            busy = false
            switch outcome {
            case .saved(let url, _, _): onSave(url)
            // The strokes stay as they were; the message only closes.
            case .tooDetailed: prompt = .tooDetailed
            case .recordFull: prompt = .recordFull
            case .failed: prompt = .failed
            }
        }
    }
}
