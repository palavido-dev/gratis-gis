// SPDX-License-Identifier: AGPL-3.0-or-later
import AVFoundation
import Speech

/// Where voice works: an English phone that can recognise English speech with no signal. The number words
/// the parser knows are English only for now.
enum VoiceSupport {
    static var locale: Locale { Locale.current.language.languageCode?.identifier == "en" ? Locale.current : Locale(identifier: "en_US") }

    @MainActor static var available: Bool {
        VoicePolicy.allowed && Locale.current.language.languageCode?.identifier == "en" && SpeechLoop.canRunOnDevice(locale: Locale.current)
    }
}

/// The microphone of one voice session: the recognizer loop, the phone's spoken and tone feedback, and what the
/// strip on screen shows. A form that is opened on its own makes its own; the map's hands-free session makes one
/// and hands it to each form it opens, so listening carries on from one point to the next. Whoever is in front
/// sets `handler`: the open form, else the map, which only listens for "point".
@MainActor
final class VoiceMic: ObservableObject {
    @Published private(set) var active = false
    @Published private(set) var status: SpeechStatus?
    /// Which permission was refused when `status` is `noPermission`: the microphone, else speech recognition.
    private(set) var micRefused = false
    /// Why a hands-free session stopped listening, shown on the open form until a new session starts.
    @Published var stopped: VoiceProblem?
    /// The hands-free session that owns this microphone has ended (for any reason): a form must not start it again.
    var sessionOver = false
    /// The last few things heard and what was done with them, newest first.
    @Published private(set) var lines: [String] = []
    /// What is being said right now. For the screen only: never acted on, stored or logged, cleared when the phrase ends.
    @Published private(set) var partial: String?
    /// A phrase that was not a command, shown for a moment so the person sees what the phone heard, then cleared. Like
    /// `partial` it is never stored or logged: people talk near their phones.
    @Published private(set) var notCommand: String?
    private var notCommandToken = 0

    /// The answer path the last spoken value went into: the form lights that question for a moment (like Android).
    @Published private(set) var spotlight: String?
    private var spotlightToken = 0

    func markFilled(_ path: String, holdSeconds: Double = 2.5) {
        spotlightToken += 1
        let mine = spotlightToken
        spotlight = path
        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(holdSeconds * 1_000_000_000))
            if self?.spotlightToken == mine { self?.spotlight = nil }
        }
    }

    /// Points this session has saved, and the number of the one just saved for a few seconds (else nil).
    private var savedPoints = 0
    private var savedToken = 0
    @Published private(set) var savedNotice: Int?

    /// A new hands-free session: its points are counted from 1 again.
    func resetSavedPoints() {
        savedPoints = 0
        savedToken += 1
        savedNotice = nil
    }

    /// A point of this session was saved, by voice or by the Submit button.
    func markSaved() {
        savedPoints += 1
        savedToken += 1
        let mine = savedToken
        savedNotice = savedPoints
        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 4_000_000_000)
            if self?.savedToken == mine { self?.savedNotice = nil }
        }
    }

    func showNotCommand(_ text: String?) {
        notCommandToken += 1
        let mine = notCommandToken
        let trimmed = text?.trimmingCharacters(in: .whitespaces)
        notCommand = (trimmed?.isEmpty ?? true) ? nil : trimmed
        guard notCommand != nil else { return }
        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 3_000_000_000)
            if self?.notCommandToken == mine { self?.notCommand = nil }
        }
    }

    /// Who gets what is heard. Nil: nobody is in front, so it is dropped.
    private(set) var handler: ((Heard) -> Void)?
    /// Identity only: a form that is freed without letting go leaves a stale id, which no live form can match.
    private var handlerOwner: ObjectIdentifier?

    /// `owner` is in front now. Only the owner can let go again, so a screen that is closing late never
    /// removes the handler of the one that has already taken over.
    func setHandler(_ owner: AnyObject, _ next: @escaping (Heard) -> Void) {
        handlerOwner = ObjectIdentifier(owner)
        handler = next
    }

    /// The map's own handler, used when no form is open. It has no owner: whichever form takes over replaces it.
    func setMapHandler(_ next: @escaping (Heard) -> Void) {
        handlerOwner = nil
        handler = next
    }

    func clearMapHandler() {
        if handlerOwner == nil { handler = nil }
    }

    func clearHandler(_ owner: AnyObject) {
        guard handlerOwner == ObjectIdentifier(owner) else { return }
        handlerOwner = nil
        handler = nil
    }
    /// "Pause" was said: shared by the map and the forms, so a paused session stays paused from one record to the next.
    var paused = false
    /// False while the app is not on screen (the phone locked, or another app in front). Set by the session.
    var appVisible = true
    /// Words said after "point", waiting for the new record's form to open and take them.
    var carry: String? { didSet { carryReady = false } }
    /// The words in `carry` belong to a point that has been handed to a form: only that form takes them. Words from a
    /// point that was cancelled never become ready, so a form opened by hand cannot pick them up.
    var carryReady = false

    private var loop: SpeechLoop?
    private var hints: [String] = []
    private var released = false
    private var speakingNow = false
    private var starting = false

    /// The tones and spoken sentences. The microphone is closed while the phone speaks, so it never hears itself.
    private var spoken: VoiceFeedback?
    var feedback: VoiceFeedback {
        if let spoken { return spoken }
        let f = VoiceFeedback { [weak self] speaking in
            self?.speakingNow = speaking
            if speaking { self?.loop?.suspend() } else { self?.loop?.resume() }
        }
        spoken = f
        return f
    }

    /// Ask for the microphone and speech recognition if they have not been asked yet, then listen.
    func start() {
        if released || loop != nil || starting { return }
        starting = true
        Task {
            let answer = await VoicePermissions.request()
            starting = false
            if released { return }
            if answer == .allowed {
                begin()
            } else {
                micRefused = answer == .microphoneRefused
                status = .noPermission
            }
        }
    }

    private func begin() {
        guard loop == nil else { return }
        guard let l = SpeechLoop(hints: { [weak self] in self?.hints ?? [] }, locale: VoiceSupport.locale,
                                 onHeard: { [weak self] heard in self?.handler?(heard) },
                                 onStatus: { [weak self] s in self?.statusChanged(s) },
                                 onPartial: { [weak self] text in self?.partial = text }) else {
            status = .unavailable
            return
        }
        if l.start() {
            loop = l
            active = true
        }
    }

    private func statusChanged(_ s: SpeechStatus) {
        status = s
        if s == .unavailable || s == .noPermission || s == .noLanguagePack {
            loop?.stop()
            loop = nil
            active = false
        }
    }

    func stop() {
        let had = loop != nil
        loop?.stop()
        loop = nil
        active = false
        status = nil
        partial = nil
        spotlight = nil
        savedNotice = nil
        showNotCommand(nil)
        if had { releaseAudioSoon() }
    }

    /// Give the audio session back a few seconds after the loop ends, so a spoken "saved" is not cut off, and
    /// only if nothing has started listening or speaking again by then.
    private func releaseAudioSoon() {
        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            guard let self, self.loop == nil, !self.speakingNow else { return }
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }

    /// The words to bias the recognizer toward. The loop reads them for each new phrase, so a change never
    /// restarts the microphone (which would cut it off while the app is in the background).
    func setHints(_ next: [String]) {
        hints = next
    }

    /// UI tests only: shows the strips as if the phone were listening, with nothing heard. A simulator has no speech
    /// recognition, so a test sets what it needs to see (what is heard, a phrase that was not a command, a point saved).
    func showForPreview(status: SpeechStatus?, partial: String?, notCommand: String?, saved: Int?, line: String?) {
        self.status = status
        active = status != nil
        self.partial = partial
        self.notCommand = notCommand
        if let saved { savedNotice = saved }
        lines = line.map { [$0] } ?? []
    }

    func addLine(_ text: String) {
        lines.insert(text, at: 0)
        if lines.count > 3 { lines.removeLast(lines.count - 3) }
    }

    func release() {
        released = true
        stop()
        spoken?.release()
        spoken = nil
    }
}

enum VoicePermissions {
    enum Answer { case allowed, speechRefused, microphoneRefused }

    /// Allowed when both the microphone and speech recognition are allowed (asking the person the first time).
    /// Speech is asked first; the microphone is only asked once speech is allowed.
    static func request() async -> Answer {
        let speech: Bool = await withCheckedContinuation { cont in
            SFSpeechRecognizer.requestAuthorization { cont.resume(returning: $0 == .authorized) }
        }
        if !speech { return .speechRefused }
        let mic: Bool = await withCheckedContinuation { cont in
            // iOS 17 moved the microphone question to AVAudioApplication; the old call is deprecated.
            if #available(iOS 17, *) {
                AVAudioApplication.requestRecordPermission { cont.resume(returning: $0) }
            } else {
                AVAudioSession.sharedInstance().requestRecordPermission { cont.resume(returning: $0) }
            }
        }
        return mic ? .allowed : .microphoneRefused
    }
}
