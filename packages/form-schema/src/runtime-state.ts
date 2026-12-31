// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Per-question runtime state, computed once for a whole form.
 *
 * The web runtime asked the three questions a renderer needs (is this
 * visible, is it required, is it read-only) one question at a time
 * with the primitives in index.ts, and kept the read-only rule in its
 * own component. That was fine while every renderer was React and
 * imported this package. The native field client renders in Kotlin
 * and cannot import anything, so the decision has to be made here and
 * handed over as data, and the walk over repeat groups (instances
 * evaluated against their own object, paths like `g[0].child`) has to
 * be made here too or it gets reimplemented per platform.
 *
 * The walk mirrors `validate` exactly: same skip list, same repeat
 * handling, same path shape. If those ever disagree, validation
 * errors point at questions the renderer never showed.
 */

import type { Expression, FormSchema, Question, Response } from './index';
import { effectiveResponse, evaluate, isRequired, isVisible } from './index';
import { allowedChoiceIndexes, choiceFilterWaiting, valuesOutsideNarrowed } from './choice-filter';

/**
 * Whether the respondent may edit the question. A calculated question,
 * whether the dedicated type or any type carrying `calculate`, is
 * always read-only: `applyCalculations` would overwrite an edit on the
 * next pass anyway.
 */
export function isReadOnly(q: Question, response: Response): boolean {
  if (q.type === 'calculated' || q.calculate) return true;
  if (q.readOnly === undefined || q.readOnly === false) return false;
  if (q.readOnly === true) return true;
  return Boolean(evaluate(q.readOnly as Expression, response));
}

export interface QuestionState {
  /** `<groupId>[<index>].` prefixes for repeat instances, else the id. */
  path: string;
  id: string;
  visible: boolean;
  required: boolean;
  readOnly: boolean;
  /**
   * Only on a question with a `choiceFilter`: indexes into its `choices` that
   * may be offered now. Indexes, not choices, so little crosses the bridge to
   * the phone apps.
   */
  allowedChoices?: number[];
  /** Filtered question whose earlier answer is still blank (show "Answer X first"). */
  waitingOnEarlier?: boolean;
  /** Answer values no longer in the narrowed list. Kept and marked, never cleared on load. */
  outsideList?: string[];
}

export interface FormState {
  /** One entry per question occurrence, in render order. A repeat
   *  group's children appear once per instance. */
  questions: QuestionState[];
}

/**
 * Compute visibility, requiredness and read-only for every question
 * occurrence in the form against the in-progress response.
 *
 * Hidden groups still list their children, marked not visible, so a
 * renderer can key on the full set without diffing against the
 * schema. A repeat group whose `response[id]` is not an array lists
 * no instances.
 */
export function evaluateFormState(form: FormSchema, response: Response): FormState {
  const out: QuestionState[] = [];
  walk(form.questions, response, '', true, out);
  return { questions: out };
}

function walk(
  questions: Question[],
  response: Response,
  pathPrefix: string,
  parentVisible: boolean,
  out: QuestionState[],
  seen: Response = effectiveResponse(questions, response),
): void {
  for (const q of questions) {
    // Visibility and requiredness read `seen`: the answers of hidden
    // questions do not count (#1002).
    const visible = parentVisible && isVisible(q, seen);
    const entry: QuestionState = {
      path: `${pathPrefix}${q.id}`,
      id: q.id,
      visible,
      required: isRequired(q, seen),
      readOnly: isReadOnly(q, response),
    };
    // Hidden answers do not count (#1002): the filter reads what is shown.
    const allowed = allowedChoiceIndexes(q, seen);
    if (allowed) {
      entry.allowedChoices = allowed;
      entry.waitingOnEarlier = choiceFilterWaiting(q, seen);
      const outside = valuesOutsideNarrowed(q, response);
      if (outside.length > 0) entry.outsideList = outside;
    }
    out.push(entry);
    if (q.type !== 'group') continue;
    if (q.repeat) {
      const instances = response[q.id];
      if (!Array.isArray(instances)) continue;
      for (let i = 0; i < instances.length; i += 1) {
        const inst = instances[i];
        const instObj: Response =
          inst && typeof inst === 'object' && !Array.isArray(inst) ? (inst as Response) : {};
        walk(q.children, instObj, `${pathPrefix}${q.id}[${i}].`, visible, out);
      }
      continue;
    }
    walk(q.children, response, pathPrefix, visible, out, seen);
  }
}
