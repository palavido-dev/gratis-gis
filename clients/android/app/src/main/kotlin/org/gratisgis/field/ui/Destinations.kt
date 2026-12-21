// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui

import androidx.navigation3.runtime.NavKey
import kotlinx.serialization.Serializable
import org.gratisgis.field.feature.camera.PhotoTarget

/**
 * Every place the app can be, as Navigation 3 back stack keys. [Main]
 * is the tab host and always sits at the bottom; the rest are pushed on
 * top of it. Keys with no arguments are `data object`s for now: the
 * brief that builds a screen turns its key into a `data class` with the
 * ids it needs (a collection id, a feature global id) and adds the
 * argument where it pushes the key.
 */
@Serializable
data object Main : NavKey

/** 1c-ish: one collection's page (download, open on the map, drafts). The form is not a destination: it opens over the map. */
@Serializable
data class CollectionDestination(val collectionId: String, val showDrafts: Boolean = false) : NavKey

/**
 * A form-first collection's form, full screen with no map: a new record on a table, or a draft of one
 * ([draftId]) being resumed. Submitting queues the record like any other; backing out keeps it as a draft.
 */
@Serializable
data class FormEntryDestination(
  val collectionId: String,
  val dataLayerId: String,
  val layerKey: String,
  val draftId: String? = null,
  /** A related record added from its parent's details: the parent's global id, which the record's key column is set to. */
  val parentId: String? = null,
  /** The parent's title, for the "For …" banner over the form. */
  val parentTitle: String? = null,
) : NavKey

/**
 * 1j: the camera, for one form question of one feature. Built by A1.
 * The photos come back through the `PhotoResultHolder`, keyed by
 * [questionKey], not through this key.
 */
@Serializable
data class CameraDestination(
  val collectionId: String,
  val dataLayerId: String,
  val layerKey: String,
  val globalId: String,
  val questionKey: String,
  val stamp: Boolean = false,
) : NavKey {
  fun toTarget() = PhotoTarget(collectionId, dataLayerId, layerKey, globalId, questionKey, stamp)

  companion object {
    fun from(target: PhotoTarget) = CameraDestination(
      target.collectionId, target.dataLayerId, target.layerKey, target.globalId, target.questionKey, target.stamp,
    )
  }
}

/** 1h: feature details. Built by M3. */
@Serializable
data object FeatureDetailsDestination : NavKey

/** 1c: one collection's offline areas. Built by O2. */
@Serializable
data class OfflineAreasDestination(val collectionId: String) : NavKey

/** 1k: location and instruments: the external receiver, the track log, recent tracks. Built by G1. */
@Serializable
data object LocationInstrumentsDestination : NavKey

/** 1l: account and storage. Built by O2. */
@Serializable
data object AccountDestination : NavKey

/** The outbox: what is queued on this device. Opened from the Collections header. */
@Serializable
data object OutboxDestination : NavKey

/**
 * What the home of the app shows: the Collections list, or the map of the
 * collection that was opened from it. There is no tab bar; the map's back
 * arrow (and the system Back) return to the list.
 */
enum class HomeSurface { Collections, Map }

/** A form-only collection's list of what this phone submitted in the last two weeks, newest first, grouped by day. */
@Serializable
data class SubmissionsDestination(val collectionId: String) : NavKey

/** One submitted record of a form-only collection, opened to view (or edit, within the collection's rules). */
@Serializable
data class SubmissionDestination(
  val collectionId: String,
  val dataLayerId: String,
  val layerKey: String,
  val globalId: String,
) : NavKey

/** Tap mode: one collection's board of tap buttons. One tap saves a point at the GPS fix with the button's presets. */
@Serializable
data class TapDestination(val collectionId: String) : NavKey

/** The utility networks the signed-in person can open, or that are kept on this phone. */
@Serializable
data object NetworksDestination : NavKey

/** One utility network: loads it onto the phone, then traces on its map. */
@Serializable
data class NetworkDestination(val networkId: String, val title: String, val collectionId: String? = null, val layers: List<String> = emptyList()) : NavKey
