/**
 * A frame that arrives with the handshake reaches the handler.
 *
 * ## The failure this pins
 *
 * A Kubernetes API server answers a port-forward upgrade with `101 Switching
 * Protocols` and then **immediately** sends a frame carrying the forwarded
 * stream's port number. When both arrive in one TCP segment, `ws` emits `open`
 * and then, in the same synchronous run, emits `message` for the frame.
 *
 * An implementation that awaits the handshake and only then calls
 * `ws.on('message', …)` misses that frame: the promise's `then` is a microtask,
 * so the listener is not attached when the emit happens. The client then treats
 * the *first real payload* as the port number and slices two bytes off it.
 *
 * **Measured**: a Redis server's `-NOAUTH Authentication required` arrived as
 * `OAUTH Au…` — exactly the reply minus its leading `-N` — and the probe that
 * decides by the first byte answered "not Redis" for a stream that was.
 *
 * ## Why the server here is raw
 *
 * The ordering is the subject. `ws`'s own server writes the handshake and the
 * frame as separate segments, which hides the race; the server below is a bare
 * TLS socket that writes both in one call, so the ordering under test is
 * reproduced rather than assumed.
 *
 * ## What is asserted
 *
 * The handler sees two frames, the first being the port number and the second
 * the payload untouched. The payload is arbitrary — this is the tunnel's own
 * behaviour, not any one protocol's.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createServer, type Server } from 'node:tls'
import { connect, type Socket } from 'node:net'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { PassThrough, type Duplex } from 'node:stream'
import { PortForward } from '@kubernetes/client-node'
import { portForwardHandler } from '../src/tunnel.ts'

/**
 * A certificate for this test's server.
 *
 * **The client does not verify it** — `skipTlsVerify` is what the tunnel is told
 * — so a throwaway one is enough, and generating it keeps a key out of the
 * repository. `openssl` is the same kind of dependency the SSH suite already
 * takes (`ssh-keygen`, `sshd`).
 */
let dir: string | undefined
let key: string
let cert: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'tunnel-frame-'))
  const keyPath = join(dir, 'key.pem')
  const certPath = join(dir, 'cert.pem')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', certPath, '-days', '1', '-subj', '/CN=127.0.0.1',
  ], { stdio: 'ignore' })
  key = readFileSync(keyPath, 'utf8')
  cert = readFileSync(certPath, 'utf8')
}, 30_000)

afterAll(() => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
})

/** The same size a real API server sends: a two-byte port in a binary frame. */
const PORT_FRAME = [0x00, 0x18, 0xee]
/** The payload's first bytes; arbitrary, because the tunnel does not read them. */
const PAYLOAD = [0x2d, 0x4e, 0x4f, 0x41, 0x55, 0x54, 0x48]

function frame(payload: readonly number[]): Buffer {
  return Buffer.concat([Buffer.from([0x82, payload.length]), Buffer.from(payload)])
}

function acceptOf(request: Buffer): string {
  const match = /Sec-WebSocket-Key:\s*(\S+)/iu.exec(request.toString('latin1'))
  return createHash('sha1').update((match?.[1] ?? '') + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
}

describe('a port-forward upgrade', () => {
  it('delivers the frame that arrived with the handshake', async () => {
    const server = createServer({ key, cert })
    server.on('secureConnection', socket => {
      let upgraded = false
      socket.on('data', buffer => {
        if (upgraded) return
        upgraded = true
        const handshake = Buffer.from([
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Accept: ${acceptOf(buffer)}`,
          'Sec-WebSocket-Protocol: v4.channel.k8s.io',
          '', '',
        ].join('\r\n'), 'latin1')
        // **One write**: the answer and the port frame as one segment, which is
        // what the API server produces.
        socket.write(Buffer.concat([handshake, frame(PORT_FRAME)]))
        // The payload follows, as the far side's first reply would.
        setTimeout(() => { socket.write(frame(PAYLOAD)) }, 10)
      })
      socket.on('error', () => {})
    })
    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0

    const upstream = await new Promise<Socket>(resolve => {
      const socket = connect({ host: '127.0.0.1', port })
      socket.once('connect', () => { resolve(socket) })
    })
    const seen: { channel: number; payload: string }[] = []
    const handler = portForwardHandler(upstream as unknown as Duplex, {
      host: '127.0.0.1', port, skipTlsVerify: true,
    })
    // **The wrapper records and then delegates to the library's own handler,
    // which is what slices the port number.** Frames are collected here so both
    // halves of the answer can be compared: the port frame must reach this
    // wrapper, and the payload behind it must reach it intact.
    const chain = new PassThrough()
    const input = new PassThrough()
    const forward = new PortForward({} as never, false, {
      connect(path: string, text: null, binary: ((channel: number, payload: Buffer) => boolean) | null) {
        return handler.connect(path, text, (channel, payload) => {
          seen.push({ channel, payload: payload.toString('hex') })
          return binary?.(channel, payload) ?? true
        })
      },
    } as never)
    await forward.portForward('default', 'pod', [6379], chain, null, input)
    await new Promise(resolve => { setTimeout(resolve, 60) })
    ;(server as Server).close()
    input.end()

    // **Both frames the server sent reached the handler**, in order, with the
    // channel byte already taken off by `portForwardHandler` as the library
    // expects. The port frame's arrival is the whole point: an implementation that
    // attached its listener after awaiting the handshake would show only the
    // second one, and the client would then slice the payload's first two bytes
    // off as if they were the port number.
    expect(seen.map(entry => entry.payload)).toEqual([
      Buffer.from(PORT_FRAME.slice(1)).toString('hex'),
      Buffer.from(PAYLOAD.slice(1)).toString('hex'),
    ])
  }, 20_000)
})