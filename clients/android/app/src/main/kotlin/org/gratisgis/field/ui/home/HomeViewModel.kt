// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.home

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import io.ktor.http.Url
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.core.database.CollectionEntity
import org.gratisgis.field.core.network.ItemSummary
import org.gratisgis.field.feature.sync.CollectionEntry
import org.gratisgis.field.feature.sync.CollectionFieldAccess
import org.gratisgis.field.feature.sync.CollectionEntryRules
import org.gratisgis.field.core.network.PortalError
import org.gratisgis.field.core.network.PortalClient
import org.gratisgis.field.core.network.PortalInfo
import org.gratisgis.field.feature.auth.AuthLauncher
import org.gratisgis.field.feature.auth.SignInAddress
import org.gratisgis.field.feature.auth.SignInException
import org.gratisgis.field.feature.auth.SignInTrust

/**
 * The hosts the person is asked about before a sign-in at a sign-in server this phone has not used for this portal.
 * [fromLink]: the address came from a link or QR code for a portal this phone has not used before, with nothing else to show.
 */
data class IssuerConfirm(val portalHost: String, val issuerHost: String, val apiHost: String?, val fromLink: Boolean = false)

/**
 * Connect to a portal, sign in, list data_collection items.
 *
 * The network catalogue is merged with Room's offline cache so a
 * force-stop / airplane-mode cold start still shows deployments the
 * device already downloaded (with drafts and basemap packages intact).
 * Only the signed-in account's copies on this portal are shown; signed
 * out, the list is empty. The rows stay in Room for when that account
 * signs in again.
 */
data class HomeState(
  val portalUrl: String,
  /** Unsent work held after the portal removed an account, one entry per account, shown on the sign-in screen until the person is done with it. */
  val held: List<org.gratisgis.field.feature.offline.HeldWork> = emptyList(),
  /** Set while a managed address is waiting for unsent work on the old portal to go out. The app shows a blocking notice. */
  val pendingSwitch: PendingSwitch? = null,
  /** True when the organization fixes the portal address; the address box is then read-only. */
  val portalLocked: Boolean = false,
  /** Portals signed in to before on this phone, newest first. */
  val savedPortals: List<org.gratisgis.field.feature.offline.SavedPortal> = emptyList(),
  val portal: PortalInfo? = null,
  val busy: Boolean = false,
  val signedInAs: String? = null,
  /** A different person signed in over open screens: the activity starts again so none of their view models carry on. */
  val restartForNewPerson: Boolean = false,
  val collections: List<ItemSummary> = emptyList(),
  /** The sharing groups the person is in that hold collections, for the group chips. */
  val groups: List<org.gratisgis.field.core.network.CollectionGroup> = emptyList(),
  /** Collection ids that have a Room download (offline-ready). */
  val downloadedIds: Set<String> = emptySet(),
  /** Draft counts keyed by collection id (from Room). */
  val draftCounts: Map<String, Int> = emptyMap(),
  /** The collection whose screen is open, or null for the list. */
  val selected: ItemSummary? = null,
  val engineVersion: Int? = null,
  val engineError: String? = null,
  val error: String? = null,
  /** Set when the sign-in server is new for this portal: the person confirms both hosts before the browser opens. */
  val confirmIssuer: IssuerConfirm? = null,
  /** True when the list is Room-only because the network call failed. */
  val offlineCatalogue: Boolean = false,
  /** True when a refresh failed and the last good list (portal rows included) was kept instead of the Room-only one. */
  val keptLastList: Boolean = false,
  /** True when the portal refused the sign-in on the last refresh, so the person must sign in again. */
  val signInAgain: Boolean = false,
  /** A collection link that is waiting for sign-in or for the list to load (#1815). */
  val pendingLink: CollectionLink? = null,
  /** The linked collection found on the list: the shell opens it once and clears this. */
  val linkOpen: ItemSummary? = null,
)

/**
 * What the list shows after a refresh failed. A list already on screen is never replaced by the poorer Room-only one
 * (that dropped every collection that is not downloaded until the next good refresh): it stays, with a notice that the
 * portal could not be reached, or the sign-in notice when the portal refused the sign-in. With nothing on screen the
 * Room copies are shown, as before.
 */
internal fun HomeState.afterFailedRefresh(
  roomCollections: List<ItemSummary>,
  downloadedIds: Set<String>,
  draftCounts: Map<String, Int>,
  networkError: String?,
  authFailed: Boolean,
): HomeState {
  val keep = collections.isNotEmpty()
  return copy(
    collections = if (keep) collections else roomCollections,
    downloadedIds = downloadedIds,
    draftCounts = draftCounts,
    offlineCatalogue = if (keep) !authFailed else roomCollections.isNotEmpty(),
    keptLastList = keep && !authFailed,
    signInAgain = authFailed,
    error = if (authFailed) null else if (keep) null else networkError,
  )
}

/** The notice shown while the phone waits to move to the portal device management now requires. */
data class PendingSwitch(
  val newHost: String,
  val oldHost: String,
  val waiting: Int,
  val drafts: Int,
  val unreachable: Boolean,
  val needsSignIn: Boolean,
  /** The person closed the notice. It comes back on the next resume. */
  val dismissed: Boolean = false,
  /** The "switch anyway" confirmation is up. */
  val confirming: Boolean = false,
)

class HomeViewModel(application: Application) : AndroidViewModel(application) {

  private val app get() = getApplication<Application>() as FieldApplication
  private val json = Json { ignoreUnknownKeys = true }

  /** Map pictures and the catalogue's tags, kept on the phone for the Collections list. */
  val previews = CollectionPreviews(application.filesDir)

  private val _state = MutableStateFlow(HomeState(portalUrl = app.settings.portalUrl, savedPortals = org.gratisgis.field.feature.offline.SavedPortals.decode(app.settings.savedPortalsJson)))

  /** Whose list is on screen, so a list never outlives a change of account. */
  private var shownFor: org.gratisgis.field.core.database.AccountScope? = null
  val state: StateFlow<HomeState> = _state

  init {
    applyManagedConfig()
    viewModelScope.launch {
      app.providerSignInEnded.collect { ended ->
        if (!ended) return@collect
        app.providerSignInEnded.value = false
        _state.update { it.copy(signedInAs = null, error = app.getString(org.gratisgis.field.R.string.signin_provider_ended)) }
      }
    }
    viewModelScope.launch { app.heldWork.collect { h -> _state.update { it.copy(held = h.filter { x -> !x.dismissed }) } } }
    viewModelScope.launch {
      try {
        _state.update { it.copy(engineVersion = app.engine.await().info.engineVersion) }
      } catch (t: Throwable) {
        _state.update { it.copy(engineError = t.message ?: t.toString()) }
      }
    }
    // A previous session: restore the cached portal and list straight
    // away. Discovery is skipped so this works offline too.
    val cached = app.settings.portalInfoJson?.let { runCatching { json.decodeFromString(PortalInfo.serializer(), it) }.getOrNull() }
    if (cached != null) {
      _state.update { it.copy(portal = cached) }
      app.connect(cached)
      if (app.auth.isSignedIn) {
        _state.update { it.copy(signedInAs = app.auth.tokens.value?.username) }
        // A person already signed in before saved portals existed: keep this one too.
        rememberPortal(app.auth.tokens.value?.username)
        loadCollections()
      } else {
        // Signed out: cached copies belong to whoever downloaded them,
        // so none are listed until somebody signs in.
        _state.update { it.copy(error = app.getString(org.gratisgis.field.R.string.signin_see_collections)) }
      }
    }
  }

  /**
   * A collection link or QR code was opened. Same portal and signed in: the list is refreshed and the collection
   * opens. Signed out: the portal address is filled in and the link waits for the person's sign-in. Signed in to a
   * different portal: nothing changes (a link never signs anyone out), and the person is told why.
   */
  fun acceptLink(link: CollectionLink) {
    val signedIn = _state.value.signedInAs != null
    val same = CollectionLink.samePortal(app.settings.portalUrl, link.portal)
    if (_state.value.portalLocked && !same) {
      _state.update { it.copy(error = app.getString(org.gratisgis.field.R.string.link_managed_other_portal, app.settings.portalUrl)) }
      return
    }
    if (signedIn && !same) {
      _state.update { it.copy(error = app.getString(org.gratisgis.field.R.string.link_other_portal, link.portal)) }
      return
    }
    if (!signedIn && !same) {
      addressFromLink = SignInAddress.normalize(link.portal).lowercase()
      _state.update { it.copy(portalUrl = link.portal, portal = null) }
    }
    _state.update { it.copy(pendingLink = link, error = null) }
    if (signedIn) loadCollections()
  }

  /** A QR code was scanned on the sign-in screen: act on it when it is a collection link, say so when it is not. */
  fun acceptScannedLink(text: String) {
    val link = CollectionLink.parse(text)
    if (link != null) acceptLink(link)
    else _state.update { it.copy(error = app.getString(org.gratisgis.field.R.string.link_bad_code)) }
  }

  fun consumeLinkOpen() {
    _state.update { it.copy(linkOpen = null) }
  }

  /**
   * After a failed refresh: a linked collection that is on the phone opens from its copy; otherwise the person is
   * told the portal could not be reached. A refused sign-in keeps the link for after signing in again.
   */
  private fun resolvePendingLinkOffline() {
    val link = _state.value.pendingLink ?: return
    if (_state.value.signInAgain) return
    val found = _state.value.collections.firstOrNull { it.id.equals(link.collectionId, ignoreCase = true) }
    val onPhone = found != null && link.collectionId.lowercase() in _state.value.downloadedIds.map { it.lowercase() }
    _state.update {
      if (found != null && onPhone) it.copy(pendingLink = null, linkOpen = found)
      else it.copy(pendingLink = null, error = app.getString(org.gratisgis.field.R.string.link_unreachable))
    }
  }

  /** After a good refresh: open the linked collection if the person can see it, say so if not. */
  private fun resolvePendingLink() {
    val link = _state.value.pendingLink ?: return
    val found = _state.value.collections.firstOrNull { it.id.equals(link.collectionId, ignoreCase = true) }
    _state.update {
      if (found != null) it.copy(pendingLink = null, linkOpen = found)
      else it.copy(pendingLink = null, error = app.getString(org.gratisgis.field.R.string.link_not_available))
    }
  }

  /**
   * Apply the address device management pushed. With a lock, this phone only ever talks to that portal: a different
   * one that was signed in is signed out (its tokens go; copies and unsent work stay on the phone under their own
   * account, so a changed address never clears anything). Without a lock, the address only pre-fills the box, once
   * per value the organization sets, so a person's own edit afterwards is kept. Safe to call again on every resume.
   */
  fun applyManagedConfig(reopen: Boolean = true) {
    val cfg = app.managedConfig()
    val managed = cfg.portalUrl
    if (managed == null) {
      _state.update { if (it.portalLocked) it.copy(portalLocked = false) else it }
      return
    }
    val different = !cfg.isManagedPortal(app.settings.portalUrl)
    if (cfg.locked && different) {
      if (managedSwitch != null) {
        recheckSwitch(reopen)
      } else {
        // Decided by the work on the phone, not by being signed in: an expired session, or a restart while a switch is held,
        // must not move the phone past unsent work nobody was told about. The old address stays in settings until the
        // switch happens, so a restart finds the same state and holds again.
        beginManagedSwitch(managed)
      }
    } else if (!cfg.locked && different && !app.auth.isSignedIn && app.settings.lastManagedPortal != managed) {
      app.settings.portalUrl = managed
      app.settings.portalInfoJson = null
      app.settings.fieldPolicyJson = null
      _state.update { it.copy(portalUrl = managed, portal = null) }
    }
    app.settings.lastManagedPortal = managed
    _state.update { it.copy(portalLocked = cfg.locked) }
  }

  private fun moveToManaged(managed: String) {
    app.settings.portalUrl = managed
    app.settings.portalInfoJson = null
    app.settings.fieldPolicyJson = null
    _state.update { it.copy(portalUrl = managed, portal = null, savedPortals = emptyList(), pendingLink = null, pendingSwitch = null) }
  }

  private var managedSwitch: org.gratisgis.field.feature.auth.ManagedSwitch? = null
  private var switchHosts: Pair<String, String> = "" to ""

  /** The old portal, as the database keys its rows: unsent work for any account on it is what holds the switch. */
  private var switchPortalKey: String? = null

  /**
   * The lock arrived while signed in to another portal. Sign out first, then move, but only once nothing is waiting for
   * the old portal, or the person says to switch anyway. The notice can be closed and comes back on each resume.
   */
  private fun beginManagedSwitch(managed: String) {
    val oldHost = runCatching { java.net.URI(app.settings.portalUrl).host }.getOrNull() ?: app.settings.portalUrl
    val newHost = runCatching { java.net.URI(managed).host }.getOrNull() ?: managed
    switchHosts = newHost to oldHost
    switchPortalKey = app.settings.portalInfoJson
      ?.let { runCatching { json.decodeFromString(PortalInfo.serializer(), it) }.getOrNull() }
      ?.let { org.gratisgis.field.core.database.AccountScope.portalKey(it.api.baseUrl) }
    val ms = org.gratisgis.field.feature.auth.ManagedSwitch(
      counts = { unsentForSwitch() },
      sendNow = {
        val controller = org.gratisgis.field.feature.outbox.OutboxController(app.outboxEnvironment)
        controller.syncNow()
        val notice = controller.state.value.notice
        when {
          !app.auth.isSignedIn || notice is org.gratisgis.field.feature.outbox.OutboxNotice.SignedOut ->
            org.gratisgis.field.feature.auth.SendResult.NeedsSignIn
          notice is org.gratisgis.field.feature.outbox.OutboxNotice.Problem -> org.gratisgis.field.feature.auth.SendResult.Failed
          else -> org.gratisgis.field.feature.auth.SendResult.Sent
        }
      },
      doSwitch = {
        if (app.auth.isSignedIn) signOut()
        moveToManaged(managed)
        managedSwitch = null
      },
    )
    managedSwitch = ms
    viewModelScope.launch { showSwitch(ms.apply(), reopen = true) }
  }

  private fun recheckSwitch(reopen: Boolean) {
    val ms = managedSwitch ?: return
    viewModelScope.launch { showSwitch(ms.apply(), reopen) }
  }

  fun sendNowForSwitch() {
    val ms = managedSwitch ?: return
    viewModelScope.launch { showSwitch(ms.sendAndRetry(), reopen = false) }
  }

  /** Unsent work filed under another address that the current one accepts, waiting for the person's answer. */
  val addressOffer get() = app.addressOffer

  fun sendWorkHere(offer: org.gratisgis.field.feature.sync.AddressMove.Offer) {
    viewModelScope.launch { app.moveWorkHere(offer) }
  }

  fun keepWorkThere(offer: org.gratisgis.field.feature.sync.AddressMove.Offer) {
    viewModelScope.launch { app.keepWorkWhereItIs(offer) }
  }

  fun dismissSwitchNotice() = _state.update { it.copy(pendingSwitch = it.pendingSwitch?.copy(dismissed = true, confirming = false)) }
  fun askSwitchAnyway() = _state.update { it.copy(pendingSwitch = it.pendingSwitch?.copy(confirming = true)) }
  fun cancelSwitchAnyway() = _state.update { it.copy(pendingSwitch = it.pendingSwitch?.copy(confirming = false)) }

  /** The person confirmed. Signs out and switches; nothing is deleted and the work stays under the old account. */
  fun switchAnyway() {
    val ms = managedSwitch ?: return
    showSwitch(ms.switchAnyway(), reopen = false)
  }

  /** Save the unsent records and photos to files first (the same rescue export as the Outbox). */
  fun saveCopyForSwitch() {
    viewModelScope.launch { org.gratisgis.field.feature.outbox.OutboxController(app.outboxEnvironment).saveRescue() }
  }

  /** The old sign-in expired: sign in again to the old portal, allowed only so the waiting work can go out. */
  fun signInAgainForSwitch() {
    dismissSwitchNotice()
    signIn()
  }

  private fun showSwitch(state: org.gratisgis.field.feature.auth.ManagedSwitch.State, reopen: Boolean) {
    _state.update {
      when (state) {
        is org.gratisgis.field.feature.auth.ManagedSwitch.State.Switched -> it.copy(pendingSwitch = null)
        is org.gratisgis.field.feature.auth.ManagedSwitch.State.Held -> {
          val old = it.pendingSwitch
          it.copy(
            pendingSwitch = PendingSwitch(
              newHost = switchHosts.first,
              oldHost = switchHosts.second,
              waiting = state.counts.waiting,
              drafts = state.counts.drafts,
              unreachable = state.unreachable,
              needsSignIn = state.needsSignIn || !app.auth.isSignedIn,
              dismissed = if (reopen) false else old?.dismissed ?: false,
              confirming = old?.confirming ?: false,
            ),
          )
        }
      }
    }
  }

  /** What is still on the phone for the old portal, for any account on it: changes waiting (edits, photos) and unfinished forms. */
  private suspend fun unsentForSwitch(): org.gratisgis.field.feature.auth.UnsentCounts {
    val key = switchPortalKey ?: return org.gratisgis.field.feature.auth.UnsentCounts(0, 0)
    val db = app.db
    val queue = db.queue().observeAll().first().filter { it.portal == key }
    val edits = queue.count { it.syncStatus != "synced" }
    val queued = queue.map { Triple(it.dataLayerId, it.layerKey, it.globalId) }.toSet()
    val sendable = setOf(
      org.gratisgis.field.core.database.BlobStates.PENDING, org.gratisgis.field.core.database.BlobStates.UPLOADING,
      org.gratisgis.field.core.database.BlobStates.FAILED, org.gratisgis.field.core.database.BlobStates.INSERT_SENT,
    )
    // A sent record whose photos still wait counts once; a record still queued is already counted as its row.
    val photos = db.blobs().all().filter { it.portal == key && it.state in sendable }
      .map { Triple(it.dataLayerId, it.layerKey, it.globalId) }.toSet().count { it !in queued }
    val drafts = db.drafts().all().filter { it.portal == key }
    // Remember whose work it is, so "Save a copy" still works after the old sign-in has expired.
    val owner = queue.firstNotNullOfOrNull { it.ownerUserId } ?: drafts.firstNotNullOfOrNull { it.ownerUserId }
    app.switchScopeFallback = owner?.let { org.gratisgis.field.core.database.AccountScope(it, key) }
    return org.gratisgis.field.feature.auth.UnsentCounts(edits + photos, drafts.size)
  }

  /** Save the held, unsent records and photos to files the person can hand on (the same rescue file as the Outbox). */
  fun saveHeldRescue(held: org.gratisgis.field.feature.offline.HeldWork) {
    app.heldRescueScope = held.scope
    viewModelScope.launch { org.gratisgis.field.feature.outbox.OutboxController(app.outboxEnvironment).saveRescue() }
  }

  /** Done with the held work: removed from the phone when the organization asked for that, otherwise just hidden. */
  fun finishHeld(held: org.gratisgis.field.feature.offline.HeldWork) {
    viewModelScope.launch { app.finishHeld(held) }
  }

  fun setPortalUrl(url: String) {
    if (_state.value.portalLocked) return
    // Typing or picking an address is the person's own choice, so it is no longer "from a link".
    if (SignInAddress.normalize(url).lowercase() != addressFromLink) addressFromLink = null
    _state.update { it.copy(portalUrl = url, error = null) }
  }

  /** What was discovered for a sign-in waiting on the person's confirmation. Continue uses exactly this, never a second answer. */
  private class HeldSignIn(
    val url: String,
    val info: PortalInfo,
    val config: org.gratisgis.field.feature.auth.OidcConfig,
    val local: Boolean,
  )

  private var held: HeldSignIn? = null

  /** The portal address a link or QR code filled in, until the person changes it or signs in. */
  private var addressFromLink: String? = null

  /**
   * Discover the portal, then open the browser for sign-in. A sign-in server not seen before for this portal is confirmed first.
   * When the portal requires its identity provider the page opens straight at it. [local] skips that, for the emergency local
   * admin (the same way in as `/signin?local=1` on the web).
   */
  /** Who the open screens belong to when sign-in was started from the "please sign in again" banner (the session was already gone). */
  private var signingInOver: String? = null

  /** The account the list on screen was built for, kept after the session ends so the sign-out warning can still count its waiting work. */
  val lastScope: org.gratisgis.field.core.database.AccountScope? get() = shownFor

  fun signIn(local: Boolean = false) {
    // A second tap while the portal is still being looked up would start a second sign-in and replace the first one's state.
    if (startingSignIn) return
    // Started from the "please sign in again" banner, the first person's screens are still open: remember whose they are.
    signingInOver = if (_state.value.signedInAs != null) shownFor?.userId ?: app.auth.tokens.value?.subject else null
    applyManagedConfig(reopen = false)
    val url = SignInAddress.normalize(_state.value.portalUrl)
    if (url.isEmpty()) return
    if (!SignInAddress.looksLikeAddress(url)) {
      _state.update { it.copy(error = problemText(SignInProblem.BAD_ADDRESS)) }
      return
    }
    if (!SignInAddress.isAllowed(url)) {
      _state.update { it.copy(error = problemText(SignInProblem.HTTPS_ONLY)) }
      return
    }
    startingSignIn = true
    viewModelScope.launch {
      _state.update { it.copy(busy = true, error = null) }
      try {
        val info = app.discover(url)
        val config = app.auth.discover(info.auth.issuer)
        // A managed phone is pointed at its portal by the organization, so a link adds no step there.
        val fromLink = addressFromLink == url.lowercase() && app.managedConfig().portalUrl == null
        if (SignInTrust.needsConfirm(url, info.auth.issuer, info.api.baseUrl, app.settings.trustedIssuer(url), fromLink)) {
          held = HeldSignIn(url, info, config, local)
          val apiHost = SignInTrust.host(info.api.baseUrl).takeIf { it != SignInTrust.host(url) }
          val issuerHost = SignInTrust.host(info.auth.issuer)
          val onlyNew = apiHost == null && issuerHost == SignInTrust.host(url)
          _state.update { it.copy(confirmIssuer = IssuerConfirm(SignInTrust.host(url), issuerHost, apiHost, fromLink = onlyNew)) }
        } else {
          open(url, info, config, local)
        }
      } catch (t: Throwable) {
        // A 404 while finding the portal means nothing answers as a GratisGIS portal at this address.
        val message = when {
          t is PortalError.NotFound -> problemText(SignInProblem.NOT_A_PORTAL)
          else -> SignInProblems.of(t)?.let { problemText(it) } ?: describe(t)
        }
        _state.update { it.copy(error = message) }
      } finally {
        startingSignIn = false
        _state.update { it.copy(busy = false) }
      }
    }
  }

  /** True only while the portal is being looked up for a sign-in; it is not held while the browser is open (the person may close it). */
  private var startingSignIn = false

  /** The person accepted the hosts shown by [IssuerConfirm]. Signs in with what they were shown. */
  fun confirmSignIn() {
    val h = held ?: return
    held = null
    addressFromLink = null
    _state.update { it.copy(confirmIssuer = null, busy = true, error = null) }
    viewModelScope.launch {
      try {
        open(h.url, h.info, h.config, h.local)
      } catch (t: Throwable) {
        _state.update { it.copy(error = describe(t)) }
      } finally {
        _state.update { it.copy(busy = false) }
      }
    }
  }

  fun cancelSignInConfirm() {
    held = null
    _state.update { it.copy(confirmIssuer = null) }
  }

  private suspend fun open(url: String, info: PortalInfo, config: org.gratisgis.field.feature.auth.OidcConfig, local: Boolean) {
    app.settings.portalUrl = url
    app.settings.portalInfoJson = json.encodeToString(PortalInfo.serializer(), info)
    app.rememberFieldPolicy(info)
    app.connect(info)
    _state.update { it.copy(portal = info, portalUrl = url) }
    // The last person's sign-in server session may not have ended (no connection at sign-out). If it did not, the browser may
    // still hold their sign-in, and the next person would meet an error page instead of a password form.
    val signIn = { privateTab: Boolean ->
      AuthLauncher.open(app, app.auth.beginSignIn(config, providerHint = if (local) null else info.auth.providerOnly), privateTab)
    }
    when {
      app.auth.prepareSignIn() -> signIn(false)
      AuthLauncher.privateTabSupported(app) -> signIn(true)
      else -> {
        // Any browser: end the browser's own sign-in on the server's sign-out page first, then open the sign-in page.
        val coming = afterBrowserSignOut
        afterBrowserSignOut = null
        if (browserSignedOut) {
          // The plain sign-out page was shown last time: the browser's earlier sign-in is gone.
          browserSignedOut = false
          signIn(false)
        } else if (coming != null) {
          // The last try never came back (the page was closed, or the server did not accept its return address). Ask for the
          // plain page, which any server accepts, and say what to do next.
          val plain = app.auth.browserSignOutUrl(config, withReturn = false)
          if (plain == null) {
            signIn(false)
          } else {
            browserSignedOut = true
            _state.update { it.copy(error = app.getString(org.gratisgis.field.R.string.signin_signed_out_close)) }
            AuthLauncher.open(app, plain)
          }
        } else {
          val signOutPage = app.auth.browserSignOutUrl(config)
          if (signOutPage == null) {
            signIn(false)
          } else {
            afterBrowserSignOut = { signIn(false) }
            AuthLauncher.open(app, signOutPage)
          }
        }
      }
    }
  }

  /** Set once the plain sign-out page has been opened, so the next try goes straight to the sign-in page. */
  private var browserSignedOut = false

  /** Opens the sign-in page once the browser's earlier sign-in has been ended on the server's sign-out page. */
  private var afterBrowserSignOut: (() -> Unit)? = null

  /** The sign-out page came back to the app: go on to the sign-in page. False when nothing was waiting for it. */
  fun continueAfterBrowserSignOut(): Boolean {
    val next = afterBrowserSignOut ?: return false
    afterBrowserSignOut = null
    next()
    return true
  }

  fun completeSignIn(redirect: String) {
    viewModelScope.launch {
      _state.update { it.copy(busy = true, error = null) }
      try {
        val tokens = app.auth.completeSignIn(Url(redirect))
        _state.value.portal?.let { app.settings.trustIssuer(_state.value.portalUrl, SignInTrust.fingerprint(it.auth.issuer, it.api.baseUrl)) }
        val before = signingInOver
        signingInOver = null
        if (PersonChange.differs(before, tokens.subject)) {
          // A different person signed in over the first person's open screens (the form sheet, the map, their view models). Nothing of
          // theirs may carry on: start the app afresh. Work waiting to send stays under its owner.
          app.clearSessionCaches()
          org.gratisgis.field.feature.map.PrefsLayerVisibilityStore(app).clearAll()
          org.gratisgis.field.feature.map.PrefsCameraMemory(app).clearAll()
          previews.clear()
          rememberPortal(tokens.username ?: tokens.subject)
          _state.update { it.copy(restartForNewPerson = true) }
          return@launch
        }
        _state.update { it.copy(signedInAs = tokens.username ?: tokens.subject) }
        rememberPortal(tokens.username ?: tokens.subject)
        loadCollections()
      } catch (t: Throwable) {
        _state.update { it.copy(error = describe(t)) }
      } finally {
        _state.update { it.copy(busy = false) }
      }
    }
  }

  private fun rememberPortal(username: String?) {
    val s = _state.value
    val list = org.gratisgis.field.feature.offline.SavedPortals.remember(
      s.savedPortals, s.portalUrl, s.portal?.name, username, System.currentTimeMillis(),
    )
    app.settings.savedPortalsJson = org.gratisgis.field.feature.offline.SavedPortals.encode(list)
    _state.update { it.copy(savedPortals = list) }
  }

  fun forgetPortal(p: org.gratisgis.field.feature.offline.SavedPortal) {
    val list = org.gratisgis.field.feature.offline.SavedPortals.forget(_state.value.savedPortals, p.url)
    app.settings.savedPortalsJson = org.gratisgis.field.feature.offline.SavedPortals.encode(list)
    _state.update { it.copy(savedPortals = list) }
  }

  /** Sign out of this portal and start the sign-in at [p]. This phone's copies and queued edits for each account are kept. */
  fun switchPortal(p: org.gratisgis.field.feature.offline.SavedPortal) {
    if (_state.value.portalLocked) return
    signOut()
    setPortalUrl(p.url)
    signIn()
  }

  /** Re-read what is on the device (downloads and drafts) without asking the portal. */
  fun refreshLocal() {
    viewModelScope.launch {
      if (app.accountScope() == null) return@launch
      val meta = loadRoomMeta()
      _state.update { it.copy(downloadedIds = meta.downloadedIds, draftCounts = meta.draftCounts) }
    }
  }

  /**
   * Where tapping a collection in the list goes: its map when a copy is on
   * the device (read now, not from the list, which may be a moment old),
   * otherwise its page, where it is downloaded.
   */
  fun openTarget(
    item: ItemSummary,
    onMap: () -> Unit,
    onForm: (org.gratisgis.field.core.database.LayerEntity) -> Unit,
    onPage: () -> Unit,
    /** The owner made Tap mode the collection's default view. */
    onTap: () -> Unit = onMap,
  ) {
    // A second tap while the first is being worked out would push the page twice.
    if (opening) return
    opening = true
    viewModelScope.launch {
      try {
        val online = app.connectivity.online.value
        var tapDefault = false
        suspend fun read(): Triple<Boolean, Boolean, List<org.gratisgis.field.core.database.LayerEntity>> = withContext(Dispatchers.IO) {
          val scope = app.accountScope()
          val row = app.db.collections().get(item.id)?.takeIf { scope != null && scope.ownsCollection(it) }
          val layers = if (row != null) CollectionFieldAccess.lowerAdd(app.db, item.id, scope, app.db.layers().forCollection(item.id)) else emptyList()
          val data = item.data ?: row?.dataJson?.let { runCatching { json.parseToJsonElement(it).jsonObject }.getOrNull() }
          val links = if (row != null) org.gratisgis.field.feature.sync.RelatedLinks.load(app.db, item.id) else emptyList()
          tapDefault = row != null && layers.isNotEmpty() && org.gratisgis.field.ui.tap.TapBoard.opensOnTap(data) &&
            // A board where no button can add opens on the map instead: a page of unavailable buttons is no place to land.
            org.gratisgis.field.ui.tap.TapBoard.buttons(data).any { b -> layers.firstOrNull { it.dataLayerId == b.dataLayerId && it.layerKey == b.layerKey }?.addable ?: true }
          Triple(
            row?.downloadedAt != null,
            CollectionEntryRules.resolve(data, layers, links) == CollectionEntry.Form,
            CollectionEntryRules.formTargets(layers, links),
          )
        }
        val first = read()
        val downloaded = first.first
        val formFirst = first.second
        var targets = first.third
        // The owner chose Tap mode as the default view and this phone holds the layers it needs.
        if (tapDefault) {
          onTap()
          return@launch
        }
        if (!formFirst) {
          // A map collection opens its map: live while there is a connection, the copy on the phone otherwise.
          if (downloaded || online) onMap() else onPage()
          return@launch
        }
        // A form-first collection opens a new survey. Online, its forms are refreshed from the portal first
        // (no records, the downloaded stamp is kept); offline, the copy on the phone is used.
        if (online) {
          val account = app.accountScope()
          val client = app.portal
          val downloader = app.offlineEnvironment.downloader()
          if (account != null && client != null && downloader != null) {
            // Refreshing the forms must not hold the tap for long: past a few seconds the copy on the phone is used.
            try {
              kotlinx.coroutines.withTimeoutOrNull(5_000) {
                withContext(Dispatchers.IO) { downloader.provision(client.getItem(item.id), account) }
              }
            } catch (e: kotlinx.coroutines.CancellationException) {
              throw e
            } catch (_: Throwable) {
              // The portal did not answer: what is on the phone is used.
            }
            targets = read().third
          }
        }
        // One form goes straight in; several (or none to be had) need the start screen to choose.
        if (targets.size == 1) onForm(targets.first()) else onPage()
      } finally {
        opening = false
      }
    }
  }

  private var opening = false

  fun select(item: ItemSummary?) {
    _state.update { it.copy(selected = item) }
  }

  fun signOut() {
    app.endTrackRecording()
    // A walk of a path or area ends too, even with the phone locked: nothing more is recorded for the person who left.
    org.gratisgis.field.feature.capture.ShapeWalker.stopAll()
    app.auth.signOut()
    app.clearSessionCaches()
    org.gratisgis.field.feature.map.PrefsLayerVisibilityStore(app).clearAll()
    org.gratisgis.field.feature.map.PrefsCameraMemory(app).clearAll()
    previews.clear()
    // Room keeps this account's copies, drafts and queued edits for its
    // next sign-in, but none of them is shown to whoever holds the
    // device next.
    _state.update {
      it.copy(
        signedInAs = null,
        collections = emptyList(),
        groups = emptyList(),
        downloadedIds = emptySet(),
        draftCounts = emptyMap(),
        selected = null,
        error = null,
        offlineCatalogue = false,
      )
    }
  }

  fun loadCollections() {
    viewModelScope.launch {
      _state.update { it.copy(busy = true, error = null, signInAgain = false) }
      // Another account (or none) signed in since the list was built: none of it is theirs.
      val account = app.accountScope()
      if (account != shownFor) {
        shownFor = account
        _state.update { it.copy(collections = emptyList(), groups = emptyList(), keptLastList = false) }
      }
      val roomMeta = loadRoomMeta()
      // Paint Room first so a slow/flaky network never hides offline work, but only when nothing is shown yet:
      // a list already on screen is never swapped for a poorer one while the refresh runs.
      if (roomMeta.summaries.isNotEmpty() && _state.value.collections.isEmpty()) {
        val cachedGroups = previews.groups()
        _state.update {
          it.copy(
            groups = cachedGroups,
            collections = roomMeta.summaries,
            downloadedIds = roomMeta.downloadedIds,
            draftCounts = roomMeta.draftCounts,
            offlineCatalogue = true,
          )
        }
      }
      val client = app.portal
      if (client == null) {
        showRoomCatalogue(networkError = "Not connected to a portal")
        _state.update { it.copy(busy = false) }
        return@launch
      }
      try {
        val answer = client.listCollectionsPaged()
        val network = answer.items
        previews.saveMeta(network)
        // Saved network copies that no collection links to any more are dead weight. Only a list known to be whole
        // counts (a list that stopped short, or that moved while it was read, may be missing collections), and the
        // Room copies of collections still count as links. A load that failed never gets here: it throws above.
        if (answer.complete) {
          runCatching {
            val linked = (network + roomMeta.summaries).mapNotNull(::linkedNetworkId).toSet()
            withContext(Dispatchers.IO) { app.networks.keepOnly(linked) }
          }
        }
        // The group chips: a failure here only leaves the chips as they were.
        runCatching { client.getCollectionGroups() }.onSuccess { g ->
          previews.saveGroups(g)
          _state.update { it.copy(groups = g) }
        }
        val merged = mergeCatalogue(network, roomMeta.summaries)
        _state.update {
          it.copy(
            collections = merged,
            downloadedIds = roomMeta.downloadedIds,
            draftCounts = roomMeta.draftCounts,
            offlineCatalogue = false,
            keptLastList = false,
            signInAgain = false,
            error = null,
          )
        }
        resolvePendingLink()
      } catch (t: kotlinx.coroutines.CancellationException) {
        // A cancelled refresh says nothing about the portal: leave the list as it is.
        throw t
      } catch (t: Throwable) {
        if (t is PortalError.Auth && !app.auth.isSignedIn) {
          _state.update { it.copy(signedInAs = null) }
        }
        showRoomCatalogue(networkError = describe(t), authFailed = t is PortalError.Auth)
        resolvePendingLinkOffline()
      } finally {
        _state.update { it.copy(busy = false) }
      }
    }
  }

  private suspend fun showRoomCatalogue(networkError: String?, authFailed: Boolean = false) {
    val roomMeta = loadRoomMeta()
    _state.update {
      it.afterFailedRefresh(roomMeta.summaries, roomMeta.downloadedIds, roomMeta.draftCounts, networkError, authFailed)
    }
  }

  private data class RoomMeta(
    val summaries: List<ItemSummary>,
    val downloadedIds: Set<String>,
    val draftCounts: Map<String, Int>,
  )

  private suspend fun loadRoomMeta(): RoomMeta {
    val scope = app.accountScope() ?: return RoomMeta(emptyList(), emptySet(), emptyMap())
    // Another account's copies, or another portal's, are not merged in.
    val all = app.db.collections().all()
    val rows = all.filter(scope::ownsCollection)
    val downloaded = rows.mapNotNull { r -> r.id.takeIf { r.downloadedAt != null } }.toSet()
    // Drafts are counted on every cached collection: this account's
    // drafts stay its own even after another account re-downloaded the
    // collection on this device.
    val drafts = mutableMapOf<String, Int>()
    for (r in all) {
      val n = app.db.drafts().forCollection(r.id).count(scope::ownsDraft)
      if (n > 0) drafts[r.id] = n
    }
    return RoomMeta(
      summaries = previews.withMeta(rows.map { it.toSummary() }),
      downloadedIds = downloaded,
      draftCounts = drafts,
    )
  }

  private fun CollectionEntity.toSummary(): ItemSummary {
    val data = runCatching { json.parseToJsonElement(dataJson).jsonObject }.getOrNull()
    return ItemSummary(
      id = id,
      title = title,
      type = "data_collection",
      description = null,
      data = data,
    )
  }

  /**
   * Network rows win for title/description metadata; Room supplies
   * `data` when the network list omitted it, and Room-only ids stay
   * visible (still offline after the server removed the item).
   */
  private fun mergeCatalogue(network: List<ItemSummary>, room: List<ItemSummary>): List<ItemSummary> {
    val roomById = room.associateBy { it.id }
    val out = LinkedHashMap<String, ItemSummary>()
    for (n in network) {
      val cached = roomById[n.id]
      out[n.id] = when {
        cached == null -> n
        n.data == null && cached.data != null -> n.copy(data = cached.data)
        else -> n
      }
    }
    for (r in room) {
      if (!out.containsKey(r.id)) out[r.id] = r
    }
    return out.values.sortedBy { it.title.lowercase() }
  }

  /** The plain sentence for a sign-in problem on the portal address screen. */
  private fun problemText(p: SignInProblem): String = app.getString(
    when (p) {
      SignInProblem.BAD_ADDRESS -> org.gratisgis.field.R.string.signin_bad_address
      SignInProblem.HTTPS_ONLY -> org.gratisgis.field.R.string.signin_https_only
      SignInProblem.UNKNOWN_HOST -> org.gratisgis.field.R.string.signin_host_unknown
      SignInProblem.UNREACHABLE -> org.gratisgis.field.R.string.signin_unreachable
      SignInProblem.TLS -> org.gratisgis.field.R.string.signin_tls_failed
      SignInProblem.NOT_A_PORTAL -> org.gratisgis.field.R.string.error_no_portal_here
    },
  )

  /** What the person is told: plain words for the usual refusals and a lost connection, the server's own message otherwise. */
  private fun describe(t: Throwable): String {
    return when {
      t is PortalError.Auth && org.gratisgis.field.feature.auth.ProviderOnly.isRefusal(t.status, t.message) ->
        app.getString(org.gratisgis.field.R.string.error_provider_only)
      t is PortalError.Auth && t.status == 401 -> app.getString(org.gratisgis.field.R.string.error_session_expired)
      t is PortalError.Auth -> t.message?.takeIf { it.isNotBlank() } ?: app.getString(org.gratisgis.field.R.string.error_not_allowed)
      t is PortalError.NotFound -> app.getString(org.gratisgis.field.R.string.error_not_found)
      t is PortalError && (t.status == 429 || t.status >= 500) -> app.getString(org.gratisgis.field.R.string.error_server_busy)
      t is PortalError -> t.message ?: t.toString()
      t is SignInException -> app.getString(org.gratisgis.field.R.string.error_signin_failed, t.message ?: "")
      t is java.net.UnknownHostException || t is java.net.ConnectException || t is java.net.SocketTimeoutException ||
        t is io.ktor.client.plugins.HttpRequestTimeoutException -> app.getString(org.gratisgis.field.R.string.error_no_connection)
      else -> t.message ?: t.toString()
    }
  }
}
