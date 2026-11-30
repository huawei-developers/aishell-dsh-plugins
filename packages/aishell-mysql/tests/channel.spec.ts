/**
 * What the MySQL credential holds, and what it does not.
 *
 * ## Why the schema is not on the credential
 *
 * A MySQL credential is a user and its password. Which schema a statement runs
 * in is `USE`, part of the statement the caller writes — the same way a Redis
 * command chooses its database with `SELECT`. Keeping a schema on the credential
 * would split one password across as many credentials as the server has schemas,
 * so a rotation would have to be repeated in each; and the credential would then
 * be both a secret and a destination, which have different lifetimes.
 *
 * ## Why the statement is sent two ways
 *
 * `USE` is a statement the prepared-statement protocol refuses — measured against
 * a live server: `ER_UNSUPPORTED_PS`, "not supported in the prepared statement
 * protocol yet". A connector that only ever called `execute` therefore could not
 * carry the one statement needed to choose a schema. A statement with no
 * placeholders goes over the text protocol and one with `params` over the
 * prepared protocol; both answer the same shapes.
 *
 * The round trip that proves it needs a server. `AISHELL_TEST_MYSQL` names one —
 * `host:port:user:password:schema` — and without it the case skips rather than
 * pretending.
 */

import { describe, it, expect } from 'vitest'
import { CHANNEL_OPS, mysqlConnector, type MysqlAuth } from '../src/index.ts'

describe('the credential the form collects', () => {
  it('keeps the user and the password, and nothing else', () => {
    const parsed = mysqlConnector.parse({ user: 'app', password: 's3cret', database: 'orders' }, 'form')
    expect(parsed.ok && parsed.auth).toEqual({ user: 'app', password: 's3cret' })
  })

  it('requires a user and a password', () => {
    expect(mysqlConnector.parse({ password: 'p' }, 'form').ok).toBe(false)
    expect(mysqlConnector.parse({ user: 'u' }, 'form').ok).toBe(false)
  })

  it('names the user as the identity, with no schema appended', () => {
    const auth: MysqlAuth = { user: 'app', password: 's3cret' }
    const described = mysqlConnector.describe(auth)
    expect(described.identity).toEqual({ id: 'app', name: 'app' })
    // The identity is stored in plaintext in the index, so the secret must not
    // reach it even in a fragment.
    expect(JSON.stringify(described.identity)).not.toContain('s3cret')
  })
})

describe('the operations one connection declares', () => {
  it('serialises `tables`, because its default answer follows the connection', () => {
    // **Measured**: with `tables` concurrent, a `tables` and a `USE` issued
    // together answered either schema depending on which landed first — across
    // twenty rounds the same pair reported `t2` and no rows. The default answer is
    // `database()`, which `USE` moves, so the two cannot run side by side.
    const tables = CHANNEL_OPS.find(op => op.name === 'tables')
    expect(tables?.concurrent).toBe(false)
    // `sql` is serialised for its own reason: a cursor walked over several calls
    // holds state on this connection.
    expect(CHANNEL_OPS.find(op => op.name === 'sql')?.concurrent).toBe(false)
  })

  it('leaves the schema to the connection, so neither operation names a field for it', () => {
    // The only per-call schema is `tables`' argument, which asks about another
    // schema without moving off the current one.
    for (const op of CHANNEL_OPS) {
      const properties = (op.args as { properties?: Record<string, unknown> } | undefined)?.properties ?? {}
      expect(Object.keys(properties)).not.toContain('database')
    }
  })
})

interface Probe {
  readonly host: string
  readonly port: number
  readonly user: string
  readonly password: string
  readonly schema: string
}

/** One server to test against, or `undefined` when none was named. */
function probe(): Probe | undefined {
  const raw = process.env['AISHELL_TEST_MYSQL']
  if (raw === undefined || raw === '') return undefined
  const [host, port, user, password, schema] = raw.split(':')
  if (host === undefined || port === undefined || user === undefined || password === undefined || schema === undefined) {
    throw new Error('AISHELL_TEST_MYSQL must be `host:port:user:password:schema`')
  }
  return { host, port: Number(port), user, password, schema }
}

const server = probe()

describe.skipIf(server === undefined)('speaking MySQL over a handed-in stream', () => {
  /** One channel over a fresh socket, which is what a transport hands over. */
  async function open(): Promise<Awaited<ReturnType<NonNullable<typeof mysqlConnector.connectStream>>>> {
    if (server === undefined) throw new Error('no server')
    const { connect } = await import('node:net')
    const socket = connect({ host: server.host, port: server.port })
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject)
      socket.once('connect', () => { socket.removeListener('error', reject); resolve() })
    })
    return await mysqlConnector.connectStream!(
      { user: server.user, password: server.password },
      socket as never,
      { kind: 'rds', id: 'probe' } as never,
    )
  }

  it('answers an empty schema with a refusal, not a table list', async () => {
    // **Measured**: a connection the credential puts in no schema answered
    // `tables` with `[]`, which reads as "this schema holds no tables" — a
    // confident claim about a schema that is not there. The server's
    // `= database()` against `null` matches nothing, so the emptiness is an
    // artifact of the comparison rather than a fact.
    const channel = await open()
    try {
      await expect(channel.run(undefined, 'tables', {}, {} as never)).rejects.toThrow(/no schema/iu)
    } finally {
      await channel.close()
    }
  }, 30_000)

  it('runs `USE`, then lists that schema by default and another one by name', async () => {
    if (server === undefined) return
    const channel = await open()
    try {
      // `USE` is the statement the prepared protocol refuses, so reaching the
      // next line at all proves the text path.
      await channel.run(undefined, 'sql', { sql: `USE ${server.schema}` }, {} as never)
      const current = await channel.run(undefined, 'tables', {}, {} as never) as { name: string }[]
      expect(Array.isArray(current)).toBe(true)
      // Naming a schema asks about it without moving the connection, which is the
      // property that lets a read reach another schema in a read-only session.
      const named = await channel.run(undefined, 'tables', { schema: server.schema }, {} as never) as { name: string }[]
      expect(named).toEqual(current)
      const stillCurrent = await channel.run(undefined, 'sql', { sql: 'select database() as name' }, {} as never) as { name: string }[]
      expect(stillCurrent[0]?.name).toBe(server.schema)
    } finally {
      await channel.close()
    }
  }, 30_000)
})