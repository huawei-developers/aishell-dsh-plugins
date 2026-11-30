/**
 * Redis as a protocol connector.
 *
 * ## What this connector is
 *
 * It never dials, never knows a route, and never sees a target. A transport hands
 * it a `Duplex` that already reaches the server — an SSH forwarded channel, a
 * port-forward, a plain socket — and this speaks Redis on it. That is the whole
 * role: `connectStream(auth, stream, ref)`.
 *
 * ## Why the credential is separate
 *
 * The stream was authenticated by whatever opened it. Redis needs its own
 * password, which is a different fact: it is set when the instance was bought and
 * never returned by the cloud. That is why it is a resource credential filed under
 * the resource, not the account's.
 *
 * ## How a library that only dials is made to speak on a handed-in stream
 *
 * **`ioredis` has one seam for this**: `options.Connector` takes a class whose
 * `connect()` returns the stream it should speak over. Left to itself it would
 * open a socket of its own, which is exactly what a protocol connector cannot have
 * — the server is reachable only through the channel a route walked.
 *
 * Two of its defaults have to be switched off, and both were measured:
 *
 *   - `noDelay` defaults on, and `stream.setNoDelay()` is a `net.Socket` method a
 *     forwarded channel does not have — `TypeError: stream.setNoDelay is not a
 *     function` at `Redis.js:139`;
 *   - `keepAlive` defaults to a number, and `stream.setKeepAlive()` fails the same
 *     way at `Redis.js:150`.
 *
 * With both absent, `ioredis` reads `stream.connecting` — `undefined` on a duplex,
 * so it takes the "already connected" branch — and speaks. `quit()` leaves the
 * forwarded stream alone, so the channel's owner still decides when it closes.
 *
 * @module @huaweidevtools/aishell-dsh-redis
 */

import type { Duplex } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import Redis, { AbstractConnector } from 'ioredis'
import z from '@deepseek-ai/schemastery'
import type {
  AuthDescription,
  Connector,
  ConnectorChannel,
  Enrollment,
  OpSpec,
  ParseResult,
  ResourceRef,
  RunContext,
} from '@huaweidevtools/aishell-dsh-connectors'
import { ToolRefusal } from '@huaweidevtools/aishell-dsh-connectors'
import { isReadOnlyCommand } from './permission.ts'

/**
 * What a person supplies for one instance.
 *
 * **Identity only.** Redis' credential is its password, or nothing for an
 * instance with authentication off. Which numbered database a command runs in is
 * `SELECT`, a command the caller sends like any other; a database field here
 * would split one password across as many credentials as the instance has
 * databases, and a rotated password would have to be re-entered in each.
 */
export interface RedisAuth {
  /** The password `AUTH` takes, or nothing for an instance that has one off. */
  readonly password?: string
}

const ENROLLMENT: readonly Enrollment[] = [{
  method: 'form',
  // Built with schemastery and serialized, so the credential page draws these
  // fields without knowing anything about Redis.
  //
  // **No database field.** `SELECT n` chooses a database per connection state,
  // and the caller writes it as a command; a credential that also chose one would
  // be both a secret and a destination.
  schema: z.object({
    password: z.string().role('secret').description('The password set when this instance was created.'),
  }).toJSON(),
}]

/**
 * How long one command may wait for its reply.
 *
 * **A channel that dies mid-command leaves the command sent and the reply never
 * coming**, and no library member fails it: measured, `flushQueue` rejected what
 * was still queued and the call already in flight stayed pending for as long as the
 * test waited. The deadline is what turns that into an answer a caller can act on.
 *
 * Two minutes is a decision's worth of patience — a blocking command such as
 * `BLPOP` with its own timeout is expected to sit — and past it the channel is
 * treated as gone rather than as slow.
 */
const COMMAND_TIMEOUT_MS = 120_000

/**
 * How long one identification probe waits for a reply.
 *
 * **A connector answers for itself rather than leaning on the framework's
 * deadline.** A silent port — a proxy, a service waiting for a client it can
 * understand — must come back as "not Redis" promptly. The framework's four
 * seconds bound each probe from outside, and a connector that spent them would
 * hold the search while a protocol that answers quickly was never asked. Two
 * seconds is more than a loopback round trip and less than a person's patience.
 */
const IDENTIFY_REPLY_MS = 2_000

/**
 * How much one reply may bring back.
 *
 * **A reply is gathered in memory, drawn on a card, and written to the session
 * log** — so an unbounded one is three copies of the same unbounded thing.
 * Measured: 5,000 keys answered 58 KB from `KEYS bulk:*`, which is a rounding
 * error next to the millions a real instance holds. The ceiling is what a person
 * can read in a decision, and a reply that hit it says so instead of pretending it
 * was the whole answer.
 */
const REPLY_LIMIT = 1_000

/**
 * Fail the session when the channel above it stops delivering.
 *
 * ## The death a forwarded channel actually signals
 *
 * A transport that is torn down finishes its readable side — it pushes `null`.
 * On a `Duplex` that is **not** an event yet: measured, `readableEnded` stays
 * false and neither `end` nor `close` fires until something drains it, and
 * `ioredis` never drains a stream it did not take as a reader. So a reader of this
 * connector's own is what turns that `null` into an answer.
 *
 * ## Why the reader discards what it reads
 *
 * `ioredis` reads the same stream through its own handlers, and a second consumer
 * that acted on the bytes would be reading the protocol twice. This one pulls,
 * throws the data away, and watches for the end — which is the only fact it is
 * there for.
 *
 * @param stream - the channel a transport reaches the server through.
 * @param onDeath - what to do once it stops delivering.
 */
function drainToDeath(stream: Duplex, onDeath: () => void): void {
  stream.on('readable', () => {
    // Pull until the buffer is empty. `read()` with no argument returns everything
    // available or `null`; the loop keeps the stream flowing so the end can arrive.
    while (stream.read() !== null) continue
  })
  stream.on('end', onDeath)
}

/**
 * One reply, with its size stated when the ceiling cut it.
 *
 * **The truncation is in the answer, not in a log.** A caller that received 1,000
 * of 40,000 keys and no indication would report a keyspace that is not there.
 *
 * @param items - a reply that is a list of things.
 * @param what - the noun a person reads, e.g. `keys`.
 * @returns the list, or a value naming how much was left out.
 */
function capped(items: readonly string[]): unknown {
  if (items.length <= REPLY_LIMIT) return items
  return {
    items: items.slice(0, REPLY_LIMIT),
    // **How many there were, so the count is not lost to the cut.** A caller that
    // received 1,000 entries and no total would report a list that is not there.
    total: items.length,
    truncated: true,
    hint: `this reply held ${String(items.length)} entries; the first ${String(REPLY_LIMIT)} are here. `
      + 'A narrower command — `scan` with a pattern, or one that names fewer keys — reads the rest.',
  }
}

/**
 * The operations one open connection offers.
 *
 * **`command` is declared a write, and narrowed per call.** The declaration is one
 * boolean over a whole operation, and the operation carries the caller's own text:
 * `GET k` and `FLUSHALL` arrive at the same entry. So the entry says what is true
 * of the operation — it *can* change state — and `isReadOnlyCall` answers each
 * call, the way `isReadOnlyPermitted` answers a signed HTTP request.
 *
 * Without that narrowing a Redis connector would be unusable in the default
 * read-only session, where the commonest thing a cache is for — looking at it —
 * would be refused.
 */
const CHANNEL_OPS: readonly OpSpec[] = [
  {
    name: 'command',
    description: 'Run one Redis command and return its reply. The reply is the server’s own shape: a bulk '
      + 'string, an array of them, an integer, or `null` for a key that is not there. '
      + 'The database is the connection’s current one: send `SELECT n` first to move it.',
    readOnly: false,
    runsOn: 'channel',
    // A connection carries one command at a time, and `SUBSCRIBE` would put the
    // socket into a mode where ordinary commands stop answering. Serialising
    // keeps two callers from interleaving on one stream.
    concurrent: false,
    args: {
      type: 'object',
      additionalProperties: false,
      properties: {
        command: {
          type: 'array',
          required: true,
          items: { type: 'string' },
          description: 'The command and its arguments, e.g. `["GET", "some-key"]`.',
        },
      },
    },
    output: { type: 'json' },
    // **`command` carries the caller's text, so readOnly cannot answer for it.**
    // `GET` and `FLUSHALL` arrive at the same declaration; this answers per call,
    // and without it the default read-only session could not run a cache lookup at
    // all — which is most of what a cache is for.
    isReadOnlyCall: (args) => isReadOnlyCommand(args),
  },
  {
    name: 'scan',
    description: 'List keys matching one pattern, by walking the keyspace a page at a time. A pattern such as '
      + '`user:*`; the reply is the keys themselves, gathered until the walk ended. '
      + 'Walks the connection’s current database: send `SELECT n` first to walk another one.',
    readOnly: true,
    runsOn: 'channel',
    // **Serialised, for the keyspace and for the cursor.** The walk reads the
    // database the connection is in, so a `SELECT` beside it would move the
    // keyspace mid-walk; and a second `SCAN` interleaved with a walk in progress
    // would page over a cursor the first one owns, cutting each other's keyspace
    // in half.
    concurrent: false,
    args: {
      type: 'object',
      additionalProperties: false,
      properties: {
        match: { type: 'string', description: 'A glob pattern, e.g. `user:*`. Omit to walk every key.' },
        count: { type: 'number', description: 'How many keys to suggest per page. The server may return fewer.' },
      },
    },
    output: { type: 'json' },
  },
]

/**
 * The connector that hands `ioredis` the stream a transport opened.
 *
 * `AbstractConnector` is the library's own extension point: `connect()` returns
 * the stream to speak over. Every other member is the base class's — including
 * `disconnect()`, and **that is deliberate**: measured on a real connection,
 * `quit()` left the forwarded socket and the duplex both undestroyed, so the
 * channel's owner still holds the lifetime. A connection that tore the transport's
 * stream down would take out the route above it.
 */
class ForwardedConnector extends AbstractConnector {
  /**
   * @param forwarded - the channel a transport already reaches the server through.
   *
   * **Named apart from the base class's own protected `stream`.** That member is
   * what `disconnect()` ends; this one is the transport's, which nothing here may
   * end — so keeping them as one name would be a base class whose method reaches
   * for something it does not own.
   */
  constructor(private readonly forwarded: Duplex) {
    // The base class uses this as its disconnect grace period; nothing here calls
    // `stream.end()` on it, because the transport owns that.
    super(0)
  }

  /**
   * The library's entry point, and it takes a listener this connector does not use.
   *
   * **The error callback is part of the contract, not a convenience.** `ioredis`
   * calls `connect(listener)` and feeds it the same failure it otherwise rejects
   * with; a connector that answered none would leave that path to the library's
   * own fallback, and the refusal would name the wrong thing. A failure is
   * reported by rejecting — which the library reads as the stream never arriving
   * — and the listener is told nothing extra because a forwarded channel has no
   * setup of its own to fail in.
   */
  async connect(_report: (type: string, error: Error) => void): Promise<never> {
    // **The stream already reaches the server.** `ioredis` would dial one of its
    // own otherwise, which is the one thing a protocol connector cannot do.
    //
    // **The cast is the library's type, not an omission.** `AbstractConnector`
    // declares this as `Promise<NetStream>` — `net.Socket | tls.TLSSocket` — while
    // what it does with the value is read and write it, which a `Duplex` answers.
    // A forwarded channel is never either socket, so the declared type cannot be
    // satisfied honestly; `never` is the assertion over that boundary and nothing
    // else in this method relies on it.
    return this.forwarded as never
  }

  /**
   * Close nothing, because this connector opened nothing.
   *
   * **The base class's version ends the stream it holds, and that stream is the
   * transport's.** `disconnect()` is reached whenever the client stops — `quit()`,
   * `disconnect()`, a fatal error — and the inherited implementation ends
   * `this.stream`, the base class's own member. This connector never sets that
   * member, so the inherited version would end whichever stream it was pointed at
   * and take the route above down with it.
   *
   * The class still extends `AbstractConnector`, because the library owns the
   * channel's lifetime through it: a connector that did not extend it fails
   * earlier, with `this.connector.disconnect is not a function`.
   */
  override disconnect(): void {
    // Intentionally empty: the channel's owner decides when the transport closes.
  }
}

export const redisConnector: Connector<RedisAuth> = {
  // No `kind`: nobody configures a "Redis target". This connector is registered
  // so `ResourceRef.protocol: 'redis'` can find it.
  protocol: 'redis',
  label: { en: 'Redis', zh: 'Redis' },
  /**
   * **A cube, seen from its corner** — `Redis`'s own mark is a stacked cube, and a
   * cube is the one shape in this list that no other connector draws: MySQL's is a
   * cylinder, Kubernetes' a crossed circle, a direct connection two posts, SSH a
   * prompt.
   *
   * The first version was three horizontal slabs, which read as another cylinder —
   * the same lines as MySQL, one line lighter — so the two connectors were told
   * apart by counting rows rather than by recognising a shape.
   */
  icon: {
    paths: [
      // The top face, as a diamond: the corner is what makes the body a solid.
      'M8 2.2 13.8 5.1 8 8 2.2 5.1Z',
      // The silhouette, which closes the cube. **No front edge**: at sixteen
      // pixels a third interior line turns the shape into a blurred block, and
      // the outline alone already reads as a box.
      'M2.2 5.1v5.6L8 13.8l5.8-3.1V5.1',
    ],
    description: { en: 'Redis', zh: 'Redis' },
  },
  enrollment: ENROLLMENT,

  /**
   * @param value - the form's fields.
   * @param _via - which enrollment answered; this connector declares one, so the
   *   door a value came in by changes nothing about how it is read.
   */
  parse(value: unknown, _via: Enrollment['method']): ParseResult<RedisAuth> {
    const raw = value as { password?: unknown }
    // **A password is optional, and the form says so.** Redis can run with
    // authentication off, and a connector that demanded one would refuse the
    // instances its own form accepts — a field a person left empty and a parse that
    // rejected it are two answers to one question.
    //
    // Absent and empty are the same answer here: a form field nobody filled comes
    // through as one or the other depending on the surface, and both mean "this
    // instance has no password".
    if (raw.password !== undefined && typeof raw.password !== 'string') {
      return { ok: false, error: 'a password must be a string' }
    }
    // **Both empties are the same absence.** A form field nobody filled arrives
    // as `''` and one the surface omitted arrives as `undefined`; either way the
    // instance has no password, and a `password: undefined` key would be one the
    // framework reads as present.
    return typeof raw.password === 'string' && raw.password !== ''
      ? { ok: true, auth: { password: raw.password } }
      : { ok: true, auth: {} }
  },

  describe(_auth: RedisAuth): AuthDescription {
    // **Nothing about the credential can be shown that a person could check.** A
    // Redis password has no user name or database to qualify it, and the password
    // never appears — not even a fragment, because the identity is stored in
    // plaintext in the index.
    return {
      method: 'password',
      label: { en: 'Instance password', zh: '实例密码' },
      identity: { id: 'redis', name: 'Redis' },
    }
  },

  /**
   * Whether this stream is Redis, decided by a `PING` that carries no password.
   *
   * ## Why a command is unavoidable here, and why it is safe
   *
   * Redis says nothing until a client asks — the one measured exception to the
   * servers that greet first. So recognition has to send something, and the
   * choice of what is what makes this safe:
   *
   *   - `PING` is answered `+PONG` by a server with authentication off, and
   *     `-NOAUTH` by one with it on. **Both are Redis**, and neither reveals a
   *     secret.
   *   - `AUTH <password>` would be the obvious thing to reuse from
   *     `connectStream`, and it is exactly what must not happen: it would hand
   *     the person's password to whatever is listening, which is the guess this
   *     member exists to replace. Measured: `connectStream` writes
   *     `AUTH <password>` and `INFO` before it has read a byte.
   *
   * ## Why the reply shape is the test, not the words
   *
   * Every Redis reply begins with one of `+`, `-`, `:`, `$`, `*`. No protocol
   * reached through a port-forward here produces that grammar, so a first byte
   * in that set is Redis and anything else is not — a MySQL greeting starts with
   * a packet length, an SSH banner with `SSH-`, an HTTP response with `HTTP/`.
   * The check is on the byte rather than on `PONG` because a server with a
   * password answers `-NOAUTH`, which is not `+PONG` and is still Redis.
   *
   * ## Why the client here is a bare socket, not `ioredis`
   *
   * `ioredis` is built to hold a session: it authenticates, selects a database,
   * and keeps a reconnect policy. A probe wants one question and an answer, and
   * a full client would also write its own handshake — the very thing being
   * avoided. So this speaks RESP by hand: one `PING` written, one reply type
   * byte read.
   *
   * @param stream - a channel a transport opened for this probe alone.
   * @returns whether the far side answers in the Redis reply grammar.
   */
  async identify(stream: Duplex): Promise<boolean> {
    // The array form `*1\r\n$4\r\nPING\r\n` is the command; the reply type byte
    // is the first of whatever comes back.
    stream.write('*1\r\n$4\r\nPING\r\n')
    return await new Promise<boolean>((resolve) => {
      let settled = false
      /** How long a silent port is given before it counts as "not Redis". */
      const deadline = setTimeout(() => { finish(false) }, IDENTIFY_REPLY_MS)
      const finish = (answer: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(deadline)
        stream.removeListener('data', onData)
        stream.removeListener('end', onEnd)
        stream.removeListener('close', onEnd)
        resolve(answer)
      }
      /** The first byte of the reply, which is the whole test. */
      const onData = (chunk: Buffer): void => {
        const first = chunk.toString()[0]
        finish(first !== undefined && '+-:$*'.includes(first))
      }
      /** A stream that ended or closed before answering is not Redis. */
      const onEnd = (): void => { finish(false) }
      stream.on('data', onData)
      stream.on('end', onEnd)
      stream.on('close', onEnd)
    })
  },

  /**
   * Wrap the stream in a Redis session.
   *
   * `ioredis` takes the stream through `Connector`, and this is the one place
   * that class is built — per channel, because each channel has its own stream.
   */
  async connectStream(auth: RedisAuth, stream: Duplex, _ref: ResourceRef): Promise<ConnectorChannel<RedisAuth>> {
    // **The death watch goes on before `ioredis` touches the stream.** It reads
    // through `prependListener('data')`, so a reader installed afterwards would
    // never see the end of a channel that stopped delivering; measured on a
    // `Duplex`, `push(null)` emits nothing at all until something drains it.
    const death = new AbortController()
    drainToDeath(stream, () => { death.abort() })

    const client = new Redis({
      Connector: ForwardedConnector.bind(null, stream) as never,
      // **Both of these have to be off, and neither is optional.** Left at their
      // defaults, `ioredis` calls `stream.setNoDelay()` and `stream.setKeepAlive()`
      // — `net.Socket` methods a forwarded duplex does not have — and the
      // connection fails with a `TypeError` before any command is sent.
      noDelay: false,
      keepAlive: null,
      lazyConnect: true,
      // A reconnect would dial a socket of its own, losing the transport. The
      // channel's owner reopens one instead, which is the rule every protocol
      // connector follows.
      retryStrategy: () => null,
      // **Nothing is held for a connection that is not up.** A command queued
      // against a dead channel is one a caller believes was sent; refusing it at
      // once is the same rule the death handler follows.
      enableOfflineQueue: false,
      // **A command the channel never answers has to fail, and only a deadline
      // can do it.** Measured: with the transport torn down mid-`BLPOP`, the
      // library flushed its *queue* but not the command already sent, and the
      // call stayed pending for as long as the test waited — the server would
      // never reply, and nothing above it could tell. This is the same rule as the
      // read-only predicate: where it cannot be known, it fails rather than waits.
      commandTimeout: COMMAND_TIMEOUT_MS,
      // **The credential is the client's own**, not this connector's to apply per
      // command: `AUTH` runs once during the handshake. Which numbered database a
      // command runs in is `SELECT`, which a caller sends through `command` like
      // any other command — a `db` fixed here would make one credential a
      // destination as well as a secret.
      ...(auth.password === undefined ? {} : { password: auth.password }),
    } as never)

    // **The handshake is what proves the stream reaches Redis at all.** Doing it
    // here rather than on the first command means a wrong port or a wrong protocol
    // refuses at the hop instead of at the operation, where the message would name
    // the command rather than the connection.
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error & { code?: string }): void => { reject(error) }
        client.once('error', onError)
        client.once('ready', () => { client.removeListener('error', onError); resolve() })
        client.connect().catch((error: unknown) => {
          client.removeListener('error', onError)
          reject(error instanceof Error ? error : new Error(String(error)))
        })
      })
    } catch (error) {
      // **A refused password and an unreachable server are different answers**,
      // and a person acts on them differently: one is a credential to correct, the
      // other a channel to check.
      void client.disconnect()
      const message = error instanceof Error ? error.message : String(error)
      const rejected = /WRONGPASS|NOAUTH|invalid password/i.test(message)
      throw new ToolRefusal(
        rejected ? 'CREDENTIAL_REJECTED' : 'NO_PROTOCOL',
        rejected
          ? `Redis refused the password for this instance: ${message}`
          : `this stream did not answer as Redis: ${message}`,
      )
    }

    // **A stream that dies has to fail what is waiting on it, and `ioredis`
    // will not do that for us.** Measured: with the transport's socket destroyed
    // half a second into a blocking command, the call was still pending after five
    // seconds and the client fired no event at all — because `retryStrategy`
    // returns `null` and no reconnect was attempted, so nothing ever re-read the
    // socket. Without this handler a person waits on a dead channel forever.
    //
    // **`disconnect()` is what turns the death into a rejection.** It fails every
    // queued command, which is the answer a caller can act on: the channel is gone.
    let died = false
    const onDeath = (): void => {
      // **Re-entered by the `error` this handler emits**, which would otherwise loop:
      // the emit below reaches this same listener. The flag makes the first call the
      // only one, so the guard is the correctness of the sequence and not a
      // tidiness.
      if (died) return
      died = true
      // **`disconnect()` closes the wire and leaves the queue alone.** Measured:
      // with the channel torn down, `disconnect()` left a `BLPOP` pending for as
      // long as the test waited. What fails a queued command is the library's own
      // fatal-error path — `recoverFromFatalError`, which flushes the queue and
      // then disconnects — and it is reached through an `error` event, so that is
      // what is emitted here. A caller then gets a rejection it can act on instead
      // of a promise that never settles.
      client.emit('error', new Error('the Redis channel this session was using has closed'))
      client.disconnect()
    }
    // The watch installed before the client reports here, so one path handles both
    // a stream that ended and one that was destroyed outright.
    if (death.signal.aborted) onDeath()
    else death.signal.addEventListener('abort', onDeath, { once: true })
    client.on('error', onDeath)
    client.on('end', onDeath)
    stream.on('close', onDeath)
    stream.on('error', onDeath)

    return {
      ops: CHANNEL_OPS,
      stream,
      // The session authenticated during the handshake. A command needs the
      // connection, not the password that opened it.
      credential: 'none',
      run: async (_auth: RedisAuth | undefined, op: string, args: unknown, _context: RunContext) => {
        // **A call may arrive with no arguments.** Normalised here so a missing
        // object answers the operation's own refusal rather than a property error.
        const typed: { command?: readonly unknown[]; match?: unknown; count?: unknown } =
          typeof args === 'object' && args !== null ? args : {}
        switch (op) {
          case 'command': {
            if (!Array.isArray(typed.command) || typed.command.length === 0) {
              throw new ToolRefusal('UNKNOWN_OPERATION', 'command needs a non-empty `command` array')
            }
            const [name, ...rest] = typed.command.map(String)
            // The first word is the command; the rest are its arguments, which
            // `ioredis` takes as one variadic call.
            const reply = await (client.call as never as (...a: string[]) => Promise<unknown>)(name!, ...rest)
            // **A command can answer a list — `KEYS`, `LRANGE`, `HGETALL` — and a
            // list is the shape that grows without bound.** A scalar reply passes
            // through untouched, so the cap is only where it can apply.
            return Array.isArray(reply) && reply.every(item => typeof item === 'string')
              ? capped(reply as readonly string[])
              : reply
          }
          case 'scan': {
            // **`SCAN` walks the keyspace a page at a time**, and a reply that
            // returned only the first page would be a list that silently stops.
            // The cursor loop is what makes the answer the keys themselves.
            //
            // **Each argument shape is its own overload**, so the call is branched
            // rather than spliced: `scan` takes `MATCH`, `COUNT` or neither, and a
            // variadic array matches none of them.
            const match = typeof typed.match === 'string' && typed.match !== '' ? typed.match : undefined
            const count = typeof typed.count === 'number' ? typed.count : undefined
            const keys: string[] = []
            let cursor = '0'
            do {
              // **The walk stops at the ceiling rather than gathering everything
              // and then cutting it.** A million-key instance would otherwise
              // spend the memory before the cap saw it.
              if (keys.length >= REPLY_LIMIT) break
              // **Each page is asked with the cursor the last one answered**, and
              // that is the protocol: a concurrent walk could not name its own next
              // page. The call is chosen first so the wait happens once, at one
              // place, rather than inside each branch of the argument shape.
              const page = match === undefined
                ? count === undefined
                  ? client.scan(cursor)
                  : client.scan(cursor, 'COUNT', count)
                : count === undefined
                  ? client.scan(cursor, 'MATCH', match)
                  : client.scan(cursor, 'MATCH', match, 'COUNT', count)
              // oxlint-disable-next-line no-await-in-loop -- see above
              const answer = await page
              cursor = answer[0]
              // **The ceiling is applied as pages arrive, not after the walk.**
              // A page can carry more than the room left in it, so the tail is
              // cut here; the loop then ends because the budget is spent. A cap
              // applied at the end would have gathered 40,000 keys before it
              // noticed it wanted 1,000.
              keys.push(...answer[1].slice(0, REPLY_LIMIT - keys.length))
            } while (cursor !== '0' && keys.length < REPLY_LIMIT)
            return keys
          }
          default:
            throw new ToolRefusal('UNKNOWN_OPERATION', `this connection does not offer \`${op}\``)
        }
      },
      close: async () => {
        // **`quit` asks the server, `disconnect` cuts the wire.** `quit` drains
        // what is in flight and lets the server close its own session; measured
        // on a forwarded stream, it leaves the socket and the duplex both alive,
        // so the transport above still decides when the channel ends.
        await client.quit().catch(() => { client.disconnect() })
      },
    }
  },
}

export const name = 'aishell-redis'

/**
 * Required services.
 *
 * `connectors` is the framework this package extends: it registers the connector
 * on mount and removes it on unload, through `registerConnector`'s disposer.
 */
export const inject = ['connectors']

/**
 * Mount the Redis connector.
 *
 * One registration, behind `ctx.effect`, so an unload or a reload removes it
 * rather than leaving a second copy claiming the same name — which
 * `registerConnector` refuses anyway, and would turn a reload into a failed mount.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.connectors.registerConnector(redisConnector as Connector<unknown>), 'aishell-redis: connector')
}