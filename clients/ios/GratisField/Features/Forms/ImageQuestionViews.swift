// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// One picture. It shows while it loads, then the picture, or, when there is none to show (no connection and not kept
/// on the phone, refused, too big, not a picture), a line saying so. Nothing the person answers depends on it.
struct PictureView: View {
    let address: String?
    /// What VoiceOver says for the picture; nil when the words beside it already say it.
    let alt: String?
    let maxEdge: Int
    let id: String
    var fill = false

    private enum Shown { case loading, missing, ready(UIImage) }
    @State private var shown: Shown = .loading

    var body: some View {
        Group {
            switch shown {
            case .loading:
                ProgressView().accessibilityLabel(Text("form_picture_loading")).accessibilityIdentifier("\(id).loading")
            case .missing:
                Text("form_picture_unavailable").font(FieldFont.caption).foregroundStyle(Contour.muted)
                    .multilineTextAlignment(.center).padding(Spacing.s8)
                    .accessibilityIdentifier("\(id).missing")
            case .ready(let image):
                Image(uiImage: image).resizable()
                    .aspectRatio(contentMode: fill ? .fill : .fit)
                    .accessibilityHidden(alt == nil)
                    .accessibilityLabel(Text(verbatim: alt ?? ""))
                    .accessibilityIdentifier("\(id).ready")
            }
        }
        .frame(maxWidth: .infinity)
        .task(id: "\(address ?? "")|\(maxEdge)") {
            shown = .loading
            if let image = await FormPictures.shared.image(address, maxEdge: maxEdge) { shown = .ready(image) } else { shown = .missing }
        }
    }
}

/// A picture with an optional caption under it. No answer. The alternate text is the author's, else the label.
struct ImageDisplayView: View {
    let question: FormQuestion
    let path: String

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s4) {
            if !question.label.isEmpty { Text(verbatim: question.label).font(FieldFont.label).foregroundStyle(Contour.ink) }
            // The label is read above the picture already, so it is not read again as the picture's name.
            PictureView(address: question.imageUrl, alt: question.alt.flatMap { !$0.isEmpty && $0 != question.label ? $0 : nil },
                        maxEdge: FormPictures.displayEdge, id: "form.image.picture.\(path)")
                .frame(minHeight: 64)
            if let caption = question.caption, !caption.isEmpty {
                Text(verbatim: caption).font(FieldFont.caption).foregroundStyle(Contour.muted)
                    .accessibilityIdentifier("form.image.caption.\(path)")
            }
        }
        // A container keeps its own id and lets the ids inside it through (a bare identifier here replaced all of them).
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("form.input.\(path)")
    }
}

/// An image choice, as on the web and Android: a grid of tiles, each a picture and its label. Single choice stores the
/// value and taps again to clear; multiple stores a list. The tile reads as selected or not to VoiceOver. A held value
/// that is not a choice any more is listed under the grid so it can be taken out.
struct ImageChoiceView: View {
    let question: FormQuestion
    let path: String
    let label: String
    let stored: JSONValue?
    let enabled: Bool
    let onChange: (JSONValue?) -> Void

    var body: some View {
        let held = ImageChoices.held(question, stored)
        VStack(alignment: .leading, spacing: Spacing.s8) {
            Text(verbatim: label).font(FieldFont.label).foregroundStyle(Contour.ink)
            LazyVGrid(columns: [GridItem(.flexible(), spacing: Spacing.s8), GridItem(.flexible(), spacing: Spacing.s8)], spacing: Spacing.s8) {
                // Keyed by value, so a tile's state follows its choice; two choices may share a label.
                ForEach(question.choices, id: \.value) { c in tile(c, selected: held.contains(c.value), held: held) }
            }
            ForEach(ImageChoices.removed(question, held), id: \.self) { v in
                HStack {
                    Text(verbatim: v).foregroundStyle(Contour.ink)
                    Text("form_image_choice_removed").font(FieldFont.caption).foregroundStyle(Contour.danger)
                    Spacer()
                    if enabled {
                        Button { onChange(ImageChoices.without(question, held, v)) } label: {
                            Image(systemName: "xmark.circle").frame(minWidth: 44, minHeight: 44)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(Text(verbatim: "\(String(localized: "form_image_choice_remove")): \(v)"))
                        .accessibilityIdentifier("form.image.remove.\(path).\(v)")
                    }
                }
                .frame(minHeight: 44)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("form.image.removed.\(path).\(v)")
            }
        }
        // A container keeps its own id and lets the ids inside it through (a bare identifier here replaced all of them).
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("form.input.\(path)")
    }

    private func tile(_ c: FormChoice, selected: Bool, held: [String]) -> some View {
        Button { onChange(ImageChoices.tap(question, held, c.value)) } label: {
            VStack(spacing: 0) {
                // The tile reads its label; the picture adds only what the author wrote that says something else.
                PictureView(address: c.imageUrl, alt: c.alt.flatMap { !$0.isEmpty && $0 != c.label ? $0 : nil }, maxEdge: FormPictures.tileEdge,
                            id: "form.image.picture.\(path).\(c.value)", fill: true)
                    .frame(maxWidth: .infinity).aspectRatio(4.0 / 3.0, contentMode: .fit).clipped()
                // A tick as well as the border, so the selection does not rest on colour alone.
                HStack(spacing: Spacing.s4) {
                    // The tick is for the eyes; VoiceOver already hears "selected".
                    if selected { Text(verbatim: "\u{2713}").accessibilityHidden(true) }
                    Text(verbatim: c.label)
                }
                .font(FieldFont.body).foregroundStyle(Contour.ink)
                .frame(maxWidth: .infinity, alignment: .leading).padding(Spacing.s8)
            }
            .overlay(RoundedRectangle(cornerRadius: 8).stroke(selected ? Contour.accent : Contour.border, lineWidth: selected ? 3 : 1))
            .clipShape(RoundedRectangle(cornerRadius: 8))
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier("form.image.tile.\(path).\(c.value)")
    }
}

/// An image hotspot, as on the web and Android: tap the picture to place a point, numbered in the order placed. A single
/// point is replaced by the next tap; with more allowed a tap adds one and the oldest goes past the limit. Phone extras
/// that change nothing about what is stored: a placed point can be dragged to fine-tune it (a finger hides its target), the
/// last point can be undone, and VoiceOver gets move and remove actions on each point and an add-at-the-centre action on
/// the picture. The question cannot be answered without its picture, so with none a line says how to get it; a draft still
/// saves, and an optional hotspot is simply left blank.
struct ImageHotspotView: View {
    let question: FormQuestion
    let path: String
    let label: String
    let stored: JSONValue?
    let enabled: Bool
    let onChange: (JSONValue?) -> Void

    private enum Shown { case loading, missing, ready(UIImage) }
    @State private var shown: Shown = .loading
    /// While a finger drags a point it follows the finger; the answer changes once, when the finger lets go.
    @State private var dragging: (index: Int, at: CGPoint)?
    /// The index of the point a finger is on, from touch down until it lifts or the touch is cancelled (the gesture resets it
    /// itself on a cancel). While it is set the form does not scroll.
    @GestureState private var touching: Int? = nil
    @Environment(\.formScrollLock) private var scrollLock
    /// A touch that starts this close to a point's centre (the circle's radius) is on that point.
    private let grabRadius: CGFloat = 14
    /// A touch that moves less than this is a tap.
    private let dragSlop: CGFloat = 4

    /// How far a VoiceOver move action nudges a point: a twentieth of the picture.
    private let nudge = 0.05

    var body: some View {
        let points = HotspotPoints.read(stored)
        let max = HotspotPoints.limit(question)
        VStack(alignment: .leading, spacing: Spacing.s8) {
            Text(verbatim: label).font(FieldFont.label).foregroundStyle(Contour.ink)
            switch shown {
            case .loading:
                ProgressView().accessibilityLabel(Text("form_picture_loading"))
            case .missing:
                VStack(spacing: Spacing.s4) {
                    Text("form_picture_unavailable").font(FieldFont.body).foregroundStyle(Contour.ink)
                    Text("form_hotspot_needs_picture").font(FieldFont.caption).foregroundStyle(Contour.muted)
                }
                .multilineTextAlignment(.center).frame(maxWidth: .infinity)
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("form.hotspot.missing.\(path)")
            case .ready(let image):
                picture(image, points)
            }
            HStack {
                Text(verbatim: String(format: String(localized: max == 1 ? "form_hotspot_count_one" : "form_hotspot_count_other"), points.count, max))
                    .font(FieldFont.caption).foregroundStyle(Contour.muted)
                    .accessibilityIdentifier("form.hotspot.count.\(path)")
                Spacer()
                if enabled && !points.isEmpty {
                    Button("form_hotspot_undo") { dragging = nil; scrollLock?.releaseAll(prefix: "\(path)#"); set(HotspotPoints.undo(points)) }
                        .accessibilityIdentifier("form.hotspot.undo.\(path)")
                    Button("form_hotspot_clear") { dragging = nil; scrollLock?.releaseAll(prefix: "\(path)#"); set([]) }
                        .accessibilityIdentifier("form.hotspot.clear.\(path)")
                }
            }
        }
        // A container keeps its own id and lets the ids inside it through (a bare identifier here replaced all of them).
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("form.input.\(path)")
        // The form's scrolling follows the finger being on a point, and is let go of whenever the touch ends, is cancelled,
        // the points go (Clear, Undo, a reloaded picture) or the question leaves the screen.
        .onChange(of: touching) { now in
            if let now { scrollLock?.hold("\(path)#\(now)") } else { dragging = nil; scrollLock?.releaseAll(prefix: "\(path)#") }
        }
        .onDisappear { scrollLock?.releaseAll(prefix: "\(path)#") }
        .task(id: question.imageUrl ?? "") {
            dragging = nil
            scrollLock?.releaseAll(prefix: "\(path)#")
            shown = .loading
            if let image = await FormPictures.shared.image(question.imageUrl, maxEdge: FormPictures.displayEdge) { shown = .ready(image) } else { shown = .missing }
        }
    }

    private func set(_ points: [HotspotPoints.Point]) { onChange(HotspotPoints.toAnswer(points)) }

    private func picture(_ image: UIImage, _ points: [HotspotPoints.Point]) -> some View {
        let aspect = image.size.height > 0 ? image.size.width / image.size.height : 1
        // The author's alternate text, else the question, as the web does.
        let description = (question.alt?.isEmpty == false ? question.alt : nil) ?? label
        return Image(uiImage: image).resizable().aspectRatio(aspect, contentMode: .fit)
            .accessibilityHidden(true)
            .overlay {
                GeometryReader { geo in
                    ZStack(alignment: .topLeading) {
                        Color.clear.contentShape(Rectangle())
                        ForEach(Array(points.enumerated()), id: \.offset) { i, p in
                            marker(i, points, p, geo.size)
                        }
                    }
                    // One owner for every touch on the picture, so a point and the picture behind it never share one.
                    // The gesture only watches (it runs beside the form's own scrolling): a touch that starts on a point
                    // moves that point and switches the form's scrolling off; a tap elsewhere places a point; a swipe
                    // that starts elsewhere is left to scroll the form.
                    .simultaneousGesture(touch(points, geo.size), including: enabled ? .all : .none)
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityLabel(Text(verbatim: description))
            .accessibilityIdentifier("form.hotspot.picture.\(path)")
            .accessibilityAction(named: Text("form_hotspot_add_center")) { if enabled { set(HotspotPoints.place(question, points, x: 0.5, y: 0.5)) } }
    }

    /// The point under a touch that started at `at`: the nearest one within the circle's radius.
    private func grabbed(_ points: [HotspotPoints.Point], at: CGPoint, _ size: CGSize) -> Int? {
        var best: (index: Int, distance: CGFloat)?
        for (i, p) in points.enumerated() {
            let d = CGFloat(hypot(CGFloat(p.x) * size.width - at.x, CGFloat(p.y) * size.height - at.y))
            if d <= grabRadius, best == nil || d < best!.distance { best = (i, d) }
        }
        return best?.index
    }

    private func touch(_ points: [HotspotPoints.Point], _ size: CGSize) -> some Gesture {
        DragGesture(minimumDistance: 0)
            .updating($touching) { g, state, _ in state = grabbed(points, at: g.startLocation, size) }
            .onChanged { g in
                guard enabled, let i = grabbed(points, at: g.startLocation, size), hypot(g.translation.width, g.translation.height) >= dragSlop else { return }
                dragging = (i, g.location)
            }
            .onEnded { g in
                defer { dragging = nil }
                guard enabled, size.width > 0, size.height > 0 else { return }
                let moved = hypot(g.translation.width, g.translation.height) >= dragSlop
                if let i = grabbed(points, at: g.startLocation, size) {
                    // On a point: a drag moves it, a tap does nothing.
                    if moved { set(HotspotPoints.move(points, i, x: g.location.x / size.width, y: g.location.y / size.height)) }
                } else if !moved {
                    set(HotspotPoints.place(question, points, x: g.location.x / size.width, y: g.location.y / size.height))
                }
            }
    }

    private func marker(_ i: Int, _ points: [HotspotPoints.Point], _ p: HotspotPoints.Point, _ size: CGSize) -> some View {
        let shownAt = dragging?.index == i ? dragging!.at : CGPoint(x: p.x * size.width, y: p.y * size.height)
        let described = String(format: String(localized: "form_hotspot_point"), i + 1, points.count, Int((p.x * 100).rounded()), Int((p.y * 100).rounded()))
        return ZStack {
            Circle().fill(Contour.accent)
            Text(verbatim: "\(i + 1)").font(FieldFont.caption).foregroundStyle(.white).accessibilityHidden(true)
        }
        .frame(width: 28, height: 28)
        .position(shownAt)
        // The touch is handled for the whole picture (see `touch`), not here.
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: described))
        .accessibilityIdentifier("form.hotspot.point.\(path).\(i + 1)")
        .accessibilityAction(named: Text("form_hotspot_move_left")) { if enabled { set(HotspotPoints.move(points, i, x: p.x - nudge, y: p.y)) } }
        .accessibilityAction(named: Text("form_hotspot_move_right")) { if enabled { set(HotspotPoints.move(points, i, x: p.x + nudge, y: p.y)) } }
        .accessibilityAction(named: Text("form_hotspot_move_up")) { if enabled { set(HotspotPoints.move(points, i, x: p.x, y: p.y - nudge)) } }
        .accessibilityAction(named: Text("form_hotspot_move_down")) { if enabled { set(HotspotPoints.move(points, i, x: p.x, y: p.y + nudge)) } }
        .accessibilityAction(named: Text("form_hotspot_remove")) { if enabled { set(HotspotPoints.remove(points, i)) } }
    }
}
