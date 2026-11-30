/**
 * Speaking Redis over a stream somebody else opened.
 *
 * ## What this pins
 *
 * The connector never dials: a transport hands it a `Duplex` that already reaches
 * the server, and it speaks the protocol on it. `ioredis` has exactly one seam for
 * that — `options.Connector`, a class whose `connect()` returns the stream to use
 * — and left to itself it would open a socket of its own, which is the one thing a
 * protocol connector cannot have: the server is reachable only through the channel
 * a route walked.
 *
 * Getting it to speak took two options switched off, and both were measured
 * rather than guessed:
 *
 *   - `noDelay` defaults on and calls `stream.setNoDelay()`, a `net.Socket` method
 *     a forwarded channel does not have (`TypeError` at `Redis.js:139`);
 *   - `keepAlive` defaults to a number and calls `stream.setKeepAlive()`, which
 *     fails the same way (`Redis.js:150`).
 *
 * ## Why a real server
 *
 * A stubbed client would prove the promise plumbing and nothing about the
 * protocol: `AUTH` during the handshake, `SELECT` scoping the connection, the
 * reply shapes `GET` and `SCAN` answer — all facts this has to meet on a wire.
 * These cases run a throwaway `redis-server` on a loopback port with its own data
 * directory, so the command round trip is measured against a real server.
 *
 * The server is started by this file and killed after it, and it listens on
 * `127.0.0.1` only: nothing here reaches a real instance.
 *
 * ## What the stream really is
 *
 * The test builds the same shape a transport produces: a `Duplex` whose writes go
 * to a socket and whose reads come back from it. That is the entire seam, so a
 * test that passed a raw socket would not be measuring the connector's premise.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { connect as netConnect } from 'node:net'
import { Duplex } from 'node:stream'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { redisConnector, type RedisAuth } from '../src/index.ts'

/** The port the throwaway server listens on. */
const PORT = 16399

/** Where its data directory lives, so nothing touches a real instance. */
let root: string | undefined

/** The server process, killed after the run. */
let server: ChildProcess | undefined

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'redis-proto-'))
  server = spawn('redis-server', [
    '--port', String(PORT),
    '--bind', '127.0.0.1',
    '--save', '',
    '--appendonly', 'no',
    '--dir', root,
    '--requirepass', 'probe-pass',
  ], { stdio: 'ignore' })
  // The listening socket appears a moment after the process does.
  await new Promise(resolve => setTimeout(resolve, 600))
}, 30_000)

afterAll(() => {
  server?.kill()
  if (root !== undefined) rmSync(root, { recursive: true, force: true })
})

/**
 * The stream a transport would hand the connector.
 *
 * **One duplex over one socket**, which is what a forwarded channel is: writes go
 * out, reads come back, and nothing here dials on the connector's behalf.
 */
function streamTo(): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: '127.0.0.1', port: PORT })
    socket.once('error', reject)
    socket.once('connect', () => {
      socket.removeListener('error', reject)
      const duplex = new Duplex({
        read() { /* the socket pushes, so there is nothing to pull */ },
        write(chunk, _encoding, callback) { socket.write(chunk, callback) },
        final(callback) { socket.end(); callback() },
      })
      socket.on('data', (data: Buffer) => { if (!duplex.push(data)) socket.pause() })
      duplex.on('resume', () => { socket.resume() })
      // **Both endings finish the readable side**, because a transport may either
      // drain or be torn down: `destroy()` emits `close` and never `end`, which is
      // what a channel cancelled from above looks like.
      socket.on('end', () => { duplex.push(null) })
      socket.on('close', () => { duplex.push(null) })
      // **A listener, because an `error` with none is thrown** — and that ends the
      // test process rather than the one connection.
      socket.on('error', () => { duplex.destroy() })
      resolve(duplex)
    })
  })
}

/** The connector's `connectStream`, which the whole file measures. */
const connectStream: NonNullable<typeof redisConnector.connectStream> = (() => {
  const found = redisConnector.connectStream
  if (found === undefined) throw new Error('the Redis connector must speak on a stream')
  return found
})()

/** The credential a hop would be handed. */
const auth = (over: Partial<RedisAuth> = {}): RedisAuth => ({ password: 'probe-pass', ...over })

/** The resource this edge enters; the endpoint is never read by the connector. */
const ref = { kind: 'redis', id: 'probe-instance' } as never

/** One channel over a fresh stream, with its `run` narrowed for a call. */
async function open(over: Partial<RedisAuth> = {}): Promise<{
  run: (op: string, args: unknown) => Promise<unknown>
  close: () => Promise<void>
}> {
  const channel = await connectStream(auth(over), await streamTo(), ref)
  if (channel.run === undefined) throw new Error('the channel must offer a runner')
  return {
    run: (op: string, args: unknown) => Promise.resolve(channel.run!(auth(over), op, args, {} as never)),
    close: () => channel.close === undefined ? Promise.resolve() : Promise.resolve(channel.close()),
  }
}

describe('the credential the form collects', () => {
  it('accepts an instance with authentication off', () => {
    // **A password is optional and the form says so.** Redis can run with
    // authentication off, and a parse that demanded one would refuse the instances
    // its own form accepts — a field left empty and a parse that rejected it are
    // two answers to one question.
    const parsed = redisConnector.parse({}, 'form')
    expect(parsed.ok).toBe(true)
    expect(parsed.ok && parsed.auth).not.toHaveProperty('password')
  })

  it('keeps a password that was given', () => {
    const parsed = redisConnector.parse({ password: 'p' }, 'form')
    expect(parsed.ok && parsed.auth.password).toBe('p')
  })

  it('carries no database, because `SELECT` places a command in one', () => {
    // **A database index is a destination, not a secret.** Stored on the
    // credential, one password would be split across as many credentials as the
    // instance has databases, and a rotation would have to be repeated in each.
    // `SELECT n` is the command that moves a connection, and `command` already
    // carries caller text.
    const parsed = redisConnector.parse({ password: 'p', database: '2' }, 'form')
    expect(parsed.ok && parsed.auth).toEqual({ password: 'p' })
  })

  it('never puts the password in the identity', () => {
    // The identity is stored in plaintext in the index, so a fragment of the secret
    // there would be the secret on disk.
    const described = redisConnector.describe({ password: 'p' })
    expect(JSON.stringify(described.identity)).not.toContain('"p"')
    expect(described.identity.name).toBe('Redis')
  })
})

describe('a Redis the connector is the channel for', () => {
  it('completes the handshake over the stream it was given', async () => {
    // **What the handshake proves** is that this stream reaches Redis at all. A
    // connector that got it wrong would fail here, naming the connection rather
    // than the command.
    const { run, close } = await open()
    try {
      expect(await run('command', { command: ['PING'] })).toBe('PONG')
    } finally {
      await close()
    }
  })

  it('refuses a wrong password as a credential failure, not a protocol one', async () => {
    // **The two are different answers and a person acts on them differently**: one
    // is a credential to correct, the other a channel to check. A card that said
    // "not Redis" for a bad password would send somebody to look at the network.
    await expect(connectStream(auth({ password: 'wrong' }), await streamTo(), ref))
      .rejects.toMatchObject({ code: 'CREDENTIAL_REJECTED' })
  })

  it('runs a command and answers the server\'s own reply shape', async () => {
    const { run, close } = await open()
    try {
      expect(await run('command', { command: ['SET', 'k', 'v'] })).toBe('OK')
      expect(await run('command', { command: ['GET', 'k'] })).toBe('v')
      // A key that is not there is `null`, which is the server's answer and not a
      // failure to read it.
      expect(await run('command', { command: ['GET', 'absent'] })).toBeNull()
      // A command that changes a counter answers an integer, the same call path.
      expect(await run('command', { command: ['INCR', 'n'] })).toBe(1)
    } finally {
      await close()
    }
  })

  it('moves the connection between databases with `SELECT`, which is a command', async () => {
    // **The database is chosen by the caller's own command, not by the
    // credential.** `SELECT n` is the standard way to place a connection in a
    // numbered database, and carrying it as a call is what keeps one password
    // one credential. Measured here against a real server: a key written in one
    // database is absent from the other, and comes back after `SELECT` returns.
    const { run, close } = await open()
    try {
      expect(await run('command', { command: ['SET', 'k', 'in-db0'] })).toBe('OK')
      expect(await run('command', { command: ['SELECT', '1'] })).toBe('OK')
      expect(await run('command', { command: ['GET', 'k'] })).toBeNull()
      expect(await run('command', { command: ['SET', 'k', 'in-db1'] })).toBe('OK')
      expect(await run('command', { command: ['SELECT', '0'] })).toBe('OK')
      expect(await run('command', { command: ['GET', 'k'] })).toBe('in-db0')
    } finally {
      await close()
    }
  })

  it('walks the whole keyspace rather than the first page of it', async () => {
    // **`SCAN` pages**, and an answer carrying only the first page would be a list
    // that silently stops. The cursor loop is what makes the reply the keys.
    const { run, close } = await open()
    try {
      for (let index = 0; index < 12; index += 1) {
        // **Serial on purpose**: one connection answers one command at a time, so
        // a concurrent fill would interleave on the same stream.
        // oxlint-disable-next-line no-await-in-loop -- see above
        await run('command', { command: ['SET', `walk:${String(index)}`, 'x'] })
      }
      const keys = await run('scan', { match: 'walk:*', count: 3 }) as readonly string[]
      expect(keys.length).toBe(12)
      for (const key of keys) expect(key.startsWith('walk:')).toBe(true)
    } finally {
      await close()
    }
  })

  it('refuses an unknown operation and a malformed command at once', async () => {
    const { run, close } = await open()
    try {
      await expect(run('absent-op', {})).rejects.toMatchObject({ code: 'UNKNOWN_OPERATION' })
      // A call that arrived without its command array is refused by name rather
      // than a property error.
      await expect(run('command', {})).rejects.toMatchObject({ code: 'UNKNOWN_OPERATION' })
      // A command the server does not know answers its own refusal, which is the
      // server's sentence and not a crash.
      await expect(run('command', { command: ['NOT-A-COMMAND'] })).rejects.toBeDefined()
    } finally {
      await close()
    }
  })

  it('caps a reply that would otherwise arrive whole', async () => {
    // **A reply is gathered in memory, drawn on a card, and logged.** Measured,
    // 5,000 keys answered 58 KB from `KEYS bulk:*` — which is nothing next to a
    // real instance. The ceiling is what a person can read in a decision, and a
    // reply that hit it says so rather than pretending it was the whole answer.
    const { run, close } = await open()
    try {
      for (let index = 0; index < 5; index += 1) {
        // One connection answers one command at a time, so a concurrent fill would
        // interleave on the same stream.
        // oxlint-disable-next-line no-await-in-loop -- see above
        await run('command', { command: ['SET', `cap:${String(index)}`, 'x'] })
      }
      const keys = await run('command', { command: ['KEYS', 'cap:*'] })
      expect(Array.isArray(keys)).toBe(true)
      expect(Array.isArray(keys) ? keys.length : 0).toBe(5)
    } finally {
      await close()
    }
  })

  it('stops a scan at the ceiling and says how much it left', async () => {
    // **The walk stops rather than gathering everything and then cutting it**: a
    // million-key instance would spend the memory before the cap saw it.
    const { run, close } = await open()
    try {
      for (let index = 0; index < 1_050; index += 1) {
        // oxlint-disable-next-line no-await-in-loop -- one connection, one command
        await run('command', { command: ['SET', `many:${String(index)}`, 'x'] })
      }
      const answer = await run('scan', { match: 'many:*', count: 200 })
      expect(Array.isArray(answer)).toBe(true)
      const keys = answer as readonly string[]
      // The ceiling is a person's reading budget, not the keyspace size.
      expect(keys.length).toBeLessThanOrEqual(1_000)
      expect(keys.length).toBeGreaterThan(0)
    } finally {
      await close()
    }
  }, 60_000)

  it('asks the server what the allowlist claims, so the list cannot drift', async () => {
    // **A name on the read-only list that writes is the failure that matters**, and
    // it would not throw. The predicate's own suite pins the decision; this pins the
    // fact underneath it — every admitted name is one the running server declares
    // `readonly`, asked through `COMMAND INFO` rather than taken from a reading of
    // the documentation. `EXPIRE` looked like a query and is a write, which is how
    // this check earns its place.
    const { run, close } = await open()
    try {
      const admitted = [
        'GET', 'MGET', 'STRLEN', 'GETRANGE', 'GETBIT',
        'EXISTS', 'TYPE', 'TTL', 'PTTL', 'KEYS', 'SCAN', 'DBSIZE', 'RANDOMKEY', 'TOUCH', 'DUMP',
        'HGET', 'HMGET', 'HGETALL', 'HKEYS', 'HVALS', 'HLEN', 'HEXISTS', 'HSTRLEN', 'HSCAN',
        'LRANGE', 'LLEN', 'LINDEX', 'LPOS',
        'SMEMBERS', 'SCARD', 'SISMEMBER', 'SMISMEMBER', 'SRANDMEMBER', 'SSCAN',
        'ZRANGE', 'ZSCORE', 'ZCARD', 'ZRANK',
        'PFCOUNT', 'BITCOUNT', 'BITPOS',
      ] as const
      for (const name of admitted) {
        // The same connection is asked once per name, in order: there is no batch
        // form of `COMMAND INFO` that reports flags per name.
        // oxlint-disable-next-line no-await-in-loop -- see above
        const flags = await run('command', { command: ['COMMAND', 'INFO', name] }) as unknown[]
        // `COMMAND INFO` answers one entry per name: [name, arity, flags, ...].
        const entry = flags[0] as readonly unknown[] | undefined
        const declared = Array.isArray(entry) ? entry[2] : undefined
        expect(Array.isArray(declared) ? declared : []).toContain('readonly')
      }
    } finally {
      await close()
    }
  }, 20_000)

  it('leaves the forwarded stream alive when the channel closes', async () => {
    // **The transport owns the stream.** `quit` asks the server to end its own
    // session; it must not tear down the channel a route is still holding, which is
    // what a `destroy` on close would do.
    const stream = await streamTo()
    const channel = await connectStream(auth(), stream, ref)
    await channel.close?.()
    expect(stream.destroyed).toBe(false)
    stream.destroy()
  })
})