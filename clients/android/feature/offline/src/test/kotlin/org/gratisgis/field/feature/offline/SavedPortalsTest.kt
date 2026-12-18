// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.offline

import org.junit.Test
import org.junit.Assert.assertEquals

class SavedPortalsTest {
  @Test fun newestFirstAndNoDuplicates() {
    var l = SavedPortals.remember(emptyList(), "https://a.example.org/", "A", "ann", 1)
    l = SavedPortals.remember(l, "https://b.example.org", "B", "ann", 2)
    l = SavedPortals.remember(l, "HTTPS://A.example.org", null, null, 3)
    assertEquals(listOf("https://A.example.org".lowercase(), "https://b.example.org"), l.map { it.url.lowercase() })
    assertEquals("A", l[0].name)
    assertEquals("ann", l[0].username)
  }

  @Test fun forgetAndRoundTrip() {
    val l = SavedPortals.remember(SavedPortals.remember(emptyList(), "https://a.org", "A", "x", 1), "https://b.org", "B", "y", 2)
    assertEquals(l, SavedPortals.decode(SavedPortals.encode(l)))
    assertEquals(listOf("https://b.org"), SavedPortals.forget(l, "https://a.org/").map { it.url })
    assertEquals(emptyList<SavedPortal>(), SavedPortals.decode("not json"))
  }

  @Test fun capsTheList() {
    var l = emptyList<SavedPortal>()
    for (i in 1..20) l = SavedPortals.remember(l, "https://p$i.org", null, null, i.toLong())
    assertEquals(SavedPortals.MAX, l.size)
    assertEquals("https://p20.org", l[0].url)
  }
}
