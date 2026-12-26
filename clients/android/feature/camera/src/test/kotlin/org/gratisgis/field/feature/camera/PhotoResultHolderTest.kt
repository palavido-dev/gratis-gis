// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.camera

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class PhotoResultHolderTest {
  @Test
  fun addsInOrderAndIgnoresDuplicates() {
    val h = InMemoryPhotoResultHolder()
    h.add("q1", "a")
    h.add("q1", "b")
    h.add("q1", "a")
    h.add("q2", "c")
    assertEquals(listOf("a", "b"), h.photos.value["q1"])
    assertEquals(listOf("c"), h.photos.value["q2"])
  }

  @Test
  fun removeDropsTheKeyWhenLastPhotoGoes() {
    val h = InMemoryPhotoResultHolder()
    h.add("q1", "a")
    h.remove("q1", "a")
    h.remove("q1", "zzz")
    assertTrue(h.photos.value.isEmpty())
  }

  @Test
  fun setReplacesAndClearForgets() {
    val h = InMemoryPhotoResultHolder()
    h.add("q1", "a")
    h.set("q1", listOf("x", "y", "x"))
    assertEquals(listOf("x", "y"), h.photos.value["q1"])
    h.clear("q1")
    assertTrue(h.photos.value.isEmpty())
  }

  @Test
  fun aShotIsAddedOnlyWhileItsRecordIsTheOpenOne() {
    val h = InMemoryPhotoResultHolder()
    val a = h.shotStarted("rec-a")
    h.openRecord("rec-b")
    assertTrue("another record's form is open", !h.addIfOpen(a, "rec-a", "q1", "x"))
    assertTrue(h.photos.value.isEmpty())
    h.openRecord("rec-a")
    assertTrue(h.addIfOpen(a, "rec-a", "q1", "x"))
    assertEquals(listOf("x"), h.photos.value["q1"])
    h.shotEnded("rec-a", a)
    assertEquals(0, h.pendingShots("rec-a"))
  }

  @Test
  fun aShotTheFormGaveUpOnIsSealedAndLaterShotsAreNot() = kotlinx.coroutines.runBlocking {
    val h = InMemoryPhotoResultHolder()
    h.openRecord("rec-a")
    val slow = h.shotStarted("rec-a")
    assertEquals(1, h.pendingShots("rec-a"))
    assertTrue("the wait ran out", !h.awaitShots("rec-a", 20))
    // The record is still open while it is sent, yet this shot may no longer go in.
    assertTrue(!h.addIfOpen(slow, "rec-a", "q1", "late"))
    assertTrue(h.photos.value.isEmpty())
    h.shotEnded("rec-a", slow)
    // A shot taken afterwards, if the form stayed open, is not sealed.
    val next = h.shotStarted("rec-a")
    assertTrue(h.addIfOpen(next, "rec-a", "q1", "fresh"))
    h.shotEnded("rec-a", next)
    assertTrue("nothing is pending", h.awaitShots("rec-a", 20))
  }

  private fun target(globalId: String, question: String = "voice") = PhotoTarget("c", "dl", "pts", globalId, question)

  @Test
  fun aClipNeverGoesIntoAnotherRecordsOpenForm() = kotlinx.coroutines.runBlocking {
    val h = InMemoryPhotoResultHolder()
    val a = target("record-a")
    val b = target("record-b")
    // The clip is recorded for record A; the person has left A and opened B, which has the same question.
    val shot = h.shotStarted(a.recordKey)
    h.openRecord(b.recordKey)
    val late = mutableListOf<String>()
    val added = AudioDelivery.deliver(h, shot, a, "clip-1") { _, id -> late += id; true }
    assertTrue("the late sink took it", added)
    assertEquals("it went through the sink, for record A", listOf("clip-1"), late)
    assertTrue("and B's form holds nothing", h.photos.value["voice"].isNullOrEmpty())
  }

  @Test
  fun aClipGoesIntoTheOpenFormWhenItsRecordWasReopenedWhileItWasSaving() = kotlinx.coroutines.runBlocking {
    val h = InMemoryPhotoResultHolder()
    val a = target("record-a")
    val shot = h.shotStarted(a.recordKey)
    h.openRecord(a.recordKey)
    val added = AudioDelivery.deliver(h, shot, a, "clip-1") { _, _ -> error("the form is open: the sink is not used") }
    assertTrue(added)
    assertEquals(listOf("clip-1"), h.photos.value["voice"])
  }

  @Test
  fun aClipWithNowhereToGoIsReportedNotAdded() = kotlinx.coroutines.runBlocking {
    val h = InMemoryPhotoResultHolder()
    val a = target("record-a")
    val shot = h.shotStarted(a.recordKey)
    assertEquals(false, AudioDelivery.deliver(h, shot, a, "clip-1") { _, _ -> false })
    assertTrue(h.photos.value["voice"].isNullOrEmpty())
  }

  @Test
  fun aFormReopenedWhileTheClipWasBeingStoredTakesItToo() = kotlinx.coroutines.runBlocking {
    val h = InMemoryPhotoResultHolder()
    val a = target("record-a")
    val shot = h.shotStarted(a.recordKey)
    // The record's form is not open when the clip arrives, and is open again by the time the store write is done.
    val added = AudioDelivery.deliver(h, shot, a, "clip-1") { _, _ -> h.openRecord(a.recordKey); true }
    assertEquals(true, added)
    assertEquals(listOf("clip-1"), h.photos.value["voice"])
  }

  @Test
  fun eachOpeningOfARecordHasItsOwnNumberSoADelayedCloseCanTellItWasReopened() {
    val h = InMemoryPhotoResultHolder()
    val a = target("record-a")
    h.openRecord(a.recordKey)
    val first = h.generation(a.recordKey)
    h.closeRecord(a.recordKey)
    h.openRecord(a.recordKey)
    assertTrue(h.generation(a.recordKey) != first)
  }

  @Test
  fun aClipThatTookTheLatePathWaitsForTheClosingFormToFinish() = kotlinx.coroutines.runBlocking {
    val h = InMemoryPhotoResultHolder()
    val a = target("record-a")
    h.openRecord(a.recordKey)
    val shot = h.shotStarted(a.recordKey)
    h.awaitShots(a.recordKey, 10) // gives up: the shot is sealed
    val order = java.util.Collections.synchronizedList(mutableListOf<String>())
    val closing = kotlin.concurrent.thread {
      Thread.sleep(200)
      order.add("form closed")
      h.closeRecord(a.recordKey)
    }
    AudioDelivery.deliver(h, shot, a, "clip-1") { _, _ -> order.add("late write"); true }
    closing.join()
    assertEquals(listOf("form closed", "late write"), order)
  }

  @Test
  fun aFormThatReopensTheRecordTakesAClipTheFirstFormGaveUpOn() = kotlinx.coroutines.runBlocking {
    val h = InMemoryPhotoResultHolder()
    val a = target("record-a")
    h.openRecord(a.recordKey)
    val shot = h.shotStarted(a.recordKey)
    h.awaitShots(a.recordKey, 10) // the first form gives up on the shot
    assertEquals("the first form refuses it", false, h.addIfOpen(shot, a.recordKey, "voice", "clip-1"))
    h.closeRecord(a.recordKey)
    h.openRecord(a.recordKey)
    var late = false
    val added = AudioDelivery.deliver(h, shot, a, "clip-1") { _, _ -> late = true; true }
    assertEquals(true, added)
    assertEquals("it went into the reopened form, not the stored draft", false, late)
    assertEquals(listOf("clip-1"), h.photos.value["voice"])
  }

  @Test
  fun aWaitThatRunsOutWritesNothingUnderAnOpenFormAndDeletesNothing() = kotlinx.coroutines.runBlocking {
    val h = InMemoryPhotoResultHolder()
    val a = target("record-a")
    h.openRecord(a.recordKey)
    val shot = h.shotStarted(a.recordKey)
    h.awaitShots(a.recordKey, 10)
    var late = false
    val added = AudioDelivery.deliver(h, shot, a, "clip-1", waitMs = 60) { _, _ -> late = true; true }
    assertEquals(false, added)
    assertEquals(false, late)
  }

  @Test
  fun filesThatArrivedForAnOpeningAreHandedOverOnceAndOnlyForThatOpening() {
    val h = InMemoryPhotoResultHolder()
    val a = target("record-a")
    h.openRecord(a.recordKey)
    val first = checkNotNull(h.openGeneration(a.recordKey))
    val shot = h.shotStarted(a.recordKey)
    assertTrue(h.addIfOpen(shot, a.recordKey, "voice", "clip-1"))
    h.openRecord(a.recordKey) // reopened before the first form's last step
    assertEquals(listOf("clip-1"), h.drainArrived(a.recordKey, first).map { it.blobId })
    assertTrue("handed over once", h.drainArrived(a.recordKey, first).isEmpty())
  }

  @Test
  fun closingOneOpeningLeavesAReopenedFormOpen() {
    val h = InMemoryPhotoResultHolder()
    val a = target("record-a")
    h.openRecord(a.recordKey)
    val first = checkNotNull(h.openGeneration(a.recordKey))
    h.openRecord(a.recordKey)
    h.closeRecord(a.recordKey, first)
    assertTrue("the newer form is still the open one", h.openGeneration(a.recordKey) != null)
  }

  @Test
  fun aPhotoTheFormAlreadySawAndThePersonRemovedIsNotPutBackWhenItIsTornDown() = kotlinx.coroutines.runBlocking {
    val h = InMemoryPhotoResultHolder()
    val a = target("record-a")
    h.openRecord(a.recordKey)
    val opening = checkNotNull(h.openGeneration(a.recordKey))
    h.addIfOpen(h.shotStarted(a.recordKey), a.recordKey, "pics", "removed-later")
    h.remove("pics", "removed-later")
    TearDownHandOver.discardEarlier(h, a.recordKey, opening)
    val late = h.shotStarted(a.recordKey)
    h.addIfOpen(late, a.recordKey, "pics", "during-wait")
    h.shotEnded(a.recordKey, late)
    val outcome = TearDownHandOver.decide(h, a.recordKey, opening, true, 50)
    assertEquals(TearDownHandOver.Outcome.Save(mapOf("pics" to listOf("during-wait"))), outcome)
  }

  @Test
  fun anotherRecordBeingOpenGetsNothingFromATornDownForm() = kotlinx.coroutines.runBlocking {
    val h = InMemoryPhotoResultHolder()
    val a = target("record-a")
    val b = target("record-b")
    h.openRecord(a.recordKey)
    val opening = checkNotNull(h.openGeneration(a.recordKey))
    h.addIfOpen(h.shotStarted(a.recordKey), a.recordKey, "pics", "clip-a")
    h.openRecord(b.recordKey) // a different record is the open one now; record-a was not reopened
    val outcome = TearDownHandOver.decide(h, a.recordKey, opening, false, 50)
    assertEquals(TearDownHandOver.Outcome.Save(mapOf("pics" to listOf("clip-a"))), outcome)
  }

  @Test
  fun theSameRecordReopenedGetsOnlyWhatArrivedDuringTheWait() = kotlinx.coroutines.runBlocking {
    val h = InMemoryPhotoResultHolder()
    val a = target("record-a")
    h.openRecord(a.recordKey)
    val opening = checkNotNull(h.openGeneration(a.recordKey))
    h.addIfOpen(h.shotStarted(a.recordKey), a.recordKey, "pics", "seen-before")
    TearDownHandOver.discardEarlier(h, a.recordKey, opening)
    h.addIfOpen(h.shotStarted(a.recordKey), a.recordKey, "pics", "during-wait")
    h.openRecord(a.recordKey) // reopened
    val outcome = TearDownHandOver.decide(h, a.recordKey, opening, false, 50)
    assertEquals(listOf("during-wait"), (outcome as TearDownHandOver.Outcome.HandOver).files.map { it.blobId })
  }

  // A clip that ends while its record's form is open goes where its entry is now, not where it was when the recording began.

  private fun resolving(h: InMemoryPhotoResultHolder, a: PhotoTarget, answer: ClipPath) {
    h.openRecord(a.recordKey, ClipResolver { answer })
  }

  @Test
  fun aClipForAnEntryThatMovedGoesIntoTheOpenFormAtItsNewPlace() = kotlinx.coroutines.runBlocking {
    val h = InMemoryPhotoResultHolder()
    val a = target("record-a", "visits[1].voice")
    resolving(h, a, ClipPath.At("visits[0].voice"))
    val shot = h.shotStarted(a.recordKey)
    assertEquals(true, AudioDelivery.deliver(h, shot, a, "clip-1", late = { _, _ -> false }))
    assertEquals(listOf("clip-1"), h.photos.value["visits[0].voice"])
    assertTrue("not at the place it began", h.photos.value["visits[1].voice"].isNullOrEmpty())
  }

  @Test
  fun aClipForAnEntryRemovedFromTheOpenFormIsDiscardedAndNotAdded() = kotlinx.coroutines.runBlocking {
    val h = InMemoryPhotoResultHolder()
    val a = target("record-a", "visits[1].voice")
    resolving(h, a, ClipPath.Gone)
    val discarded = mutableListOf<String>()
    val sink = object : AudioLateSink {
      override suspend fun add(target: PhotoTarget, blobId: String) = false
      override suspend fun discard(blobId: String) { discarded += blobId }
    }
    val shot = h.shotStarted(a.recordKey)
    assertEquals(false, AudioDelivery.deliver(h, shot, a, "clip-1", late = sink))
    assertEquals(listOf("clip-1"), discarded)
    assertTrue(h.photos.value.isEmpty())
  }

  @Test
  fun aClipForAnEntryThatCannotBeProvenKeepsTheFileAndIsNotAdded() = kotlinx.coroutines.runBlocking {
    val h = InMemoryPhotoResultHolder()
    val a = target("record-a", "visits[1].voice")
    resolving(h, a, ClipPath.Unproven)
    val discarded = mutableListOf<String>()
    val sink = object : AudioLateSink {
      override suspend fun add(target: PhotoTarget, blobId: String) = false
      override suspend fun discard(blobId: String) { discarded += blobId }
    }
    val shot = h.shotStarted(a.recordKey)
    assertEquals(false, AudioDelivery.deliver(h, shot, a, "clip-1", late = sink))
    assertTrue("the file is kept", discarded.isEmpty())
    assertTrue(h.photos.value.isEmpty())
  }

  @Test
  fun aResolverOfAnEarlierOpeningIsNotUsedForALaterOne() {
    val h = InMemoryPhotoResultHolder()
    val a = target("record-a", "visits[1].voice")
    resolving(h, a, ClipPath.Gone)
    h.openRecord(a.recordKey) // reopened: the first opening's resolver no longer speaks for it
    assertEquals(ClipPath.At("visits[1].voice"), h.resolve(a))
  }

  @Test
  fun aFormIsNeverOpenWithoutItsResolver() {
    val h = InMemoryPhotoResultHolder()
    val a = target("record-a", "visits[1].voice")
    // The resolver comes with the opening: the very first resolve already hears it.
    h.openRecord(a.recordKey, ClipResolver { ClipPath.Unproven })
    assertEquals(ClipPath.Unproven, h.resolve(a))
    // A reopening without one drops the earlier opening's.
    h.openRecord(a.recordKey)
    assertEquals(ClipPath.At("visits[1].voice"), h.resolve(a))
    // Closed: nothing resolves it either.
    h.openRecord(a.recordKey, ClipResolver { ClipPath.Gone })
    h.closeRecord(a.recordKey)
    assertEquals(ClipPath.At("visits[1].voice"), h.resolve(a))
  }

  @Test
  fun lockedRunsItsBlockAndIsReentrantForTheHoldersOwnCalls() {
    val h = InMemoryPhotoResultHolder()
    h.openRecord("rec-a")
    val shot = h.shotStarted("rec-a")
    val added = h.locked { h.addIfOpen(shot, "rec-a", "q1", "x") }
    assertTrue(added)
    assertEquals(listOf("x"), h.photos.value["q1"])
  }
}
