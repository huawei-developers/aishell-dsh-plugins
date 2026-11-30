/**
 * Whether a Redis command only reads.
 *
 * ## Why this is a test and not a comment
 *
 * This predicate decides whether a call is even shown to a person: a read runs in
 * a read-only session without a card, a write needs authority. **A name on the
 * read-only list that actually writes is the failure that matters** — it is an
 * unasked-for change to a cache somebody's application is using, and nothing would
 * throw.
 *
 * So the cases below are two-sided: the reads that must be admitted, and the
 * writes that must not be — including the ones that look like reads.
 *
 * ## What is asserted, and what is not
 *
 * The decision, because that is the whole contract. A test that drove a real
 * server through the gate would be measuring the framework's authorisation, which
 * has its own suite; what this file owns is the one function the connector
 * declares.
 *
 * @module @huaweidevtools/aishell-dsh-redis/tests/permission
 */

import { describe, it, expect } from 'vitest'
import { isReadOnlyCommand } from '../src/permission.ts'

/** One call, as `command` declares its arguments. */
function call(...command: string[]): unknown {
  return { command }
}

describe('a command that only reads', () => {
  it('admits the plainest read there is', () => {
    expect(isReadOnlyCommand(call('GET', 'k'))).toBe(true)
    expect(isReadOnlyCommand(call('MGET', 'a', 'b'))).toBe(true)
  })

  it('compares the name without case', () => {
    // A person may write `get` and Redis takes it either way; a predicate that
    // only knew upper case would refuse the lower-case spelling of a read.
    expect(isReadOnlyCommand(call('get', 'k'))).toBe(true)
    expect(isReadOnlyCommand(call('Get', 'k'))).toBe(true)
  })

  it('admits the reads of every type it declares', () => {
    // One per family, so a group that fell out of the list is caught.
    for (const name of ['EXISTS', 'TYPE', 'TTL', 'KEYS', 'SCAN', 'DBSIZE', 'TOUCH', 'DUMP']) {
      expect(isReadOnlyCommand(call(name))).toBe(true)
    }
    for (const name of ['HGET', 'HGETALL', 'HKEYS', 'HLEN']) {
      expect(isReadOnlyCommand(call(name))).toBe(true)
    }
    for (const name of ['LRANGE', 'LLEN', 'LINDEX']) {
      expect(isReadOnlyCommand(call(name))).toBe(true)
    }
    for (const name of ['SMEMBERS', 'SCARD', 'SISMEMBER']) {
      expect(isReadOnlyCommand(call(name))).toBe(true)
    }
    for (const name of ['ZRANGE', 'ZSCORE', 'ZCARD', 'ZRANK']) {
      expect(isReadOnlyCommand(call(name))).toBe(true)
    }
    // **The server-fact commands are absent on purpose.** Asked of a live server,
    // `INFO`/`TIME`/`LASTSAVE`/`COMMAND` carry no `readonly` flag where `GET`'s
    // array says `readonly`; a command Redis does not declare a read is not one
    // this predicate admits.
  })
})

describe('a command that writes, or might', () => {
  it('refuses the writes a cache is cleared with', () => {
    for (const name of ['SET', 'DEL', 'FLUSHALL', 'FLUSHDB', 'EXPIRE', 'RENAME']) {
      expect(isReadOnlyCommand(call(name))).toBe(false)
    }
  })

  it('refuses a subcommand family, because the name is not the whole answer', () => {
    // **`CONFIG GET` reads and `CONFIG SET` writes, at the same first word.** A
    // subcommand table cannot be checked from a pure predicate, so the whole
    // family is refused — losing a read costs one refusal, and the other
    // direction is an unasked-for change.
    expect(isReadOnlyCommand(call('CONFIG', 'GET', 'maxmemory'))).toBe(false)
    expect(isReadOnlyCommand(call('CLIENT', 'LIST'))).toBe(false)
    expect(isReadOnlyCommand(call('OBJECT', 'ENCODING', 'k'))).toBe(false)
  })

  it('refuses a server fact Redis does not declare a read', () => {
    // The same rule as an unknown command, applied to ones that merely look safe:
    // reporting is not the same as being declared read-only.
    for (const name of ['INFO', 'TIME', 'LASTSAVE', 'COMMAND']) {
      expect(isReadOnlyCommand(call(name))).toBe(false)
    }
  })

  it('refuses the reads that write as a side effect', () => {
    // **`SORT` reads unless it is given `STORE`**, and a predicate cannot see that
    // far — so the whole command is a write. `EXPIRE` looked like a key query and
    // does write, which is the mistake a test caught rather than a review.
    expect(isReadOnlyCommand(call('EXPIRE', 'k', '60'))).toBe(false)
    expect(isReadOnlyCommand(call('SORT', 'k'))).toBe(false)
    expect(isReadOnlyCommand(call('SORT', 'k', 'STORE', 'dest'))).toBe(false)
  })

  it('refuses a script, because a script can do anything', () => {
    expect(isReadOnlyCommand(call('EVAL', "redis.call('SET','k','v')", '0'))).toBe(false)
    expect(isReadOnlyCommand(call('EVALSHA', 'sha', '0'))).toBe(false)
    expect(isReadOnlyCommand(call('FCALL', 'f', '0'))).toBe(false)
  })

  it('refuses a command it has never heard of', () => {
    // **The default is "write", which is the direction that fails safe.** A Redis
    // that adds a command in a later release must not be admitted by omission.
    expect(isReadOnlyCommand(call('SOME-FUTURE-READ'))).toBe(false)
  })
})

describe('a call that is not a command at all', () => {
  it('is not a read', () => {
    // The operation refuses these anyway, and a stricter answer here costs
    // nothing — where the permissive one would let a malformed call through the
    // gate and then fail inside it.
    expect(isReadOnlyCommand(undefined)).toBe(false)
    expect(isReadOnlyCommand({})).toBe(false)
    expect(isReadOnlyCommand({ command: [] })).toBe(false)
    expect(isReadOnlyCommand({ command: 'GET k' })).toBe(false)
    expect(isReadOnlyCommand({ command: [42] })).toBe(false)
  })
})