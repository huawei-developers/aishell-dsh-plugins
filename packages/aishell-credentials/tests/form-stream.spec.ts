/**
 * The form stream's replay contract.
 *
 * A request is a **state** the Host holds until it is answered, not a one-off
 * event, so a tab that subscribes late has to learn about it. What is under test
 * is exactly that, and the three ways it can go wrong:
 *
 *   - a request still open is missed by a subscriber that arrived after it was
 *     published, so the form vanishes on reload while the Host still waits;
 *   - an answered request is replayed to the same late subscriber, which draws a
 *     card whose submit route can only answer `409`;
 *   - a repeat open does not reach a subscriber, so a second click on "Update
 *     credential" changes nothing on screen.
 *
 * The Cordis service is mounted for real (a `Context` plus the plugin's own
 * lifetime) rather than stubbed, because the replay runs off the service's own
 * subscription path and a stub would test the stub.
 */

import { describe, it, expect } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { FormStream } from '../src/form-stream.ts'

/** One request frame, as a connector's ask produces it. */
const ask = (id: string, sessionId = 'session-1') => ({
  kind: 'request' as const,
  id,
  sessionId,
  title: 'hw-prod',
  schema: { type: 'string' },
})

/** A subscriber that records every frame it is handed. */
function recorder() {
  const frames: ReturnType<typeof ask>[] = []
  let ended = false
  return {
    frames,
    get ended() { return ended },
    subscriber: {
      push(frame: ReturnType<typeof ask>): void { frames.push(frame) },
      end(): void { ended = true },
    },
  }
}

/** Mount the service on a real context, and give back its disposer. */
function mount(): { stream: FormStream; dispose: () => Promise<void> } {
  const ctx = new Context()
  const stream = new FormStream(ctx)
  return { stream, dispose: async () => { await ctx.fiber.dispose() } }
}

describe('form stream — a late subscriber gets the live requests', () => {
  it('delivers a request published before it subscribed', async () => {
    const { stream, dispose } = mount()
    stream.emit(ask('a'))

    const { frames, subscriber } = recorder()
    stream.subscribe(subscriber)

    // The reload case: the Host still holds this question, so the page that
    // arrives late has to be told about it or the form is gone for good.
    expect(frames.map(f => f.id)).toEqual(['a'])
    await dispose()
  })

  it('does not deliver a request that was answered', async () => {
    const { stream, dispose } = mount()
    stream.emit(ask('a'))
    stream.emit({ kind: 'settled', id: 'a', sessionId: 'session-1', outcome: 'cancelled' })

    const { frames, subscriber } = recorder()
    stream.subscribe(subscriber)

    // Replaying it would draw a card whose submit route answers 409 — a form
    // that cannot be answered, opened by the machinery meant to recover it.
    expect(frames).toEqual([])
    await dispose()
  })

  it('delivers a request published after it subscribed', async () => {
    const { stream, dispose } = mount()
    const { frames, subscriber } = recorder()
    stream.subscribe(subscriber)

    stream.emit(ask('a'))

    expect(frames.map(f => f.id)).toEqual(['a'])
    await dispose()
  })

  it('replays only the conversation that asked', async () => {
    const { stream, dispose } = mount()
    stream.emit(ask('a', 'session-1'))
    stream.emit(ask('b', 'session-2'))
    const { frames, subscriber } = recorder()
    stream.subscribe(subscriber)

    stream.replay('session-1')

    // `subscribe` delivers both — each tab filters by conversation itself.
    // `replay` is the narrower call: it is a person in ONE conversation asking
    // to see their card again.
    expect(frames.map(f => f.id)).toEqual(['a', 'b', 'a'])
    await dispose()
  })

  it('replays a repeat open to a tab that already drew the card', async () => {
    const { stream, dispose } = mount()
    const { frames, subscriber } = recorder()
    stream.subscribe(subscriber)
    stream.emit(ask('a'))
    expect(frames).toHaveLength(1)

    // A second click on "Update credential": the card is on screen, so this has
    // to reach the tab that drew it. A bare "focus this" signal could not — a
    // tab that reloaded has nothing to focus.
    stream.replay('session-1')

    expect(frames.map(f => f.id)).toEqual(['a', 'a'])
    await dispose()
  })

  it('stops replaying a request once it settles', async () => {
    const { stream, dispose } = mount()
    stream.emit(ask('a'))
    stream.emit({ kind: 'settled', id: 'a', sessionId: 'session-1', outcome: 'submitted' })

    const { frames, subscriber } = recorder()
    stream.subscribe(subscriber)
    stream.replay('session-1')

    expect(frames).toEqual([])
    await dispose()
  })
})