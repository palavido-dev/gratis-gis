// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RecordsInViewTest {

  private fun square(w: Double, s: Double, e: Double, n: Double) =
    ViewArea(listOf(LatLon(n, w), LatLon(n, e), LatLon(s, e), LatLon(s, w)))

  private fun point(id: String, lon: Double, lat: Double, props: String = """{"_global_id":"$id"}""") =
    """{"type":"Feature","geometry":{"type":"Point","coordinates":[$lon,$lat]},"properties":$props}"""

  private fun titleOf(p: JsonObject): String? = (p["name"] as? JsonPrimitive)?.content

  private fun rec(text: String, fields: String? = null): ViewRecord {
    val f = RecordsInView.index("L", listOf(text)).single()
    return RecordsInView.record(f, "dl", "k", fields, "Hydrants", ::titleOf)!!
  }

  @Test
  fun extrasOfGivesTheFirstAnswersUnderTheTitleInFieldOrder() {
    val props = JsonObject(mapOf("name" to JsonPrimitive("T-0021"), "species" to JsonPrimitive("Eastern redbud"), "tag" to JsonPrimitive("TRE1"), "_x" to JsonPrimitive("hidden")))
    val fields = """[{"name":"name","label":"Name"},{"name":"tag","label":"Tag number"},{"name":"species","label":"Species"}]"""
    assertEquals(listOf("Tag number: TRE1", "Species: Eastern redbud"), RecordsInView.extrasOf(props, fields, "T-0021"))
  }

  @Test
  fun aPointInsideTheViewIsInAndOneOutsideIsNot() {
    val area = square(-81.7, 38.3, -81.6, 38.4)
    val index = RecordsInView.index(
      "L",
      listOf(point("a", -81.65, 38.35), point("b", -80.0, 38.35), point("c", -81.65, 39.0)),
    )
    val found = RecordsInView.inView(index, area, area.center)
    assertEquals(listOf("a"), found.features.map { it.globalId })
    assertEquals(1, found.total)
  }

  @Test
  fun aLineCrossingTheViewIsInEvenWithNoVertexInside() {
    val area = square(-81.7, 38.3, -81.6, 38.4)
    val line = """{"type":"Feature","geometry":{"type":"LineString","coordinates":[[-82.0,38.35],[-81.0,38.35]]},"properties":{"_global_id":"l"}}"""
    val found = RecordsInView.inView(RecordsInView.index("L", listOf(line)), area, area.center)
    assertEquals(1, found.total)
  }

  @Test
  fun aRotatedViewDoesNotTakeInTheCornersOfItsEnvelope() {
    // A diamond: the box around it reaches (1, 1), but that corner is outside the diamond itself.
    val diamond = ViewArea(listOf(LatLon(1.0, 0.0), LatLon(0.0, 1.0), LatLon(-1.0, 0.0), LatLon(0.0, -1.0)))
    assertTrue(diamond.intersects(0.1, 0.1, 0.1, 0.1))
    assertFalse(diamond.intersects(0.9, 0.9, 0.9, 0.9))
    assertTrue(diamond.intersects(0.4, 0.4, 2.0, 2.0))
  }

  @Test
  fun moreThanTheLimitKeepsTheNearestAndStillCountsAll() {
    val area = square(0.0, 0.0, 1.0, 1.0)
    val index = RecordsInView.index("L", (0 until 10).map { point("p$it", 0.05 * it + 0.01, 0.5) })
    val found = RecordsInView.inView(index, area, LatLon(0.5, 0.01), limit = 3)
    assertEquals(10, found.total)
    assertEquals(listOf("p0", "p1", "p2"), found.features.map { it.globalId })
  }

  @Test
  fun aFeatureWithNoGeometryOrNoIdIsLeftOutOfTheIndex() {
    val noGeom = """{"type":"Feature","geometry":null,"properties":{"_global_id":"x"}}"""
    val noId = """{"type":"Feature","geometry":{"type":"Point","coordinates":[1,1]},"properties":{}}"""
    assertTrue(RecordsInView.index("L", listOf(noGeom, noId, "not json")).isEmpty())
  }

  @Test
  fun aRowIsTitledByItsNameAndShowsTwoMoreAnswersInFieldOrder() {
    val fields = """[{"name":"status","label":"Status"},{"name":"name","label":"Name"},{"name":"size","label":"Size"},{"name":"owner","label":"Owner"}]"""
    val r = rec(point("a", 1.0, 1.0, """{"_global_id":"a","name":"H-12","owner":"City","size":"6 in","status":"Active"}"""), fields)
    assertEquals("H-12", r.title)
    assertEquals(listOf("Status: Active", "Size: 6 in"), r.extras)
  }

  @Test
  fun aRecordWithNoNameIsCalledByItsLayer() {
    val r = rec(point("a", 1.0, 1.0, """{"_global_id":"a","size":"6 in"}"""))
    assertEquals("Hydrants", r.title)
  }

  @Test
  fun idsInternalColumnsAndEmptyAnswersAreNotShown() {
    val r = rec(
      point("a", 1.0, 1.0, """{"_global_id":"a","name":"X","parent":"3f2b8c1e-1111-4222-8333-444455556666","note":"  ","_edited_by":"me","size":7,"ok":true}"""),
    )
    assertEquals(listOf("ok: Yes", "size: 7"), r.extras)
  }

  @Test
  fun aDateShowsAsItsDay() {
    val r = rec(point("a", 1.0, 1.0, """{"_global_id":"a","name":"X","seen":"2026-12-09T14:30:00Z"}"""))
    assertEquals(listOf("seen: 2026-12-09"), r.extras)
  }

  @Test
  fun searchNeedsEveryWordAndIgnoresCase() {
    val a = rec(point("a", 1.0, 1.0, """{"_global_id":"a","name":"Mill Creek outfall","status":"Active"}"""))
    val b = rec(point("b", 1.0, 1.0, """{"_global_id":"b","name":"Oak St inlet","status":"Active"}"""))
    assertEquals(listOf("a"), RecordsInView.search(listOf(a, b), "creek ACTIVE").map { it.globalId })
    assertEquals(2, RecordsInView.search(listOf(a, b), "  ").size)
    assertTrue(RecordsInView.search(listOf(a, b), "creek inlet").isEmpty())
  }

  @Test
  fun sortsByDistanceEditedTitleAndField() {
    val a = rec(point("a", 1.0, 1.0, """{"_global_id":"a","name":"Bravo","size":10,"_edited_at":"2026-12-01T10:00:00Z"}"""))
    val b = rec(point("b", 1.0, 1.0, """{"_global_id":"b","name":"alpha","size":9,"_edited_at":"2026-12-05T10:00:00Z"}"""))
    val c = rec(point("c", 1.0, 1.0, """{"_global_id":"c","name":"Charlie"}"""))
    val dist = mapOf("a" to 5.0, "b" to 9.0, "c" to 1.0)
    fun ids(s: ViewSort) = RecordsInView.sorted(listOf(a, b, c), s) { dist.getValue(it.globalId) }.map { it.globalId }
    assertEquals(listOf("c", "a", "b"), ids(ViewSort.Distance))
    assertEquals(listOf("b", "a", "c"), ids(ViewSort.Edited))
    assertEquals(listOf("b", "a", "c"), ids(ViewSort.Title))
    // Numbers sort as numbers (9 before 10), and a record without the field goes last.
    assertEquals(listOf("b", "a", "c"), ids(ViewSort.Field("size")))
  }

  @Test
  fun groupsFollowTheLayerOrderAndKeepRowOrder() {
    val a = rec(point("a", 1.0, 1.0)).copy(layerId = "two")
    val b = rec(point("b", 1.0, 1.0)).copy(layerId = "one")
    val c = rec(point("c", 1.0, 1.0)).copy(layerId = "two")
    val groups = RecordsInView.grouped(listOf(a, b, c), listOf("one", "two"))
    assertEquals(listOf("one", "two"), groups.map { it.first })
    assertEquals(listOf("a", "c"), groups[1].second.map { it.globalId })
  }

  @Test
  fun sortableFieldsAreTheDeclaredOnesWithoutInternalColumns() {
    val one = """[{"name":"name","label":"Name"},{"name":"_edited_at"}]"""
    val two = """[{"name":"name","label":"Name"},{"name":"size","label":"Size"}]"""
    assertEquals(listOf("name" to "Name", "size" to "Size"), RecordsInView.sortableFields(listOf(one, two, null)))
  }

  @Test
  fun aSortSurvivesBeingSavedAsText() {
    for (s in listOf(ViewSort.Distance, ViewSort.Edited, ViewSort.Title, ViewSort.Field("pipe_size"))) {
      assertEquals(s, ViewSort.decode(ViewSort.encode(s)))
    }
    assertEquals(ViewSort.Distance, ViewSort.decode(null))
    assertNull(rec(point("a", 1.0, 1.0)).edited)
  }

  @Test
  fun aFormsQuestionsAreTheFieldsAndAStrayKeyIsNeverShown() {
    val schema = """{"questions":[{"id":"issue","type":"select-one","label":"Issue type"},{"id":"photos","type":"photo","label":"Photos"},
      {"id":"g","type":"group","children":[{"id":"sev","type":"text","label":"Severity"}]},
      {"id":"rep","type":"group","repeat":{"min":0},"children":[{"id":"inner","type":"text","label":"Inner"}]},{"id":"n","type":"note","label":"Note"}]}"""
    val fields = RecordsInView.formFields(schema)!!
    assertEquals(listOf("issue" to "Issue type", "sev" to "Severity"), RecordsInView.declaredFields(fields))
    val r = rec(point("a", 1.0, 1.0, props = """{"_global_id":"a","name":"washout","submitted_at":"2026-06-02","schema_version":"3","issue":"Road washout","sev":"High"}"""), fields)
    assertEquals(listOf("Issue type: Road washout", "Severity: High"), r.extras)
    assertEquals(null, RecordsInView.formFields("""{"questions":[{"id":"n","type":"note"}]}"""))
  }
}
