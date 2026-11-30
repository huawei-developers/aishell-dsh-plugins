/**
 * The credential form's Host half: one request in, one value out.
 *
 * ## What this package is
 *
 * **It draws a schema, it does not know a system.** A connector — an operations
 * connector, a cloud connector, anything — declares the fields its credential
 * needs and asks through `aishell/credential-request`. This package turns that
 * declaration into a form in the conversation, and hands the submitted value
 * back to whoever asked. The asker validates it with its own `parse` and stores
 * it under its own scope; nothing here writes a credential, because this package
 * has no idea which system the fields belong to.
 *
 * ## Why this is a mechanism and not an account
 *
 * **A credential belongs to one environment** (`target/<label>`). A global
 * account card cannot say which environment a key is for, which is the question
 * the framework exists to answer — so a store key of its own and a login beside
 * it would answer it twice, differently.
 *
 * What is left is the part that is general: a schema, a form, a value. AI Shell's
 * own login is OIDC, a different question from any cloud account's key,
 * and belongs to a package of its own.
 *
 * ## What crosses the boundary
 *
 * The **schema** goes to the browser, which is public by construction — it is a
 * declaration. The **value** comes back over the submit route, which exists for
 * that one question, and is handed to the asker without being stored here. The
 * settings document never carries either: it holds one volatile field naming the
 * open request (for the chip path) and nothing else.
 *
 * @module @huaweidevtools/aishell-dsh-client-credentials
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import { createCredentialFormHost, CredentialFormBusy, type CredentialFormHost } from './credential-form-host.ts'
import type { CredentialFormAnswer, CredentialFormRequest } from './credential-request.ts'
import { FormRemote, FormStream } from './form-stream.ts'

/** Plugin name, used as the Loader row id. */
export const name = 'aishell-client-credentials'

/**
 * Services this half needs.
 *
 * `connection` carries the routes and the push stream. Nothing else: a credential
 * form needs no settings document, no tool registry and no session store — the
 * request arrives on the waterfall and the answer returns on it.
 */
export const inject = ['tools', 'connection']

/** The form's submit route; also what the browser posts a cancel to. */
export const CREDENTIAL_FORM_SUBMIT_PATH = '/api/aishell/credentials/form'

/** The push stream a browser listens on for new requests. */
/** Plugin settings. Volatile throughout: none of it belongs on disk. */
export interface Config {
  /** A pending request's token, so a page that loads late can still open it. */
  readonly credentialFormRequest: string
}

/**
 * Mount the form mechanism.
 *
 * @param ctx - the plugin context.
 */
export function apply(ctx: Context): void {
  const form: CredentialFormHost = createCredentialFormHost()
  // **The push channel rides the host's own carrier.** A `text/event-stream`
  // route holds a connection from the browser's per-origin pool for its whole
  // life, and a page with more than one stream drains that pool: the submit route
  // a person needs in order to answer queues behind it. This is the same request
  // as a Remote stream on `/api/remote.mux`.
  const events = new FormStream(ctx)

  /**
   * Repeat this conversation's open questions to every tab.
   *
   * **A frame on the push stream, not a Cordis event.** The host and the page
   * are two Cordis instances and `ctx.emit` crosses neither — the event version
   * of this did nothing at all. The stream is the one channel that reaches the
   * browser.
   *
   * **The frame is the request itself, not a bare "focus it".** Focusing is a
   * verb that only works on a card already in the document, so a tab that
   * reloaded while a form was open had nothing to focus and every later click
   * did nothing at all. Re-sending the live request lets each tab take the step
   * *it* needs: one that has the card brings it forward with its typed value
   * intact, one that never drew it opens it, one showing another conversation
   * ignores it. reload with a form open, then click "Update
   * credential" twice — both clicks were silent before this.
   *
   * @param sessionId - the conversation whose open questions should be repeated.
   */
  const revealForm = (sessionId: string): void => {
    events.replay(sessionId)
  }

  // **Every settlement is announced to every tab**, whichever path produced it —
  // a submit, a cancel, an aborted turn, or a host that found nobody listening.
  // Registered here rather than called from the routes so no ending can be
  // forgotten, which is the bug this closes: one request takes one answer, and a
  // tab still showing it would hold a card whose next submit answers `409`.
  form.observeSettled((id, sessionId, outcome) => {
    events.emit({ kind: 'settled', id, sessionId, outcome })
  })
  ctx.effect(() => {
    const fiber = ctx.plugin(FormRemote as never, events as never)
    return () => { void fiber.dispose() }
  }, 'aishell-credentials: form remote')

  // **The waterfall a connector asks through.** An answerer claims the request
  // by returning an answer, or delegates with `next()`. This package is the one
  // that draws forms, so it claims by pushing the schema to the browser and
  // waiting for the submit route to settle it.
  ctx.effect(() => ctx.on('aishell/credential-reveal', (request: { readonly sessionId: string }) => {
    revealForm(request.sessionId)
  }), 'aishell-credentials: credential reveal')

  ctx.effect(() => ctx.on('aishell/credential-request', async (
    request: CredentialFormRequest,
    next: () => Promise<CredentialFormAnswer>,
  ): Promise<CredentialFormAnswer> => {
    try {
      return await form.ask(request, (id, req) => {
        // Delivered on the push stream, and `false` when nobody is listening:
        // the asker then learns immediately that no form can appear, instead of
        // waiting for an answer that has nowhere to land.
        if (!events.attached) return false
        // The frame carries the conversation, the title and the declared fields;
        // the id is what the submit route echoes back. No value crosses here.
        events.emit({
          kind: 'request',
          id,
          sessionId: req.sessionId,
          title: req.title,
          schema: req.schema,
          ...(req.hidesWhen === undefined ? {} : { hidesWhen: req.hidesWhen }),
          // **Carried only when there is one.** `exactOptionalPropertyTypes`
          // separates "absent" from "present and undefined", and a frame that
          // said `error: undefined` would be a second spelling of the same fact.
          ...(req.error === undefined ? {} : { error: req.error }),
        })
        return true
      })
    } catch (error) {
      // **Only a busy conversation delegates; anything else propagates.** A catch
      // that swallowed every throw would replace the reason a form could not open
      // with "nobody answered", and the caller's refusal would name the wrong
      // problem. A busy conversation is the one case where a later answerer might
      // show it somewhere this one cannot.
      if (error instanceof CredentialFormBusy) return await next()
      throw error
    }
  }), 'aishell-credentials: credential request')

  // **The submit route.** One value, one request. The body names the request it
  // answers, because a form can be superseded: a second ask replaces the first,
  // and an answer to the old one must not settle the new card. Nothing here
  // interprets the value — the asker's `parse` does that, and this route only
  // hands it over.
  ctx.effect(() => ctx.connection.fetch.register({
    path: CREDENTIAL_FORM_SUBMIT_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request: Request): Promise<Response> => {
      let body: { requestId?: unknown; value?: unknown; cancelled?: unknown }
      try {
        body = JSON.parse(await request.text()) as typeof body
      } catch {
        return Response.json({ ok: false, reason: 'malformed' }, { status: 400 })
      }
      const requestId = typeof body.requestId === 'string' ? body.requestId : undefined
      if (requestId === undefined) {
        return Response.json({ ok: false, reason: 'malformed' }, { status: 400 })
      }
      // A cancel is its own arm rather than an empty value: the asker has to be
      // able to tell "the person declined" from "the person submitted nothing",
      // and an empty object would read as the latter.
      if (body.cancelled === true) {
        const accepted = form.settle({ kind: 'cancelled' }, requestId)
        return Response.json({ ok: accepted }, { status: accepted ? 200 : 409 })
      }
      const value = typeof body.value === 'object' && body.value !== null && !Array.isArray(body.value)
        ? body.value as Record<string, unknown>
        : undefined
      if (value === undefined) {
        return Response.json({ ok: false, reason: 'malformed' }, { status: 400 })
      }
      const accepted = form.settle({ kind: 'submitted', value }, requestId)
      return Response.json({ ok: accepted }, { status: accepted ? 200 : 409 })
    },
  }), 'aishell-credentials: credential form submit route')

  // The stream's own lifetime: it belongs to this fiber, and every subscriber
  // goes with it.
  ctx.effect(() => () => { events.closeAll() }, 'aishell-credentials: form stream teardown')
}