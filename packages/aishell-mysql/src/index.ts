/**
 * MySQL as a protocol connector.
 *
 * ## What this connector is
 *
 * It never dials, never knows a route, and never sees a target. A transport hands
 * it a `Duplex` that already reaches the server — an SSH forwarded channel, a
 * port-forward, a plain socket — and this speaks MySQL on it. That is the whole
 * role: `connectStream(auth, stream, ref)`.
 *
 * ## Why the credential is separate
 *
 * The stream was authenticated by whatever opened it. The database's own password
 * is a different fact, set when the database was bought and never returned by the
 * cloud — which is why a resource credential is its own record, filed under the
 * resource rather than the account.
 *
 * ## What it reports
 *
 * `list` and `get` style enumeration is not this connector's: a database has no
 * roster of things an agent reaches through it. It runs statements, and the
 * roster entry for a database comes from its target's own enumeration —
 * `list_rds` reports the instance, and this connector is what speaks to it.
 *
 * @module @huaweidevtools/aishell-dsh-mysql
 */

import type { Duplex } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import mysql from 'mysql2'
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

/**
 * What a person supplies for one database.
 *
 * **Identity only.** A MySQL credential is a user and its password; which schema
 * a statement runs in is `USE`, part of the statement the caller writes, not a
 * property of the secret. Storing a schema here would split one password across
 * as many credentials as the server has schemas, and a rotated password would
 * then have to be re-entered in each.
 */
export interface MysqlAuth {
  readonly user: string
  readonly password: string
}

/**
 * How long one identification probe waits for a greeting.
 *
 * **A connector answers for itself rather than leaning on the framework's
 * deadline.** A port that accepted a connection and said nothing must come back
 * as "not MySQL" promptly. The framework's four seconds bound each probe from
 * outside; a connector that spent them would hold the search while a protocol
 * that answers quickly was never asked. Two seconds is enough for a greeting
 * that a server sends unprompted.
 */
const IDENTIFY_REPLY_MS = 2_000

const ENROLLMENT: readonly Enrollment[] = [{
  method: 'form',
  // Built with schemastery and serialized, so the credential page draws these
  // fields without knowing anything about MySQL.
  //
  // **No schema field.** Which schema a statement runs in is `USE`, which the
  // caller writes as part of `sql`; a credential that also chose one would be
  // both a secret and a destination, and the two obey different lifetimes.
  schema: z.object({
    user: z.string().required().description('Database user, not the account’s access key.'),
    password: z.string().required().role('secret').description('The password set when this database was created.'),
  }).toJSON(),
}]

/**
 * The operations one open connection offers.
 *
 * Exported so a test can assert the declarations without a server: the
 * concurrency of `tables` is what keeps its default answer from racing a `USE`,
 * and that is a property of this list rather than of a live connection.
 */
export const CHANNEL_OPS: readonly OpSpec[] = [
  {
    // **Every SQL statement is a write, because the statement is the caller's
    // text and this connector cannot know what it does.** A `SELECT` may call a
    // stored function that inserts, a `WITH` clause may end in `UPDATE`, and a
    // statement that begins with one keyword may contain another inside a
    // comment. Judging that text is guessing, and a guess that is wrong in the
    // permissive direction is an unasked-for change to a database.
    //
    // So the declaration says what is true of the whole operation: it needs
    // write access. A read-only session does not run statements here at all, and
    // that costs it a database it cannot inspect — the honest trade, given the
    // alternative is inspecting databases by accident.
    name: 'sql',
    description: 'Run one SQL statement and return its result. A statement that returns rows answers rows; one '
      + 'that changes data answers the affected-row count. Needs write access on the target. '
      + 'The schema is the connection’s current one: send `USE db` first, or qualify the name (`db.table`).',
    readOnly: false,
    runsOn: 'channel',
    // A cursor walked over several calls holds state on this connection, so two
    // of them interleaved over one stream would corrupt each other.
    concurrent: false,
    args: {
      type: 'object',
      additionalProperties: false,
      properties: {
        sql: { type: 'string', required: true },
        params: { type: 'array', description: 'Values for `?` placeholders.', items: { type: 'json' } },
      },
    },
    output: { type: 'json' },
  },
  {
    name: 'tables',
    description: 'List the tables in one schema. Defaults to the connection’s current schema — the one a `USE` '
      + 'statement selected, or the server’s default — and `schema` asks about another without moving off it.',
    readOnly: true,
    runsOn: 'channel',
    // **Serialised, because the default answer depends on the connection's
    // current schema.** `tables` with no `schema` asks the server for
    // `database()`, and a `USE` running beside it would move that answer
    // mid-call: the same pair of calls could report either schema. Naming
    // `schema` makes the call independent of the connection, but one declaration
    // covers both, so the weaker shape decides.
    concurrent: false,
    args: {
      type: 'object',
      additionalProperties: false,
      properties: { schema: { type: 'string', description: 'Schema to list. Omit for the current one.' } },
    },
    output: { type: 'json' },
  },
]

export const mysqlConnector: Connector<MysqlAuth> = {
  // No `kind`: nobody configures a "MySQL target". This connector is registered
  // so `ResourceRef.protocol: 'mysql'` can find it.
  protocol: 'mysql',
  label: { en: 'MySQL', zh: 'MySQL' },
  // A stack of records: what a database holds, without borrowing a mascot.
  icon: {
    paths: [
      'M8 2.2c2.5 0 4.5.8 4.5 1.8S10.5 5.8 8 5.8 3.5 5 3.5 4 5.5 2.2 8 2.2Z',
      'M3.5 4v8c0 1 2 1.8 4.5 1.8s4.5-.8 4.5-1.8V4',
      'M3.5 8c0 1 2 1.8 4.5 1.8s4.5-.8 4.5-1.8',
    ],
    description: { en: 'MySQL', zh: 'MySQL' },
  },
  enrollment: ENROLLMENT,

  parse(value: unknown): ParseResult<MysqlAuth> {
    const raw = value as { user?: unknown; password?: unknown }
    if (typeof raw.user !== 'string' || raw.user === '') {
      return { ok: false, error: 'a database user is required' }
    }
    if (typeof raw.password !== 'string') {
      return { ok: false, error: 'a password is required' }
    }
    return {
      ok: true,
      auth: { user: raw.user, password: raw.password },
    }
  },

  describe(auth: MysqlAuth): AuthDescription {
    // **The user name is both facts**: it is what identifies the credential and
    // who it acts as. The password never appears, and neither does a fragment of
    // it — the identity is stored in plaintext in the index.
    return {
      method: 'password',
      label: { en: 'Database password', zh: '数据库密码' },
      identity: { id: auth.user, name: auth.user },
    }
  },

  /**
   * Whether this stream is MySQL, decided by its greeting.
   *
   * ## MySQL speaks first, so this writes nothing
   *
   * The server opens the conversation: a 3-byte little-endian payload length, a
   * sequence byte, and then protocol version `10` followed by the server's
   * version string. So identification is a read, and a probe over this protocol
   * cannot hand anything to the wrong system — which is why it is safe where
   * `connectStream` is not: that one sends an authentication response.
   *
   * ## The test is the protocol version byte, not the version string
   *
   * `10` is the wire protocol's own number and every MySQL-compatible server
   * sends it as the first payload byte. Matching on the version text — `8.0.35`,
   * `5.7.44`, a MariaDB banner — would be a list of products that goes stale,
   * and a proxy in front of a server rewrites that text anyway.
   *
   * @param stream - a channel a transport opened for this probe alone.
   * @returns whether the greeting is MySQL's.
   */
  async identify(stream: Duplex): Promise<boolean> {
    return await new Promise<boolean>((resolve) => {
      let settled = false
      /** How long a silent port is given before it counts as "not MySQL". */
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
      /**
       * The greeting, once enough of it has arrived.
       *
       * **A greeting can be split across chunks**, and the byte that decides is
       * the fifth, so the chunks are gathered until it is there rather than
       * judged on the first one.
       */
      let gathered = Buffer.alloc(0)
      const onData = (chunk: Buffer): void => {
        gathered = Buffer.concat([gathered, chunk])
        if (gathered.length < 5) return
        // Payload length is the first three bytes, then the sequence byte, then
        // the protocol version — `10` for the handshake this client speaks.
        finish(gathered[4] === 0x0a)
      }
      /** A stream that ended or closed without a greeting is not MySQL. */
      const onEnd = (): void => { finish(false) }
      stream.on('data', onData)
      stream.on('end', onEnd)
      stream.on('close', onEnd)
    })
  },

  /**
   * Wrap the stream in a MySQL session.
   *
   * `mysql2`'s `connection.stream` is the seam: given a duplex it completes the
   * handshake over that stream instead of opening a socket of its own. A client
   * given a forwarded channel completes a handshake through it, which is the
   * whole claim of a protocol connector.
   */
  async connectStream(auth: MysqlAuth, stream: Duplex, _ref: ResourceRef): Promise<ConnectorChannel<MysqlAuth>> {
    const connection = mysql.createConnection({
      stream,
      user: auth.user,
      password: auth.password,
      // **No schema at connect time.** The connection starts wherever the
      // server's default puts it, and a statement that needs a particular schema
      // names it (`USE db`, or a qualified `db.table`). A schema fixed here would
      // make one credential a destination as well as a secret.
    })

    // The handshake is what proves the stream reaches MySQL at all. Doing it here
    // rather than on the first statement means a wrong port or a wrong protocol
    // refuses at the hop instead of at the operation, where the message would name
    // SQL rather than the connection.
    await new Promise<void>((resolve, reject) => {
      connection.once('error', (error: Error & { code?: string }) => {
        const code = error.code === 'ER_ACCESS_DENIED_ERROR' ? 'CREDENTIAL_REJECTED' : 'NO_PROTOCOL'
        reject(new ToolRefusal(code, code === 'CREDENTIAL_REJECTED'
          ? `MySQL refused \`${auth.user}\`: ${error.message}`
          : `this stream did not answer as MySQL: ${error.message}`))
      })
      connection.once('connect', () => { resolve() })
    })

    return {
      ops: CHANNEL_OPS,
      stream,
      // The session authenticated during the handshake. A statement needs the
      // connection, not the password that opened it.
      credential: 'none',
      run: async (_auth: MysqlAuth | undefined, op: string, args: unknown, _context: RunContext) => {
        // **A call may arrive with no arguments.** Normalised here so a missing
        // object answers the operation's own refusal rather than a property error.
        const typed: { sql?: string; params?: readonly unknown[]; schema?: string } =
          typeof args === 'object' && args !== null ? args : {}
        switch (op) {
          case 'sql': {
            if (typeof typed.sql !== 'string') {
              throw new ToolRefusal('UNKNOWN_OPERATION', 'sql needs a `sql` string')
            }
            // **A statement with no placeholders goes over the text protocol.**
            // The prepared-statement protocol refuses some statements outright —
            // measured: `USE beta` answers `ER_UNSUPPORTED_PS`, "not supported in
            // the prepared statement protocol yet" — and those are exactly the
            // session-shaping statements a caller needs, `USE` first among them.
            // Text and prepared differ in nothing a caller can observe: both
            // answer rows or an affected-row header under the same key.
            //
            // **With placeholders it is `execute`**, which is the only form that
            // carries `params` without interpolating them into the statement
            // text. The arguments arrive readonly because that is what the schema
            // declares; `mysql2` takes a mutable one at the call boundary.
            //
            // **`params: []` is the prepared path too**, because sending it means
            // the statement is parameterised; the text path is only for a call
            // that named no parameters at all. Measured: a `?` with no binding
            // reaches the server as a syntax error, so the two cannot be confused.
            const params = typed.params
            const [result] = params === undefined
              ? await connection.promise().query(typed.sql)
              : await connection.promise().execute(typed.sql, [...params] as never)
            return result
          }
          case 'tables': {
            // **`database()` is the schema the connection is currently in** —
            // `USE` in an earlier statement moved it, and the server's default
            // holds it otherwise. A caller naming `schema` asks about a different
            // one without moving the connection.
            //
            // **The two questions are two statements, not one `coalesce`.** A
            // prepared statement that bound a placeholder beside `database()`
            // answered nothing even when the connection was in that schema —
            // measured against a live server: `coalesce(?, database())` returned
            // no rows where `= database()` returned them. Binding a value next to
            // a server-side function is what the parameters are not for, so the
            // unnamed case asks the server for its own answer directly.
            if (typed.schema === undefined) {
              // **A connection in no schema is refused, not answered with an
              // empty list.** The server leaves `database()` `NULL` when nothing
              // selected one, and a comparison against `NULL` matches nothing:
              // the reply reads as "this schema holds no tables", which is a
              // different and confident claim about a schema that is not there.
              // Measured: a fresh connection reported no tables for a schema that
              // has them.
              //
              // **The schema is read first, in its own statement.** Folding it
              // into the listing would make an empty schema — one that exists and
              // holds no tables — indistinguishable from a missing one, because
              // both answer no rows. `select database()` always answers one row.
              const [current] = await connection.promise().query('select database() as name')
              const schema = (current as { name: string | null }[])[0]?.name ?? null
              if (schema === null) {
                throw new ToolRefusal(
                  'NO_ENDPOINT',
                  'this connection is in no schema. Send `USE <schema>` first, or name one with the `schema` '
                  + 'argument of `tables`.',
                )
              }
              const [rows] = await connection.promise().execute(
                'select table_name as name from information_schema.tables where table_schema = ?',
                [schema],
              )
              return rows
            }
            const [rows] = await connection.promise().execute(
              'select table_name as name from information_schema.tables where table_schema = ?',
              [typed.schema],
            )
            return rows
          }
          default:
            throw new ToolRefusal('UNKNOWN_OPERATION', `this connection does not offer \`${op}\``)
        }
      },
      close: async () => {
        // `end` drains and closes politely; `destroy` would leave the server's
        // session half-open until its own timeout.
        await new Promise<void>(resolve => { connection.end(() => { resolve() }) })
      },
    }
  },
}


export const name = 'aishell-mysql'

/**
 * Required services.
 *
 * `connectors` is the framework this package extends: it registers the connector
 * on mount and removes it on unload, through `registerConnector`'s disposer.
 */
export const inject = ['connectors']

/**
 * Mount the MySQL connector.
 *
 * One registration, behind `ctx.effect`, so an unload or a reload removes it
 * rather than leaving a second copy claiming the same name — which
 * `registerConnector` refuses anyway, and would turn a reload into a failed
 * mount.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.connectors.registerConnector(mysqlConnector as Connector<unknown>), 'aishell-mysql: connector')
}