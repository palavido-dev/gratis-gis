// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.auth

import android.content.Context
import android.content.Intent
import androidx.browser.customtabs.CustomTabsClient
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.net.toUri
import io.ktor.http.Url

/** Opens the authorization URL in a Custom Tab (falls back to any
 *  browser when none supports Custom Tabs). */
object AuthLauncher {
  /**
   * True when the browser can open a tab that shares nothing with the browser's own sessions (Chrome's ephemeral Custom
   * Tabs). The sign-in page opened there never sees what an earlier person left behind.
   */
  fun privateTabSupported(context: Context): Boolean {
    val provider = CustomTabsClient.getPackageName(context, null) ?: return false
    return runCatching { CustomTabsClient.isEphemeralBrowsingSupported(context, provider) }.getOrDefault(false)
  }

  fun open(context: Context, url: Url, privateTab: Boolean = false) {
    val uri = url.toString().toUri()
    val tab = CustomTabsIntent.Builder().setShowTitle(true).setEphemeralBrowsingEnabled(privateTab).build()
    tab.intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    tab.launchUrl(context, uri)
  }
}
