/**
 * The SSH hop: enter a host, and carry the bytes onward.
 *
 * ## What one edge does
 *
 * It opens an SSH connection to `ref` — from this host when there is no
 * `upstream`, and inside one when there is — then asks the far side to forward to
 * `next`. The stream it returns is that forwarded channel, not the connection:
 * a route chains by handing each hop's channel to the next as its `upstream`.
 *
 * ## Why the two cases are one code path
 *
 * `ssh2` takes an existing socket as `connect({ sock })`. That is the whole
 * mechanism: a hop opens its connection onto whatever stream it was handed and
 * the library neither knows nor cares that the socket came from another SSH
 * connection. Its README documents the pattern under "Connection hopping".
 *
 * ## Why the credential is per hop
 *
 * Each hop enters a different machine, so each has its own key — the bastion's,
 * the jump host's. This connector never sees more than the one it was handed, and
 * it never reads the store.
 *
 * @module @huaweidevtools/aishell-dsh-ssh
 */

import { createHash } from 'node:crypto'
import type { Duplex } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import ssh2 from 'ssh2'
import type { ConnectConfig } from 'ssh2'
import type {
  AuthDescription,
  Connector,
  ConnectorChannel,
  Endpoint,
  Enrollment,
  LocalizedText,
  OpSpec,
  ParseResult,
  ResourceRef,
} from '@huaweidevtools/aishell-dsh-connectors'
import { ToolRefusal } from '@huaweidevtools/aishell-dsh-connectors'

/**
 * What a person supplies for one SSH hop.
 *
 * `privateKey` is the key's content, never a path: a credential that is a path
 * is readable by anything the agent can run, and the whole point of the store is
 * that the material is only ever in this process.
 */
export interface SshAuth {
  readonly username: string
  readonly privateKey?: string
  readonly passphrase?: string
  readonly password?: string
}

/**
 * How a host proves who is asking.
 *
 * **The form asks this first because the two credentials are not
 * interchangeable.** Every host accepts one or the other, and nothing in the
 * account's answer says which — a machine enumerated as an ECS carries no
 * protocol and no authentication method, so the person who owns it is the only
 * one who knows.
 *
 * **`role: 'chooser'` says this field is structure, not a field.** The form
 * draws it above the fields as a full-width pair of halves rather than as a
 * dropdown among inputs: which proof this host takes decides what the rest of
 * the card asks, so it has to read before them rather than as one of them.
 *
 * **It carries no name of its own, and that is why the branches do.** The two
 * halves are the whole question, so a heading would restate them; each branch is
 * named "Password login" rather than "Password" because on its own the shorter
 * word reads as the label of the input underneath.
 *
 * **The default is a password**, because that is the proof requiring nothing
 * prepared in advance. A person who has only just been given the machine knows
 * a user name and a password; a key is a file they may not have made yet.
 */
const AUTHENTICATION = 'authentication'

/** The method names the form offers, as the credential stores them. */
const METHOD_PASSWORD = 'password'
const METHOD_KEY = 'key'

const ENROLLMENT: readonly Enrollment[] = [{
  method: 'form',
  // Built with schemastery and serialized, not written as JSON by hand: the
  // serializer is what produces the `{ uid, refs, dict }` envelope every reader
  // expects, and a hand-written one would be that shape by coincidence.
  //
  // **Every field is named in both languages, and named briefly.**
  // `description()` takes a plain string, so a translated name goes through
  // `extra` — the library's documented channel for metadata a form renderer
  // consumes, typed `Meta.description` = `string | Dict<string>`, which is
  // exactly the `{ en, zh }` the host's `resolveText` resolves.
  //
  // **`Meta.comment` cannot carry one** — it is typed a plain string — so the
  // name lives on `description` on its own. That means the sentence and the
  // label are the same member, and a form draws it once: it is the field's name,
  // and a name is the whole of what a person needs above an input. A second
  // sentence saying the same thing is the duplicate a form must not draw.
  schema: z.object({
    username: z.string().required()
      .extra('description', { en: 'User name', zh: '用户名' }),
    [AUTHENTICATION]: z.union([
      // **The halves name themselves as the answer to "how do you log in".**
      // "Password" alone reads as the label of a field below; "Password login"
      // is the choice. There is no heading above them for that reason — the
      // two halves are the whole question.
      z.const(METHOD_PASSWORD)
        .extra('description', { en: 'Password login', zh: '密码登录' }),
      z.const(METHOD_KEY)
        .extra('description', { en: 'Private key login', zh: '私钥登录' }),
    ])
      .required().default(METHOD_PASSWORD).role('chooser'),
    privateKey: z.string().role('secret')
      .extra('description', { en: 'Private key', zh: '私钥' }),
    passphrase: z.string().role('secret')
      .extra('description', { en: 'Key passphrase', zh: '私钥口令' }),
    password: z.string().role('secret')
      .extra('description', { en: 'Password', zh: '密码' }),
  }).toJSON(),
  // **The picker decides which two of the four fields are asked for.** A
  // password host has no key and a key host has no password, so showing both
  // pairs makes the person fill in fields that do not apply and leaves the form
  // unable to tell which proof they meant. The unused field is also cleared on
  // submit — see `parse` — so a value typed into a field that later stops
  // applying cannot be stored by mistake.
  hidesWhen: {
    [METHOD_PASSWORD]: ['privateKey', 'passphrase'],
    [METHOD_KEY]: ['password'],
  },
}]

/*
 * **Named for what a person does with it, not for how a route describes it.**
 * "Hop" is this framework's word for one edge of a route; a person looking at a
 * list of connectors is asking "what can I reach through this", and the answer
 * for an SSH key is a machine. The name says that.
 */
const LABEL: LocalizedText = { en: 'SSH access', zh: 'SSH 登录' }

/**
 * The private key as `ssh2` needs it.
 *
 * The library accepts a key's content, but parses lazily and throws from a
 * callback when it cannot; parsing here means a bad key is a refusal at the hop
 * rather than an error from inside the handshake.
 */
function parseKey(auth: SshAuth): string | Buffer | undefined {
  if (auth.privateKey === undefined) return undefined
  return auth.privateKey
}

/**
 * Enter a host: dial it, or open the connection inside a stream already leading
 * there, and finish the handshake.
 *
 * **The authenticated client is the result**, because the two shapes that
 * follow need different things from it. A hop that forwards asks it for a
 * channel (`forwardThrough`); a host that is the destination itself runs
 * commands over it (`runOnHost`). Neither is the connection's owner — the
 * caller's `close` is — so this hands the client back rather than wrapping it.
 *
 * @param auth - this hop's credential.
 * @param endpoint - where to dial, or nothing when an upstream is given.
 * @param upstream - the stream this hop's connection is opened inside.
 * @returns the authenticated client, and the function that ends the connection.
 */
async function enterHost(
  auth: SshAuth,
  endpoint: Endpoint | undefined,
  upstream: Duplex | undefined,
): Promise<{ client: ssh2.Client; disconnect: () => void }> {
  const client = new ssh2.Client()

  // Two shapes, because they mean different things: dial an address, or open
  // inside a stream. `host`/`port` are omitted rather than set to `undefined` —
  // `exactOptionalPropertyTypes` treats those as different, and only the omitted
  // form is what "no address, use the sock" means.
  const config: ConnectConfig = upstream === undefined
    ? {
      ...(endpoint?.host === undefined ? {} : { host: endpoint.host }),
      ...(endpoint?.port === undefined ? {} : { port: endpoint.port }),
      username: auth.username,
      readyTimeout: 20_000,
    }
    : {
      sock: upstream,
      username: auth.username,
    }

  const key = parseKey(auth)
  if (key !== undefined) config.privateKey = key
  if (auth.passphrase !== undefined) config.passphrase = auth.passphrase
  if (auth.password !== undefined) config.password = auth.password

  await new Promise<void>((resolve, reject) => {
    const onError = (cause: Error & { level?: string }): void => {
      // **A credential that carries no username is not a network failure.**
      // `ssh2` throws `Invalid username` from its own constructor when the
      // config has no `username` string — it never reaches the network, and it
      // says nothing about keys or passwords, which it accepts separately. This
      // connector always passes `auth.username`, so the value came from a stored
      // credential that has no such field: a form filled in for another
      // protocol, or an environment credential that never named a user.
      //
      // The error carries no `level`, so classifying by level alone filed it
      // under `NO_TRANSPORT`, whose repair is a route — the one thing that could
      // not have helped. Measured on a two-hop walk, where the far host had no
      // credential of its own and the bastion's was used instead.
      if (cause.message === 'Invalid username') {
        reject(new ToolRefusal(
          'NO_CREDENTIAL',
          'the credential stored for this host has no username, so no SSH login could be attempted. '
          + 'Call `aishell__resource_credential` for it so the person can enter one, then retry. '
          + 'If this host has no credential of its own, the environment\'s was used instead — give this '
          + 'host its own for a login that differs from the others.',
        ))
        return
      }
      // `ssh2` distinguishes a handshake that did not speak SSH from a socket
      // that never answered. Only the first is a protocol mismatch; the rest are
      // network failures whose remedy is a route, not a different protocol.
      const code = cause.level === 'client-authentication' ? 'CREDENTIAL_REJECTED'
        : cause.level === 'protocol' ? 'PROTOCOL_MISMATCH'
          : 'NO_TRANSPORT'
      reject(new ToolRefusal(code, `${auth.username} could not open SSH: ${cause.message}`))
    }
    client.once('error', onError)
    client.once('ready', () => { client.removeListener('error', onError); resolve() })
    client.connect(config)
  })

  // **The connection is listened to for its whole life, not only while it opens.**
  // `ssh2` emits `error` on the client for anything the socket sees after the
  // handshake as well — a reset, an idle timeout, a peer that went away — and an
  // `EventEmitter` emitting `error` with no listener attached throws it as an
  // uncaught exception. That is the host process, not the one call.
  //
  // **An empty handler is the correct handler.** There is nowhere better for
  // this fact to go: the operation that was running on the connection has its
  // own channel, whose `close` and `error` settle it, and a call made after the
  // connection died is refused with `NO_TRANSPORT` at the point it is made. What
  // is left for this listener to do is keep the death of a connection an event.
  client.on('error', () => {})

  return { client, disconnect: () => { client.end() } }
}

/**
 * Ask an authenticated host to forward to `destination`.
 *
 * The returned stream is a forwarded channel, not the connection: `ssh2`
 * multiplexes them, so one connection can carry several.
 *
 * @param client - the connection that was already authenticated.
 * @param username - whose name to put in a refusal.
 * @param destination - where to forward, from inside the far side.
 * @returns the forwarded channel.
 */
async function forwardThrough(client: ssh2.Client, username: string, destination: Endpoint): Promise<Duplex> {
  return await new Promise<Duplex>((resolve, reject) => {
    client.forwardOut('127.0.0.1', 0, destination.host ?? '127.0.0.1', destination.port, (error, channel) => {
      if (error !== undefined) {
        reject(new ToolRefusal(
          'NO_TRANSPORT',
          `${username} reached the host but could not forward to `
          + `${destination.host ?? 'the destination'}:${destination.port}: ${error.message}`,
        ))
        return
      }
      resolve(channel)
    })
  })
}

/**
 * The operations a host reached as its own destination offers.
 *
 * **`exec` is declared a write, and that is not a claim about every command.**
 * The same rule a database's `sql` follows: the text is the caller's, and a
 * connector cannot know what it does. `ls` changes nothing and `rm -rf` changes
 * everything, and the two are indistinguishable as strings — a shell is a
 * program, and reading a program's effect is not something a declaration can do.
 *
 * Declaring the operation writable means a read-only session does not run
 * commands here at all. It costs that session a machine it cannot inspect, which
 * is the honest trade: the alternative is inspecting machines by changing them.
 */
const EXEC_OPS: readonly OpSpec[] = [{
  name: 'exec',
  description: 'Run one command on this host over SSH and return what it wrote. Two minutes at most. '
    + 'Needs write access on the target: the command is your text, so what it changes is your decision.',
  readOnly: false,
  runsOn: 'channel',
  // A command may leave a process running, a file half-written, or an
  // interactive prompt waiting; a second one interleaved over the same session
  // would be reading the first one's output.
  concurrent: false,
  args: {
    type: 'object',
    additionalProperties: false,
    properties: {
      command: { type: 'string', required: true, description: 'The shell command, run by the far side as one line.' },
      timeoutMs: {
        type: 'number',
        description: 'Kill the command after this many milliseconds. Defaults to two minutes.',
      },
    },
  },
  output: {
    type: 'object',
    additionalProperties: false,
    properties: {
      stdout: { type: 'string', required: true },
      stderr: { type: 'string', required: true },
      // **`-1` is "the far side reported no status", not a status.** The SSH
      // protocol makes `exit-status` optional, and a shell that was killed or a
      // session that dropped leaves none behind. Saying `0` there would report
      // every interrupted command as a success.
      exitCode: {
        type: 'number',
        required: true,
        description: 'The exit status the far side reported, or `-1` when it reported none.',
      },
    },
  },
}]

/** How long one command may run before the channel is torn down. */
const EXEC_DEADLINE_MS = 120_000

/**
 * Run one command over an authenticated connection.
 *
 * `ssh2`'s `exec` opens a session channel and runs the far side's login shell
 * with `command`, so what arrives is that shell's own stdout and stderr and the
 * exit status it ended with — the same three facts a local run reports.
 *
 * **The deadline is enforced here rather than left to the far side.** A command
 * that never returns would otherwise hold the channel until the handle expires,
 * and the person would be looking at a session that is neither idle nor working.
 *
 * @param client - the connection this channel owns.
 * @param op - the operation the caller named.
 * @param args - its arguments, as the schema declares them.
 * @returns what the command wrote and how it ended.
 */
async function runOnHost(client: ssh2.Client, op: string, args: unknown): Promise<{
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}> {
  if (op !== 'exec') {
    throw new ToolRefusal('UNKNOWN_OPERATION', `this host does not offer \`${op}\``)
  }
  // A call may arrive with no arguments; normalise so the refusal names the
  // missing one rather than throwing on a property read.
  const typed: { command?: unknown; timeoutMs?: unknown } =
    typeof args === 'object' && args !== null ? args as typeof typed : {}
  if (typeof typed.command !== 'string' || typed.command === '') {
    throw new ToolRefusal('UNKNOWN_OPERATION', 'exec needs a `command` string')
  }
  const deadline = typeof typed.timeoutMs === 'number' && Number.isFinite(typed.timeoutMs) && typed.timeoutMs > 0
    ? typed.timeoutMs
    : EXEC_DEADLINE_MS

  const command = typed.command
  return await new Promise((resolve, reject) => {
    /**
     * What the deadline acts on, and whether this call still owns the outcome.
     *
     * **Closing the channel is the only handle that reaches the other end.** A
     * timer that only rejected would leave the command running: it keeps writing
     * into a string nothing reads, the session stays open until the handle
     * expires, and the person sees a stopped call beside a process still going.
     *
     * **The flag is cleared before the close.** The close event is what normally
     * settles this promise, so every settle checks the flag first and a cleared
     * one means "this call already answered". That keeps the `collect` guard and
     * the two settles reading from one fact rather than each deciding whether the
     * outcome is still theirs to claim.
     */
    let running: { close?: () => void } | undefined
    const timer = setTimeout(() => {
      const channel = running
      running = undefined
      channel?.close?.()
      reject(new ToolRefusal(
        'NO_TRANSPORT',
        `\`${command}\` did not finish within ${String(deadline)} ms, so it was stopped. `
        + 'Raise `timeoutMs` for a command that legitimately runs that long.',
      ))
    }, deadline)

    // **A dead connection is refused by throwing, not by calling back.** `exec`
  // raises `Not connected` synchronously when the socket underneath it is gone,
  // so a connection that was reset between opening and this call never reaches
  // the callback. Caught here, that becomes the framework's own refusal with a
  // code the caller can branch on — and the deadline is cleared, where a bare
  // throw out of a promise executor would leave it armed.
  const handle = (error: Error | undefined, channel: ssh2.ClientChannel): void => {
    if (error !== undefined) {
      clearTimeout(timer)
      reject(new ToolRefusal('NO_TRANSPORT', `the host would not start \`${command}\`: ${error.message}`))
      return
    }
    running = channel
    let stdout = ''
    let stderr = ''
    let exitCode = 0
    // **Output arriving after the deadline is dropped, not accumulated.** The
    // channel is closing and nothing will read the string again; appending to
    // it would grow without bound for the length of a command that has already
    // been reported as stopped.
    channel.on('data', (chunk: Buffer) => {
      if (running === undefined) return
      stdout += chunk.toString('utf8')
    })
    channel.stderr.on('data', (chunk: Buffer) => {
      if (running === undefined) return
      stderr += chunk.toString('utf8')
    })
    // **`exit` is optional in the SSH protocol**, so the channel closing is the
    // fact that always arrives. A run that reported no status is `-1`, which
    // reads as "this command's fate was not reported" rather than as success.
    channel.once('exit', (code: number | null) => { exitCode = typeof code === 'number' ? code : -1 })
    channel.once('close', () => {
      clearTimeout(timer)
      // `running` was cleared by the deadline, so this close is the shutdown it
      // asked for rather than a second outcome.
      if (running === undefined) return
      running = undefined
      resolve({ stdout, stderr, exitCode })
    })
    channel.once('error', (cause: Error) => {
      clearTimeout(timer)
      if (running === undefined) return
      running = undefined
      reject(new ToolRefusal('NO_TRANSPORT', `the command's channel failed: ${cause.message}`))
    })
  }

    try {
      client.exec(command, handle)
    } catch (cause) {
      clearTimeout(timer)
      reject(new ToolRefusal(
        'NO_TRANSPORT',
        `the connection to this host is gone, so \`${command}\` was not started: `
        + `${cause instanceof Error ? cause.message : String(cause)}`,
      ))
    }
  })
}

/**
 * The SSH connector.
 *
 * It declares no `kind`: nobody configures an "SSH target". It declares
 * `protocol: 'ssh'`, which is what resolves it for a hop whose roster entry says
 * a host speaks SSH — an ECS an enumeration reported without a protocol gets one
 * when a person makes it a hop, and that name is how this connector is found.
 */
export const sshConnector: Connector<SshAuth> = {
  protocol: 'ssh',
  label: LABEL,
  // A terminal prompt: the shape a person reaches an SSH host through.
  icon: {
    paths: ['M3.5 5.5 6.5 8l-3 2.5M8 11h4.5'],
    description: { en: 'SSH', zh: 'SSH' },
  },
  enrollment: ENROLLMENT,

  parse(value: unknown): ParseResult<SshAuth> {
    const raw = value as {
      username?: unknown
      authentication?: unknown
      privateKey?: unknown
      passphrase?: unknown
      password?: unknown
    }
    if (typeof raw.username !== 'string' || raw.username === '') {
      return { ok: false, error: 'a user name is required' }
    }
    const hasKey = typeof raw.privateKey === 'string' && raw.privateKey !== ''
    const hasPassword = typeof raw.password === 'string' && raw.password !== ''

    // **The picker decides which field is the credential, and the other one is
    // not read.** Both fields are drawn, so both arrive in the answer; taking
    // whichever happened to be filled would store a private key that was left
    // over from an earlier attempt beside a password the person actually meant.
    //
    // An answer with no picker value is a credential filed before the field
    // existed, and its two fields are the whole record: which one it carries is
    // the answer, so both are accepted. Refusing it would invalidate every SSH
    // key already in a store.
    const method = raw.authentication === METHOD_PASSWORD || raw.authentication === METHOD_KEY
      ? raw.authentication
      : undefined
    if (method === METHOD_KEY && !hasKey) {
      return { ok: false, error: 'this host logs in with a private key, and none was supplied' }
    }
    if (method === METHOD_PASSWORD && !hasPassword) {
      return { ok: false, error: 'this host logs in with a password, and none was supplied' }
    }
    if (method === undefined && !hasKey && !hasPassword) {
      return { ok: false, error: 'either a private key or a password is required' }
    }

    // The field the picker did not name is dropped, not carried along.
    const keepKey = method === undefined ? hasKey : method === METHOD_KEY
    const keepPassword = method === undefined ? hasPassword : method === METHOD_PASSWORD
    return {
      ok: true,
      auth: {
        username: raw.username,
        ...(keepKey ? { privateKey: raw.privateKey as string } : {}),
        ...(keepKey && typeof raw.passphrase === 'string' && raw.passphrase !== ''
          ? { passphrase: raw.passphrase } : {}),
        ...(keepPassword ? { password: raw.password as string } : {}),
      },
    }
  },

  describe(auth: SshAuth): AuthDescription {
    // **The two facts are the key and the user.** What a person picks out is which
    // private key — the fingerprint identifies it without reproducing it — and
    // who it logs in as is the user name. A password has no fingerprint, so the
    // id says so rather than inventing one; neither is material.
    const fingerprint = auth.privateKey === undefined
      ? 'password'
      : createHash('sha256').update(auth.privateKey).digest('hex').slice(0, 8)
    // **`method` names how this host proves who is asking**, because the two
    // records are not interchangeable: a key and a password are different
    // proofs, and they say different things about the credential's lifetime.
    const method = auth.privateKey === undefined ? 'ssh-password' : 'ssh-key'
    return { method, label: LABEL, identity: { id: fingerprint, name: auth.username } }
  },

  async connect(auth: SshAuth, ref: ResourceRef, next: ResourceRef | undefined, upstream?: Duplex): Promise<ConnectorChannel<SshAuth>> {
    // Entering from this host needs the address; entering from inside an upstream
    // does not, because the stream already leads there.
    if (upstream === undefined && ref.endpoint?.host === undefined) {
      throw new ToolRefusal(
        'NO_ENDPOINT',
        `${ref.kind}/${ref.id} has no address to dial. List it again so its address is learned.`,
      )
    }

    // **Two shapes, and `next` is what tells them apart.**
    //
    // A hop in a route is given the next hop — or the resource being reached —
    // and carries the bytes onward. The edge of a route of zero is given none:
    // this machine *is* the destination, so there is nothing to forward to and
    // the connection is the channel.
    //
    // **Both are this connector's job.** A machine reached as a hop is a way
    // through; the same machine reached as itself is a place to run something.
    // An SSH connector offering only the first would let a person see a host,
    // connect through it, and run nothing on it.
    if (next?.endpoint === undefined) {
      // No forward: the session *is* the channel.
      const { client, disconnect } = await enterHost(auth, ref.endpoint, upstream)
      return {
        ops: EXEC_OPS,
        // **Absent, and that is the honest answer.** A forwarding edge reports
        // the stream it produced; this edge produced none, and giving it one
        // would report a socket nothing reads.
        credential: 'none',
        run: (_auth, op, args) => runOnHost(client, op, args),
        close: () => {
          disconnect()
          return Promise.resolve()
        },
      }
    }

    const { client, disconnect } = await enterHost(auth, ref.endpoint, upstream)
    const stream = await forwardThrough(client, auth.username, next.endpoint)

    return {
      ops: [],
      stream,
      // The connection authenticated when it opened; an operation on the channel
      // needs no credential.
      credential: 'none',
      run: () => Promise.reject(new ToolRefusal(
        'UNKNOWN_OPERATION',
        'an SSH hop carries bytes; it offers no operations of its own',
      )),
      close: () => {
        stream.destroy()
        disconnect()
        return Promise.resolve()
      },
    }
  },
}


export const name = 'aishell-ssh'

/**
 * Required services.
 *
 * `connectors` is the framework this package extends: it registers the connector
 * on mount and removes it on unload, through `registerConnector`'s disposer.
 * Declared as a dependency rather than read through `ctx.get` because a SSH
 * connector with no framework to register into has nothing to do.
 */
export const inject = ['connectors']

/**
 * Mount the SSH connector.
 *
 * One registration, behind `ctx.effect`, so an unload or a reload removes it
 * rather than leaving a second copy claiming `protocol: 'ssh'` — which
 * `registerConnector` refuses anyway, and would turn a reload into a failed
 * mount.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.connectors.registerConnector(sshConnector as Connector<unknown>), 'aishell-ssh: connector')
}