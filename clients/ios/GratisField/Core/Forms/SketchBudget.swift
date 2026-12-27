// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// How big a sketch may be made on the phone, and in what form it is saved. The same rules as Android's SketchBudget:
/// limits are checked once, when the drawing is finished; no picture behind means PNG; with a picture behind, PNG at
/// full width if it fits, else JPEG at 1024, 768, 512 wide; a drawing that still does not fit is refused and stays open.
/// A bigger sketch that came from the web is only ever read until someone presses Edit and draws: it is then saved again
/// from the picture the phone decoded, at 1024 wide at most.
enum SketchBudget {
    /// One sketch, as the characters of its data URL.
    static let oneMax = 300_000
    /// All inline pictures in one record together, repeats included.
    static let recordMax = 600_000
    static let widths = [1024, 768, 512]

    /// Width over height of a sketch canvas: the author's value, 16 to 9 when missing or not a usable number, kept to 1 to 2 up to 4 to 1.
    static func aspect(_ raw: Double?) -> Double {
        guard let raw, raw.isFinite, raw > 0 else { return 16.0 / 9.0 }
        return min(4.0, max(0.5, raw))
    }

    /// One sketch's limit when the author set `maxBytes`. The server refuses an answer whose data URL is longer than
    /// maxBytes / 0.75, so the phone keeps to the same line while the drawing is still open, and never exceeds its own limit.
    static func oneMaxFor(_ maxBytes: Int64?) -> Int {
        guard let maxBytes, maxBytes > 0 else { return oneMax }
        return Int(min(Int64(oneMax), Int64((Double(maxBytes) / 0.75).rounded(.down))))
    }

    /// The largest rectangle of a `bw` by `bh` picture that fits inside `w` by `h`, centred.
    static func fit(_ bw: CGFloat, _ bh: CGFloat, in w: CGFloat, _ h: CGFloat) -> CGRect {
        guard bw > 0, bh > 0, w > 0, h > 0 else { return CGRect(x: 0, y: 0, width: w, height: h) }
        let scale = min(w / bw, h / bh)
        let fw = max(1, (bw * scale).rounded(.down)), fh = max(1, (bh * scale).rounded(.down))
        return CGRect(x: ((w - fw) / 2).rounded(.down), y: ((h - fh) / 2).rounded(.down), width: fw, height: fh)
    }

    /// The pen's width on a canvas `width` points wide: 4 on a canvas 1024 wide, scaled with it.
    static func penWidth(_ width: CGFloat) -> CGFloat { 4 * width / 1024 }

    enum Outcome: Equatable {
        case saved(dataUrl: String, width: Int, jpeg: Bool)
        /// Even the smallest version is over one sketch's limit.
        case tooDetailed
        /// It would fit alone, but this record already holds too many pictures.
        case recordFull
        /// Not one version could be made (the picture could not be drawn or encoded): not a matter of size.
        case failed
    }

    /// What `encode` returns when it could not make the picture at all. It is longer than any limit, so nothing ever saves it.
    static let encodingFailed = String(repeating: "x", count: SketchBudget.oneMax + 1)

    /// Characters of every inline picture ("data:image/...") in `answers`, at any depth.
    static func inlinePictureChars(_ answers: JSONValue?) -> Int {
        switch answers {
        case .string(let s)?: return s.hasPrefix("data:image/") ? s.count : 0
        case .object(let o)?: return o.values.reduce(0) { $0 + inlinePictureChars($1) }
        case .array(let a)?: return a.reduce(0) { $0 + inlinePictureChars($1) }
        default: return 0
        }
    }

    /// Choose what to save. `otherChars` is what the rest of the record holds in inline pictures, not counting the sketch
    /// being replaced. `encode` makes the data URL at a width as PNG or JPEG; it stops at the first that fits.
    static func export(hasBackground: Bool, otherChars: Int, oneMax: Int = SketchBudget.oneMax, recordMax: Int = SketchBudget.recordMax,
                       encode: (_ width: Int, _ jpeg: Bool) -> String) -> Outcome {
        let room = min(oneMax, recordMax - otherChars)
        var tries: [(Int, Bool)] = [(widths[0], false)]
        if hasBackground { tries += widths.map { ($0, true) } } else { tries += widths.dropFirst().map { ($0, false) } }
        var smallest = Int.max
        var failures = 0
        for (width, jpeg) in tries {
            let url = encode(width, jpeg)
            if url == encodingFailed { failures += 1; continue }
            if url.count <= room { return .saved(dataUrl: url, width: width, jpeg: jpeg) }
            smallest = min(smallest, url.count)
        }
        if failures == tries.count { return .failed }
        return smallest > oneMax ? .tooDetailed : .recordFull
    }
}
