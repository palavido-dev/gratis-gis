// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.coroutines.runBlocking
import org.gratisgis.field.core.network.RuleListsAnswer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private class MemoryStore : RuleListStore {
  val rows = linkedMapOf<String, String>()
  override suspend fun get(key: String) = rows[key]
  override suspend fun put(key: String, json: String) { rows[key] = json }
  override suspend fun delete(key: String) { rows.remove(key) }
  override suspend fun withPrefix(prefix: String) = rows.filterKeys { it.startsWith(prefix) }.toList()
}

private class FakeApi(
  var answer: Map<String, Map<String, String?>>?,
  val lists: MutableMap<String, PickListFetch> = mutableMapOf(),
  var timeZone: String? = null,
) : RuleListApi {
  var fetched = 0
  override suspend fun ruleLists(dataLayerId: String, layerKey: String?) = answer?.let { RuleListsAnswer(it, timeZone) }
  override suspend fun pickList(id: String): PickListFetch { fetched++; return lists[id] ?: PickListFetch.Unavailable }
}

class DeviceRulesTest {
  private fun obj(s: String) = Json.parseToJsonElement(s).jsonObject

  private val species = obj(
    """{"version":1,"columns":[{"key":"common_name","label":"Common name"}],"entries":[
      {"code":"QUAG","label":"Quercus agrifolia","description":"Coastal woodland","values":{"common_name":"Coast live oak"}},
      {"code":"PLRA","label":"Platanus racemosa","values":{"common_name":"Western sycamore","__proto__":"x"}},
      {"code":"NONE","label":"No column"}]}""",
  )

  @Test
  fun buildsTheSourceRowsLikeTheConformanceCase() {
    val src = RuleLists.source("Species", species)
    assertEquals("Species", src["name"]!!.let { (it as JsonPrimitive).content })
    assertEquals(
      listOf("code", "label", "description", "common_name"),
      src["fields"]!!.jsonArray.map { (it.jsonObject["name"] as JsonPrimitive).content },
    )
    val rows = src["rows"]!!.jsonArray.map { it.jsonObject }
    assertEquals(obj("""{"code":"QUAG","label":"Quercus agrifolia","description":"Coastal woodland","common_name":"Coast live oak"}"""), rows[0])
    // An entry without a description has no description key; a missing column value is an empty string.
    assertEquals(obj("""{"code":"PLRA","label":"Platanus racemosa","common_name":"Western sycamore"}"""), rows[1])
    assertEquals(obj("""{"code":"NONE","label":"No column","common_name":""}"""), rows[2])
  }

  @Test
  fun keepsTwoLayersUsingOneNameApart() = runBlocking {
    val store = MemoryStore()
    val other = obj("""{"entries":[{"code":"X","label":"Other"}]}""")
    val api = FakeApi(
      mapOf("a" to mapOf("Species" to "p1"), "b" to mapOf("Species" to "p2")),
      mutableMapOf("p1" to PickListFetch.Found(species), "p2" to PickListFetch.Found(other)),
    )
    val sources = DeviceRuleSources(api, store)
    assertTrue(sources.refresh("dl", listOf("a", "b")).isEmpty())
    assertEquals(2, store.rows.size)
    assertTrue(RuleLists.key("dl", "a", "SPECIES") in store.rows)
    val offline = DeviceRuleSources(null, store)
    assertEquals(3, offline.load("dl", "a").sources.single().jsonObject["rows"]!!.jsonArray.size)
    assertEquals(1, offline.load("dl", "b").sources.single().jsonObject["rows"]!!.jsonArray.size)
  }

  @Test
  fun aNullFromTheServerDropsTheCopyForGood() = runBlocking {
    val store = MemoryStore()
    val api = FakeApi(mapOf("a" to mapOf("Species" to "p1")), mutableMapOf("p1" to PickListFetch.Found(species)))
    DeviceRuleSources(api, store).refresh("dl", listOf("a"))
    assertEquals(1, store.rows.size)
    api.answer = mapOf("a" to mapOf("Species" to null))
    DeviceRuleSources(api, store).refresh("dl", listOf("a"))
    assertTrue(store.rows.isEmpty())
    // Offline later, with the same store as it persisted: nothing comes back.
    assertEquals(JsonArray(emptyList()), DeviceRuleSources(null, store).load("dl", "a").sources)
  }

  @Test
  fun aRemapReplacesTheCopyAndASlowFetchKeepsIt() = runBlocking {
    val store = MemoryStore()
    val api = FakeApi(mapOf("a" to mapOf("Species" to "p1")), mutableMapOf("p1" to PickListFetch.Found(species)))
    DeviceRuleSources(api, store).refresh("dl", listOf("a"))
    val other = obj("""{"entries":[{"code":"X","label":"Other"}]}""")
    api.answer = mapOf("a" to mapOf("Species" to "p2"))
    api.lists["p2"] = PickListFetch.Found(other)
    DeviceRuleSources(api, store).refresh("dl", listOf("a"))
    val key = RuleLists.key("dl", "a", "Species")
    assertEquals(1, store.rows.size)
    assertEquals("p2", store.rows.getValue(key).let { obj(it)["pickListId"]!!.jsonPrimitive.content })
    // The list cannot be fetched this time: the cached copy stands.
    api.lists["p2"] = PickListFetch.Unavailable
    assertEquals(listOf("rule list p2"), DeviceRuleSources(api, store).refresh("dl", listOf("a")))
    assertEquals(1, store.rows.size)
    // The portal does not answer at all: nothing changes.
    api.answer = null
    DeviceRuleSources(api, store).refresh("dl", listOf("a"))
    assertEquals(1, store.rows.size)
  }

  @Test
  fun a403Or404SkipsTheRuleAndCachesNothing() = runBlocking {
    val store = MemoryStore()
    val api = FakeApi(mapOf("a" to mapOf("Species" to "p1")), mutableMapOf("p1" to PickListFetch.Gone))
    DeviceRuleSources(api, store).refresh("dl", listOf("a"))
    assertTrue(store.rows.isEmpty())
    // A copy cached earlier goes too, and does not return offline.
    api.lists["p1"] = PickListFetch.Found(species)
    DeviceRuleSources(api, store).refresh("dl", listOf("a"))
    api.lists["p1"] = PickListFetch.Gone
    DeviceRuleSources(api, store).refresh("dl", listOf("a"))
    assertNull(store.rows[RuleLists.key("dl", "a", "Species")])
  }

  @Test
  fun deviceRulesAreTheEnabledNonLinkRules() {
    val rules = Json.parseToJsonElement(
      """[{"id":"a","kind":"link"},{"id":"b","kind":"calculate"},{"id":"c","kind":"constraint","enabled":false},{"id":"d","kind":"constraint"}]""",
    )
    assertEquals(listOf("b", "d"), LayerRules.deviceRules(rules).map { (it["id"] as JsonPrimitive).content })
  }

  @Test
  fun aNameTheServerNoLongerListsIsDropped() = runBlocking {
    val store = MemoryStore()
    val api = FakeApi(
      mapOf("a" to mapOf("Species" to "p1", "Other" to "p1")),
      mutableMapOf("p1" to PickListFetch.Found(species)),
    )
    DeviceRuleSources(api, store).refresh("dl", listOf("a"))
    assertEquals(2, store.rows.size)
    api.answer = mapOf("a" to mapOf("species" to "p1"))
    DeviceRuleSources(api, store).refresh("dl", listOf("a"))
    assertEquals(listOf(RuleLists.key("dl", "a", "Species")), store.rows.keys.toList())
    // The layer lost its rules: nothing stays.
    api.answer = emptyMap()
    DeviceRuleSources(api, store).refresh("dl", listOf("a"))
    assertTrue(store.rows.isEmpty())
  }

  @Test
  fun aNullDescriptionIsKeptAsNull() {
    val data = obj("""{"entries":[{"code":"A","label":"A","description":null}]}""")
    val row = RuleLists.source("S", data)["rows"]!!.jsonArray.single().jsonObject
    assertEquals(setOf("code", "label", "description"), row.keys)
  }

  /** A stand-in for the engine: fills `common` from `species` when `common` is blank (fill if empty). */
  private fun fakeRun(): suspend (JsonObject) -> JsonObject? = { input ->
    val names = mapOf("QUAG" to "Coast live oak", "PLRA" to "Western sycamore")
    val sp = (input["species"] as? JsonPrimitive)?.content
    val have = input["common"]
    if (have == null && sp != null && sp in names) JsonObject(input + ("common" to JsonPrimitive(names.getValue(sp)))) else input
  }

  @Test
  fun liveFillRefillsWhenThePickChangesButNotOverATypedValue() = runBlocking {
    val live = LiveFill(setOf("common"), fakeRun())
    var rec = obj("""{"species":"QUAG"}""")
    var ch = live.changes(rec)
    assertEquals(mapOf<String, Any?>("common" to JsonPrimitive("Coast live oak")), ch)
    rec = JsonObject(rec + ch.mapValues { it.value!! })
    // Nothing more to change while the inputs stay.
    assertTrue(live.changes(rec).isEmpty())
    // A new pick: the value this function wrote counts as blank and is replaced.
    rec = JsonObject(rec + ("species" to JsonPrimitive("PLRA")))
    ch = live.changes(rec)
    assertEquals(JsonPrimitive("Western sycamore"), ch["common"])
    rec = JsonObject(rec + ch.mapValues { it.value!! })
    // The person types over it: kept when the pick changes again.
    rec = JsonObject(rec + ("common" to JsonPrimitive("My own name")))
    rec = JsonObject(rec + ("species" to JsonPrimitive("QUAG")))
    assertTrue(live.changes(rec).isEmpty())
  }

  @Test
  fun liveFillClearsAFilledValueWhenItsInputGoesAway() = runBlocking {
    val live = LiveFill(setOf("common"), fakeRun())
    var rec = obj("""{"species":"QUAG"}""")
    rec = JsonObject(rec + live.changes(rec).mapValues { it.value!! })
    rec = JsonObject(rec - "species")
    val ch = live.changes(rec)
    assertTrue(ch.containsKey("common") && ch["common"] == null)
  }

  @Test
  fun theOrgTimeZoneIsKeptPerDataLayerForOfflineUse() = runBlocking {
    val store = MemoryStore()
    // A layer with no pick list sources still teaches the zone.
    val api = FakeApi(mapOf("a" to emptyMap()), timeZone = "America/Los_Angeles")
    assertEquals("America/Los_Angeles", DeviceRuleSources(api, store).load("dl", "a").timeZone)
    // Offline later: the last zone stands. Another data layer has none.
    assertEquals("America/Los_Angeles", DeviceRuleSources(null, store).load("dl", "a").timeZone)
    assertNull(DeviceRuleSources(null, store).load("other", "a").timeZone)
    // A portal that sends no zone leaves the last one alone; a new zone replaces it.
    api.timeZone = null
    assertEquals("America/Los_Angeles", DeviceRuleSources(api, store).load("dl", "a").timeZone)
    // An empty zone is no zone: the last good one stands, as on the iPhone.
    api.timeZone = ""
    assertEquals("America/Los_Angeles", DeviceRuleSources(api, store).load("dl", "a").timeZone)
    api.timeZone = "UTC"
    assertEquals("UTC", DeviceRuleSources(api, store).load("dl", "a").timeZone)
    // A stored empty zone is read as none.
    store.put(RuleLists.timeZoneKey("empty"), "")
    assertNull(DeviceRuleSources(null, store).load("empty", "a").timeZone)
  }
}
