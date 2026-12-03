// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.device.gnss

import org.gratisgis.field.core.engine.FieldEngine
import java.io.File

/** The recorded NMEA logs and the real engine bundle, both read from the checkout. */
object Fixtures {
  private val dir = File(System.getProperty("gratisgis.nmeaFixtures") ?: error("gratisgis.nmeaFixtures not set; run through Gradle"))
  private val bundle = File(System.getProperty("gratisgis.fieldEngine.bundle") ?: error("gratisgis.fieldEngine.bundle not set; run through Gradle"))

  fun bytes(name: String): ByteArray = File(dir, name).readBytes()

  fun lines(name: String): List<String> = File(dir, name).readText().split('\n').map { it.trim() }

  suspend fun engine(): FieldEngine {
    check(bundle.isFile) { "Run `pnpm -C packages/field-engine build` first: ${bundle.absolutePath} is missing." }
    return FieldEngine.fromSource(bundle.readText(), expectedSha256 = null)
  }

  suspend fun decoder(): NmeaDecoder = EngineNmeaDecoder(engine())

  /** 2026-12-03 10:16:00 UTC, a minute into the walk log. */
  const val WALK_NOW = 1_796_292_960_000L
}
