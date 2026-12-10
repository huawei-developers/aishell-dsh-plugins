/**
 * The Host half of the generic credential form: ask, and wait for a value.
 *
 * ## What this owns
 *
 * **One pending request per conversation**, keyed by an id the browser echoes
 * back. It mints the id, writes nothing, and settles when the submit route
 * answers it.
 *
 * ## Why per conversation, and not one at a time process-wide
 *
 * **A browser has many tabs, and each tab is a different conversation.** A
 * process-wide limit would refuse the second tab's ask with
 * `CredentialFormBusy` and fail its tool call, while the first tab's card sat on a
 * screen nobody was looking at.
 *
 * Two requests in one conversation are still refused — they would put two cards
 * over one composer, and the second would displace the first, whose asker would
 * wait for a question no longer on screen. That is a fact about a composer, and
 * two composers are two conversations.
 *
 * ## Why no deadline
 *
 * The caller's `signal` is the only way a request ends without an answer. The
 * person may be at a console fetching a key; a number would be a guess, and
 * cutting them off mid-typing is worse than making the caller wait. A stopped
 * turn aborts the signal, which is a definite event rather than a clock.
 *
 * @module @huaweidevtools/aishell-dsh-client-credentials/credential-form-host
 */

import type { CredentialFormAnswer, CredentialFormRequest } from './credential-request.ts'

/** One request in flight, and the promise its asker is blocked on. */
export interface PendingCredentialForm {
  readonly id: string
  readonly request: CredentialFormRequest
  readonly answer: Promise<CredentialFormAnswer>
}

/** Raised when a second asker arrives while a form is already open. */
export class CredentialFormBusy extends Error {
  override readonly name = 'CredentialFormBusy'
  constructor() {
    super(
      'This conversation already has the credential form open. / 这个会话已经打开了凭证表单。'
      + ' Answer or cancel it there, then try again.',
    )
  }
}

/** The handle a plugin holds, and the route's way to answer. */
export interface CredentialFormHost {
  /**
   * Ask for one filled form. Resolves when the person submits, cancels, or the
   * request becomes unanswerable.
   *
   * @param request - the fields, the conversation, and the lifetime.
   * @param show - puts the form on screen; `false` when no browser half exists.
   * @returns what the person did.
   * @throws CredentialFormBusy when another request is already open.
   */
  ask(
    request: CredentialFormRequest,
    show: (id: string, request: CredentialFormRequest) => boolean,
  ): Promise<CredentialFormAnswer>
  /** Answer one request by id. A stale id is ignored. */
  settle(answer: CredentialFormAnswer, id: string): boolean
  /** The conversation a live request belongs to, or `undefined` once it is gone. */
  sessionOf(id: string): string | undefined
  /** Observe every settlement, so a surface can withdraw what it drew. */
  observeSettled(callback: (id: string, sessionId: string, outcome: 'submitted' | 'cancelled' | 'unavailable') => void): void
  /** Withdraw whatever is open, as `unavailable`. */
  release(): void
}

/**
 * Build the host.
 *
 * @returns the asker's handle and the route's settle path.
 */
export function createCredentialFormHost(): CredentialFormHost {
  /**
   * Pending requests by their id.
   *
   * A map, not one slot: two tabs on two conversations are two live questions,
   * and the id is what the submit route names. The value carries the session so
   * `ask` can refuse a second form for the conversation that already has one.
   */
  const pending = new Map<string, {
    readonly sessionId: string
    readonly settle: (answer: CredentialFormAnswer) => void
    /**
     * Every caller blocked on this request, not just the first.
     *
     * **A second call joins the form already on screen; it does not raise a
     * second one.** Clicking "Update credential" twice is one person asking the
     * same question twice — the card is already up, and the honest response is to
     * bring it back rather than to say no. A second click that answers
     * `NO_CREDENTIAL: no credential form could be shown` is about a form on the
     * person's screen.
     */
    readonly joiners: Array<(answer: CredentialFormAnswer) => void>
    /** Brings the open card back to the front, for a joiner to see. */
    readonly reveal: () => void
  }>()
  let counter = 0
  /**
   * Told whenever a request ends, with the conversation and the outcome.
   *
   * **Every ending goes through here**, because every one of them has to reach the
   * other tabs: one request takes exactly one answer, so a tab still showing it
   * holds a card whose submit route answers `409`, and its `Save` fails with
   * nothing explaining why.
   */
  let onSettled: ((id: string, sessionId: string, outcome: 'submitted' | 'cancelled' | 'unavailable') => void) | undefined

  /** The live request one conversation already has, if any. */
  const openFor = (sessionId: string): { id: string; entry: {
    readonly sessionId: string
    readonly settle: (answer: CredentialFormAnswer) => void
    readonly joiners: Array<(answer: CredentialFormAnswer) => void>
    readonly reveal: () => void
  } } | undefined => {
    for (const [id, entry] of pending) {
      if (entry.sessionId === sessionId) return { id, entry }
    }
    return undefined
  }

  const settle = (answer: CredentialFormAnswer, id: string): boolean => {
    const entry = pending.get(id)
    if (entry === undefined) return false
    pending.delete(id)
    entry.settle(answer)
    // **Everyone who joined gets the same answer**, which is the whole point of
    // joining: two calls, one person, one decision.
    for (const joiner of entry.joiners) joiner(answer)
    onSettled?.(id, entry.sessionId, answer.kind)
    return true
  }

  return {
    ask: (request, show) => {
      // **A conversation that already has a form open joins it.** Two cards would
      // stack over one composer, and refusing the second tells a person who
      // clicked twice that there is no credential form — about a form on their
      // screen. The card is revealed instead, which is what the second click was
      // asking for, and both callers resolve with the same answer.
      const open = openFor(request.sessionId)
      if (open !== undefined) {
        const joined = new Promise<CredentialFormAnswer>(resolve => {
          open.entry.joiners.push(resolve)
        })
        open.entry.reveal()
        return joined
      }
      counter += 1
      const id = `aishell-credential-form:${String(counter)}`
      const answer = new Promise<CredentialFormAnswer>(resolve => {
        const settleOnce = (a: CredentialFormAnswer): void => { resolve(a) }
        pending.set(id, {
          sessionId: request.sessionId,
          settle: settleOnce,
          joiners: [],
          reveal: () => { show(id, request) },
        })
      })
      // The signal is the caller's lifetime. Aborting answers `unavailable`
      // because from the form's side nothing was decided.
      request.signal?.addEventListener('abort', () => { settle({ kind: 'unavailable' }, id) }, { once: true })

      if (!show(id, request)) {
        // No browser half, so nobody will answer. Settling now is what keeps an
        // AIShell instance without a credential UI from hanging on a tool call.
        settle({ kind: 'unavailable' }, id)
      }
      return answer
    },

    settle,

    sessionOf: (id) => pending.get(id)?.sessionId,

    observeSettled: (callback) => { onSettled = callback },

    release: () => {
      // A copy: `settle` deletes from the map while this iterates it.
      // oxlint-disable-next-line no-useless-spread -- see above
      for (const id of [...pending.keys()]) settle({ kind: 'unavailable' }, id)
    },
  }
}
