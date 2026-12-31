// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// An area buffer being placed on the map over a form (see `MapPicker.buffer`). Mirrors Android's `DrawBufferScreen`.
struct BufferDraw {
    /// The point and distance the question holds, or nil with none yet.
    let start: BufferAnswer.Buffer?
    /// True when the question holds an answer this phone cannot read (a distance of 0 or less, say): it is kept as it is.
    var unreadable = false
    /// The distance a new buffer starts at, the widest the question allows, and the one it fixes (nil when it is free).
    let startMeters: Double
    let limit: Double
    let locked: Double?
    /// The receiver's usable fix, or nil with none (an old fix is none).
    var fix: () -> GpsFix? = { nil }
    /// The accuracy the collection (or the person's stricter setting) asks for when `fix` is looser than it, else nil.
    var looseRequirement: (GpsFix) async -> Double? = { _ in nil }
    /// Done: the buffer as it stands (nil clears the answer).
    let onDone: (BufferAnswer.Buffer?) -> Void
    let onCancel: () -> Void
}

/// The cross over the middle of the map and the panel that takes the point and the distance. The person moves the map until
/// the cross is on the point and taps Set point (or uses where they stand), then sets the distance with the slider or by
/// typing it (metres or feet, by the phone's region). The circle is a preview; the portal draws the saved area.
struct BufferDrawPanel: View {
    let draw: BufferDraw
    @Binding var placed: BufferAnswer.Buffer?
    let center: LatLon?
    /// The point under the cross, snapped onto a nearby feature when the person has snapping on (nil leaves it as it is).
    let snap: (LatLon?) -> LatLon?
    /// True while the cross is on a feature it would snap to.
    let snapped: Bool
    let moveTo: (LatLon) -> Void

    /// The distance kept while no point is placed, so placing one uses it.
    @State private var meters: Double
    @State private var text: String
    @State private var edited = false
    @State private var note: String?
    @State private var fixNote: String?
    @State private var noFix = false
    @FocusState private var typing: Bool

    private let imperial = Measure.isImperial(.current)

    init(draw: BufferDraw, placed: Binding<BufferAnswer.Buffer?>, center: LatLon?, snap: @escaping (LatLon?) -> LatLon? = { $0 }, snapped: Bool = false,
         moveTo: @escaping (LatLon) -> Void) {
        self.draw = draw
        _placed = placed
        self.center = center
        self.snap = snap
        self.snapped = snapped
        self.moveTo = moveTo
        let start = draw.start?.meters ?? draw.startMeters
        _meters = State(initialValue: start)
        _text = State(initialValue: BufferAnswer.shown(start, imperial: Measure.isImperial(.current)))
    }

    private var cannotDraw: Bool { placed.map { BufferAnswer.cannotDraw($0.point, $0.meters) } ?? false }

    var body: some View {
        ZStack {
            Reticle(snapped: snapped).frame(width: 72, height: 72).allowsHitTesting(false)
            VStack(spacing: Spacing.s8) {
                Text(verbatim: readout).font(FieldFont.rowTitle).foregroundStyle(Contour.ink)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityIdentifier("form.buffer.readout")
                Text("buffer_hint").font(FieldFont.secondary).foregroundStyle(Contour.ink)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if draw.unreadable && placed == nil {
                    Text("buffer_unreadable").font(FieldFont.secondary).foregroundStyle(Contour.ink)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier("form.buffer.unreadable")
                }
                if cannotDraw {
                    Text("buffer_cannot_draw").font(FieldFont.secondary).foregroundStyle(Contour.danger)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier("form.buffer.cannotdraw")
                }
                if let note {
                    Text(verbatim: note).font(FieldFont.secondary).foregroundStyle(Contour.ink)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier("form.buffer.note")
                }
                if let fixNote {
                    Text(verbatim: fixNote).font(FieldFont.secondary).foregroundStyle(Contour.ink)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier("form.buffer.fixnote")
                }
                if noFix {
                    Text("shape_no_fix").font(FieldFont.secondary).foregroundStyle(Contour.danger)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier("form.buffer.nofix")
                }
                if draw.locked == nil {
                    HStack(spacing: Spacing.s8) {
                        Slider(value: Binding(get: { BufferAnswer.sliderOf(meters, limit: draw.limit) },
                                              set: { setMeters(BufferAnswer.metersAt($0, limit: draw.limit, imperial: imperial)); note = nil }),
                               in: 0...1)
                            .accessibilityIdentifier("form.buffer.slider")
                        TextField(String(format: String(localized: "buffer_distance"), String(localized: imperial ? "buffer_unit_ft" : "buffer_unit_m")), text: $text)
                            .keyboardType(.decimalPad)
                            .textFieldStyle(.roundedBorder)
                            .frame(width: 120)
                            .focused($typing)
                            .onChange(of: text) { _ in if typing { edited = true } }
                            .onChange(of: typing) { if !$0 { settleText() } }
                            .onSubmit { settleText() }
                            .accessibilityIdentifier("form.buffer.distance")
                    }
                } else {
                    Text("buffer_locked").font(FieldFont.secondary).foregroundStyle(Contour.ink)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                HStack(spacing: Spacing.s8) {
                    Button { fixNote = nil; noFix = false; if let center { place(snap(center) ?? center) } } label: { Text("buffer_set_point").frame(maxWidth: .infinity) }
                        .buttonStyle(.borderedProminent)
                        .disabled(center == nil)
                        .accessibilityIdentifier("form.buffer.set")
                    Button { useMyLocation() } label: { Text("buffer_use_location").frame(maxWidth: .infinity) }
                        .buttonStyle(.bordered)
                        .accessibilityIdentifier("form.buffer.here")
                    Button { placed = nil; note = nil; fixNote = nil } label: { Text("shape_clear_all").frame(maxWidth: .infinity) }
                        .buttonStyle(.bordered)
                        .disabled(placed == nil)
                        .accessibilityIdentifier("form.buffer.clear")
                }
                HStack(spacing: Spacing.s8) {
                    Button { draw.onCancel() } label: { Text("capture_cancel").frame(maxWidth: .infinity) }
                        .buttonStyle(.bordered)
                        .accessibilityIdentifier("form.buffer.back")
                    Button { done() } label: { Text("shape_done").frame(maxWidth: .infinity) }
                        .buttonStyle(.borderedProminent)
                        .disabled(cannotDraw)
                        .accessibilityIdentifier("form.buffer.done")
                }
            }
            .padding(Spacing.s12)
            .background(.regularMaterial)
            .frame(maxHeight: .infinity, alignment: .bottom)
        }
    }

    private var readout: String {
        guard let placed else { return String(localized: "buffer_no_point") }
        return String(format: String(localized: "buffer_about"), BufferAnswer.about(placed.meters))
    }

    private func setMeters(_ m: Double) {
        meters = m
        text = BufferAnswer.shown(m, imperial: imperial)
        if let p = placed { placed = BufferAnswer.Buffer(point: p.point, meters: m) }
    }

    /// Placing the point (the cross, a position, or again after Clear) keeps the distance unless the question fixes it or
    /// lowered its maximum: then the distance becomes what it allows, and the screen says so.
    private func place(_ at: LatLon) {
        let result = BufferAnswer.placement(current: meters, locked: draw.locked, limit: draw.limit)
        switch result.note {
        case .locked: note = String(format: String(localized: "buffer_changed_locked"), BufferAnswer.about(result.meters))
        case .atMost: note = String(format: String(localized: "buffer_at_most"), BufferAnswer.about(result.meters))
        case nil: note = nil
        }
        meters = result.meters
        text = BufferAnswer.shown(result.meters, imperial: imperial)
        placed = BufferAnswer.Buffer(point: LatLon(lat: at.lat, lon: ShapeAnswer.wrapLon(at.lon)), meters: result.meters)
    }

    /// The box is read when the person leaves it (or presses return), never on each key.
    private func settleText() {
        guard edited else { return }
        edited = false
        guard let typed = BufferAnswer.parseDistance(text, imperial: imperial, limit: draw.limit) else {
            text = BufferAnswer.shown(meters, imperial: imperial)
            note = String(localized: "buffer_bad_distance")
            return
        }
        setMeters(typed.meters)
        if !typed.clamped {
            note = nil
        } else if typed.meters >= draw.limit {
            note = String(format: String(localized: "buffer_at_most"), BufferAnswer.about(draw.limit))
        } else {
            note = String(format: String(localized: "buffer_at_least"), BufferAnswer.about(typed.meters))
        }
    }

    private func useMyLocation() {
        fixNote = nil
        guard let f = draw.fix() else { noFix = true; return }
        noFix = false
        let at = LatLon(lat: f.lat, lon: f.lon)
        place(at)
        moveTo(at)
        let accuracy = CaptureOverlay.metres(f.accuracyM)
        fixNote = String(format: String(localized: "buffer_accuracy"), accuracy)
        Task {
            if let required = await draw.looseRequirement(f) {
                fixNote = String(format: String(localized: "buffer_accuracy_loose"), accuracy, CaptureOverlay.metres(required))
            }
        }
    }

    private func done() {
        settleText()
        let start = draw.start
        if let placed {
            // The same point and distance the record already holds: leave it as it is (the portal's polygon stays).
            if let start, start == placed { draw.onCancel() } else { draw.onDone(placed) }
        } else if draw.unreadable {
            draw.onCancel()
        } else {
            draw.onDone(nil)
        }
    }
}
