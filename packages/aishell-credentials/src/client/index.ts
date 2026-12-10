/**
 * The credential form's browser half: a schema in, a value out.
 *
 * ## What this half does
 *
 * It listens for a request a connector raised, publishes it as a pending
 * interaction so the conversation chain takes over the composer, and hands the
 * person's answer back on the submit route. `SchemaFields` draws the fields from
 * the connector's declaration; this module never decides what a field means.
 *
 * ## Why the chips are gone
 *
 * The account chips (composer dock, hero row) opened a Huawei Cloud AK/SK card
 * and showed the account name the Host verified. Both answered a question the
 * operations framework now answers per environment: **which system is this key
 * for**. Environments own their credentials, so a single global pair has no
 * meaning left — and a chip that opened one would be a second place to type the
 * same secret.
 *
 * What remains is one surface: the form, shown only while something is asking.
 *
 * ## Why the subscription opens at apply, not when a form appears
 *
 * A request published before anything is listening would never arrive, and the
 * caller would wait for a card that was never going to open. So the stream is
 * opened once, with the plugin's own lifetime, and closed with it.
 *
 * @module @huaweidevtools/aishell-dsh-client-credentials/client
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Type-only: pulls the ctx.connection merge and the fetch registry types.
import type {} from '@deepseek-ai/dsh-client-connection'
// Type-only: pulls the ctx.slots merge (the renderer owns the slot registry) and
// the conversation slot declarations this form is bound into.
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
// Type-only: pulls the ctx.slots merge (the renderer owns the slot registry).
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// Type-only: pulls ctx.uiWorkspace (openSession) and ctx.uiSession.
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
// Type-only: merges this domain's interaction into SessionPendingInteractionMap,
// so the chain's owner props type the pending interaction back to us.
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { isCredentialForm } from './CredentialFormInteraction.ts'
import { createCredentialFormVisibility } from './credential-form-visibility.ts'
import { CredentialRequestForm, type CredentialRequestFormInjected } from './CredentialRequestForm.tsx'
import { TYPERT_REMOTE } from './typert.remote.ts'
// Type-only: pulls the ctx.remote merge (the Gateway's generated namespace).
import type {} from '@deepseek-ai/dsh-api-gateway/client'
// Type-only: pulls the `ctx.locale` merge (the dictionary registry).
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { installFormMotionStyles } from './form-motion.ts'
import type { BrowserCredentialFormAnswer } from '../credential-request.ts'

/** The route a submitted value goes back on. */
const FORM_SUBMIT_ROUTE = 'api/aishell/credentials/form'

/**
 * How long a dropped stream waits before it is reopened.
 *
 * Doubling up to a ceiling, and reset whenever an attempt delivered a frame: a
 * host that is restarting is back within a second or two, one that is gone should
 * not be polled every frame.
 *
 * **The reopen is safe because the stream replays.** `FormStream.subscribe`
 * pushes the requests still waiting for an answer, so a tab that reconnects
 * learns about a form raised during the outage — the same recovery a tab that
 * loads late takes, and the reason a lossy stream is allowed here at all.
 */
const RETRY_BASE_MS = 400
const RETRY_MAX_MS = 8000

/** Services this half needs. */
export const inject = ['slots', 'uiSession', 'uiWorkspace', 'remote', 'locale']

/** One frame, as the Remote stream delivers it. */
type FormRequestEvent =
  | { readonly kind: 'request'; readonly id: string; readonly sessionId: string
      readonly title: string; readonly schema: unknown; readonly hidesWhen?: Readonly<Record<string, readonly string[]>>
      readonly error?: string }
  /**
   * That request has an answer, from whichever tab gave it.
   *
   * The stream replays requests that are still open when a tab subscribes, so a
   * reload draws the card again. There is deliberately no separate "focus this"
   * frame: a bare focus command cannot work in a tab that never received the
   * request, and re-sending the request serves both cases — see `onFormRequest`.
   */
  | { readonly kind: 'settled'; readonly id: string; readonly sessionId: string
      readonly outcome: 'submitted' | 'cancelled' | 'unavailable' }


/**
 * Mount the browser half.
 *
 * @param ctx - the client context.
 */
export function apply(ctx: ClientContext): void {
  // The form's animations, on this fiber so a reload picks up an edited rule.
  installFormMotionStyles(ctx)

  // Publish (and withdraw) the pending interaction the chain selects on. The
  // decision lives in `CredentialFormVisibility`, which is unit-tested: a missed
  // withdrawal leaves the form on screen with nothing throwing.
  const publishCredentialForm = ctx.uiSession.registerPendingInteraction(() => 0)
  const visibility = createCredentialFormVisibility({
    publish: (interaction) => publishCredentialForm(interaction, () => Promise.resolve()),
    // Read back from the framework rather than trusting the machine's own
    // record, which only an explicit `close()` clears. `sessionStatus` is the
    // live fact — the highest-precedence interaction actually in front of each
    // conversation's composer.
    isStillPending: (interaction) =>
      ctx.uiSession.sessionStatus.getSnapshot().get(interaction.sessionId as SessionId)?.pendingInteraction
      === interaction,
  })

  /**
   * Send a submitted value back on the route the Host's waterfall is holding.
   *
   * The card is withdrawn first: the answer is a value the asker stores itself,
   * so leaving the card up while the request completes would show a form for a
   * question already answered.
   */
  const answerCredentialForm = async (
    requestId: string,
    answer: BrowserCredentialFormAnswer,
  ): Promise<void> => {
    const body = answer.kind === 'submitted'
      ? { requestId, value: answer.value }
      : { requestId, cancelled: true }
    await fetch(FORM_SUBMIT_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(() => { /* the asker times out on its own; the card is already gone */ })
  }

  // **Every request a connector raises arrives here**, on the host's shared
  // WebSocket rather than a stream of this package's own: one connection per tab,
  // shared with every other stream, and no ceiling on tabs. The schema crosses to
  // the browser; the value goes back on the submit route.
  //
  // **The namespace is reached through `inject`, not `ctx.remote.x`.** Cordis
  // refuses an undeclared service read, and the namespace only exists after
  // `$mount` — so the declaration happens inside the mounted scope, which is the
  // shape the Gateway's own consumer uses.
  ctx.effect(() => {
    const fiber = ctx.plugin({
      name: 'aishell-credentials-form-stream',
      apply: async (scope: ClientContext) => {
        await scope.remote.$mount(TYPERT_REMOTE as never)
        scope.inject(['remote.aishellCredentialForm'], (remoteCtx: ClientContext) => {
          const stream = (remoteCtx.remote as unknown as {
            aishellCredentialForm: { stream(signal: AbortSignal): AsyncIterable<FormRequestEvent> }
          }).aishellCredentialForm
          const controller = new AbortController()
          remoteCtx.effect(() => () => { controller.abort() }, 'aishell-credentials: form stream lifetime')
          // **A dropped carrier ends this stream for good, so it is reopened.**
          // In the shipped gateway, `open()` is the only generator
          // behind a generated stream method and it has no supervisor — only the
          // *physical* mux reconnects. So a socket loss completes the `for await`
          // and nothing pulls again.
          //
          // **This stream is the answerer's only way to reach a page**, and its
          // absence is silent: `FormStream.attached` counts subscribers, so a tab
          // whose stream died looks like an AIShell instance with no credential UI. The
          // Host then answers `openCredentialForm` with `collecting: true` and
          // waits for a card no page will draw — the person presses "Update
          // credential" and nothing happens until they reload the whole tab.
          void (async () => {
            let attempt = 0
            while (!controller.signal.aborted) {
              let sawFrame = false
              try {
                // Frames arrive in order and each is handled before the next.
                // oxlint-disable-next-line no-await-in-loop -- see above
                for await (const event of stream.stream(controller.signal)) {
                  sawFrame = true
                  onFormRequest(event)
                }
              } catch {
                // A closed tab or a carrier failure; both are handled below.
              }
              if (controller.signal.aborted) return
              // A stream that delivered frames before ending was healthy, so the
              // next attempt starts from the fast delay again rather than
              // inheriting a backoff from an unrelated outage.
              attempt = sawFrame ? 0 : attempt + 1
              const wait = Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_MAX_MS)
              // The wait IS the loop: a retry that came back instantly would spin
              // against a host that is restarting.
              // oxlint-disable-next-line no-await-in-loop -- see above
              await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, wait)
                controller.signal.addEventListener('abort', () => {
                  clearTimeout(timer)
                  resolve()
                }, { once: true })
              })
            }
          })()
        })
      },
    } as never, {} as never)
    return () => { void fiber.dispose() }
  }, 'aishell-credentials: credential request stream')

  ctx.effect(() => () => { visibility.dispose() }, 'aishell-credentials: credential form teardown')

  /**
   * Show the form for one request.
   *
   * The schema is a declaration, so it crosses; the answer goes back on the
   * submit route, so nothing secret does.
   */
  const onFormRequest = (event: FormRequestEvent): void => {
    // **A request answered in another tab withdraws this tab's card too.** One
    // request takes exactly one answer, so a card left on screen here would fail
    // its next submit with `409` and no explanation. The host announces the
    // settlement; every tab closes what it drew.
    if (event.kind === 'settled') {
      visibility.closeFor(event.sessionId)
      return
    }
    // **The request is live, and this tab may or may not be showing it.**
    //
    // The stream re-sends a still-open request when a tab subscribes again (a
    // reload) and when a person asks for the card a second time, so one frame
    // has to serve three states. `open` is the call that does, because it is
    // idempotent per conversation and consults the framework's registry rather
    // than a local record:
    //
    //   - card up, still pending → scroll it into view and focus its first
    //     field, with nothing remounted, so what the person has typed survives;
    //   - record says open but the framework has dropped it → republish, which
    //     is the case a plain `focus()` silently missed;
    //   - no card → publish, which is the reload case.
    //
    // The conversation is named in the frame, so a tab showing a different one
    // publishes the card into *its* composer and draws nothing here.
    visibility.open(event.sessionId, {
      title: event.title,
      schema: event.schema,
      ...(event.hidesWhen === undefined ? {} : { hidesWhen: event.hidesWhen }),
      ...(event.error === undefined ? {} : { error: event.error }),
      answer: (answer: BrowserCredentialFormAnswer) => {
        visibility.close()
        void answerCredentialForm(event.id, answer)
      },
    })
  }

  // **The form, and only while something is asking.**
  //
  // A `chain` slot: `select` is a pure function, and the first entry to return
  // non-null becomes the composer. Returning the pending interaction only when
  // one is up is what makes this a takeover rather than an always-on panel —
  // the ordinary composer renders the rest of the time. This is the same
  // mechanism the approval panel and the question composer use.
  ctx.effect(() => ctx.slots.inject('conversation.composer', () => ctx.slots.register({
    name: 'conversation.composer',
    select: ({ pendingInteraction }) =>
      isCredentialForm(pendingInteraction) ? pendingInteraction : null,
    // The slot is session-scoped, so this body is bound to one conversation —
    // and the card it draws is that conversation's, not whichever card was
    // published most recently. Two tabs on two conversations each take the
    // composer of their own session, and each must see its own fields.
    inject: (sessionId: string): CredentialRequestFormInjected => ({
      currentRequest: () => visibility.currentFor(sessionId)?.request,
      // **The connector's own words, in the reader's language.** A schema may
      // declare a field's name as a translated dictionary; only the host knows
      // which language is active, so the card asks rather than guessing.
      resolveText: text => ctx.locale.resolveText(text),
    }),
  }, CredentialRequestForm)), 'aishell-credentials: credential form')
}
