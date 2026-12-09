// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// One run at a time per collection. A whole-collection download and a single area's package download both
/// write under the collection's packages folder, so they take this lock; live capture's provisioning will too.
/// Waiters go in line, in the order they asked. A waiter cannot be cancelled while it waits (it runs, or not,
/// once its turn comes); live capture will need that if it ever queues behind a long download.
actor CollectionLocks {
    private var held: Set<String> = []
    private var waiters: [String: [CheckedContinuation<Void, Never>]] = [:]

    func withLock<T>(_ collectionId: String, _ body: () async throws -> T) async throws -> T {
        await acquire(collectionId)
        do {
            let result = try await body()
            release(collectionId)
            return result
        } catch {
            release(collectionId)
            throw error
        }
    }

    private func acquire(_ id: String) async {
        if held.insert(id).inserted { return }
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            waiters[id, default: []].append(cont)
        }
    }

    private func release(_ id: String) {
        guard var queue = waiters[id], !queue.isEmpty else {
            held.remove(id)
            return
        }
        let next = queue.removeFirst()
        waiters[id] = queue.isEmpty ? nil : queue
        next.resume()
    }
}
