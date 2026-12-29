// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * A download gives each layer the form its collection bound to that layer. The fixture collection binds the form to the
 * points layer through its own `layerForms` entry, and says "no custom form" for the lines layer there while an older
 * binding by key would give it the form: the layer's own entry must win, so the lines layer gets none.
 */
@RunWith(AndroidJUnit4::class)
class LayerFormBindingDownloadTest {
  @get:Rule
  val compose = fieldEmptyComposeRule()

  private var scenario: ActivityScenario<MainActivity>? = null
  private val flow by lazy { FieldFlow(compose) }

  @After
  fun tearDown() {
    scenario?.close()
  }

  @Test
  fun eachLayerGetsItsOwnFormFromTheDownload() {
    FixtureSession.install(signedIn = true)
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    flow.download()
    val layers = runBlocking(Dispatchers.IO) { flow.app.db.layers().forCollection(flow.ids.COLLECTION) }
    assertEquals(flow.ids.FORM, layers.first { it.layerKey == "points" }.boundFormItemId)
    assertNull("its own entry says no custom form, whatever the older binding by key says", layers.first { it.layerKey == "lines" }.boundFormItemId)
    assertNull(layers.first { it.layerKey == "polygons" }.boundFormItemId)
  }
}
