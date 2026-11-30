/**
 * Identifying a stream as Redis, without handing over a password.
 *
 * ## The failure this pins
 *
 * The obvious way to ask "is this Redis?" is to open the connector and read the
 * error. Measured, that writes `AUTH <password>` and `INFO` **before a byte comes
 * back** — so the attempt hands the person's password to whatever is listening,
 * which is the one thing an unknown port must not receive.
 *
 * `identify` exists to ask the same question with a command that carries no
 * secret, and this asserts both halves: a Redis server answers it, and a server
 * speaking something else does not.
 *
 * ## Why a real server for the positive case
 *
 * The reply grammar is the test — `+`, `-`, `:`, `$`, `*` — and that grammar is
 * the server's, not something this package composes. A stub would prove the
 * promise plumbing and nothing about what a Redis instance actually answers,
 * including with a password set.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer, connect as netConnect, type Server } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { redisConnector } from '../src/index.ts'

const PORT = 16400
let root: string | undefined
let server: ChildProcess | undefined

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'redis-identify-'))
  server = spawn('redis-server', [
    '--port', String(PORT),
    '--bind', '127.0.0.1',
    '--save', '',
    '--appendonly', 'no',
    '--dir', root,
    '--requirepass', 'probe-pass',
  ], { stdio: 'ignore' })
  await new Promise(resolve => setTimeout(resolve, 600))
}, 30_000)

afterAll(() => {
  server?.kill()
  if (root !== undefined) rmSync(root, { recursive: true, force: true })
})

/** One socket as the duplex a transport would hand over. */
async function channelTo(port: number): Promise<{ stream: ReturnType<typeof netConnect>; socket: ReturnType<typeof netConnect> }> {
  const socket = netConnect({ host: '127.0.0.1', port })
  await new Promise<void>(resolve => { socket.once('connect', () => { resolve() }) })
  return { stream: socket, socket }
}

describe('the Redis identify probe', () => {
  it('claims a server whose password is set, without sending it', async () => {
    // The server has `requirepass` on, so the answer is `-NOAUTH` — which is a
    // Redis reply and not a successful one. That distinction is the point: a
    // probe must recognise a server it cannot yet log in to.
    const { stream, socket } = await channelTo(PORT)
    const sent: Buffer[] = []
    socket.on('data', () => {})
    const original = socket.write.bind(socket)
    ;(socket as unknown as { write: (chunk: string) => boolean }).write = (chunk: string) => {
      sent.push(Buffer.from(chunk))
      return original(chunk)
    }
    const claimed = await redisConnector.identify!(stream as never)
    expect(claimed).toBe(true)
    // **No password crosses the wire.** The only command is `PING`, and the
    // server's password appears nowhere in what the probe wrote.
    const written = Buffer.concat(sent).toString()
    expect(written).toContain('PING')
    expect(written).not.toContain('AUTH')
    expect(written).not.toContain('probe-pass')
    socket.destroy()
  }, 20_000)

  it('does not claim a server that answers in another protocol', async () => {
    // An HTTP-ish reply: the first byte is `H`, which is outside the Redis reply
    // grammar. A probe that claimed it would have a Redis client parse an HTTP
    // status line.
    const plain: Server = createServer(socket => {
      socket.once('data', () => { socket.write('HTTP/1.1 400 Bad Request\r\n\r\n') })
    })
    await new Promise<void>(resolve => { plain.listen(0, '127.0.0.1', () => { resolve() }) })
    const address = plain.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    const { stream, socket } = await channelTo(port)
    expect(await redisConnector.identify!(stream as never)).toBe(false)
    socket.destroy()
    plain.close()
  }, 20_000)

  it('does not claim a port that says nothing', async () => {
    // **Silence is the ordinary answer of an unknown pod.** It must come back as
    // "not this one" rather than waiting for the framework's deadline, because a
    // port with a proxy in front of it may never speak.
    const silent: Server = createServer(() => { /* accepts, says nothing */ })
    await new Promise<void>(resolve => { silent.listen(0, '127.0.0.1', () => { resolve() }) })
    const address = silent.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    const { stream, socket } = await channelTo(port)
    const verdict = await Promise.race([
      redisConnector.identify!(stream as never),
      new Promise<boolean>(resolve => { setTimeout(() => { resolve(true) }, 6_000) }),
    ])
    expect(verdict).toBe(false)
    socket.destroy()
    silent.close()
  }, 20_000)

  it('does not claim a stream that ends before answering', async () => {
    const quiet: Server = createServer(socket => { socket.once('data', () => { socket.end() }) })
    await new Promise<void>(resolve => { quiet.listen(0, '127.0.0.1', () => { resolve() }) })
    const address = quiet.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    const { stream, socket } = await channelTo(port)
    expect(await redisConnector.identify!(stream as never)).toBe(false)
    socket.destroy()
    quiet.close()
  }, 20_000)
})
