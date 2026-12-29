// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class LayerFormBindingTest {
  private fun data(text: String) = Json.parseToJsonElement(text).jsonObject

  @Test
  fun aBindingByKeyAloneAppliesAsBefore() {
    val d = data("""{"formBindings":{"sites":{"formItemId":"f-key"}}}""")
    assertEquals("f-key", LayerFormBinding.boundFormItemId(d, "dl1", "sites"))
    assertNull(LayerFormBinding.boundFormItemId(d, "dl1", "other"))
  }

  @Test
  fun aLayersOwnEntryWinsOverTheKey() {
    val d = data("""{"formBindings":{"sites":{"formItemId":"f-key"}},"layerForms":{"dl1|sites":{"formItemId":"f-own"}}}""")
    assertEquals("f-own", LayerFormBinding.boundFormItemId(d, "dl1", "sites"))
  }

  @Test
  fun aNullEntryMeansNoCustomFormAndDoesNotFallBack() {
    val d = data("""{"formBindings":{"sites":{"formItemId":"f-key"}},"layerForms":{"dl1|sites":{"formItemId":null}}}""")
    assertNull(LayerFormBinding.boundFormItemId(d, "dl1", "sites"))
  }

  @Test
  fun twoLayersWithOneKeyGetTheirOwnForms() {
    val d = data("""{"formBindings":{"sites":{"formItemId":"f-key"}},"layerForms":{"dl1|sites":{"formItemId":"f-one"}}}""")
    assertEquals("f-one", LayerFormBinding.boundFormItemId(d, "dl1", "sites"))
    // The layer with no entry of its own keeps the shared key binding.
    assertEquals("f-key", LayerFormBinding.boundFormItemId(d, "dl2", "sites"))
    // With no key binding at all, it has no custom form.
    assertNull(LayerFormBinding.boundFormItemId(data("""{"layerForms":{"dl1|sites":{"formItemId":"f-one"}}}"""), "dl2", "sites"))
  }

  @Test
  fun aRelatedChildLayerIsFoundByItsOwnItemAndKey() {
    val d = data("""{"layerForms":{"dl1|visits":{"formItemId":"f-visit"}}}""")
    assertEquals("f-visit", LayerFormBinding.boundFormItemId(d, "dl1", "visits"))
    assertNull(LayerFormBinding.boundFormItemId(d, "dl1", "sites"))
  }

  @Test
  fun anEmptyOrNonTextIdCountsAsNone() {
    assertNull(LayerFormBinding.boundFormItemId(data("""{"layerForms":{"dl1|a":{"formItemId":""}}}"""), "dl1", "a"))
    assertNull(LayerFormBinding.boundFormItemId(data("""{"layerForms":{"dl1|a":{"formItemId":7}}}"""), "dl1", "a"))
    assertNull(LayerFormBinding.boundFormItemId(data("""{"formBindings":{"a":{"formItemId":""}}}"""), "dl1", "a"))
    assertNull(LayerFormBinding.boundFormItemId(null, "dl1", "a"))
  }
}
