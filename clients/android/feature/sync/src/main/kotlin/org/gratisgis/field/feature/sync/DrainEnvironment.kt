// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.BlobStore
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.engine.FieldEngine
import org.gratisgis.field.core.network.PortalClient

/** Everything one drain needs, resolved for the signed-in account. */
data class DrainContext(
  val db: FieldDatabase,
  val engine: FieldEngine,
  val portal: PortalClient,
  val scope: AccountScope,
  /** The captured photos, uploaded with the feature they belong to. */
  val blobs: BlobStore,
  /** Whether [scope] is still who is signed in; checked before each row is sent. */
  val sessionMatches: (AccountScope) -> Boolean = { true },
)

/**
 * How the background worker finds the database, engine, portal client
 * and account. WorkManager starts a worker in a process the user may
 * never have opened a screen in, so nothing here can come from a view
 * model. Returns null when nobody is signed in or no portal is known,
 * which the worker treats as "nothing to send".
 */
fun interface DrainEnvironment {
  suspend fun resolve(): DrainContext?
}

/** Where the application registers its [DrainEnvironment], in `onCreate`. */
object DrainHost {
  @Volatile
  var environment: DrainEnvironment? = null
}
