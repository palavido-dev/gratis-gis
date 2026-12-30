// SPDX-License-Identifier: AGPL-3.0-or-later
import AVFoundation
import Speech

/// What the recognizer returned for one stretch of speech: its guesses, best first.
struct Heard: Equatable {
    var alternatives: [String]
    var confidences: [Float]
}

enum SpeechLoopError: Error { case noInput }

enum SpeechStatus: Equatable { case listening, hearing, working, unavailable, noPermission, noLanguagePack }

/// Where the microphone's buffers go: whichever recognition request is open, or nowhere. Touched from the audio
/// thread, so it has its own lock.
private final class BufferSink: @unchecked Sendable {
    private let lock = NSLock()
    private var request: SFSpeechAudioBufferRecognitionRequest?

    func set(_ next: SFSpeechAudioBufferRecognitionRequest?) {
        lock.lock(); defer { lock.unlock() }
        request = next
    }

    /// Detach the open request and hand it back, so no more audio reaches it.
    func take() -> SFSpeechAudioBufferRecognitionRequest? {
        lock.lock(); defer { lock.unlock() }
        let r = request
        request = nil
        return r
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        lock.lock(); defer { lock.unlock() }
        request?.append(buffer)
    }
}

/// Keeps the on-device recognizer listening. It returns one stretch of speech per request, so each phrase ends
/// (after a short silence) and the next request starts at once, while the microphone itself stays open. Speech
/// is recognised on the phone and works with no signal. The form's own words are given as contextual strings.
@MainActor
final class SpeechLoop {
    private let recognizer: SFSpeechRecognizer
    /// Read for every request, so a change of hints reaches the next phrase without restarting anything.
    private let hints: () -> [String]
    private let onHeard: (Heard) -> Void
    private let onStatus: (SpeechStatus) -> Void
    /// What is being said right now, as the recognizer hears it, or nil when nothing is. For the screen only: it is never
    /// acted on, stored or logged, and a value is only taken from a final result.
    private let onPartial: (String?) -> Void

    private var engine = AVAudioEngine()
    private let sink = BufferSink()
    private var task: SFSpeechRecognitionTask?
    private var running = false
    /// True while the phone is speaking: the microphone is closed so it cannot hear itself.
    private var suspended = false
    /// Bumped for every request, so a late result of an earlier one is ignored.
    private var generation = 0
    private var lastPartial: Heard?
    private var failures = 0
    /// When the open request began: an error right after that means the recognizer cannot run, a late one is a normal end.
    private var requestStarted: TimeInterval = 0
    private var silenceTimer: Timer?
    private var finalTimer: Timer?
    private var maxTimer: Timer?
    private var observers: [NSObjectProtocol] = []

    /// How long a pause ends a phrase.
    private static let silence: TimeInterval = 1.1
    /// A request is renewed at least this often (the system ends a long one).
    private static let maxRequest: TimeInterval = 50

    init?(hints: @escaping () -> [String], locale: Locale, onHeard: @escaping (Heard) -> Void, onStatus: @escaping (SpeechStatus) -> Void,
          onPartial: @escaping (String?) -> Void = { _ in }) {
        guard let r = SFSpeechRecognizer(locale: locale) else { return nil }
        recognizer = r
        self.hints = hints
        self.onHeard = onHeard
        self.onStatus = onStatus
        self.onPartial = onPartial
    }

    /// True when this phone can recognise speech in this language with no connection.
    static func canRunOnDevice(locale: Locale) -> Bool {
        guard let r = SFSpeechRecognizer(locale: locale) else { return false }
        return r.isAvailable && r.supportsOnDeviceRecognition
    }

    func start() -> Bool {
        // Off: the microphone is never opened for speech.
        guard VoicePolicy.allowed else { onStatus(.unavailable); return false }
        guard recognizer.isAvailable else { onStatus(.unavailable); return false }
        guard recognizer.supportsOnDeviceRecognition else { onStatus(.noLanguagePack); return false }
        do {
            try configureSession()
            try startEngine()
        } catch {
            onStatus(.unavailable)
            return false
        }
        running = true
        observe()
        begin()
        return true
    }

    /// Close the microphone (the phone is about to speak). Anything heard until `resume` is dropped.
    func suspend() {
        guard running else { return }
        suspended = true
        end(cancelTask: true)
    }

    /// Listen again, a moment after the phone stopped speaking.
    func resume() {
        guard running, suspended else { return }
        suspended = false
        schedule(0.3) { [weak self] in self?.begin() }
    }

    func stop() {
        running = false
        suspended = false
        end(cancelTask: true)
        for o in observers { NotificationCenter.default.removeObserver(o) }
        observers = []
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        // The audio session is released by the owner, a moment later: a spoken "saved" may still be playing.
    }

    // MARK: audio

    private func configureSession() throws {
        let session = AVAudioSession.sharedInstance()
        // Record and speak: the phone talks back through the speaker, a headset's microphone is used when worn.
        try session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetooth])
        try session.setActive(true)
    }

    private func startEngine() throws {
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        // A route change or a call can leave the input with no format; installing a tap on it traps.
        guard format.sampleRate > 0, format.channelCount > 0 else { throw SpeechLoopError.noInput }
        input.removeTap(onBus: 0)
        let sink = self.sink
        input.installTap(onBus: 0, bufferSize: 2048, format: format) { @Sendable buffer, _ in sink.append(buffer) }
        engine.prepare()
        try engine.start()
    }

    /// A call, Siri or another app takes the microphone: stop listening, and start again when it is given back.
    private func observe() {
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
            let raw = (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt).flatMap(AVAudioSession.InterruptionType.init(rawValue:))
            Task { @MainActor in self?.interruption(raw) }
        })
        // A headset connecting or leaving changes the input format and stops the engine without any interruption.
        observers.append(center.addObserver(forName: .AVAudioEngineConfigurationChange, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.restartEngine() }
        })
        observers.append(center.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.restartEngine() }
        })
    }

    private func interruption(_ type: AVAudioSession.InterruptionType?) {
        guard running else { return }
        switch type {
        case .began: end(cancelTask: true)
        case .ended: restartEngine()
        default: break
        }
    }

    private func restartEngine() {
        guard running else { return }
        end(cancelTask: true)
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        // After a media services reset the old engine is dead: build a new one.
        engine = AVAudioEngine()
        do {
            try configureSession()
            try startEngine()
        } catch {
            running = false
            onStatus(.unavailable)
            return
        }
        if !suspended { schedule(0.4) { [weak self] in self?.begin() } }
    }

    // MARK: one request

    private func begin() {
        guard running, !suspended, task == nil else { return }
        // The policy can change while a session is open (a refresh online): stop as soon as it says no.
        guard VoicePolicy.allowed else { stop(); onStatus(.unavailable); return }
        generation += 1
        let mine = generation
        lastPartial = nil
        requestStarted = ProcessInfo.processInfo.systemUptime
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.requiresOnDeviceRecognition = true
        request.contextualStrings = hints()
        sink.set(request)
        task = recognizer.recognitionTask(with: request) { @Sendable [weak self] result, error in
            // Copy what is needed here: the result object is not handed across threads.
            let isFinal = result?.isFinal ?? false
            let heard = result.map { Self.heard(from: $0) }
            let failed = error != nil
            Task { @MainActor in self?.receive(heard: heard, isFinal: isFinal, failed: failed, generation: mine) }
        }
        maxTimer = Timer.scheduledTimer(withTimeInterval: Self.maxRequest, repeats: false) { [weak self] _ in
            Task { @MainActor in self?.renew(mine) }
        }
        onStatus(.listening)
    }

    private nonisolated static func heard(from result: SFSpeechRecognitionResult) -> Heard {
        var texts: [String] = []
        var confs: [Float] = []
        for t in result.transcriptions.prefix(5) {
            // "forty-five" is two words to the parser.
            let text = t.formattedString.replacingOccurrences(of: "(?<=\\p{L})-(?=\\p{L})", with: " ", options: .regularExpression)
            texts.append(text)
            let c = t.segments.map { $0.confidence }
            confs.append(c.isEmpty ? 0 : c.reduce(0, +) / Float(c.count))
        }
        return Heard(alternatives: texts, confidences: confs)
    }

    private func receive(heard: Heard?, isFinal: Bool, failed: Bool, generation gen: Int) {
        guard running, !suspended, gen == generation else { return }
        if let heard, let first = heard.alternatives.first, !first.trimmingCharacters(in: .whitespaces).isEmpty {
            failures = 0
            lastPartial = heard
            if isFinal {
                finish(deliver: heard, delay: 0.08)
                return
            }
            onStatus(.hearing)
            if !isFinal, let first = heard.alternatives.first { onPartial(first) }
            // A pause ends the phrase: the recognizer is told no more audio is coming, and answers with its final guess.
            silenceTimer?.invalidate()
            silenceTimer = Timer.scheduledTimer(withTimeInterval: Self.silence, repeats: false) { [weak self] _ in
                Task { @MainActor in self?.endPhrase(gen) }
            }
            return
        }
        if isFinal || failed {
            // Nothing was said (or the request ended on its own): start the next one. Only real errors count
            // as failures; a quiet stretch ends in an empty final result and is normal.
            if failed, ProcessInfo.processInfo.systemUptime - requestStarted < 2 { failures += 1 }
            if failures >= 6 {
                running = false
                end(cancelTask: true)
                onStatus(.unavailable)
                return
            }
            finish(deliver: nil, delay: failed ? 0.4 : 0.08)
        }
    }

    private func endPhrase(_ gen: Int) {
        guard running, !suspended, gen == generation else { return }
        onStatus(.working)
        sink.take()?.endAudio()
        // If the final answer never comes, the last partial one is used.
        finalTimer?.invalidate()
        finalTimer = Timer.scheduledTimer(withTimeInterval: 3, repeats: false) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.running, !self.suspended, gen == self.generation else { return }
                self.finish(deliver: self.lastPartial, delay: 0.08)
            }
        }
    }

    private func renew(_ gen: Int) {
        guard running, !suspended, gen == generation else { return }
        failures = 0
        // Mid-phrase: let the phrase finish first.
        if lastPartial != nil { return }
        finish(deliver: nil, delay: 0.05)
    }

    private func finish(deliver heard: Heard?, delay: TimeInterval) {
        end(cancelTask: true)
        if let heard { onHeard(heard) }
        schedule(delay) { [weak self] in self?.begin() }
    }

    private func end(cancelTask: Bool) {
        generation += 1
        onPartial(nil)
        silenceTimer?.invalidate(); silenceTimer = nil
        finalTimer?.invalidate(); finalTimer = nil
        maxTimer?.invalidate(); maxTimer = nil
        sink.take()?.endAudio()
        if cancelTask { task?.cancel() }
        task = nil
        lastPartial = nil
    }

    private func schedule(_ delay: TimeInterval, _ block: @escaping @MainActor () -> Void) {
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            block()
        }
    }
}
