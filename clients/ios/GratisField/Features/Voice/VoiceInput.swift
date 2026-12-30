// SPDX-License-Identifier: AGPL-3.0-or-later
import Combine
import SwiftUI

/// Voice answers for the open form: the mic starts a recognizer, and what is said fills the same form on screen,
/// so the person sees each value land and can correct it by hand. `supported` is false when there is nothing to
/// say (no voiceable questions), the phone cannot recognise speech with no signal, or the phone's language is
/// not English (the number words are English only for now).
///
/// A form opened on its own has its own microphone and stops it when left. A hands-free session passes its own
/// microphone, so listening carries on from one form to the next.
@MainActor
final class VoiceInput: ObservableObject {
    @Published private(set) var mic: VoiceMic
    private(set) var ownsMic: Bool
    private var pointStartsNext: Bool
    private var vocab = VoiceVocabulary.empty
    private var controller: VoiceFormController
    private weak var form: FormController?
    private var submit: (() async -> Bool)?
    private var close: (() -> Void)?
    private var onNextPoint: (() -> Void)?
    private var saveRunning = false
    @Published private(set) var supported = false
    /// What the form needs from the microphone to draw its voice hints: listening on or off, and the lit question. The
    /// form follows only these two, not every word heard, so it is not redrawn several times a second.
    @Published private(set) var listening = false
    @Published private(set) var lit: String?
    private var hintsWatch: AnyCancellable?

    private func watchHints() {
        hintsWatch = mic.$active.combineLatest(mic.$spotlight).receive(on: DispatchQueue.main).sink { [weak self] active, spotlight in
            self?.listening = active
            self?.lit = spotlight
        }
    }
    /// The ids of the questions voice can fill: the next one to answer is picked from these.
    var voiceIds: Set<String> { Set(vocab.fields.map(\.id)) }

    init() {
        mic = VoiceMic()
        defer { watchHints() }
        ownsMic = true
        pointStartsNext = false
        controller = VoiceFormController(vocab: .empty)
    }

    /// Connect to the open form. `submit` validates and saves (true when saved); `close` leaves the screen. With a
    /// hands-free `session` the microphone is the map's: this form only takes over what is heard while it is open,
    /// listening carries on when it closes, and "point" saves the record and calls `onNextPoint`.
    func attach(form: FormController, session: VoiceMic? = nil, onNextPoint: (() -> Void)? = nil,
                submit: @escaping () async -> Bool, close: @escaping () -> Void) {
        useMic(session)
        // Ignored above when over: the form stays on the microphone it has.
        let session = (session?.sessionOver == true) ? nil : session
        let sameForm = self.form === form && pointStartsNext == (session != nil)
        ownsMic = session == nil
        pointStartsNext = session != nil
        self.onNextPoint = onNextPoint
        self.form = form
        self.submit = submit
        self.close = close
        if !sameForm {
            vocab = VoiceVocabulary.from(form.model)
            controller = VoiceFormController(vocab: vocab, pointStartsNext: pointStartsNext)
        }
        controller.paused = mic.paused
        supported = !vocab.fields.isEmpty && VoiceSupport.available
        // UI tests: a form the recognizer cannot serve (no voiceable questions, or speech recognition gone unavailable).
        if UITestSeam.isActive, ProcessInfo.processInfo.environment["GG_UITEST_VOICE"] == "stop_in_form_unsupported" { supported = false }
        mic.setHints(vocab.hints)
        mic.setHandler(self) { [weak self] heard in self?.process(heard) }
        // UI tests: no speech recognition on a simulator, so the screen is shown as a spoken answer would leave it: what
        // is heard, the first voiceable question set (as if said) and the next one waiting.
        if UITestSeam.isActive, ProcessInfo.processInfo.environment["GG_UITEST_VOICE"] == "show_voice_screen", !sameForm,
           let f = vocab.fields.first {
            mic.showForPreview(status: .hearing, partial: "\(f.spoken) \(f.kind == .text ? "oak" : "5")", notCommand: nil, saved: pointStartsNext ? 2 : nil, line: nil)
            let value: JSONValue = switch f.kind {
            case .number, .integer: .number(5)
            case .yesNo: .bool(true)
            case .pick: .string(f.choices.first?.value ?? "")
            case .text: .string("oak")
            }
            form.answer(f.id, value)
            mic.markFilled(f.id, holdSeconds: 600)
        }
        // Words said right after "point" were carried from the last record: they are for this one.
        if let carried = mic.carry, mic.carryReady, !vocab.fields.isEmpty {
            mic.carry = nil
            process(Heard(alternatives: [carried], confidences: []))
        }
    }

    /// Take the hands-free session's microphone (or, with none, keep the form's own).
    func useMic(_ session: VoiceMic?) {
        // A session that is over is not borrowed from again: the form stays as it is.
        if let session, session.sessionOver { return }
        // The form's own microphone is closed before it lets go.
        if let session, session !== mic {
            mic.clearHandler(self)
            // The form's own microphone is let go of for good: its stop, and its spoken and tone feedback.
            if ownsMic { mic.release() }
            mic = session
            watchHints()
        }
        if session != nil { ownsMic = false }
    }

    /// The session this form borrowed its microphone from has stopped: the form moves to a microphone of its own,
    /// so tapping the mic button can never start (and leave open) a microphone nothing else is watching.
    /// Returns true when it moved.
    @discardableResult
    func leaveEndedSession() -> Bool {
        guard !ownsMic, mic.stopped != nil || mic.sessionOver else { return false }
        mic.clearHandler(self)
        mic = VoiceMic()
        watchHints()
        ownsMic = true
        pointStartsNext = false
        // A plain form from here: "point" is no longer a command to save and start the next, and nothing follows a save.
        controller = VoiceFormController(vocab: vocab, pointStartsNext: false)
        onNextPoint = nil
        mic.setHints(vocab.hints)
        mic.setHandler(self) { [weak self] heard in self?.process(heard) }
        return true
    }

    func toggle() {
        leaveEndedSession()
        if mic.active { mic.stop() } else { mic.start() }
    }

    /// The form is left or the app goes to the background: a form's own microphone is never open unseen.
    func stopOwn() {
        if ownsMic { mic.stop() }
    }

    /// The form is not in front any more: nothing is heard for it, and a form's own microphone is closed.
    func detach() {
        mic.clearHandler(self)
        stopOwn()
    }

    private func process(_ heard: Heard) {
        guard let form else { return }
        let snap = form.snapshot
        let filled = Set(snap.response.filter { _, v in
            if case .null = v { return false }
            if case .string(let s) = v, s.isEmpty { return false }
            return true
        }.keys)
        let context = snap.states.isEmpty ? ParseContext(filled: filled) : ParseContext.from(filled: filled, states: Array(snap.states.values))
        let chosen = controller.choose(heard.alternatives, context: context)
        let results = controller.handle(chosen.text, snapshot: snap, context: context, fallback: chosen.fallback)
        mic.paused = controller.paused
        let feedback = mic.feedback
        for r in results {
            for w in r.writes { form.answer(w.path, w.value); if w.value != nil { mic.markFilled(w.path) } }
            // With the app off screen the person cannot see the form, so every answer is read aloud, not only guesses.
            var shown = r
            if !mic.appVisible && !r.writes.isEmpty && r.speak == nil { shown.speak = r.line }
            feedback.play(shown)
            mic.addLine(r.line)
            if r.done { save(next: r.next, carry: r.carry) }
        }
    }

    private func save(next: Bool, carry: String?) {
        // A second "done" while the first is still saving is ignored, with no spoken answer.
        guard let form, let submit, !form.submitting, !saveRunning else { return }
        saveRunning = true
        // What followed "point" is for the next record's form.
        if next { mic.carry = carry }
        Task { @MainActor in
            defer { saveRunning = false }
            if await submit() {
                if ownsMic { VoiceConfirmation.saved() } else { mic.feedback.speak("saved") }
                if next { onNextPoint?() }
                close?()
            } else {
                if next { mic.carry = nil }
                let text = VoiceFormController.notSaved(model: form.model, errors: form.snapshot.errors, message: nil)
                mic.feedback.play(VoiceResult(writes: [], cue: .rejected, speak: text, line: text))
                mic.addLine(text)
            }
        }
    }
}

/// Says that a hands-free session stopped listening. Shown on any open form, voiceable or not: the person is talking
/// to the form and must know at once that it is no longer listening.
struct VoiceStoppedLine: View {
    @ObservedObject var mic: VoiceMic
    /// A stop that happened before this form opened, handed over as a plain value (never the ended session's microphone).
    var notice: VoiceProblem?

    var body: some View {
        if let stopped = mic.stopped ?? notice {
            Text(stopped.message).font(FieldFont.body).foregroundStyle(Contour.danger)
                .padding(.horizontal, Spacing.s24).padding(.vertical, Spacing.s4)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityIdentifier("voice.stopped")
        }
    }
}

/// The strip under the form's title: the mic button and what was just heard.
struct VoiceBar: View {
    @ObservedObject var mic: VoiceMic
    var notice: VoiceProblem?
    /// The keyboard is up: only Stop and the status stay, so the microphone is seen and can be stopped.
    var compact = false
    let toggle: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s4) {
            Button(action: toggle) {
                Text(LocalizedStringKey(mic.active ? "voice_stop" : "voice_start"))
                    .font(FieldFont.rowTitle)
                    .foregroundStyle(mic.active ? Contour.accentInk : Contour.accent)
                    .frame(minHeight: Spacing.touchTarget)
                    .padding(.horizontal, Spacing.s16)
                    .background(mic.active ? Contour.accent : Color.clear, in: RoundedRectangle(cornerRadius: Radius.md))
                    .overlay(RoundedRectangle(cornerRadius: Radius.md).stroke(Contour.accent, lineWidth: 1.5))
            }
            // Says what is being stopped; on screen the button reads just "Stop".
            .accessibilityLabel(Text(LocalizedStringKey(mic.active ? "voice_stop_spoken" : "voice_start")))
            .accessibilityIdentifier("form.voice.toggle")
            VoiceStoppedLine(mic: mic, notice: notice)
            if let status = mic.status {
                Text(Self.text(status)).font(FieldFont.caption).foregroundStyle(Contour.muted)
                    .accessibilityIdentifier("form.voice.status")
            }
            if let n = mic.savedNotice {
                Text(verbatim: String(format: String(localized: "voice_saved_point"), n))
                    .font(FieldFont.rowTitle).foregroundStyle(Contour.accent)
                    .accessibilityIdentifier("form.voice.saved")
            }
            if !compact, let heard = mic.partial {
                Text("voice_you_said").font(FieldFont.caption).foregroundStyle(Contour.muted)
                Text(verbatim: "\u{201C}\(heard)\u{201D}").font(FieldFont.body).foregroundStyle(Contour.ink)
                    .accessibilityIdentifier("form.voice.heard")
            }
            if !compact { ForEach(Array(mic.lines.enumerated()), id: \.offset) { _, line in
                Text(verbatim: line).font(FieldFont.body).foregroundStyle(Contour.ink)
            } }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, Spacing.s24).padding(.vertical, Spacing.s4)
    }

    static func text(_ status: SpeechStatus) -> LocalizedStringKey {
        switch status {
        case .listening: return "voice_status_listening"
        case .hearing: return "voice_status_hearing"
        case .working: return "voice_status_working"
        case .unavailable: return "voice_status_unavailable"
        case .noPermission: return "voice_status_no_permission"
        case .noLanguagePack: return "voice_status_no_language_ios"
        }
    }
}
