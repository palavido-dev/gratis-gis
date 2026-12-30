// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui

/** The portal's version as it reports it, with a leading "v" only when it is a bare number such as "2.1.2" (the same as the iPhone app). */
fun portalVersionLabel(version: String): String =
  if (version.firstOrNull()?.isDigit() == true) "v$version" else version
