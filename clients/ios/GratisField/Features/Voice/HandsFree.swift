// SPDX-License-Identifier: AGPL-3.0-or-later
import AVFoundation
import Combine
import Speech
import SwiftUI
import UIKit

/// Why a hands-free session could not start or had to stop. Each one is said to the person in plain words, with what to do.
enum VoiceProblem: Equatable {
    case noPermission, noMicrophone, restricted, unavailable, noLanguagePack, noPointLayer

    var message: LocalizedStringKey {
        switch self {
        case .noPermission: return "voice_problem_no_permission_ios"
        case .noMicrophone: return "voice_problem_no_permission"
        case .restricted: return "voice_problem_restricted"
        case .unavailable: return "voice_problem_unavailable"
        case .noLanguagePack: return "voice_problem_no_language_ios"
        case .noPointLayer: return "voice_problem_no_point_layer"
        }
    }

    /// The fix is in the iPhone's Settings app.
    var opensSettings: Bool { self == .noPermission || self == .noMicrophone }

    /// What the phone already knows without asking: a refused microphone or speech permission, or a recognizer that cannot
    /// run on the phone. Nil means nothing known stands in the way, so the session may start (and ask, the first time).
    @MainActor static var preflight: () -> VoiceProblem? = {
        // UI tests pick the outcome with GG_UITEST_VOICE (denied, unavailable or nolanguage): a simulator has no
        // microphone permission sheet to tap and no way to remove a speech pack.
        if UITestSeam.isActive {
            switch ProcessInfo.processInfo.environment["GG_UITEST_VOICE"] {
            case "denied": return .noPermission
            case "nomic": return .noMicrophone
            case "unavailable": return .unavailable
            case "nolanguage": return .noLanguagePack
            default: return nil
            }
        }
        let speech = SFSpeechRecognizer.authorizationStatus()
        if speech == .restricted { return .restricted }
        if speech == .denied { return .noPermission }
        if #available(iOS 17, *) {
            if AVAudioApplication.shared.recordPermission == .denied { return .noMicrophone }
        } else if AVAudioSession.sharedInstance().recordPermission == .denied {
            return .noMicrophone
        }
        if !VoiceSupport.available { return .noLanguagePack }
        return nil
    }

    /// How a stopped microphone is told to the person.
    static func from(_ status: SpeechStatus) -> VoiceProblem? {
        switch status {
        case .noPermission: return .noPermission
        case .unavailable: return .unavailable
        case .noLanguagePack: return .noLanguagePack
        default: return nil
        }
    }
}

/// The map's hands-free session: while it is on, "point" drops a point of the chosen layer at the GPS fix and
/// opens its form, where the values are spoken; "done" saves it, and saying "point" again saves it and drops the next.
/// The microphone belongs to the session, so listening carries on from one form to the next.
@MainActor
final class HandsFreeState: ObservableObject {
    /// How long an average of fixes may go on in a session before it is taken as it stands.
    static let averagePatience: TimeInterval = 20
    /// A "point" over a form is dropped within this long of the form closing, or not at all.
    static let nextPointMaxAge: TimeInterval = 5

    let mic = VoiceMic()
    @Published private(set) var on = false
    /// The point layer (or class) each "point" adds to.
    @Published private(set) var template: CaptureTemplate?
    /// The session was asked for on a collection with several layers: the next layer picked is the session's.
    @Published var awaitingPick = false
    /// A point the session itself dropped is on its way to its form; the weak-fix and confirm steps are answered for it only.
    @Published private(set) var dropping = false
    /// Set when the session could not start or had to stop; the map shows it as a message and clears it.
    @Published var problem: VoiceProblem?
    /// The session was on and stopped by itself (as against one that never started): the message says "stopped".
    private(set) var problemIsStop = false
    /// The point's form or the scanner is over the map, as the map screen last said. Read here (not from a copy of the
    /// view) so a message is never shown, or lost, on a stale value.
    var covered = false { didSet { if covered != oldValue { alerts?.setCover(covered) } } }
    /// The map's alerts (see `MapAlertQueue`): told when a cover goes up and when it has finished leaving.
    weak var alerts: MapAlertQueue?
    /// Counts the sessions started, so a stop message from an old one is dropped once a new one has begun.
    private(set) var epoch = 0
    /// The session stopped by itself and a form may be open: the form shows it (see `MapScreen`, which hands the session's
    /// microphone to a form while this is set, whichever came first, the stop or the form's screen).
    @Published private(set) var stoppedNotice: VoiceProblem?
    private var noticeAt = Date.distantPast
    /// How long a stop notice waits for a form to open before it lapses.
    static let noticeLife: TimeInterval = 60

    /// The stop for a form that opens now, as a plain value: nil when none, already shown, or older than a minute.
    func freshNotice(now: Date = Date()) -> VoiceProblem? {
        guard let n = stoppedNotice, now.timeIntervalSince(noticeAt) <= Self.noticeLife else { return nil }
        return n
    }

    /// A form has said the stop: it is not said again on a later form.
    func noticeShown() { stoppedNotice = nil }
    /// Forms being built right now (the map counts as covered while any is), so a new session does not turn `covered` off
    /// under one that is about to present.
    var formsBuilding = 0 { didSet { settleDropping() } }
    /// A placed point's form is on its way: set when the capture hands the point over, cleared once the form is up or has
    /// failed to build. With `formsBuilding` it covers the whole time between the point being placed and its form showing.
    var formPending = false { didSet { settleDropping() } }

    /// The capture has placed a point and is handing it to a form (called as it does, before the capture is observed idle).
    /// What was said after "point" now belongs to that form and to no other.
    func pointHandedToForm() {
        // Only a point the voice session placed takes the words: a point placed by hand takes none, so words left by a
        // cancelled spoken point cannot land in its record.
        let byVoice = on && dropping
        formPending = true
        if byVoice && mic.carry != nil { mic.carryReady = true }
    }

    /// `dropping` is a point being turned into a form. It is over as soon as the capture is idle with nothing on its way to
    /// a form, however it got there (a failed form, the person cancelling, a layer with nothing to open), so no path has to
    /// remember to clear it and a later spoken "point" is never refused for a point that is gone.
    private func settleDropping() {
        guard dropping, let capture, capture.phase == .idle, !capture.busy, capture.averaging == nil,
              formsBuilding == 0, !formPending, !formOpen else { return }
        dropping = false
    }
    /// Counts the covers that have finished leaving the map, so a message that waited for one is shown then.
    @Published private(set) var coverTick = 0

    /// A cover (the form or the scanner) has finished leaving the map. Only this turns `covered` off: while the cover
    /// is sliding away the map still cannot show an alert, so a stop that arrives then waits for this call.
    func coverDismissed(stillCovered: Bool = false) {
        covered = stillCovered
        if !stillCovered {
            // The form is gone, and the map says it (an alert) from here: its own line has done its job.
            stoppedNotice = nil
            mic.stopped = nil
            coverTick += 1
        }
    }

    /// A form was opened while an alert was up (see `MapScreen.building`): logged, so a run shows the order.
    func noteAlertWait() { MapOpenLog.note("voice: a form was opened while an alert was up; the alert is said after the form") }

    /// The map has gone (left, not covered): nothing waits to be said on it.
    func mapClosed() {
        alerts?.clear()
        problem = nil
        stoppedNotice = nil
        mic.stopped = nil
    }

    /// Set by a form that was told "point": the next point is dropped once that form has closed.
    private var wantPoint = false
    private var wantPointAt: TimeInterval = 0
    private var nextScheduled = false
    /// Counts the points whose average is waited on, so an old wait cannot cut a newer average short.
    private var drops = 0

    private weak var capture: CaptureModel?
    private var watch: AnyCancellable?
    private var statusWatch: AnyCancellable?
    private let parser = VoiceParser(vocab: .empty)
    /// What the capture model showed last, so a change is acted on once.
    private var seen = (warning: false, confirming: false, averaging: false, problems: false)

    /// A form is on screen: it listens then, and the session only waits for it to close.
    var formOpen = false {
        didSet {
            if formOpen {
                // UI tests: the microphone gives out while the point's form is open.
                if UITestSeam.isActive, ProcessInfo.processInfo.environment["GG_UITEST_VOICE"]?.hasPrefix("stop_in_form") == true {
                    DispatchQueue.main.async { [weak self] in self?.micStopped(.unavailable) }
                }
                dropping = false
                formPending = false
                mic.clearMapHandler()
            } else {
                // Words still marked ready were never taken by the form: they go. Words waiting for the next point stay.
                if mic.carryReady { mic.carry = nil }
                installMapHandler()
            }
            checkNext()
        }
    }

    /// Whether the app is on screen. Points are only dropped then.
    var visible: Bool { mic.appVisible }

    /// False in tests: nothing then asks for the microphone.
    private let listens: Bool

    init(listens: Bool = true) {
        self.listens = listens
        // The microphone could not be used (no permission, no recognizer, no language pack): the session ends and
        // says why, so a tap on the menu row never ends in silence.
        statusWatch = mic.$status.receive(on: DispatchQueue.main).sink { [weak self] status in
            if let status { self?.micStopped(status) }
        }
    }

    /// The microphone reported a status. One that means it cannot listen ends the session and says why.
    func micStopped(_ status: SpeechStatus) {
        guard on, var why = VoiceProblem.from(status) else { return }
        if why == .noPermission && mic.micRefused { why = .noMicrophone }
        let seen = visible
        end()
        problemIsStop = true
        // Over an open form the person is talking to the form: it shows that listening stopped, and the map says it
        // again once the form is closed. With the screen off nobody can read it, so it is said aloud if the phone can.
        mic.stopped = why
        stoppedNotice = why
        noticeAt = Date()
        problem = why
        MapOpenLog.note("voice: stopped (\(why)), form open \(formOpen), covered \(covered), screen on \(seen)")
        if !seen {
            mic.feedback.play(VoiceResult(writes: [], cue: .rejected, speak: "voice points stopped, open the app", line: "Voice stopped"))
        }
    }

    /// Wire the session to the map's capture flow.
    func bind(_ capture: CaptureModel) {
        self.capture = capture
        watch = capture.objectWillChange.receive(on: DispatchQueue.main).sink { [weak self] _ in self?.reconcile() }
    }

    // MARK: session

    func begin(_ chosen: CaptureTemplate) {
        template = chosen
        // A new session starts clean: a message about the last one must not show over it.
        problem = nil
        epoch += 1
        stoppedNotice = nil
        mic.stopped = nil
        mic.sessionOver = false
        mic.resetSavedPoints()
        awaitingPick = false
        mic.paused = false
        mic.carry = nil
        on = true
        if listens { UIApplication.shared.isIdleTimerDisabled = true }
        installMapHandler()
        if listens { mic.start() }
    }

    func end() {
        guard on || awaitingPick else { return }
        on = false
        mic.sessionOver = true
        awaitingPick = false
        wantPoint = false
        dropping = false
        formPending = false
        mic.carry = nil
        template = nil
        mic.clearMapHandler()
        mic.stop()
        UIApplication.shared.isIdleTimerDisabled = false
    }

    /// The session was asked for: one point layer starts it, several ask which first.
    func request(points: [CaptureTemplate], capture: CaptureModel) {
        problem = nil
        // Asked for from the map's menu, so nothing covers the map now: a cover whose dismissal never arrived cannot
        // leave this stuck on.
        if formsBuilding == 0 { covered = false }
        // With nothing to drop points on, say that first: no language pack would not help.
        if points.isEmpty {
            problemIsStop = false
            problem = .noPointLayer
            return
        }
        // What the phone already knows is said before anything starts, so no bar flashes up and goes away again.
        if let why = VoiceProblem.preflight() {
            problemIsStop = false
            problem = why
            return
        }
        switch points.count {
        case 0: break
        case 1: begin(points[0])
        default:
            awaitingPick = true
            capture.cancel()
            capture.start()
        }
    }

    // MARK: "point" over a form

    /// A form was told "point" and has saved. With the app on screen the next point is dropped once the form closes.
    /// Off screen it is refused, not postponed: a point dropped later, when the screen comes back, would be at a spot
    /// the person has walked on from, carrying values from the one before.
    /// A point's form has closed. A saved one is counted for "Saved. Point N", however it was saved (voice or Submit).
    func formClosed(submitted: Bool, isEdit: Bool = false) {
        if on && submitted && !isEdit { mic.markSaved() }
    }

    func requestNext() {
        guard on else { return }
        if !visible {
            refuseNext("saved, open the app for the next point")
            return
        }
        wantPoint = true
        wantPointAt = ProcessInfo.processInfo.systemUptime
    }

    /// The request is spent; true when it is still fresh enough to act on.
    private func takeNext() -> Bool {
        let fresh = wantPoint && ProcessInfo.processInfo.systemUptime - wantPointAt <= Self.nextPointMaxAge
        wantPoint = false
        // An old request is dropped with the words that came with it, so they cannot land on a later point.
        if !fresh { mic.carry = nil }
        return fresh
    }

    private func refuseNext(_ spoken: String) {
        wantPoint = false
        mic.carry = nil
        say(.rejected, spoken, spoken)
    }

    private func checkNext() {
        guard on, wantPoint, !formOpen, !nextScheduled else { return }
        nextScheduled = true
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 400_000_000)
            nextScheduled = false
            guard on, !formOpen else { return }
            if !takeNext() { return }
            if visible { dropPoint() } else { refuseNext("saved, open the app for the next point") }
        }
    }

    // MARK: the map listens

    private func say(_ cue: VoiceCue, _ spoken: String?, _ line: String) {
        mic.feedback.play(VoiceResult(writes: [], cue: cue, speak: spoken, line: line))
        mic.addLine(line)
    }

    /// No form is open: the only thing that matters is "point".
    private func installMapHandler() {
        guard on, !formOpen else { return }
        mic.setHints(["point", "new point", "pause", "resume"])
        mic.setMapHandler { [weak self] heard in self?.mapHeard(heard) }
    }

    func mapHeard(_ heard: Heard) {
        let split = heard.alternatives.map { parser.parseSplit($0, stopAtPoint: true) }
            .first { sp in sp.commands.contains { if case .unrecognized = $0 { return false } else { return true } } }
        // Not a command: shown for a moment so the person sees what the phone heard (a misheard "point"), never kept.
        if split == nil { mic.showNotCommand(heard.alternatives.first) }
        for c in split?.commands ?? [] {
            if c == .resume {
                mic.paused = false
                mic.feedback.play(VoiceResult(writes: [], cue: .resumed, speak: nil, line: "Listening"))
            } else if mic.paused {
                continue
            } else if c == .pause {
                mic.paused = true
                mic.feedback.play(VoiceResult(writes: [], cue: .paused, speak: nil, line: "Paused. Say resume."))
            } else if c == .newPoint {
                // What was said after "point" ("point, cover forty") is for the new form, which takes it once it is up.
                mic.carry = split?.tail
                dropPoint()
            }
        }
    }

    private func dropPoint() {
        guard let t = template, let capture else { return }
        if !visible {
            mic.carry = nil
            say(.rejected, "the screen is off, open the app, then say it again", "Screen is off")
            return
        }
        if capture.busy {
            mic.carry = nil
            say(.rejected, "one moment, then say it again", "Busy, say it again")
            return
        }
        // A form for the last point is still opening: a second point would replace it. Say that it was not taken.
        settleDropping()
        if formsBuilding > 0 || formPending || dropping {
            mic.carry = nil
            say(.rejected, "the last point is not finished, say it again", "Last point not finished")
            return
        }
        dropping = true
        capture.choose(t)
        capture.placeAtFix()
        // Judged here, from the outcome of this very call, so every "point" with no fix is answered and not only the first.
        if capture.notice == .noFix {
            dropping = false
            mic.carry = nil
            say(.rejected, "no GPS fix yet, say it again", "No GPS fix yet")
        }
    }

    // MARK: the capture flow answers for the person

    /// Called after every change of the capture model, on the next turn, so it reads the settled state.
    private func reconcile() {
        guard let capture else { return }
        // The layer was picked from the list the session asked for.
        if awaitingPick, let picked = capture.template {
            awaitingPick = false
            capture.cancel()
            // Voice drops points only; a line or area picked here ends the ask.
            if picked.kind == .point { begin(picked) }
        }
        // The layer picker was closed without a choice: the ask is over, so a layer picked later by hand starts nothing.
        if awaitingPick && capture.phase == .idle { awaitingPick = false }

        settleDropping()
        let warning = capture.accuracyWarning != nil
        let confirming = capture.confirming
        let averaging = capture.averaging != nil
        let problems = !capture.problems.isEmpty
        defer { seen = (warning, confirming, averaging, problems) }
        guard on, dropping else { return }

        // A fix looser than the collection asks for is kept and flagged, as the form's own "capture anyway" does.
        if warning && !seen.warning {
            say(.answerCheck, "weak GPS fix, kept and flagged", "Weak fix, flagged")
            capture.captureAnyway()
        }
        // A collection that asks to confirm a point at the fix is confirmed: there is no hand free to tap Save. It is said.
        if confirming && !seen.confirming {
            say(.none, "kept at your location", "Kept at your location")
            capture.confirmSave()
        }
        // Averaging collects fixes before it places the point. Say so, and take what there is after a while, so a
        // run of loose fixes does not leave the session silent.
        if averaging && !seen.averaging {
            say(.none, "averaging your position", "Averaging")
            drops += 1
            let mine = drops
            Task { @MainActor [weak capture] in
                try? await Task.sleep(nanoseconds: UInt64(Self.averagePatience * 1_000_000_000))
                // Only the average this task was started for: a later point's average has its own wait.
                guard let capture, capture.averaging != nil, self.on, self.drops == mine else { return }
                self.say(.none, "taking the average so far", "Taking the average so far")
                capture.acceptAverage()
            }
        }
        // The engine refused the spot: the point was not placed, so nothing is on its way to a form.
        if problems && !seen.problems {
            dropping = false
            mic.carry = nil
            say(.rejected, "that spot was refused, say it again", "Spot refused")
        }
    }
}

/// The strip on the map while a session is on: what to say, whether it is listening, and the way out.
struct HandsFreeBar: View {
    @ObservedObject var state: HandsFreeState
    @ObservedObject var mic: VoiceMic

    init(state: HandsFreeState) {
        self.state = state
        _mic = ObservedObject(wrappedValue: state.mic)
    }

    var body: some View {
        if state.on {
            HStack(spacing: Spacing.s8) {
                VStack(alignment: .leading, spacing: Spacing.s4) {
                    Text("voice_points_on").font(FieldFont.body).foregroundStyle(Contour.ink)
                    if let status = mic.status {
                        Text(VoiceBar.text(status)).font(FieldFont.caption).foregroundStyle(Contour.muted)
                            .accessibilityIdentifier("voice.points.status")
                    }
                    // What is being said as it is said, or a phrase that was not a command: on screen only, gone in moments.
                    if let heard = mic.partial ?? mic.notCommand {
                        Text(LocalizedStringKey(mic.partial != nil ? "voice_you_said" : "voice_not_command"))
                            .font(FieldFont.caption).foregroundStyle(Contour.muted)
                        Text(verbatim: "\u{201C}\(heard)\u{201D}").font(FieldFont.body).foregroundStyle(Contour.ink)
                            .accessibilityIdentifier("voice.points.heard")
                        if mic.partial == nil {
                            Text("voice_say_point_again").font(FieldFont.caption).foregroundStyle(Contour.muted)
                        }
                    } else if let n = mic.savedNotice {
                        Text(verbatim: String(format: String(localized: "voice_saved_point"), n))
                            .font(FieldFont.rowTitle).foregroundStyle(Contour.accent)
                            .accessibilityIdentifier("voice.points.saved")
                    } else if let line = mic.lines.first {
                        Text(verbatim: line).font(FieldFont.caption).foregroundStyle(Contour.ink)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Button { state.end() } label: {
                    Text("voice_points_stop").font(FieldFont.rowTitle).foregroundStyle(Contour.accent)
                        .frame(minHeight: Spacing.touchTarget).padding(.horizontal, Spacing.s12)
                        .overlay(RoundedRectangle(cornerRadius: Radius.md).stroke(Contour.accent, lineWidth: 1.5))
                }
                .accessibilityIdentifier("voice.points.stop")
            }
            .padding(.horizontal, Spacing.s12).padding(.vertical, Spacing.s8)
            .background(Contour.surface1, in: RoundedRectangle(cornerRadius: Radius.md))
            .overlay(RoundedRectangle(cornerRadius: Radius.md).stroke(Contour.border, lineWidth: 1))
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("voice.points.bar")
        }
    }
}

/// What the map screen tells the session: whether the app is on screen, whether a form is open, and when the map is left.
struct HandsFreeHooks: ViewModifier {
    @ObservedObject var state: HandsFreeState
    let formOpen: Bool
    /// The point form or the scanner is over the map: the map has not been left, so the session carries on.
    let covered: Bool
    /// The map's alerts: a message about the session goes through it like every other alert of the map.
    let alerts: MapAlertQueue
    @Environment(\.scenePhase) private var scenePhase

    /// `p` is the problem just published: a published property sends its new value before it stores it, so reading
    /// `state.problem` in that callback would still give the old one. It is cleared on the next turn, once stored.
    /// The queue holds it until nothing covers the map, and drops it if a new session has begun by then.
    private func take(_ p: VoiceProblem?) {
        guard let p else { return }
        let epoch = state.epoch
        MapOpenLog.note("voice: stop message handed to the alert queue")
        alerts.add(.voice(p, stop: state.problemIsStop), stillNeeded: { [weak state] in state?.epoch == epoch },
                   // Once the map says it, a form that opens later must not say it again.
                   onShow: { [weak state] in state?.noticeShown() })
        DispatchQueue.main.async { if state.problem == p { state.problem = nil } }
    }

    func body(content: Content) -> some View {
        content
            .onChange(of: scenePhase) { phase in state.mic.appVisible = phase == .active }
            .onChange(of: formOpen) { open in state.formOpen = open }
            // Leaving the map (edge swipe back, pop to root) ends the session and its keep-awake, but not while the
            // point's form or the scanner is on top of the map.
            .onDisappear { if !covered { state.end(); state.mapClosed() } }
            // Whatever stopped the session is said in words, with the way to Settings when that is the fix.
            .onReceive(state.$problem) { p in take(p) }
            // Covered goes on here and off only when the cover has finished leaving (`coverDismissed`).
            .onChange(of: covered) { if $0 { state.covered = true } }
    }
}
