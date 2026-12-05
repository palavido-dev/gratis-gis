// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

/**
 * Keeps the app's process and the device's location updates alive while streaming, so locking
 * the phone does not end it. The app supplies one that runs a foreground service; the default does nothing.
 * [start] is only called from a tap in the visible app, which is what lets a location service start.
 */
interface StreamKeepAlive {
  fun start()
  fun stop()

  object None : StreamKeepAlive {
    override fun start() = Unit
    override fun stop() = Unit
  }
}
