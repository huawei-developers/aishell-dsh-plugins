/**
 * The credential form's one contract: **one request, one answer, one form.**
 *
 * What is under test is the bookkeeping in `form.ask` / `form.settle`, because
 * that is where a form can be lost:
 *
 *   - a second caller while one is waiting joins the same request, because both
 *     are waiting for the same person to fill the same fields;
 *   - an answer carrying a stale request id is refused, because the person may
 *     have cancelled one form and a later ask replaced it — settling the new card
 *     with the old answer would answer a question nobody asked;
 *   - a cancel is its own arm, because the asker must tell "declined" from
 *     "submitted nothing".
 *
 * The routes and the push stream are stubs: this suite drives the host object
 * directly.
 */

import { describe, it, expect } from 'vitest'
import { createCredentialFormHost } from '../src/credential-form-host.ts'
import type { CredentialFormRequest } from '../src/credential-request.ts'

/** A request shaped like the one a connector raises. */
const request: CredentialFormRequest = {
  sessionId: 'session-1',
  title: 'hw-prod',
  schema: { type: 'string' },
}

/** A delivery function that records what was pushed, and whether it landed. */
function pusher(live = true) {
  const pushed: { id: string, request: CredentialFormRequest }[] = []
  const deliver = (id: string, req: CredentialFormRequest): boolean => {
    if (!live) return false
    pushed.push({ id, request: req })
    return true
  }
  return { pushed, deliver }
}

describe('credential form host — one form per request', () => {
  it('pushes the request and resolves with the submitted value', async () => {
    const form = createCredentialFormHost()
    const { pushed, deliver } = pusher()
    const waiting = form.ask(request, deliver)

    expect(pushed).toHaveLength(1)
    expect(pushed[0]!.request.title).toBe('hw-prod')

    const accepted = form.settle({ kind: 'submitted', value: { ak: 'A' } }, pushed[0]!.id)
    expect(accepted).toBe(true)
    await expect(waiting).resolves.toEqual({ kind: 'submitted', value: { ak: 'A' } })
  })

  it('joins a second request in the same conversation, and serves another conversation', async () => {
    const form = createCredentialFormHost()
    const { pushed, deliver } = pusher()

    // Two conversations: two cards, each answerable in its own tab.
    const first = form.ask(request, deliver)
    const second = form.ask({ ...request, sessionId: 'session-2' }, deliver)
    expect(pushed).toHaveLength(2)

    // A second request in the FIRST conversation joins the card already on
    // screen — a person who clicked twice is asking to see it, not to be told
    // there is no form. Measured: refusing answered `NO_CREDENTIAL: no credential
    // form could be shown`, about a form on their screen.
    const third = form.ask(request, deliver)
    // **The join re-delivers the SAME request id.** That is the reveal: the card
    // is on screen, so the person is shown it again rather than given a second
    // one. Distinct ids is therefore the assertion — a new card would mint one.
    expect(new Set(pushed.map(p => p.id)).size).toBe(2)

    form.settle({ kind: 'submitted', value: { ak: 'a' } }, pushed[0]!.id)
    form.settle({ kind: 'cancelled' }, pushed[1]!.id)
    // Both callers on the joined request get the same answer.
    await expect(first).resolves.toEqual({ kind: 'submitted', value: { ak: 'a' } })
    await expect(third).resolves.toEqual({ kind: 'submitted', value: { ak: 'a' } })
    await expect(second).resolves.toEqual({ kind: 'cancelled' })
  })

  it('refuses an answer whose request id is not the live one', async () => {
    const form = createCredentialFormHost()
    const { pushed, deliver } = pusher()
    const waiting = form.ask(request, deliver)

    // The person cancelled, and a later ask replaced the card.
    form.settle({ kind: 'cancelled' }, pushed[0]!.id)
    await expect(waiting).resolves.toEqual({ kind: 'cancelled' })

    const next = form.ask(request, deliver)
    const stale = form.settle({ kind: 'submitted', value: { ak: 'old' } }, pushed[0]!.id)
    expect(stale).toBe(false)

    form.settle({ kind: 'submitted', value: { ak: 'new' } }, pushed[1]!.id)
    await expect(next).resolves.toEqual({ kind: 'submitted', value: { ak: 'new' } })
  })

  it('reports unavailable when nothing can deliver the request', async () => {
    const form = createCredentialFormHost()
    const { deliver } = pusher(false)
    await expect(form.ask(request, deliver)).resolves.toEqual({ kind: 'unavailable' })
  })

  it('accepts a fresh request after a cancel', async () => {
    const form = createCredentialFormHost()
    const { pushed, deliver } = pusher()
    const first = form.ask(request, deliver)
    form.settle({ kind: 'cancelled' }, pushed[0]!.id)
    await first

    const second = form.ask(request, deliver)
    expect(pushed).toHaveLength(2)
    form.settle({ kind: 'submitted', value: { ak: 'B' } }, pushed[1]!.id)
    await expect(second).resolves.toEqual({ kind: 'submitted', value: { ak: 'B' } })
  })
})