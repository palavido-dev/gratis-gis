// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.device.gnss

import android.content.Context

/** The chosen receiver, in app-private preferences. Not secret: a name and an address. */
class PrefsReceiverStore(context: Context) : ReceiverStore {
  private val prefs = context.applicationContext.getSharedPreferences("gratisgis.field.gnss", Context.MODE_PRIVATE)

  override var choice: ReceiverChoice?
    get() {
      val kind = prefs.getString("kind", null) ?: return null
      val address = prefs.getString("address", null) ?: return null
      return ReceiverChoice(kind, address, prefs.getString("name", address) ?: address, prefs.getInt("baud", ReceiverChoice.DEFAULT_BAUD))
    }
    set(value) {
      prefs.edit().apply {
        if (value == null) {
          remove("kind").remove("address").remove("name").remove("baud")
        } else {
          putString("kind", value.kind).putString("address", value.address).putString("name", value.name).putInt("baud", value.baudRate)
        }
      }.apply()
    }
}
