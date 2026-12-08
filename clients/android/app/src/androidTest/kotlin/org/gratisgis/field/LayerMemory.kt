// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.test.core.app.ApplicationProvider

/** The map remembers layers switched off; tests that toggle layers start (and leave) with that memory empty. */
fun clearLayerMemory() {
  ApplicationProvider.getApplicationContext<FieldApplication>()
    .getSharedPreferences("gratisgis.field.layers", android.content.Context.MODE_PRIVATE).edit().clear().commit()
}
