// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Test

class PictureRefsTest {
  @Test
  fun theFormsPicturesAreListedFromTheirQuestions() {
    val schema = Json.parseToJsonElement(
      """
      [{"type":"image-display","imageUrl":"https://x/1.png"},
       {"type":"group","children":[{"type":"image-choice","choices":[{"value":"a","imageUrl":"https://x/2.png"},{"value":"b","imageUrl":""},{"value":"c"}]}]},
       {"type":"text","imageUrl":"https://x/ignored.png"},
       {"type":"image-display","imageUrl":"https://x/1.png"},
       {"type":"image-hotspot","imageUrl":"https://x/3.png","maxPoints":2},
       {"type":"sketch","backgroundImageUrl":"https://x/4.png"}]
      """,
    )
    assertEquals(listOf("https://x/1.png", "https://x/2.png", "https://x/3.png", "https://x/4.png"), PictureRefs.fromQuestions(schema))
  }
}
