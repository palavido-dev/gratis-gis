// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import android.content.Intent
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import android.graphics.Color
import android.os.Bundle
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.compose.ui.Modifier
import org.gratisgis.field.core.design.GratisGISFieldTheme
import org.gratisgis.field.ui.FieldApp
import org.gratisgis.field.ui.home.CollectionLink
import org.gratisgis.field.ui.home.HomeViewModel

class MainActivity : ComponentActivity() {

  private val viewModel: HomeViewModel by viewModels()

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    enableEdgeToEdge()
    handleRedirect(intent)
    // A different person signed in over the first person's open screens: start again so none of their screens or view models carry on.
    lifecycleScope.launch {
      repeatOnLifecycle(androidx.lifecycle.Lifecycle.State.STARTED) {
        viewModel.state.first { it.restartForNewPerson }
        finish()
        startActivity(Intent(this@MainActivity, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK))
      }
    }
    setContent {
      val app = application as FieldApplication
      val themeMode by app.settings.themeModeFlow.collectAsStateWithLifecycle()
      val keepScreenOn by app.settings.keepScreenOnFlow.collectAsStateWithLifecycle()
      // The bars' icons follow the app's own light or dark, not the phone's, so the clock stays readable.
      val dark = themeMode.isDark()
      DisposableEffect(dark) {
        enableEdgeToEdge(
          statusBarStyle = if (dark) SystemBarStyle.dark(Color.TRANSPARENT) else SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT),
          navigationBarStyle = if (dark) SystemBarStyle.dark(Color.TRANSPARENT) else SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT),
        )
        onDispose {}
      }
      DisposableEffect(keepScreenOn) {
        if (keepScreenOn) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        onDispose { window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) }
      }
      GratisGISFieldTheme(darkTheme = dark) {
        Surface(modifier = Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
          FieldApp(viewModel = viewModel)
        }
      }
    }
  }

  override fun onResume() {
    super.onResume()
    // The organization may have changed the managed portal address while the app was in the background.
    viewModel.applyManagedConfig()
    // ...and may have changed the voice or track log limits, or the portal its own setting.
    (application as FieldApplication).applyFieldPolicy()
    (application as FieldApplication).refreshFieldPolicy()
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    handleRedirect(intent)
  }

  /** AuthCallbackActivity relaunches us with the redirect as data. */
  private fun handleRedirect(intent: Intent?) {
    val data = intent?.data ?: return
    if (data.scheme == "gratisgis" && data.host == "auth-callback") {
      // The server's sign-out page returns here with no code, no state and no error: go on to the sign-in page.
      val bare = data.getQueryParameter("code") == null && data.getQueryParameter("error") == null && data.getQueryParameter("state") == null
      if (!(bare && viewModel.continueAfterBrowserSignOut())) viewModel.completeSignIn(data.toString())
      intent.data = null
    } else if (data.scheme == "gratisgis" && data.host == "open") {
      // A collection link or QR code from the portal's landing page (#1815).
      CollectionLink.parse(data.toString())?.let(viewModel::acceptLink)
      intent.data = null
    }
  }
}
