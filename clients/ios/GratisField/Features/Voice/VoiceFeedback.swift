// SPDX-License-Identifier: AGPL-3.0-or-later
import AVFoundation

/// Short tones made in code, so there are no sound files to ship. Each cue is a few notes.
enum VoiceTones {
    private static let rate = 22_050.0

    /// 16-bit mono WAV of the notes (frequency in Hz, length in seconds) one after the other.
    static func wav(_ notes: [(Double, Double)]) -> Data {
        var samples: [Int16] = []
        for (freq, length) in notes {
            let n = Int(length * rate)
            for i in 0..<n {
                let t = Double(i) / rate
                // A short fade at both ends so the tone does not click.
                let edge = min(1, min(Double(i), Double(n - i)) / (0.008 * rate))
                samples.append(Int16(sin(2 * .pi * freq * t) * edge * 0.45 * Double(Int16.max)))
            }
        }
        var data = Data()
        func put32(_ v: UInt32) { var x = v.littleEndian; data.append(Data(bytes: &x, count: 4)) }
        func put16(_ v: UInt16) { var x = v.littleEndian; data.append(Data(bytes: &x, count: 2)) }
        let bytes = UInt32(samples.count * 2)
        data.append(contentsOf: Array("RIFF".utf8)); put32(36 + bytes)
        data.append(contentsOf: Array("WAVE".utf8))
        data.append(contentsOf: Array("fmt ".utf8)); put32(16); put16(1); put16(1); put32(UInt32(rate)); put32(UInt32(rate) * 2); put16(2); put16(16)
        data.append(contentsOf: Array("data".utf8)); put32(bytes)
        for s in samples { put16(UInt16(bitPattern: s)) }
        return data
    }

    static func notes(for cue: VoiceCue) -> [(Double, Double)]? {
        switch cue {
        case .answer: return [(880, 0.12)]
        case .answerCheck: return [(660, 0.12), (990, 0.16)]
        case .undo: return [(520, 0.12), (390, 0.16)]
        case .rejected: return [(300, 0.28)]
        case .paused: return [(700, 0.1), (520, 0.12)]
        case .resumed: return [(520, 0.1), (700, 0.12)]
        case .none: return nil
        }
    }

    static let saved: [(Double, Double)] = [(660, 0.1), (880, 0.1), (1100, 0.16)]
}

/// What the person hears: a short tone for each result, and a spoken sentence (through the phone's text to
/// speech) for what was guessed or rejected. While the phone speaks, `onSpeaking` is told, so the microphone can
/// be closed and never hears the phone's own voice.
@MainActor
final class VoiceFeedback: NSObject, AVSpeechSynthesizerDelegate {
    private let synth = AVSpeechSynthesizer()
    private let onSpeaking: (Bool) -> Void
    private var pending = 0
    private var failsafe: Timer?
    private var players: [AVAudioPlayer] = []

    init(onSpeaking: @escaping (Bool) -> Void) {
        self.onSpeaking = onSpeaking
        super.init()
        synth.delegate = self
    }

    func play(_ result: VoiceResult) {
        if let notes = VoiceTones.notes(for: result.cue) { tone(notes) }
        speak(result.speak)
    }

    func tone(_ notes: [(Double, Double)]) {
        // A tone that just ended can still have its finish callback on the way: keep it alive a few seconds.
        Self.retire(players.filter { !$0.isPlaying })
        players.removeAll { !$0.isPlaying }
        guard let p = try? AVAudioPlayer(data: VoiceTones.wav(notes)) else { return }
        p.volume = 0.8
        p.play()
        players.append(p)
    }

    /// Speak `text` after what is already being said. Closes the microphone first.
    func speak(_ text: String?) {
        guard let text, !text.trimmingCharacters(in: .whitespaces).isEmpty else { return }
        pending += 1
        onSpeaking(true)
        // If the phone never reports the end, do not leave the microphone closed for good.
        failsafe?.invalidate()
        failsafe = Timer.scheduledTimer(withTimeInterval: 20, repeats: false) { [weak self] _ in
            Task { @MainActor in
                self?.pending = 0
                self?.onSpeaking(false)
            }
        }
        synth.speak(Self.utterance(text))
    }

    static func utterance(_ text: String) -> AVSpeechUtterance {
        let u = AVSpeechUtterance(string: text)
        let lang = Locale.current.language.languageCode?.identifier == "en" ? (Locale.current.identifier.replacingOccurrences(of: "_", with: "-")) : "en-US"
        u.voice = AVSpeechSynthesisVoice(language: lang) ?? AVSpeechSynthesisVoice(language: "en-US")
        return u
    }

    /// Objects of finished sessions and tones that are kept alive for a few seconds. Apple's audio code can still call back
    /// into a synthesizer or a player after it was stopped (or after `isPlaying` turned false); if it is already freed,
    /// that call lands on memory used for something else (the crash "-[AVAudioPCMBuffer finishedPlaying:]: unrecognized
    /// selector"). Nothing in here is heard or called back: speech and tones are stopped and the delegates cleared first.
    /// Used by `release()`, by `deinit` (a session dropped without release is the common case) and by `tone()`.
    private final class Shelf: @unchecked Sendable {
        private let lock = NSLock()
        private var items: [(id: Int, objects: [AnyObject])] = []
        private var count = 0
        var seconds: Double = 5
        func add(_ objects: [AnyObject]) -> Int {
            lock.lock(); defer { lock.unlock() }
            count += 1
            items.append((count, objects))
            return count
        }
        func remove(_ id: Int) {
            lock.lock(); defer { lock.unlock() }
            items.removeAll { $0.id == id }
        }
        var size: Int { lock.lock(); defer { lock.unlock() }; return items.count }
    }

    private static let shelf = Shelf()
    static var retiredNow: Int { shelf.size }
    static var retireSeconds: Double {
        get { shelf.seconds }
        set { shelf.seconds = newValue }
    }

    /// Keeps `objects` alive for [retireSeconds], from any thread, and never captures a session.
    nonisolated static func retire(_ objects: [AnyObject]) {
        if objects.isEmpty { return }
        let id = shelf.add(objects)
        DispatchQueue.main.asyncAfter(deadline: .now() + shelf.seconds) { shelf.remove(id) }
    }

    /// Stops everything, clears every callback, and only then keeps the objects alive for [retireSeconds]. If speech was
    /// still pending, the microphone is told it is over (the cleared delegate would never say so), so the audio goes back
    /// to other apps. The audio session itself is given back by VoiceMic on its own schedule.
    func release() {
        failsafe?.invalidate()
        failsafe = nil
        synth.delegate = nil
        synth.stopSpeaking(at: .immediate)
        players.forEach { $0.delegate = nil; $0.stop() }
        let keep: [AnyObject] = [synth] + players
        players = []
        Self.retire(keep)
        if pending > 0 {
            pending = 0
            onSpeaking(false)
        }
    }

    /// A feedback that is dropped without `release()` (a session replaced, a test that ends) is retired the same way:
    /// the delegate is cleared now and the objects outlive this one by a few seconds.
    deinit {
        failsafe?.invalidate()
        let s = synth, ps = players
        s.delegate = nil
        DispatchQueue.main.async {
            s.stopSpeaking(at: .immediate)
            ps.forEach { $0.stop() }
            VoiceFeedback.retire([s] + ps)
        }
    }

    private func finished() {
        if pending > 0 { pending -= 1 }
        if pending == 0 {
            failsafe?.invalidate()
            failsafe = nil
            onSpeaking(false)
        }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor in self.finished() }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        Task { @MainActor in self.finished() }
    }
}

/// After a spoken "done": a tone and "saved", once the save really worked. Outlives the form that is closing.
@MainActor
enum VoiceConfirmation {
    private static var feedback: VoiceFeedback?

    static func saved() {
        let f = VoiceFeedback { _ in }
        feedback = f
        f.tone(VoiceTones.saved)
        f.speak("saved")
        // Let it finish, then let go of it.
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 4_000_000_000)
            if feedback === f { feedback = nil }
            f.release()
        }
    }
}
