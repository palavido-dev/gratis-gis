// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.rememberScrollState
import androidx.compose.ui.platform.LocalDensity
import org.gratisgis.field.feature.forms.voice.VoiceVocabulary
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import org.gratisgis.field.feature.forms.FormSnapshot
import org.gratisgis.field.feature.forms.R
import org.gratisgis.field.feature.forms.WebOnlyQuestions
import org.gratisgis.field.feature.forms.model.FormModel
import org.gratisgis.field.feature.forms.model.FormPage
import org.gratisgis.field.feature.forms.model.FormQuestion
import org.gratisgis.field.feature.forms.model.QuestionKind

/**
 * The whole form screen (design `1f`, and `1g` for a form with page
 * breaks): title, the questions, and the Save draft and Submit
 * buttons. [message] is shown above the buttons; [drainOnly] replaces
 * the questions with it for a form this build's engine is too old to
 * evaluate. [driftWarning] says the layer's schema changed since this
 * record was started.
 */
@Composable
fun FormScreenContent(
  title: String,
  model: FormModel?,
  snapshot: FormSnapshot,
  callbacks: FormCallbacks,
  busy: Boolean,
  message: String?,
  drainOnly: Boolean,
  onBack: () -> Unit,
  onSaveDraft: () -> Unit,
  onSubmit: () -> Unit,
  modifier: Modifier = Modifier,
  blobs: Map<String, BlobInfo> = emptyMap(),
  /** Throws the record away (the caller confirms). Null hides the button. */
  onDiscard: (() -> Unit)? = null,
  /** False for a record that already exists: there is no draft of an edit. */
  showSaveDraft: Boolean = true,
  /** The submit button's text; null for "Submit". */
  submitLabel: String? = null,
  driftWarning: Boolean = false,
  onDismissDrift: () -> Unit = {},
  /**
   * True when the form sits in a sheet over the map: the sheet already clears the system bars and
   * the keyboard, so the form adds no insets of its own and fills only the room it is given.
   */
  embedded: Boolean = false,
  /** Shown under the title, above the questions: where the record is (the Location bar). */
  locationBar: (@Composable () -> Unit)? = null,
  /** The record's own photos, shown after the questions on the last page; null for none (an edit). */
  attachments: FormAttachments? = null,
  /** The voice strip (mic, read-back switch, what was heard), shown under the title; null where voice is not offered. */
  voice: org.gratisgis.field.feature.forms.voice.VoiceInputState? = null,
  /** Required pick-a-feature questions whose layer is neither on this phone nor reachable now, named at the top. */
  pickMissing: List<String> = emptyList(),
) {
  val pages = rememberShownPages(model, snapshot)
  val paged = pages.size > 1
  // The current page is kept by its place in the whole form, so a page that
  // hides or shows ahead of it does not move the person to another page.
  var pageKey by rememberSaveable { mutableIntStateOf(0) }
  val index = currentPosition(pages, pageKey)
  val scroll = rememberScrollState()
  // A highlighted question is scrolled to only when the person is not dragging the list or typing.
  val typing = WindowInsets.ime.getBottom(LocalDensity.current) > 0
  val allowScroll = !scroll.isScrollInProgress && !typing
  // What to say next: the first question with no answer yet, outlined while voice is listening.
  val voiceOn = voice != null && voice.active && model != null
  val voiceIds = remember(model) { model?.let { m -> VoiceVocabulary.from(m).fields.map { it.id }.toSet() }.orEmpty() }
  val nextUp = if (voiceOn && model != null) {
    firstUnanswered(if (paged) pages[index].page.questions else model.questions, snapshot, voiceIds)
  } else {
    null
  }
  // A value just spoken into a question on another page: go to that page so it can be shown.
  val spotlight = voice?.spotlight
  LaunchedEffect(spotlight) {
    if (!paged || spotlight == null) return@LaunchedEffect
    val id = spotlight.substringBefore('[').substringBefore('.')
    val on = pages.indexOfFirst { shown -> shown.page.questions.any { q -> id in q.idsWithin() } }
    if (on >= 0 && on != index) pageKey = pages[on].position
  }
  // A submit the engine refused: show the first page that has a message.
  LaunchedEffect(snapshot.errors, snapshot.submitAttempted) {
    if (!paged || snapshot.errors.isEmpty()) return@LaunchedEffect
    val bad = snapshot.errorQuestionIds()
    val withError = pages.indexOfFirst { shown -> shown.page.questions.any { q -> q.idsWithin().any { it in bad } } }
    if (withError >= 0 && pages[index].page.questions.none { q -> q.idsWithin().any { it in bad } }) pageKey = pages[withError].position
  }

  // The required questions the phone cannot answer, named at the top of the first page and again above Submit.
  val blocking = remember(model, snapshot.states, snapshot.response) {
    if (model == null) emptyList() else WebOnlyQuestions.blocking(WebOnlyQuestions.of(model, snapshot))
  }
  val frame = if (embedded) modifier else modifier.fillMaxSize().safeDrawingPadding().imePadding()
  // With the keyboard up there is little room left, and the question being typed into must keep it. The strips that
  // only inform (where the record is, the page bars, the voice row, the saved note, Save draft) fold away until the
  // keyboard goes; and when what is left is under KEYBOARD_TIGHT_DP (a phone on its side), the Back and Next row folds too (the keyboard's
  // own Done key closes it). Nothing changes with the keyboard down.
  BoxWithConstraints(modifier = frame) {
  val squeezed = typing
  val tight = typing && maxHeight < KEYBOARD_TIGHT_DP.dp
  Column(modifier = Modifier.fillMaxSize().testTag("screen.form")) {
    Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp), verticalAlignment = Alignment.CenterVertically) {
      TextButton(onClick = onBack, modifier = Modifier.testTag("form.back")) { Text(stringResource(R.string.form_close)) }
      Column(Modifier.padding(start = 8.dp).weight(1f)) {
        Text(title, style = MaterialTheme.typography.titleLarge)
        if (paged && !drainOnly && !squeezed) {
          Text(
            stringResource(R.string.form_page_of, index + 1, pages.size) + " · " + stringResource(R.string.form_draft_saved),
            style = MaterialTheme.typography.bodySmall,
            modifier = Modifier.testTag("form.page.status"),
          )
        }
      }
      if (onDiscard != null && !drainOnly) {
        TextButton(onClick = onDiscard, modifier = Modifier.testTag("form.discard")) { Text(stringResource(R.string.form_discard)) }
      }
    }
    if (!squeezed) locationBar?.invoke()
    if (paged && !drainOnly && !squeezed) PagePills(pages.size, index)
    if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
    if (driftWarning && !drainOnly && !squeezed) DriftNote(onDismissDrift)
    // The voice row stays while the microphone is on, so it can be stopped.
    if (voice != null && !drainOnly && (!squeezed || voice.active)) org.gratisgis.field.feature.forms.voice.VoiceBar(voice, compact = squeezed)
    Column(
      modifier = Modifier.weight(1f).verticalScroll(scroll).padding(horizontal = 24.dp, vertical = 8.dp),
      verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
      if (drainOnly) {
        Text(message.orEmpty(), style = MaterialTheme.typography.bodyLarge, modifier = Modifier.testTag("form.drain_only"))
      } else if (model != null) {
        // A required question the phone cannot answer is said up front, on the first page, before anything is filled in.
        if (index == 0 && blocking.isNotEmpty()) WebBlockedNote(blocking)
        if (index == 0 && pickMissing.isNotEmpty()) PickMissingNote(pickMissing)
        if (paged) {
          Text(
            pages[index].page.title,
            style = MaterialTheme.typography.headlineSmall,
            modifier = Modifier.testTag("form.page.title"),
          )
          FormContent(pages[index].page.questions, snapshot, callbacks, blobs = blobs, spotlight = spotlight, allowScroll = allowScroll, nextUp = nextUp, voiceOn = voiceOn)
          if (index == pages.size - 1 && attachments != null) AttachmentsSection(attachments, blobs, callbacks)
        } else {
          FormContent(model.questions, snapshot, callbacks, blobs = blobs, spotlight = spotlight, allowScroll = allowScroll, nextUp = nextUp, voiceOn = voiceOn)
          if (attachments != null) AttachmentsSection(attachments, blobs, callbacks)
        }
      }
    }
    if (!drainOnly && !tight) {
      if (message != null) {
        Text(
          message,
          color = MaterialTheme.colorScheme.error,
          style = MaterialTheme.typography.bodySmall,
          modifier = Modifier.padding(horizontal = 24.dp).testTag("form.message"),
        )
      }
      val last = !paged || index == pages.size - 1
      // A required question that showed up after the form opened (a new entry, one a condition revealed) is named here too.
      if (last && blocking.isNotEmpty() && !squeezed) Box(Modifier.padding(horizontal = 24.dp, vertical = 4.dp)) { WebBlockedNote(blocking) }
      if (last && pickMissing.isNotEmpty() && !squeezed) Box(Modifier.padding(horizontal = 24.dp, vertical = 4.dp)) { PickMissingNote(pickMissing) }
      // One thumb-sized action row: Back (paged forms) beside a primary button that takes the rest of
      // the width, Next or Submit. A third button here squeezed Next into a tall narrow pill.
      Row(
        modifier = Modifier.fillMaxWidth().padding(start = 24.dp, end = 24.dp, top = 12.dp, bottom = if (showSaveDraft) 0.dp else 24.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        if (paged && index > 0) {
          OutlinedButton(
            onClick = { pageKey = pages[index - 1].position },
            modifier = Modifier.widthIn(min = 96.dp).heightIn(min = 56.dp).testTag("form.page.back"),
          ) { Text(stringResource(R.string.form_back), maxLines = 1) }
        }
        if (last) {
          Button(
            onClick = onSubmit,
            enabled = !busy && model != null,
            modifier = Modifier.weight(1f).heightIn(min = 56.dp).testTag("form.submit"),
          ) { Text(submitLabel ?: stringResource(R.string.form_submit), style = MaterialTheme.typography.titleMedium) }
        } else {
          Button(
            onClick = { pageKey = pages[index + 1].position },
            enabled = model != null,
            modifier = Modifier.weight(1f).heightIn(min = 56.dp).testTag("form.page.next"),
          ) { Text(stringResource(R.string.form_next), style = MaterialTheme.typography.titleMedium) }
        }
      }
      if (showSaveDraft && !squeezed) {
        // The form saves itself as it goes, so saving a draft by hand is the quiet option under the main action.
        TextButton(
          onClick = onSaveDraft,
          enabled = !busy && model != null,
          modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(start = 24.dp, end = 24.dp, bottom = 8.dp).testTag("form.save_draft"),
        ) { Text(stringResource(R.string.form_save_draft)) }
      }
    }
  }
  }
}

/** Below this height (dp) left for the form, with the keyboard up, the Back and Next row folds away too. */
private const val KEYBOARD_TIGHT_DP = 240

/** The pages worth showing now: one whose questions the engine hid all of is skipped. */
@Composable
private fun rememberShownPages(model: FormModel?, snapshot: FormSnapshot): List<ShownPage> {
  val pages = model?.pages.orEmpty().mapIndexed { i, p -> ShownPage(i, p) }
  if (pages.size <= 1) return pages
  val shown = pages.filter { s ->
    s.page.questions.any { q -> q.kind != QuestionKind.SKIPPED && snapshot.states[q.id]?.visible != false }
  }
  return shown.ifEmpty { pages }
}

/** A page with its place among all the form's pages, hidden ones included. */
private data class ShownPage(val position: Int, val page: FormPage)

/** Where the page at [key] is in [pages]; if it is hidden now, the next shown one, else the last. */
private fun currentPosition(pages: List<ShownPage>, key: Int): Int {
  if (pages.isEmpty()) return 0
  val at = pages.indexOfFirst { it.position >= key }
  return if (at >= 0) at else pages.size - 1
}

/** A question's id and those of everything inside it (plain and repeating groups), as the web's page walk does. */
private fun FormQuestion.idsWithin(): List<String> = listOf(id) + children.flatMap { it.idsWithin() }

/** The question ids (top level, before any entry index) the engine has a message for. */
private fun FormSnapshot.errorQuestionIds(): Set<String> =
  errors.keys.map { it.substringBefore('[').substringBefore('.') }.toSet()

@Composable
private fun PagePills(count: Int, current: Int) {
  Row(
    modifier = Modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 8.dp),
    horizontalArrangement = Arrangement.spacedBy(6.dp),
  ) {
    for (i in 0 until count) {
      Box(
        Modifier
          .weight(1f)
          .height(4.dp)
          .background(
            if (i <= current) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.outlineVariant,
            RoundedCornerShape(2.dp),
          )
          .testTag("form.page.pill.$i"),
      )
    }
  }
}

/** The form change warning (design `1g`): the layer's schema changed since this record was started. */
@Composable
private fun DriftNote(onDismiss: () -> Unit) {
  Surface(
    color = MaterialTheme.colorScheme.tertiaryContainer,
    contentColor = MaterialTheme.colorScheme.onTertiaryContainer,
    shape = MaterialTheme.shapes.small,
    modifier = Modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 4.dp).testTag("form.drift"),
  ) {
    Column(Modifier.padding(12.dp)) {
      Text(stringResource(R.string.form_drift_title), style = MaterialTheme.typography.titleSmall)
      Text(stringResource(R.string.form_drift_body), style = MaterialTheme.typography.bodySmall)
      TextButton(onClick = onDismiss, modifier = Modifier.testTag("form.drift.dismiss")) {
        Text(stringResource(R.string.form_drift_review))
      }
    }
  }
}

@Composable
private fun PickMissingNote(names: List<String>) {
  Text(
    stringResource(R.string.form_pick_missing, names.joinToString(", ")),
    style = MaterialTheme.typography.bodyMedium,
    color = MaterialTheme.colorScheme.error,
    modifier = Modifier.fillMaxWidth().testTag("form.pick_missing"),
  )
}

@Composable
private fun WebBlockedNote(names: List<String>) {
  Text(
    stringResource(R.string.form_web_blocked, names.joinToString(", ")),
    style = MaterialTheme.typography.bodyMedium,
    color = MaterialTheme.colorScheme.error,
    modifier = Modifier.fillMaxWidth().testTag("form.web_blocked"),
  )
}
