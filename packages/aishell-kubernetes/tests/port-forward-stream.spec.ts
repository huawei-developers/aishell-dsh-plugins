/**
 * The stream a port-forward hands on carries both directions.
 *
 * ## The failure this pins
 *
 * `portForward(namespace, pod, ports, output, err, input)` takes the two
 * directions as separate streams: what the container sends arrives on `output`,
 * and what **this end sends** must be written to `input`. The channel therefore
 * has to hand a protocol connector one object whose writes reach `input` and
 * whose reads come from `output`.
 *
 * Handing the readable half instead leaves a stream that accepts writes and
 * discards them, because `output` has no reader. Measured against a live Redis
 * server through a port-forward's own framing: the client reported `SET`
 * answering `OK` and `GET` answering the value just set, the server received no
 * byte at all, and the "reply" the client parsed was its own command echoed back
 * down the readable half. A connector that believes it wrote is worse than one
 * that refuses, so the shape is asserted here rather than left to the wiring.
 */

import { describe, it, expect } from 'vitest'
import { PassThrough } from 'node:stream'
import { portForwardStream } from '../src/index.ts'

describe('portForwardStream', () => {
  it('hands a write to the port-forward\'s input, not to its output', async () => {
    const out = new PassThrough()
    const input = new PassThrough()
    const sent: string[] = []
    input.on('data', (chunk: Buffer) => { sent.push(chunk.toString()) })

    const stream = portForwardStream(out, input)
    stream.write('PING\r\n')
    await settle()

    expect(sent.join('')).toBe('PING\r\n')
  })

  it('reads what the container pushed, and ends when the container ends', async () => {
    const out = new PassThrough()
    const input = new PassThrough()
    const stream = portForwardStream(out, input)

    const read: string[] = []
    stream.on('data', (chunk: Buffer) => { read.push(chunk.toString()) })
    out.write('+PONG\r\n')
    await settle()
    expect(read.join('')).toBe('+PONG\r\n')

    const ended = new Promise<void>(resolve => { stream.once('end', () => { resolve() }) })
    out.end()
    await ended
  })

  it('tears the port-forward down when either side is destroyed', async () => {
    const out = new PassThrough()
    const input = new PassThrough()
    const stream = portForwardStream(out, input)
    // A dead transport must not leave a half-open stream behind: a protocol
    // speaking on it would sit on a channel that cannot deliver.
    stream.destroy()
    await settle()
    expect(out.destroyed).toBe(true)
    expect(input.destroyed).toBe(true)
  })

  it('ends the readable side when the socket closes, and raises no uncaught error', async () => {
    // **The socket is where the death is observable.** Measured: when the
    // port-forward's socket closes, `out` neither ends nor closes and is not
    // destroyed, so a watch on `out` would never run. `portForward` returns the
    // socket for this, and its `close` fires.
    //
    // **No `error` on the duplex.** Measured: with the socket closed under a Redis
    // session, a `destroy(cause)` here surfaced as `dsh: fatal uncaught
    // exception`, because the protocol connector installs no `error` listener on a
    // stream it did not open. The reader gets `end` instead, which is the answer
    // it needs.
    const out = new PassThrough()
    const input = new PassThrough()
    const listeners: (() => void)[] = []
    const socket = { on: (_event: 'close', listener: () => void) => { listeners.push(listener) } }
    const stream = portForwardStream(out, input, socket)
    const uncaught: string[] = []
    const onUncaught = (cause: Error): void => { uncaught.push(cause.message) }
    process.on('uncaughtException', onUncaught)
    let failed = false
    stream.on('error', () => { failed = true })
    stream.resume()
    for (const listener of listeners) listener()
    await new Promise(resolve => { stream.once('end', resolve) })
    process.removeListener('uncaughtException', onUncaught)
    expect(failed).toBe(false)
    expect(uncaught).toEqual([])
  })

  it('refuses a write after the death, and sends no byte to the port-forward', async () => {
    // **A write into a dead channel must not look like a write.** Measured: with
    // only the readable side ended, a write still reached `input` and its callback
    // answered success, so a protocol would report a command sent over a channel
    // that is gone. The bytes are counted here because the callback alone can be
    // satisfied by a stream that swallowed them.
    const out = new PassThrough()
    const input = new PassThrough()
    const reached: number[] = []
    input.on('data', () => { reached.push(1) })
    const listeners: (() => void)[] = []
    const stream = portForwardStream(out, input, { on: (_e, l) => { listeners.push(l) } })
    stream.resume()
    for (const listener of listeners) listener()
    // Let the destroy this death schedules run: `end` is delivered first, and the
    // teardown follows on the next turn.
    await new Promise(resolve => { setTimeout(resolve, 20) })
    const cause = await new Promise<NodeJS.ErrnoException | null | undefined>(resolve => {
      stream.write('SET k v', error => { resolve(error as NodeJS.ErrnoException | null | undefined) })
    })
    expect(cause?.code).toBe('ERR_STREAM_DESTROYED')
    expect(reached.length).toBe(0)
  })
})

/** Let a `PassThrough` deliver what was written to it. */
function settle(): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, 20) })
}
