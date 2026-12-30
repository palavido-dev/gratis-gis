// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class PickNamesTest {
  @get:Rule val folder = TemporaryFolder()

  private fun names() = PickNames(File(folder.root, "pick-names.json"))
  private val pick = PickAnswer.Pick("item", "layer", "f1")

  @Test
  fun aNameKeptIsFoundAgainByThePersonWhoPickedIt() {
    val n = names()
    assertNull(n.recall("a", pick))
    n.remember("a", pick, "Main valve")
    assertEquals("Main valve", n.recall("a", pick))
    // Another instance reads the same file (the app was restarted).
    assertEquals("Main valve", names().recall("a", pick))
  }

  @Test
  fun anotherAccountNeverSeesTheName() {
    val n = names()
    n.remember("a", pick, "Main valve")
    assertNull(n.recall("b", pick))
    assertNull(n.recall("a", PickAnswer.Pick("item", "layer", "f2")))
  }

  @Test
  fun aNameIsDroppedWhenAccessIsLostAndAllOfThemOnSignOut() {
    val n = names()
    n.remember("a", pick, "Main valve")
    n.remember("a", PickAnswer.Pick("item", "layer", "f2"), "Hydrant")
    n.forget("a", pick)
    assertNull(n.recall("a", pick))
    assertEquals("Hydrant", n.recall("a", PickAnswer.Pick("item", "layer", "f2")))
    n.clear()
    assertNull(n.recall("a", PickAnswer.Pick("item", "layer", "f2")))
    assertFalse(File(folder.root, "pick-names.json").exists())
  }

  @Test
  fun onlyTheNewestNamesAreKeptAndBlankOnesNever() {
    val n = names()
    for (i in 1..PickNames.CAP + 5) n.remember("a", PickAnswer.Pick("item", "layer", "f$i"), "Name $i")
    assertNull(n.recall("a", PickAnswer.Pick("item", "layer", "f1")))
    assertEquals("Name ${PickNames.CAP + 5}", n.recall("a", PickAnswer.Pick("item", "layer", "f${PickNames.CAP + 5}")))
    n.remember("a", pick, "   ")
    assertNull(n.recall("a", pick))
  }

  @Test
  fun anUnreadableFileReadsAsNoNames() {
    File(folder.root, "pick-names.json").writeText("not json")
    assertNull(names().recall("a", pick))
    val n = names()
    n.remember("a", pick, "Main valve")
    assertEquals("Main valve", n.recall("a", pick))
  }
}
