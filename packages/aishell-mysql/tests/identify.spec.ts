/**
 * Identifying a stream as MySQL, by its greeting.
 *
 * ## The server speaks first, and that is what makes this safe
 *
 * MySQL's handshake opens with the server's own greeting: a 3-byte payload
 * length, a sequence byte, protocol version `10`, then the version string. So an
 * identification probe over this protocol reads and writes nothing — the
 * property that separates it from a probe that sends an authentication response
 * to whatever is listening.
 *
 * ## What is asserted, and why against a described packet
 *
 * The test is the protocol version byte, so the packet here is built rather than
 * borrowed from a server: a real MySQL is not installed in this repository's
 * tests, and the byte this reads is fixed by the wire protocol rather than by
 * any one server's build. The negative cases — a Redis reply, silence, an ending
 * stream — are the ones that would make a wrong port look like MySQL.
 */

import { describe, it, expect } from 'vitest'
import { createServer, connect as netConnect, type Server } from 'node:net'
import { mysqlConnector } from '../src/index.ts'

/** A MySQL greeting as the server writes it, with the version text as given. */
function greeting(version: string): Buffer {
  const head = Buffer.from([0x0a])
  const rest = Buffer.from([0x00, 0x00, 0x00])   // charset, status, capability tail
  const payload = Buffer.concat([head, Buffer.from(version, 'utf8'), Buffer.from([0x00]), rest])
  const length = Buffer.alloc(3)
  length.writeUIntLE(payload.length, 0, 3)
  return Buffer.concat([length, Buffer.from([0x00]), payload])
}

/**
 * A server that sends `reply` as soon as a client connects.
 *
 * **Sending before reading is the point**: MySQL's server opens the conversation,
 * and a probe over it writes nothing. A fake that waited for a byte first would
 * be modelling a protocol where the client speaks first, and the probe would
 * time out on a server that in reality would have greeted it.
 */
async function serverSaying(reply: () => Buffer | undefined): Promise<{ port: number; close: () => void }> {
  const server: Server = createServer(socket => {
    const answer = reply()
    if (answer !== undefined) socket.write(answer)
  })
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', () => { resolve() }) })
  const address = server.address()
  return {
    port: typeof address === 'object' && address !== null ? address.port : 0,
    close: () => { server.close() },
  }
}

/** One connected socket, as the duplex a transport would hand over. */
async function channelTo(port: number): Promise<{ stream: ReturnType<typeof netConnect>; socket: ReturnType<typeof netConnect> }> {
  const socket = netConnect({ host: '127.0.0.1', port })
  await new Promise<void>(resolve => { socket.once('connect', () => { resolve() }) })
  return { stream: socket, socket }
}

describe('the MySQL identify probe', () => {
  it('claims a greeting whatever version string it carries', async () => {
    // **The version text is not the test.** Matching on it would be a list of
    // products that goes stale, and a proxy rewrites it.
    for (const version of ['8.0.35', '5.7.44', '5.5.5-10.6.16-MariaDB']) {
      // One server at a time, each closed before the next: the point is three
      // greetings read the same way, and running them together would leave three
      // listeners to time out against a loopback port.
      // eslint-disable-next-line no-await-in-loop -- see above
      const server = await serverSaying(() => greeting(version))
      // eslint-disable-next-line no-await-in-loop -- see above
      const { stream, socket } = await channelTo(server.port)
      // eslint-disable-next-line no-await-in-loop -- see above
      expect(await mysqlConnector.identify!(stream as never)).toBe(true)
      socket.destroy()
      server.close()
    }
  }, 20_000)

  it('does not claim a Redis reply', async () => {
    // A Redis server answers `+PONG` or `-NOAUTH`, whose fifth byte is neither
    // `10` nor anything a MySQL client reads as a greeting.
    const server = await serverSaying(() => Buffer.from('+PONG\r\n'))
    const { stream, socket } = await channelTo(server.port)
    expect(await mysqlConnector.identify!(stream as never)).toBe(false)
    socket.destroy()
    server.close()
  }, 20_000)

  it('does not claim a port that says nothing', async () => {
    const server = await serverSaying(() => undefined)
    const { stream, socket } = await channelTo(server.port)
    expect(await mysqlConnector.identify!(stream as never)).toBe(false)
    socket.destroy()
    server.close()
  }, 20_000)

  it('does not claim a stream that ends before greeting', async () => {
    const server = await serverSaying(() => undefined)
    const { stream, socket } = await channelTo(server.port)
    // Close the far side the way a server that hangs up would.
    setTimeout(() => { socket.destroy() }, 20)
    expect(await mysqlConnector.identify!(stream as never)).toBe(false)
    server.close()
  }, 20_000)
})
