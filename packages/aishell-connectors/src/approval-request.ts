/**
 * The one request shape the host's own approval check accepts.
 *
 * ## Why this is a function of its own
 *
 * `dsh-user-questions` validates an `approval` intent before it dispatches, and
 * one of its checks is that the request carries **no** `wait`:
 *
 * > `approval question … requires a blocking request without wait`
 *
 * `wait` is what `askTimed` adds for a foreground wait a browser may claim. A
 * permission decision holds the tool call until it is answered, so it is a plain
 * `ask()` — and a request carrying both would be refused with `BAD_INTENT`, the
 * tool call dying on a card nobody ever saw.
 *
 * **That is the kind of rule a test can only hold if the request is a value.**
 * Built inline inside the plugin's closure, the request would be reachable only
 * through a mounted host; as a function here, a suite asserts on the exact object
 * the surface is handed.
 *
 * ## Why the answer is one language
 *
 * `AskUserQuestionAnswerItem.selected` echoes the chosen label back, and an
 * answer that was a dictionary could not be compared with anything. So the labels
 * are the English halves — the value the caller compares. The *displayed* words
 * travel separately on `intent.display`, which is what a capable card renders.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/approval-request
 */

import type { LocalizedText } from './types.ts'
import { TARGET_WRITE_QUESTION } from './question-id.ts'

/** What one approval request says. */
export interface ApprovalCopy {
  /**
   * What the change is about to do, in the model's own words.
   *
   * **One string, not a dictionary.** The model already chose a language when it
   * spoke in the conversation; a card that translated its sentence would be
   * showing it a wording the person did not write and the model did not say.
   */
  readonly purpose: string
  readonly detail: LocalizedText
  readonly approve: LocalizedText
  readonly cancel: LocalizedText
  /**
   * The call's own arguments, shown beside the sentence.
   *
   * **Not a prose field, and deliberately.** A sentence can describe a gentler
   * change than the bytes carry; the bytes are the change. The browser half
   * draws these as a JSON tree, so the shape a person checks is the shape the
   * call sends.
   */
  readonly args?: unknown
}

/** One question as `ask()` receives it. */
export interface ApprovalQuestion {
  readonly id: string
  readonly question: string
  readonly detail: string
  readonly options: readonly { readonly label: string }[]
  readonly intent: {
    readonly kind: 'approval'
    readonly approve: string
    readonly reject: string
    readonly display: {
      readonly question: LocalizedText
      readonly detail: LocalizedText
      readonly approve: LocalizedText
    }
    /**
     * The call's arguments as the card's own member.
     *
     * **The host's item type has no field for this**, and inventing one on the
     * wire would be a shape nothing validates. A question's `intent` is
     * declaration-merged and carried as JSON, so this rides beside `display`
     * where a card that knows the id can read it and every other card ignores it.
     */
    readonly data?: { readonly args?: unknown }
  }
}

/**
 * Build the question one approval is asked with.
 *
 * @param copy - what the card says, in both languages.
 * @returns the question, with the English labels as the answer values.
 */
export function approvalQuestion(copy: ApprovalCopy): ApprovalQuestion {
  // **The English halves are the answer values.** The caller compares the
  // echoed label against `approve.en`, so that is what `options` carries.
  const approve = copy.approve.en
  const cancel = copy.cancel.en
  return {
    id: TARGET_WRITE_QUESTION,
    // **Plain strings in the wire contract.** A card that reads `intent.display`
    // draws the reader's language; one that does not falls back to these, which
    // are legible rather than `[object Object]`.
    // **The model's sentence, verbatim, as the question.** It is what a card
    // shows as its heading, and it is already in the language the model spoke.
    question: copy.purpose,
    detail: copy.detail.en,
    // Approve first: the ordering a person reads as the primary action.
    options: [{ label: approve }, { label: cancel }],
    // **Presentation only: both languages, and the reader picks.** The kind is
    // `approval` because this is a permission decision with fixed actions. The
    // answer encoding is unchanged either way.
    intent: {
      kind: 'approval',
      approve,
      reject: cancel,
      display: {
        // **The purpose is one language, so `en` carries it.** `resolveText`
        // falls through to `en` whenever the active locale has no entry, which is
        // what makes a single string render as itself rather than as a missing
        // translation.
        question: { en: copy.purpose },
        detail: copy.detail,
        approve: copy.approve,
      },
      ...(copy.args === undefined ? {} : { data: { args: copy.args } }),
    },
  }
}

/**
 * The whole request body, as the question surface receives it.
 *
 * **No `wait`, and that is the point of building it here.** Everything else the
 * caller holds — the agent, the call's cancellation — is spread in, so a future
 * member that starts carrying a `wait` would have to be added at this one line
 * rather than slipped into a closure.
 *
 * @param copy - what the card says.
 * @param extra - the agent, and the call's cancellation when it has one.
 * @returns the request body.
 */
export function approvalAsk(copy: ApprovalCopy, extra: {
  readonly agent: object
  readonly signal?: AbortSignal
}): Record<string, unknown> {
  return {
    agent: extra.agent,
    ...(extra.signal === undefined ? {} : { signal: extra.signal }),
    questions: [approvalQuestion(copy)],
  }
}