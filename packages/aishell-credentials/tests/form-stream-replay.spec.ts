/**
 * A tab that reconnects must learn about the form that was raised while it was
 * gone — and a tab whose stream died must reconnect at all.
 *
 * ## The failure this pins
 *
 * `FormStream.attached` counts subscribers, so a tab whose stream ended looks
 * exactly like an AIShell instance with no credential UI. The Host then answers
 * `openCredentialForm` with `collecting: true` and waits for a card no page will
 * draw: the person presses "Update credential" and **nothing happens**, with no
 * error anywhere. Measured: reloading the tab fixed it, because the reload
 * re-subscribed — the remaining tabs stayed dead.
 *
 * Two halves make the recovery work, and each fails differently:
 *
 *   - the stream reopens after the carrier dropped (client side),
 *   - the reopened subscription is handed the requests still waiting (host side).
 *
 * The replay is host-side and testable here; the reopen is the client loop beside
 * it, pinned by the same reasoning.
 */

import { describe, it, expect } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { FormStream } from '../src/form-stream.ts'

/** One request, as a connector's ask produces it. */
const ask = (id: string, sessionId = 'session-1') => ({
  kind: 'request' as const,
  id,
  sessionId,
  title: 'hw-prod',
  schema: { type: 'string' },
})

/** A subscriber that records what it was handed. */
function recorder() {
  const frames: ReturnType<typeof ask>[] = []
  return {
    frames,
    subscriber: {
      push(frame: ReturnType<typeof ask>): void { frames.push(frame) },
      end(): void { /* nothing to release */ },
    },
  }
}

describe('the credential stream replays to a reconnecting tab', () => {
  it('hands a new subscriber the request raised while it was disconnected', async () => {
    const ctx = new Context()
    const stream = new FormStream(ctx)

    // The form was raised while this tab's stream was dead.
    stream.emit(ask('a'))

    // The tab reconnects: a fresh subscription, exactly what the client's reopen
    // loop creates.
    const { frames, subscriber } = recorder()
    stream.subscribe(subscriber)

    expect(frames.map(f => f.id)).toEqual(['a'])
    await ctx.fiber.dispose()
  })

  it('does not replay a request that was answered during the outage', async () => {
    const ctx = new Context()
    const stream = new FormStream(ctx)
    stream.emit(ask('a'))
    // Another tab answered it — the settled frame is what every tab hears.
    stream.emit({ kind: 'settled', id: 'a', sessionId: 'session-1', outcome: 'submitted' })

    const { frames, subscriber } = recorder()
    stream.subscribe(subscriber)

    // Drawing it again would open a card whose submit route answers 409.
    expect(frames).toEqual([])
    await ctx.fiber.dispose()
  })

  it('replays to the reconnected tab without disturbing the one that stayed', async () => {
    // The old tab's subscription is gone (its generator ended), so `subscribe`
    // sees one subscriber. A second live tab must also keep receiving new
    // requests rather than being replaced by the reconnect.
    const ctx = new Context()
    const stream = new FormStream(ctx)
    const first = recorder()
    stream.subscribe(first.subscriber)

    stream.emit(ask('a'))
    const second = recorder()
    stream.subscribe(second.subscriber)

    // The new one is caught up…
    expect(second.frames.map(f => f.id)).toEqual(['a'])
    // …and the first keeps receiving what comes after.
    stream.emit(ask('b', 'session-2'))
    expect(first.frames.map(f => f.id)).toEqual(['a', 'b'])
    await ctx.fiber.dispose()
  })
})
