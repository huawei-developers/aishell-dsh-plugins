/**
 * The card that authorises one write on a target.
 *
 * ## Why this card exists at all
 *
 * `readOnly`, `approvedWrite` and `autonomousWrite` answer **one** question: what
 * this conversation may do to that target. The host's own approval gate answers
 * a different one — whether the sandbox lets the call execute — and its policy
 * is per Session, not per target. Rendering a target's write through that gate
 * would let a Session-wide switch decide a per-target permission, which is the
 * confusion this card exists to avoid.
 *
 * ## Why it takes over the composer slot
 *
 * That is the one place the product puts a question in front of a person, and
 * the framework's chain slot is how a surface claims it: every registration
 * offers a selector, the first non-null elects it, `null` passes to the next.
 * This one declines anything that is not its own question, so the host's
 * approval card, `ask_user_question`, plan review and the credential form keep
 * their own renderers untouched.
 *
 * ## Why the copy is a dictionary
 *
 * The question carries `intent.display` in every language the connector wrote.
 * **The browser owns the language** — it is the party that knows the reader's
 * preference — so resolving here, at render time, is what makes a language
 * switch take effect instead of freezing at ask time.
 *
 * ## Why the arguments are plain preformatted text
 *
 * An approval card is a decision, not a tool inspector. What a person needs from
 * the arguments is the one thing the sentence above cannot say: which command,
 * which body, which address. Those are read line by line, so they keep the
 * indentation they were written with and take no colouring, no disclosure
 * control and no "expand this level". A tree widget here would be a second
 * surface with its own vocabulary, and it would owe today's theme a token for
 * every colour it draws.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/client/WriteCard
 */

import { useCallback, useState, type ReactNode } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import C from './write-card.module.css'

/** One language map as a connector declared it; `en` is required. */
export interface DeclaredText {
  readonly en: string
  readonly [locale: string]: string
}

/** One option of the question being answered. */
interface PendingOption {
  readonly label: string
  readonly description?: string
}

/**
 * What one language map resolves to.
 *
 * The host's own picker: it walks the reader's active language and falls back
 * to `en`. Taking it rather than choosing here is what keeps one product on one
 * language decision.
 */
export type ResolveText = (text: DeclaredText) => string

/** The question this card answers, as the host hands it to the composer. */
export interface WriteRequestView {
  readonly id: string
  readonly question: string
  readonly detail?: string
  readonly options?: readonly PendingOption[]
  readonly intent?: {
    readonly kind?: string
    readonly approve?: string
    readonly reject?: string
    readonly display?: {
      readonly question?: DeclaredText
      readonly detail?: DeclaredText
      readonly approve?: DeclaredText
    }
    /**
     * The card's own members, which no other card reads.
     *
     * `intent` is declaration-merged and carried as JSON, so a member beside
     * `display` reaches this card without the host having a field for it — and
     * a card that does not know it ignores it.
     */
    readonly data?: { readonly args?: unknown }
  }
}

/**
 * One elected request, as the chain hands it to the card.
 *
 * **The selector's return type and the component's `matched` prop must be one
 * declaration.** The framework derives the prop type from what `select`
 * returns, so a second hand-written shape would be a card whose props are
 * narrower than the value it is actually handed — which types as `unknown` and
 * fails at the one member the card reads.
 */
export interface WriteCardMatched {
  /** Render identity of the pending request. */
  readonly key: string
  /** The request's questions; this card expects exactly one. */
  readonly questions: readonly WriteRequestView[]
  /** Where an answer goes. */
  readonly answer: (
    batch: { readonly answers: readonly { readonly id: string; readonly selected: readonly string[] }[] },
  ) => Promise<void> | void
}

/** Props of the card body. */
export interface WriteCardProps {
  /** The request the selector elected. */
  readonly matched: WriteCardMatched
  /** The host's language picker. */
  readonly resolveText: ResolveText
  /**
   * The refusal word, already in the reader's language.
   *
   * **The card owns the refusal wording, the asker owns the approval wording.**
   * Declining is the card's own act and needs no scope described; the asker sent
   * a label because the protocol compares labels, and echoing that label on
   * screen would show the reader a machine string.
   */
  readonly rejectLabel: string
  /** The heading over the arguments block, in the reader's language. */
  readonly argumentsLabel: string
}

/**
 * Render the write card.
 *
 * @param props - the elected request, the language picker, and the two labels.
 * @returns the card, or nothing when the request is not one question.
 */
export function WriteCard({ matched, resolveText, rejectLabel, argumentsLabel }: WriteCardProps): ReactNode {
  const request = matched.questions[0]
  if (request === undefined) return null
  return (
    <WriteCardBody
      request={request}
      seat={matched}
      resolveText={resolveText}
      rejectLabel={rejectLabel}
      argumentsLabel={argumentsLabel}
    />
  )
}

/** The card itself, once the request is known to be one question. */
function WriteCardBody({ request, seat, resolveText, rejectLabel, argumentsLabel }: {
  readonly request: WriteRequestView
  readonly seat: WriteCardMatched
  readonly resolveText: ResolveText
  readonly rejectLabel: string
  readonly argumentsLabel: string
}): ReactNode {
  const [busy, setBusy] = useState(false)
  const display = request.intent?.display
  // **The reader's language, with the plain string as the fallback.** A request
  // that declared no dictionary still draws the text it sent, so a card is never
  // blank.
  const question = display?.question === undefined ? request.question : resolveText(display.question)
  const detail = display?.detail === undefined ? request.detail : resolveText(display.detail)
  // **The answer is the English label, and the button is the reader's word for
  // it.** `selected` echoes the label back to the asker, which compares it with
  // what it put in `options`; the displayed text is a separate member precisely
  // so that comparison survives translation.
  const approve = request.intent?.approve ?? request.options?.[0]?.label
  const reject = request.intent?.reject ?? request.options?.[1]?.label
  const approveLabel = display?.approve === undefined ? approve : resolveText(display.approve)
  // **The call's own bytes.** Absent when the call sent none, which is a card
  // with no second section rather than one showing `{}`.
  const args = request.intent?.data?.args
  const argumentsText = args === undefined || args === null ? undefined : JSON.stringify(args, null, 2)

  const answer = useCallback((label: string) => {
    setBusy(true)
    void Promise.resolve(seat.answer({ answers: [{ id: request.id, selected: [label] }] }))
      // **A refused answer re-arms the card.** The seat rejects when the request
      // can no longer take one — the turn ended, another tab answered — and a
      // card left disabled would look like a click that did nothing.
      .catch(() => { setBusy(false) })
  }, [request.id, seat])

  if (approve === undefined || reject === undefined) return null

  return (
    <div className={C.frame}>
      <section className={C.card} aria-label={question}>
        <h2 className={C.title}>{question}</h2>
        {detail !== undefined && detail !== '' && (
          /* **The sentence, drawn as preformatted text.** What a connector puts
             here is what the call is about — a target, a route, a credential
             that goes with a removal — and the line breaks are the ones it wrote. */
          <pre className={C.sentence}>{detail}</pre>
        )}
        {argumentsText !== undefined && (
          /* **The arguments, verbatim.** The sentence above says what the call
             is for; these are what it does. A person approving a change needs
             both, because a sentence can describe a gentler change than the
             bytes carry. */
          <div className={C.arguments}>
            <span className={C.argumentsLabel}>{argumentsLabel}</span>
            <pre className={C.pre}>{argumentsText}</pre>
          </div>
        )}
        <div className={C.actions}>
          <Button variant="outline" disabled={busy} onClick={() => { answer(reject) }}>{rejectLabel}</Button>
          <Button variant="primary" disabled={busy} onClick={() => { answer(approve) }}>{approveLabel}</Button>
        </div>
      </section>
    </div>
  )
}