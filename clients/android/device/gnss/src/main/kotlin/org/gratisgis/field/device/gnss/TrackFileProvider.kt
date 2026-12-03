// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.device.gnss

import androidx.core.content.FileProvider

/**
 * A FileProvider of our own for GPX exports. Android's manifest merger
 * keys providers by class name, so two modules that both declare the
 * stock FileProvider collide; a subclass gives this one its own entry.
 */
class TrackFileProvider : FileProvider()
