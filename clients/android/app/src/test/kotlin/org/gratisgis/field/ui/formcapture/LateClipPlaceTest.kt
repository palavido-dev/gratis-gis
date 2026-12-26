// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.formcapture

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.gratisgis.field.feature.camera.ClipPath
import org.gratisgis.field.feature.camera.PhotoTarget
import org.gratisgis.field.feature.forms.FormSnapshot
import org.gratisgis.field.feature.forms.model.AnswerCodec
import org.gratisgis.field.feature.forms.model.ResponsePath
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Where a late recording goes among the entries of a repeating group once entries were added or removed. */
class LateClipPlaceTest {

  private fun answers(text: String): JsonObject = Json.parseToJsonElement(text).jsonObject

  private fun target(key: String, ids: Map<String, String>, lineage: String? = "L") =
    PhotoTarget("c", "dl", "lk", "g", key, entryKeys = ids, entryLineage = lineage)

  private val two = """{"visits":[{"note":"one"},{"note":"two"}]}"""

  private fun clips(answers: JsonObject, path: String) = AnswerCodec.toBlobIds(ResponsePath.get(answers, path))

  @Test
  fun theClipGoesIntoItsOwnEntryWhereverThatEntryIsNow() {
    // The recording began in the second entry ("b"). Then the first was removed and another added: the count is the same.
    val stored = answers("""{"visits":[{"note":"two"},{"note":"new"}]}""")
    val r = LateClips.place(stored, mapOf("visits" to listOf("b", "n")), "L", target("visits[1].memo", mapOf("visits" to "b")), "clip")
    r as LateClips.ClipResult.Put
    assertEquals(listOf("clip"), clips(r.answers, "visits[0].memo"))
    assertTrue(clips(r.answers, "visits[1].memo").isEmpty())
  }

  @Test
  fun theClipGoesNowhereWhenItsEntryWasRemoved() {
    val stored = answers("""{"visits":[{"note":"one"},{"note":"new"}]}""")
    val r = LateClips.place(stored, mapOf("visits" to listOf("a", "n")), "L", target("visits[1].memo", mapOf("visits" to "b")), "clip")
    assertEquals(LateClips.ClipResult.Gone, r)
  }

  @Test
  fun storedAnswersWithoutIdsNeverPickAnEntryByGuess() {
    // A draft saved by an older version, open during an update: the entry cannot be proven, so the file is kept.
    val r = LateClips.place(answers(two), emptyMap(), null, target("visits[1].memo", mapOf("visits" to "b")), "clip")
    assertEquals(LateClips.ClipResult.Unproven, r)
  }

  @Test
  fun idsThatDoNotMatchTheEntriesThereAreAreNotTrusted() {
    val r = LateClips.place(answers(two), mapOf("visits" to listOf("a")), "L", target("visits[1].memo", mapOf("visits" to "b")), "clip")
    assertEquals(LateClips.ClipResult.Unproven, r)
  }

  @Test
  fun anEntryInsideAnEntryIsFoundThroughBothIds() {
    val stored = answers("""{"visits":[{"parts":[{"x":"1"}]},{"parts":[{"x":"2"},{"x":"3"}]}]}""")
    val ids = mapOf("visits" to listOf("v1", "v2"), "visits[0].parts" to listOf("p1"), "visits[1].parts" to listOf("p2", "p3"))
    // It began in visits[1].parts[1] ("v2" then "p3"), and the first visit has since been removed, so that is now visits[0].
    val moved = answers("""{"visits":[{"parts":[{"x":"2"},{"x":"3"}]}]}""")
    val movedIds = mapOf("visits" to listOf("v2"), "visits[0].parts" to listOf("p2", "p3"))
    val key = target("visits[1].parts[1].memo", mapOf("visits" to "v2", "visits[1].parts" to "p3"))
    val r = LateClips.place(moved, movedIds, "L", key, "clip")
    r as LateClips.ClipResult.Put
    assertEquals(listOf("clip"), clips(r.answers, "visits[0].parts[1].memo"))
    // Unmoved, it goes where it began.
    val same = LateClips.place(stored, ids, "L", key, "clip")
    same as LateClips.ClipResult.Put
    assertEquals(listOf("clip"), clips(same.answers, "visits[1].parts[1].memo"))
  }

  @Test
  fun aQuestionOutsideAnyEntryNeedsNoIds() {
    val r = LateClips.place(answers("""{"a":"x"}"""), emptyMap(), null, target("memo", emptyMap()), "clip")
    r as LateClips.ClipResult.Put
    assertEquals(listOf("clip"), clips(r.answers, "memo"))
  }

  @Test
  fun anOpenFormFindsTheQuestionWhereItsEntryIsNow() {
    val now = answers("""{"visits":[{"note":"two"},{"note":"new"}]}""")
    val ids = mapOf("visits" to listOf("b", "n"))
    assertEquals(ClipPath.At("visits[0].memo"), LateClips.resolveKey(now, ids, "visits[1].memo", mapOf("visits" to "b")))
    assertEquals(ClipPath.Gone, LateClips.resolveKey(now, ids, "visits[1].memo", mapOf("visits" to "zzz")))
    assertEquals(ClipPath.Unproven, LateClips.resolveKey(now, emptyMap(), "visits[1].memo", mapOf("visits" to "b")))
    assertEquals(ClipPath.At("memo"), LateClips.resolveKey(now, emptyMap(), "memo", emptyMap()))
  }

  @Test
  fun storedIdsOfAnotherFamilyProveNothingSoTheFileStays() {
    // The recording began under family "L"; the draft holds ids that another opening made.
    val stored = answers("""{"visits":[{"note":"a"},{"note":"new"}]}""")
    val r = LateClips.place(stored, mapOf("visits" to listOf("a", "n")), "OTHER", target("visits[1].memo", mapOf("visits" to "b")), "clip")
    assertEquals("not Gone: its entry may well be there", LateClips.ClipResult.Unproven, r)
    assertEquals(LateClips.ClipResult.Unproven,
      LateClips.place(stored, mapOf("visits" to listOf("a", "n")), null, target("visits[1].memo", mapOf("visits" to "b")), "clip"))
    assertEquals(LateClips.ClipResult.Unproven,
      LateClips.place(stored, mapOf("visits" to listOf("a", "n")), "L", target("visits[1].memo", mapOf("visits" to "b"), lineage = null), "clip"))
  }

  // The open form. Its ids have a family token; a recording knows the one it began under.

  private fun snap(text: String, ids: Map<String, List<String>>, lineage: String, changed: Boolean = false, loaded: Boolean = false) =
    FormSnapshot(response = answers(text), entryIds = ids, entryLineage = lineage, entriesChanged = changed, entryIdsLoaded = loaded)

  private fun counted(key: String, entry: String = "b") =
    target(key, mapOf("visits" to entry)).copy(entryCounts = mapOf("visits" to 2))

  @Test
  fun inTheOwnFamilyAnEntryIsFoundByIdAndOnlyThereCanItBeGone() {
    val t = counted("visits[1].memo")
    val gone = snap("""{"visits":[{"note":"a"},{"note":"new"}]}""", mapOf("visits" to listOf("a", "n")), "L")
    assertEquals(ClipPath.Gone, LateClips.resolveOpen(gone, t))
    val moved = snap("""{"visits":[{"note":"two"},{"note":"new"}]}""", mapOf("visits" to listOf("b", "n")), "L")
    assertEquals(ClipPath.At("visits[0].memo"), LateClips.resolveOpen(moved, t))
  }

  @Test
  fun theEverydayFlowAnEntryAddedInThisOpeningThenRecordedInIsPlaced() {
    // A new record: the form opened (family "L"), an entry was added, and the person recorded in it. Same opening, same family.
    val t = target("visits[0].memo", mapOf("visits" to "n1")).copy(entryCounts = mapOf("visits" to 1))
    val s = snap("""{"visits":[{"note":"x"}]}""", mapOf("visits" to listOf("n1")), "L", changed = true)
    assertEquals(ClipPath.At("visits[0].memo"), LateClips.resolveOpen(s, t))
  }

  @Test
  fun removingAnEarlierEntryDuringTheRecordingMovesTheClipWithItsEntry() {
    val t = target("visits[1].memo", mapOf("visits" to "b")).copy(entryCounts = mapOf("visits" to 2))
    val s = snap("""{"visits":[{"note":"two"}]}""", mapOf("visits" to listOf("b")), "L", changed = true)
    assertEquals(ClipPath.At("visits[0].memo"), LateClips.resolveOpen(s, t))
  }

  @Test
  fun anotherFamilyNeverCallsAnEntryGoneAndPlacesByPositionOnlyWhenNothingMoved() {
    // The edit was never changed, so nothing was stored: the reopened form's ids are another family's.
    val t = counted("visits[1].memo")
    val same = snap("""{"visits":[{"note":"a"},{"note":"b"}]}""", mapOf("visits" to listOf("x", "y")), "M")
    assertEquals(ClipPath.At("visits[1].memo"), LateClips.resolveOpen(same, t))
    val fewer = snap("""{"visits":[{"note":"a"}]}""", mapOf("visits" to listOf("x")), "M")
    assertEquals(ClipPath.Unproven, LateClips.resolveOpen(fewer, t))
    // One entry removed and another added in this opening: the count is the same again, and that proves nothing.
    val swapped = snap("""{"visits":[{"note":"a"},{"note":"new"}]}""", mapOf("visits" to listOf("x", "z")), "M", changed = true)
    assertEquals(ClipPath.Unproven, LateClips.resolveOpen(swapped, t))
    // A recording with ids but no counts cannot be checked by position; one with no family has nothing to compare.
    assertEquals(ClipPath.Unproven, LateClips.resolveOpen(same, target("visits[1].memo", mapOf("visits" to "b"))))
    assertEquals(ClipPath.At("visits[1].memo"), LateClips.resolveOpen(same, counted("visits[1].memo").copy(entryLineage = null)))
  }

  @Test
  fun threeOpeningsNeverDeleteAClipWhoseEntryIsStillThere() {
    // A: the recording began under family "A" in entry "b". B changed the record and stored its own ids ("B"). C loaded them.
    // Entry 2 is still there, but position proves nothing once an earlier opening saved: the file is kept, not deleted.
    val t = counted("visits[1].memo").copy(entryLineage = "A")
    val c = snap("""{"visits":[{"note":"a"},{"note":"b"}]}""", mapOf("visits" to listOf("y1", "y2")), "B", loaded = true)
    assertEquals(ClipPath.Unproven, LateClips.resolveOpen(c, t))
    // With the form closed, the draft holds B's ids: the file is kept too.
    val stored = answers("""{"visits":[{"note":"a"},{"note":"b"}]}""")
    assertEquals(LateClips.ClipResult.Unproven, LateClips.place(stored, mapOf("visits" to listOf("y1", "y2")), "B", t, "clip"))
  }

  @Test
  fun aMiddleOpeningThatSwappedAnEntryAndSavedNeverLetsALaterOnePlaceByPosition() {
    // B removed entry "a" and added a new one (the count is still 2) and saved. C loaded B's family: position would put the
    // clip, which began in "b" of A, into whatever is second now.
    val t = counted("visits[1].memo").copy(entryLineage = "A")
    val c = snap("""{"visits":[{"note":"b"},{"note":"new"}]}""", mapOf("visits" to listOf("y1", "y2")), "B", loaded = true)
    assertEquals(ClipPath.Unproven, LateClips.resolveOpen(c, t))
  }

  @Test
  fun aTargetMadeWithoutIdsKeepsItsKeyInTheOpenForm() {
    val t = target("visits[1].memo", emptyMap())
    assertEquals(ClipPath.At("visits[1].memo"), LateClips.resolveOpen(snap(two, emptyMap(), ""), t))
  }
}
