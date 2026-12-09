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
    // A capture is safe to repeat. If the first never comes back, say which step stalled
    // instead of letting the whole test sit until its 4 minute timeout (#1000).
    try {
      shell("screencap -p $DIR/$safe.png", withinMs = 60_000)
    } catch (e: IllegalStateException) {
      shell("screencap -p $DIR/$safe.png", withinMs = 60_000)
    }
  }

  private fun shell(command: String, withinMs: Long = 0) {
    val automation = InstrumentationRegistry.getInstrumentation().uiAutomation
    val run = {
      // Reading to the end waits for the command to finish.
      ParcelFileDescriptor.AutoCloseInputStream(automation.executeShellCommand(command)).use { it.readBytes() }
    }
    if (withinMs <= 0) {
      run()
      return
    }
    var failure: Throwable? = null
    val worker = Thread { try { run() } catch (t: Throwable) { failure = t } }
    worker.start()
    worker.join(withinMs)
    check(!worker.isAlive) { "shell command \"$command\" did not finish within $withinMs ms" }
    failure?.let { throw it }
  }
}
