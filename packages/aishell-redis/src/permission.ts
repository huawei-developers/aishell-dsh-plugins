/**
 * Whether one Redis command leaves the keyspace exactly as it found it.
 *
 * ## Why this has to exist
 *
 * `readOnly` is one boolean over a whole operation, and `command` carries the
 * caller's own text — `GET k` and `FLUSHALL` arrive at the same declaration. So
 * the operation is declared a write, and **this** answers per call, the way
 * `isReadOnlyPermitted` answers a signed HTTP request. Without it a Redis
 * connector would be unusable in the default read-only session: the commonest use
 * of a cache is looking at it.
 *
 * ## The one rule
 *
 * **The name has to be the whole answer.** A command whose read/write nature
 * depends on a subcommand is treated as a write, because a table of subcommands
 * has no authority to be checked against here — `COMMAND INFO` is a round trip,
 * and this predicate must be pure and synchronous. So `CONFIG GET` is refused
 * alongside `CONFIG SET`, and `CLIENT LIST` alongside `CLIENT KILL`: losing a read
 * costs one refusal, and the opposite default is an unasked-for change to a cache
 * somebody's application is using.
 *
 * ## Why the list is short on purpose
 *
 * **A name on it that writes is the failure that matters.** Every entry below is
 * a command Redis itself documents as taking no write flag; anything not on it —
 * including commands added in a later Redis — falls to "write", which is the
 * direction that fails safe.
 *
 * @module @huaweidevtools/aishell-dsh-redis/permission
 */

/**
 * Commands whose name alone settles that they only read.
 *
 * Grouped by the type they ask about, which is how Redis documents them. A
 * command in none of these groups — `EVAL`, `SORT`, `PUBLISH`, every subcommand
 * family — is a write by default.
 *
 * **Every entry was checked against a live server's own table**, and the rule for
 * adding one is that Redis says `readonly` for it — not that a reading of its
 * documentation suggests it. The distinction shows: `EXPIRE` looked like a key
 * query and does write; `TOUCH` looked like a write and Redis declares it a read.
 */
const READ_ONLY = new Set([
  // ── Strings ────────────────────────────────────────────────────────────────
  // `GETRANGE`/`GETBIT` read a slice or a bit of a value; neither touches it.
  // `STRLEN` counts characters.
  'GET', 'MGET', 'STRLEN', 'GETRANGE', 'GETBIT',
  // ── Keys ───────────────────────────────────────────────────────────────────
  // **`TOUCH` is here although it updates a key's last-access time**, because
  // Redis's own table says `readonly` — measured, not assumed. The predicate
  // follows the server's declaration rather than a second opinion about what a
  // write is. `DUMP` serialises one value and changes nothing.
  'EXISTS', 'TYPE', 'TTL', 'PTTL', 'KEYS', 'SCAN', 'DBSIZE', 'RANDOMKEY', 'TOUCH', 'DUMP',
  // ── Hashes ─────────────────────────────────────────────────────────────────
  'HGET', 'HMGET', 'HGETALL', 'HKEYS', 'HVALS', 'HLEN', 'HEXISTS', 'HSTRLEN', 'HSCAN',
  // ── Lists ──────────────────────────────────────────────────────────────────
  'LRANGE', 'LLEN', 'LINDEX', 'LPOS',
  // ── Sets ───────────────────────────────────────────────────────────────────
  'SMEMBERS', 'SCARD', 'SISMEMBER', 'SMISMEMBER', 'SRANDMEMBER', 'SSCAN',
  // ── Sorted sets ────────────────────────────────────────────────────────────
  'ZRANGE', 'ZRANGEBYSCORE', 'ZREVRANGE', 'ZREVRANGEBYSCORE', 'ZRANK', 'ZREVRANK',
  'ZSCORE', 'ZCARD', 'ZCOUNT', 'ZLEXCOUNT', 'ZSCAN', 'ZRANDMEMBER',
  'ZRANGEBYLEX', 'ZREVRANGEBYLEX',
  // ── Hyperloglog and bitmaps ────────────────────────────────────────────────
  // `PFCOUNT` may rewrite its cached estimate inside the value, but it is
  // documented as a read and changes no key a caller names.
  'PFCOUNT', 'BITCOUNT', 'BITPOS',
  // **Nothing about the server itself is here, and that is measured.** `INFO`,
  // `TIME`, `LASTSAVE` and `COMMAND` carry no `readonly` flag in Redis's own table
  // (asked of a live server: their flag arrays are empty where `GET`'s says
  // `readonly`), so they are treated as writes. A fact-reporting command that
  // Redis does not declare a read is not one this predicate will admit.
])

/**
 * Whether one call is a read.
 *
 * **The command's first word decides, and it is compared case-insensitively**
 * because a person may write `get` and Redis takes it either way. A call whose
 * arguments are not a non-empty command array is not a read: the operation will
 * refuse it, and a stricter answer here costs nothing.
 *
 * @param args - the call's arguments, as `command` declares them.
 * @returns whether the call only reads.
 */
export function isReadOnlyCommand(args: unknown): boolean {
  const command = (args as { command?: unknown } | undefined)?.command
  if (!Array.isArray(command) || command.length === 0) return false
  const name = command[0]
  if (typeof name !== 'string') return false
  return READ_ONLY.has(name.toUpperCase())
}