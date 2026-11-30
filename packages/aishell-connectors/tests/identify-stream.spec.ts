/**
 * Asking a stream what it speaks.
 *
 * ## What this pins
 *
 * A protocol is a fact about a connection, and the roster does not always carry
 * it: a pod's `containerPort` declares a number and no application protocol, so a
 * cluster files the port and nothing else. Identification is the framework's move
 * — open the far side, ask each connector that can recognise itself, and keep the
 * first that claims it.
 *
 * Two behaviours are the whole reason it is a pass rather than a connector's own
 * member, and both are asserted here:
 *
 *   - **every candidate gets its own channel**, because a probe leaves bytes
 *     behind — a Redis `PING` is answered `+PONG`, which the next connector to
 *     read that stream would take for its own reply;
 *   - **a channel that could not be opened is "not this one"**, not the end of
 *     the search, because a probe that cannot reach the far side has learned
 *     nothing about what is there.
 */

import { describe, it, expect } from 'vitest'
import { Duplex } from 'node:stream'
import type { Connector } from '../src/types.ts'
import { identifyStream } from '../src/identify.ts'

/** A duplex with nothing behind it: a probe may write and will read nothing. */
function bare(): Duplex {
  return new Duplex({ read: () => {}, write: (_chunk, _encoding, done) => { done() } })
}

/** A connector whose `identify` answers one fixed verdict. */
function claimer(protocol: string, verdict: boolean): Connector<unknown> {
  return {
    protocol,
    label: { en: protocol },
    icon: { paths: [], description: { en: protocol } },
    enrollment: [{ method: 'none' }],
    parse: () => ({ ok: true, auth: {} }),
    describe: () => ({ method: 'none', label: { en: protocol }, identity: { id: protocol } }),
    identify: async () => verdict,
  } as Connector<unknown>
}

describe('identifyStream', () => {
  it('answers the first connector that claims the stream, and asks no further one', async () => {
    const asked: string[] = []
    const candidates = [
      { id: 'mysql', connector: { ...claimer('mysql', false), identify: async () => { asked.push('mysql'); return false } } },
      { id: 'redis', connector: { ...claimer('redis', true), identify: async () => { asked.push('redis'); return true } } },
      { id: 'later', connector: { ...claimer('later', true), identify: async () => { asked.push('later'); return true } } },
    ]
    const found = await identifyStream(candidates as never, async () => ({ stream: bare(), close: async () => {} }))
    expect(found !== undefined && 'protocol' in found ? found.protocol : undefined).toBe('redis')
    // The one after the answer was never asked — its channel would have been a
    // second connection to the same port for no reason.
    expect(asked).toEqual(['mysql', 'redis'])
  })

  it('opens a fresh channel for every candidate, and closes each before the next', async () => {
    // The order is what matters: a channel still open while the next probe runs
    // is a second connection the far side counts. A probe is not a client.
    const events: string[] = []
    const candidates = [
      { id: 'a', connector: claimer('a', false) },
      { id: 'b', connector: claimer('b', false) },
    ]
    let opened = 0
    await identifyStream(candidates as never, async () => {
      // A counter of its own: `events.length` moves twice per probe, which would
      // number the second channel `1` and `2` at different moments.
      const id = String(opened)
      opened += 1
      events.push(`open:${id}`)
      return { stream: bare(), close: async () => { events.push(`close:${id}`) } }
    })
    expect(events).toEqual(['open:0', 'close:0', 'open:1', 'close:1'])
  })

  it('keeps searching when a channel cannot be opened at all', async () => {
    // A route that no longer walks, a transport that refused: the far side was
    // never reached, so nothing was learned about it and the next candidate must
    // still be asked.
    const candidates = [
      { id: 'unreachable', connector: claimer('unreachable', true) },
      { id: 'second', connector: claimer('second', true) },
    ]
    let opened = 0
    const found = await identifyStream(candidates as never, async () => {
      opened += 1
      if (opened === 1) throw new Error('the route did not walk')
      return { stream: bare(), close: async () => {} }
    })
    expect(found !== undefined && 'protocol' in found ? found.protocol : undefined).toBe('second')
  })

  it('reports every name tried when none claims it', async () => {
    const candidates = [
      { id: 'a', connector: claimer('a', false) },
      { id: 'b', connector: claimer('b', false) },
    ]
    const found = await identifyStream(candidates as never, async () => ({ stream: bare(), close: async () => {} }))
    // **"No connector claimed it" is not "nothing could be reached"**, and the
    // difference is what the caller's message is built from.
    expect(found).toMatchObject({ tried: ['a', 'b'] })
  })

  it('keeps the reason when no channel could be opened at all', async () => {
    // **A probe that never reached the far side learned nothing about it**, and
    // saying "nothing recognised it" would send a caller looking for a protocol
    // when the connection is what failed. Measured on a real cluster: every
    // attempt failing to open produced a silent `undefined`.
    const candidates = [
      { id: 'a', connector: claimer('a', true) },
      { id: 'b', connector: claimer('b', true) },
    ]
    const found = await identifyStream(candidates as never, async () => {
      throw new Error('the route did not walk')
    })
    expect(found).toMatchObject({ tried: ['a', 'b'], unreached: 'the route did not walk' })
  })

  it('asks nothing when no connector can recognise itself', async () => {
    // A connector with no `identify` is not a candidate: asking it would be
    // asking a protocol connector to guess, which is what the contract forbids.
    const plain = claimer('a', true)
    delete (plain as { identify?: unknown }).identify
    let opened = 0
    const found = await identifyStream([{ id: 'a', connector: plain }] as never, async () => {
      opened += 1
      return { stream: bare(), close: async () => {} }
    })
    expect(found).toMatchObject({ tried: [] })
    expect(opened).toBe(0)
  })

  it('names only what it asked when a later candidate claims the stream', async () => {
    // **`tried` is history, not the roster.** The search stops at the claimant,
    // so a candidate behind it was never put to the port; listing it would claim a
    // question that was not asked of a stream it did not see.
    const candidates = [
      { id: 'mysql', connector: claimer('mysql', false) },
      { id: 'redis', connector: claimer('redis', true) },
      { id: 'later', connector: claimer('later', true) },
    ]
    const found = await identifyStream(candidates as never, async () => ({ stream: bare(), close: async () => {} }))
    expect(found).toMatchObject({ protocol: 'redis', tried: ['mysql', 'redis'] })
  })

  it('reports no `unreached` when a later channel opened and answered', async () => {
    // **A channel that failed to open says nothing about a later one's answer.**
    // Measured: keeping the first failure regardless made a reached, unrecognised
    // port read as an unreachable one, which sends the caller after the route
    // when the truth is about the port.
    const candidates = [
      { id: 'first', connector: claimer('first', true) },
      { id: 'second', connector: claimer('second', false) },
    ]
    let opened = 0
    const found = await identifyStream(candidates as never, async () => {
      opened += 1
      if (opened === 1) throw new Error('transient')
      return { stream: bare(), close: async () => {} }
    })
    expect(found).not.toHaveProperty('unreached')
    expect(found).toMatchObject({ tried: ['first', 'second'] })
  })

  it('answers "not this one" rather than crashing when the stream errors', async () => {
    // **An `error` on the probe stream has nowhere else to go.** A transport that
    // hands over a stream with no `error` listener — `direct` removes its own once
    // the dial answers — turns a reset into an unhandled event, which ends the
    // host process. The probe hears it and folds it into the contract's `false`.
    // Measured: a port that reset the connection ended `dsh` outright.
    const candidates = [{
      id: 'redis',
      connector: {
        ...claimer('redis', true),
        // Answers after the reset would have arrived, so the race is the one
        // the probe is built to win.
        identify: async () => { await new Promise(resolve => setTimeout(resolve, 40)); return true },
      },
    }]
    const crashes: unknown[] = []
    const onCrash = (cause: unknown): void => { crashes.push(cause) }
    process.on('uncaughtException', onCrash)
    try {
      const found = await identifyStream(candidates as never, async () => {
        const faulting = new Duplex({ read: () => {}, write: (_chunk, _encoding, done) => { done() } })
        // Emitted on the next turn, which is when a socket's own error arrives.
        setImmediate(() => { faulting.emit('error', new Error('ECONNRESET')) })
        return { stream: faulting, close: async () => {} }
      })
      expect(found).toMatchObject({ tried: ['redis'] })
      expect(found).not.toHaveProperty('protocol')
    } finally {
      process.removeListener('uncaughtException', onCrash)
    }
    expect(crashes).toEqual([])
  })
})
