// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// What the portal said about the box.
enum PhoneAreaEstimate: Equatable {
    case loading
    case ok([OfflineEstimateOption])
    /// The owner has not allowed people to choose their own area.
    case notAllowed
    /// The box is not a valid one, or the portal did not answer. The text is what went wrong, for the person to read out.
    case failed(String?)
}

/// Where the combined download (records, then the map) is.
enum PhoneAreaPhase: Equatable {
    case records, preparing, map, reused, fetched
    /// An imagery map could not be built but the others were saved; the portal's words, or empty.
    case imageryFailed(String?)
}

/// Everything one download of "this area" needs. Built by the sheet from the map's view.
struct PhoneAreaRequest: Equatable {
    var name: String
    var box: [Double]
    var maxZoom: Int
    var basemapIds: [String]
}

/// The "Download this area" sheet's state for one collection: the box the map shows, the portal's estimate for it, the
/// person's choices, and the one download that brings the records and the map together. Kept by `AppModel` per
/// collection, so a download carries on when the sheet is closed. Mirrors Android's `DownloadAreaSheet`.
@MainActor
final class PhoneAreaViewModel: ObservableObject {
    /// Runs the records, then the map, under the collection's lock. Wired by `AppModel`.
    typealias Run = (_ request: PhoneAreaRequest, _ onPhase: @escaping (PhoneAreaPhase) -> Void,
                     _ onBytes: @escaping (Int64, Int64?) -> Void,
                     _ onPrepared: @escaping (Int?, Int?) -> Void) async throws -> Int
    typealias Estimate = (_ box: [Double], _ maxZoom: Int) async throws -> OfflineEstimateResponse

    @Published private(set) var estimate: PhoneAreaEstimate = .loading
    @Published var plan = OfflineDownloadPlan()
    @Published private(set) var box: [Double]?
    /// Where the portal's streets file has tiles, from the last estimate; nil when unlimited or not known.
    @Published private(set) var coverage: [Double]?
    @Published private(set) var running = false
    @Published private(set) var phase: PhoneAreaPhase = .records
    @Published private(set) var percent: Int?
    /// Bytes received and expected in the map step, for "120 MB of 339 MB".
    @Published private(set) var bytes: (received: Int64, total: Int64)?
    /// While the portal prepares the map: percent done and a rough number of seconds left, when it can say.
    @Published private(set) var prepPercent: Int?
    @Published private(set) var prepEtaSeconds: Int?
    @Published private(set) var failure: DownloadFailure?
    /// A failure that has no code the screen can translate (the portal's or the system's own words).
    @Published private(set) var otherFailure: String?
    @Published private(set) var done = false
    /// Imagery tiles the portal left blank because the tile service was busy, after a finished run.
    @Published private(set) var skippedTiles = 0
    /// The portal's words when an imagery map could not be built but the streets and records were saved; empty when it gave none.
    @Published private(set) var imageryFailure: String?
    /// True when the map for the box was already on the phone (shared with another collection), so nothing was downloaded.
    @Published private(set) var mapReused = false
    /// How many map files this run reused, and how many it handled in all.
    @Published private(set) var mapsReused = 0
    @Published private(set) var mapsTotal = 0

    private let estimateCall: Estimate
    private let run: Run
    private let recordCount: () async -> Int?
    private var estimateTask: Task<Void, Never>?

    init(estimate: @escaping Estimate, run: @escaping Run, recordCount: @escaping () async -> Int?) {
        self.estimateCall = estimate
        self.run = run
        self.recordCount = recordCount
    }

    /// The map settled on a new view: ask the portal what each map would cost for it.
    func boxChanged(_ next: [Double]?) {
        guard next != box else { return }
        box = next
        reestimate()
    }

    func setDetail(_ detail: DetailChoice) {
        guard !running, plan.detail != detail else { return }
        plan.detail = detail
        reestimate()
    }

    func toggle(_ basemapId: String) {
        guard !running else { return }
        plan = plan.toggled(basemapId)
    }

    func refreshRecordCount() async {
        let n = await recordCount()
        plan.recordCount = (n ?? 0) > 0 ? n : nil
    }

    private func reestimate() {
        estimateTask?.cancel()
        guard let box else { estimate = .loading; return }
        estimate = .loading
        let maxZoom = plan.detail.maxZoom
        estimateTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 600_000_000)
            guard !Task.isCancelled, let self else { return }
            do {
                let response = try await self.estimateCall(box, maxZoom)
                guard !Task.isCancelled else { return }
                self.plan.options = response.options
                self.coverage = response.coverage
                self.estimate = .ok(response.options)
            } catch is CancellationError {
                return
            } catch let error as PortalError {
                guard !Task.isCancelled else { return }
                self.estimate = error.status == 403 ? .notAllowed : .failed("\(error.status): \(error.message)")
            } catch {
                guard !Task.isCancelled else { return }
                self.estimate = .failed(AppModel.describe(error))
            }
        }
    }

    /// Download the records and the map. A second call while one runs does nothing.
    func start(name: String) async {
        guard !running, let box, case .ok = estimate, !plan.overLimit else { return }
        running = true
        done = false
        skippedTiles = 0
        imageryFailure = nil
        mapReused = false
        mapsReused = 0
        mapsTotal = 0
        failure = nil
        otherFailure = nil
        percent = nil
        bytes = nil
        prepPercent = nil
        prepEtaSeconds = nil
        phase = .records
        let request = PhoneAreaRequest(name: name, box: box, maxZoom: plan.detail.maxZoom, basemapIds: plan.requestedBasemapIds)
        defer { running = false }
        do {
            skippedTiles = try await run(request, { [weak self] p in
                Task { @MainActor [weak self] in
                    if p == .reused { self?.mapsReused += 1; self?.mapsTotal += 1; self?.mapReused = true; return }
                    if p == .fetched { self?.mapsTotal += 1; return }
                    if case .imageryFailed(let why) = p { self?.imageryFailure = why ?? ""; return }
                    self?.phase = p; if p != .map { self?.percent = nil; self?.bytes = nil }
                }
            }, { [weak self] received, total in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    self.percent = total.flatMap { $0 > 0 ? Int(min(max(received, 0), $0) * 100 / $0) : nil }
                    self.bytes = total.flatMap { $0 > 0 ? (received: min(max(received, 0), $0), total: $0) : nil }
                }
            }, { [weak self] pct, eta in
                Task { @MainActor [weak self] in
                    self?.prepPercent = pct
                    self?.prepEtaSeconds = eta
                }
            })
            done = true
        } catch is CancellationError {
            // The app is going away; the next open starts again.
        } catch let error as DownloadFailure {
            failure = error
        } catch {
            otherFailure = AppModel.describe(error)
        }
        await refreshRecordCount()
    }
}
