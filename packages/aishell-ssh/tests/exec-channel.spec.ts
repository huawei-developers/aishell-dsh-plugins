/**
 * Running a command on a host the connector itself is the channel for.
 *
 * ## What this pins
 *
 * An SSH connector used to be a forwarding hop and nothing else: `connect` threw
 * unless it was given a `next`, and its channel offered no operations. A machine
 * with a stored credential could therefore be routed *through* and never
 * operated *on* — the person could see it, connect via it, and not run one
 * command.
 *
 * The missing branch is the edge of a route of zero. `walkRoute` already calls
 * `connect(auth, ref, undefined, upstream)` for it, and the connector refused —
 * so the defect was ours, not the framework's.
 *
 * ## Why a real server
 *
 * A stubbed `ssh2.Client` would prove the promise plumbing and nothing about
 * `exec`: the library's callback shape, the `exit` event's optionality and the
 * stream's own close are all facts this has to meet. These cases run a throwaway
 * `sshd` on a loopback port with a key generated for the run, so `exec` is
 * measured against a real SSH session.
 *
 * The server is started by the test file and killed after it, and it listens on
 * `127.0.0.1` only: nothing here reaches a real machine.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sshConnector } from '../src/index.ts'

/** The port the throwaway server listens on. */
const PORT = 45_231

/** Where the server's keys and config live for this run. */
let root: string
let server: ChildProcess | undefined

/** The private key a test logs in with, generated for this run. */
let userKey: string

describe('a host the connector is the channel for', () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'ssh-exec-'))
    await new Promise<void>((resolve, reject) => {
      const key = spawn('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(root, 'host_key')], { stdio: 'ignore' })
      key.on('exit', (code) => { code === 0 ? resolve() : reject(new Error(`host key failed: ${String(code)}`)) })
    })
    await new Promise<void>((resolve, reject) => {
      const key = spawn('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(root, 'user_key')], { stdio: 'ignore' })
      key.on('exit', (code) => { code === 0 ? resolve() : reject(new Error(`user key failed: ${String(code)}`)) })
    })

    const authorized = join(root, 'authorized')
    mkdirSync(authorized, { recursive: true })
    writeFileSync(join(authorized, 'authorized_keys'), readFileSync(join(root, 'user_key.pub')))
    chmodSync(authorized, 0o700)
    chmodSync(join(authorized, 'authorized_keys'), 0o600)

    writeFileSync(join(root, 'sshd_config'), [
      `Port ${String(PORT)}`,
      'ListenAddress 127.0.0.1',
      `HostKey ${join(root, 'host_key')}`,
      `PidFile ${join(root, 'sshd.pid')}`,
      `AuthorizedKeysFile ${join(authorized, 'authorized_keys')}`,
      'PubkeyAuthentication yes',
      'PasswordAuthentication no',
      'UsePAM no',
      'StrictModes no',
      'LogLevel ERROR',
    ].join('\n'))

    userKey = readFileSync(join(root, 'user_key'), 'utf8')
    server = spawn('/usr/sbin/sshd', ['-D', '-f', join(root, 'sshd_config'), '-E', join(root, 'sshd.log')], { stdio: 'ignore' })
    // The listening socket appears a moment after the process does.
    await new Promise(resolve => setTimeout(resolve, 800))
  }, 30_000)

  afterAll(() => {
    server?.kill()
    if (root !== undefined) rmSync(root, { recursive: true, force: true })
  })

  /**
   * The connector's `connect`, asserted present once.
   *
   * `Connector.connect` is optional on the type — a protocol connector need not
   * open an edge — and this one does, which is what the whole file measures.
   */
  const connect: NonNullable<typeof sshConnector.connect> = (() => {
    const found = sshConnector.connect
    if (found === undefined) throw new Error('the SSH connector must open edges')
    return found
  })()

  /** The credential a hop would be handed. */
  const auth = (): { username: string; privateKey: string } => ({ username: process.env['USER'] ?? 'root', privateKey: userKey })

  /** The resource this edge enters. */
  const ref = {
    kind: 'ecs',
    id: 'probe-host',
    endpoint: { host: '127.0.0.1', port: PORT },
  }

  it('offers exec, and answers a streamless channel', async () => {
    const channel = await connect(auth(), ref, undefined)
    // **A streamless channel is a channel.** This edge forwards nothing, so it
    // reports no stream — the shape `ConnectorChannel.stream?` allows and
    // `finishChannel` used to refuse.
    expect(channel.stream).toBeUndefined()
    expect(channel.ops.map(op => op.name)).toEqual(['exec'])
    await channel.close()
  }, 15_000)

  it('declares exec a write, because the command is the caller\'s text', async () => {
    // The rule a database's `sql` follows: a connector cannot read a program's
    // effect, and a guess wrong in the permissive direction is an unasked-for
    // change to a machine.
    const channel = await connect(auth(), ref, undefined)
    expect(channel.ops[0]?.readOnly).toBe(false)
    expect(channel.ops[0]?.runsOn).toBe('channel')
    await channel.close()
  }, 15_000)

  it('runs a command and returns what it wrote and how it ended', async () => {
    const channel = await connect(auth(), ref, undefined)
    const answer = await channel.run(undefined, 'exec', { command: 'echo out; echo err >&2; exit 7' }, {} as never)
    expect(answer).toEqual({ stdout: 'out\n', stderr: 'err\n', exitCode: 7 })
    await channel.close()
  }, 20_000)

  it('reports a command that failed on its own terms, rather than throwing', async () => {
    // **A non-zero exit is an answer, not a refusal.** `ls /nonexistent` did what
    // it was asked; the model needs the status and the message, not an exception
    // it has to decode.
    const channel = await connect(auth(), ref, undefined)
    const answer = await channel.run(undefined, 'exec', { command: 'ls /nonexistent-path-here' }, {} as never) as {
      readonly exitCode: number
      readonly stderr: string
    }
    expect(answer.exitCode).not.toBe(0)
    expect(answer.stderr).toContain('nonexistent-path-here')
    await channel.close()
  }, 20_000)

  it('refuses an operation it does not offer', async () => {
    const channel = await connect(auth(), ref, undefined)
    await expect(channel.run(undefined, 'shell', {}, {} as never)).rejects.toThrow(/does not offer/)
    await channel.close()
  }, 15_000)

  it('refuses a call with no command, naming the argument', async () => {
    // A call can arrive with no arguments at all; the refusal names what is
    // missing rather than throwing on a property read.
    const channel = await connect(auth(), ref, undefined)
    await expect(channel.run(undefined, 'exec', undefined, {} as never)).rejects.toThrow(/command/)
    await channel.close()
  }, 15_000)

  it('stops a command that outlives its deadline', async () => {
    const channel = await connect(auth(), ref, undefined)
    await expect(
      channel.run(undefined, 'exec', { command: 'sleep 10', timeoutMs: 300 }, {} as never),
    ).rejects.toThrow(/did not finish/)
    await channel.close()
  }, 20_000)

  it('refuses a command after the connection is gone, as a refusal', async () => {
    // **`ssh2` throws for a dead connection rather than calling back.** `exec`
    // opens with `if (!this._sock || !isWritable(this._sock)) throw new
    // Error('Not connected')`, so a call made after the server went away raises
    // synchronously inside the promise executor — a bare `Error`, with the
    // deadline still armed. The refusal has to be the framework's own code, and
    // this is the case that proves it is.
    const channel = await connect(auth(), ref, undefined)
    await channel.close()
    await expect(
      channel.run(undefined, 'exec', { command: 'uptime' }, {} as never),
    ).rejects.toThrow(/connection to this host is gone/)
  }, 15_000)

  it('survives the server dropping the connection', async () => {
    // **A reset after the handshake used to end the process.** The client kept an
    // `error` listener only for the handshake and removed it on `ready`, so a
    // later `ECONNRESET` was an `EventEmitter` error with no listener — thrown as
    // an uncaught exception, which is `fatal uncaught exception` at the host.
    //
    // Nothing here can assert on the process surviving a crash the test itself
    // would die from, so what is asserted is the shape that prevents it: the
    // connection remains listened to after it is open, and a command issued over
    // it settles as a refusal rather than escaping.
    const channel = await connect(auth(), ref, undefined)
    const run = channel.run(undefined, 'exec', { command: 'sleep 5' }, {} as never)
    // Dropping the connection under the running command is what a reset looks
    // like from here.
    await channel.close()
    await expect(run).rejects.toThrow()
  }, 20_000)

  it('still forwards when a next hop is given', async () => {
    // **The forwarding shape is unchanged.** A hop in a route carries bytes to
    // the next hop, produces a stream, and offers no operations of its own.
    const channel = await connect(auth(), ref, {
      kind: 'rds',
      id: 'db',
      // **A port the server itself answers on.** `forwardOut` opens a channel to
      // the far side and lets it dial; a port nothing listens on is refused by
      // the server, which is the connector behaving correctly and the test
      // asking for something unreachable.
      endpoint: { host: '127.0.0.1', port: PORT },
    })
    expect(channel.ops).toEqual([])
    await channel.close()
  }, 15_000)
})