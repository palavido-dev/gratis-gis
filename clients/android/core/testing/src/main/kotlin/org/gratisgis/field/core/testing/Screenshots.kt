// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.testing

import android.os.ParcelFileDescriptor
import androidx.test.platform.app.InstrumentationRegistry

/**
 * Saves what is on the emulator screen as a PNG for the CI job to
 * collect and upload. The file lands in [DIR] through the shell user,
 * so it survives Gradle uninstalling the app after the run. Call after
 * `waitForIdle()` so the frame is settled.
 */
object Screenshots {
  const val DIR = "/data/local/tmp/gratisgis-screenshots"

  fun captureScreen(name: String) {
    val safe = name.replace(Regex("[^A-Za-z0-9._-]"), "_")
    shell("mkdir -p $DIR")
    shell("screencap -p $DIR/$safe.png")
  }

  private fun shell(command: String) {
    val automation = InstrumentationRegistry.getInstrumentation().uiAutomation
    // Reading to the end waits for the command to finish.
    ParcelFileDescriptor.AutoCloseInputStream(automation.executeShellCommand(command)).use { it.readBytes() }
  }
}
