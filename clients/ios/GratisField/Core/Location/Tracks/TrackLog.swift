// SPDX-License-Identifier: AGPL-3.0-or-later
import Combine
import Foundation

/// When a recording ends because of who is signed in. Mirrors Android's `TrackOwnership`.
enum TrackOwnership {
    /// A recording of `owner` ends when a different person signs in; the same person signing in again keeps it.
    static func endsFor(owner: String?, signedIn: String?) -> Bool { owner != nil && owner != signedIn }
    /// The clear of a removed account ends a recording of that account only.
    static func endsForClear(owner: String?, clearedUser: String) -> Bool { owner != nil && owner == clearedUser }
}

/// The track log: records the position into a track while it is switched on, with the screen locked too (the system's
/// blue status pill shows while it does). Started by a person on the Location screen and stopped there; it does not
/// restart itself, so if the system ends the app the recording stops where it was and the track is closed at its last
/// point next launch. Mirrors Android's `TrackLogService`.
@MainActor
final class TrackLog: ObservableObject {
    /// Nil when no track is being recorded.
    @Published private(set) var recording: TrackProgress?
    /// The signed-in person's tracks, newest first.
    @Published private(set) var tracks: [TrackRecord] = []
    /// The person asked for a recording but precise location is not allowed.
    @Published private(set) var needsLocation = false
    /// Whether anyone is signed in, as of the last refresh. A track needs a person, so the switch says why it does nothing without one.
    @Published private(set) var hasOwner = true

    /// Whether the portal and the organization allow track logging (see `FieldPolicy`). True until told otherwise, which is
    /// how the app behaved before the setting existed.
    @Published private(set) var allowed = true

    private let source: InstrumentsSource
    private let location: LocationService
    private let database: FieldDatabase
    private let scope: () async -> AccountScope?
    private var session: TrackSession?
    /// The user id the recording in progress belongs to; nil when none is running.
    private(set) var recordingOwner: String?
    private var ending: Task<Void, Never>?
    private var holds: [LocationHold] = []
    private var fixSub: AnyCancellable?
    private var permissionSub: AnyCancellable?
    private var chain: Task<Void, Never>?
    private var lastSeen = Int64.min
    /// The once-per-launch clean-up. Kept so a second caller waits for it instead of passing while it is still running.
    private var cleanUp: Task<Void, Never>?

    init(source: InstrumentsSource, location: LocationService, database: FieldDatabase, scope: @escaping () async -> AccountScope?) {
        self.source = source
        self.location = location
        self.database = database
        self.scope = scope
    }

    /// Turning it off stops new logging and a recording in progress; the tracks already recorded are kept until they are sent.
    func setAllowed(_ value: Bool) {
        allowed = value
        if !value { stop() }
    }

    /// Switch the log on. Without a decision on location it asks first and starts when the answer is yes.
    func start() {
        guard allowed, session == nil else { return }
        needsLocation = false
        switch location.permission {
        case .granted:
            recording = TrackProgress()
            Task { [self] in await begin() }
        case .notDetermined:
            permissionSub = location.$permission.dropFirst().sink { [weak self] permission in
                guard let self, permission != .notDetermined else { return }
                self.permissionSub = nil
                if permission == .granted { self.start() } else { self.needsLocation = true }
            }
            location.requestPermission()
        case .denied, .restricted, .approximateOnly:
            needsLocation = true
        }
    }

    private func begin() async {
        // Tracks a killed run left open are closed before this one exists, so the clean-up can never meet it.
        await closeInterrupted()
        let owner = await scope()
        // Switched off while the scope was being read.
        guard recording != nil, session == nil else { return }
        // A track needs a person to belong to, so nothing is recorded with nobody signed in.
        guard owner != nil else { recording = nil; return }
        let track = TrackSession(id: UUID().uuidString.lowercased(),
                                 store: DatabaseTrackStore(database: database, ownerUserId: owner?.userId, portal: owner?.portal),
                                 namePrefix: String(localized: "track_default_name"))
        session = track
        recordingOwner = owner?.userId
        holds = [source.hold()]
        _ = location.startKeepAlive(owner: "track")
        do {
            try await track.start(startedAtMs: Self.nowMs())
        } catch {
            // The database would not take the track: nothing is recorded, so do not pretend.
            end(track, finishing: false)
            return
        }
        await refresh()
        guard session === track else { return }
        lastSeen = .min
        fixSub = source.instrumentsState.sink { [weak self] in self?.offer($0) }
    }

    private func offer(_ state: InstrumentsState) {
        guard let track = session, let fix = state.fix, fix.elapsedMs != lastSeen else { return }
        lastSeen = fix.elapsedMs
        // An old fix (the receiver went quiet) is not a position on the route.
        if fix.ageMs(GpsFix.nowElapsedMs()) > CaptureModel.staleAfterMs { return }
        let external = state.receiver != nil
        let previous = chain
        chain = Task { [weak self] in
            await previous?.value
            guard let self, self.session === track else { return }
            if (try? await track.onFix(fix, external: external)) == true {
                self.recording = track.progress
                await self.refresh()
            }
        }
    }

    /// Switch the log off and close the track.
    func stop() {
        permissionSub = nil
        needsLocation = false
        guard let track = session else {
            recording = nil
            return
        }
        end(track, finishing: true)
    }

    /// Ends the recording when it belongs to somebody other than `userId`, and saves it under the person who made it. A
    /// session that merely ended by itself does not call this: the recording goes on for the same person.
    func stopIfNotFor(_ userId: String?) {
        if session != nil, TrackOwnership.endsFor(owner: recordingOwner, signedIn: userId) { stop() }
    }

    /// Stop the recording and wait until its track is saved, e.g. before that person's tracks are deleted.
    func stopAndWait() async {
        stop()
        await ending?.value
    }

    private func end(_ track: TrackSession, finishing: Bool) {
        let pending = chain
        chain = nil
        session = nil
        recordingOwner = nil
        fixSub = nil
        recording = nil
        let held = holds
        holds = []
        ending = Task { [self] in
            await pending?.value
            if finishing { try? await track.finish(endedAtMs: Self.nowMs()) }
            held.forEach { $0.release() }
            location.stopKeepAlive(owner: "track")
            await refresh()
        }
    }

    /// Close a track the app was killed in the middle of. Once per launch, and never while a recording is running:
    /// the open track then is this one.
    func closeInterrupted() async {
        if let running = cleanUp {
            await running.value
            return
        }
        guard session == nil else { return }
        let work = Task { [self] in
            try? await database.closeInterruptedTrack(except: session?.id)
            await refresh()
        }
        cleanUp = work
        await work.value
    }

    func refresh() async {
        let owner = await scope()
        hasOwner = owner != nil
        guard let owner else { tracks = []; return }
        tracks = (try? await database.tracks(userId: owner.userId, portal: owner.portal)) ?? []
    }

    /// The GPX file of a track, ready for the share sheet.
    func gpxFile(_ id: String) async -> URL? {
        try? await Tracks.gpxFile(database: database, id: id)
    }

    private static func nowMs() -> Int64 { Int64(Date().timeIntervalSince1970 * 1000) }
}
