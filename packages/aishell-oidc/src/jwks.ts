/**
 * Fetching and caching the issuer's signing keys.
 *
 * ## When the set is read
 *
 * Only when an ID token is verified — once per sign-in, at the exchange. A
 * request that carries this plugin's session does not verify anything against
 * the issuer's keys; it verifies the cookie this plugin signed.
 *
 * ## What a rotation costs
 *
 * An issuer rotates keys on its own schedule, so a token may name a `kid` this
 * process has never cached. That is not a forgery: `get(true)` refetches the set
 * once, and a `kid` the issuer still does not publish after a fresh read is a
 * real refusal. This is why the cache is invalidated by the *caller* rather
 * than only by age — the age has no bearing on whether the named key exists.
 *
 * The set is otherwise held because a rotation is rare, and refetching on every
 * verification would put a network round trip in the sign-in path for nothing.
 *
 * @module @huaweidevtools/aishell-dsh-oidc/jwks
 */

import type { JsonWebKeySet } from './id-token.ts'

/** How long one key set is reused before a fresh read. */
const JWKS_TTL_MS = 60 * 60 * 1000

/** How long one key-set request may take. */
const JWKS_TIMEOUT_MS = 10_000

function isKeySet(value: unknown): value is JsonWebKeySet {
  return typeof value === 'object' && value !== null
    && Array.isArray((value as { keys?: unknown }).keys)
}

/**
 * Read one key set.
 *
 * @param uri - the `jwks_uri` the issuer published.
 * @param fetch - the HTTP implementation, injected for the tests.
 * @returns the keys the issuer signs with.
 */
export async function fetchKeySet(uri: string, fetch: typeof globalThis.fetch = globalThis.fetch): Promise<JsonWebKeySet> {
  const response = await fetch(uri, {
    signal: AbortSignal.timeout(JWKS_TIMEOUT_MS),
    headers: { accept: 'application/json' },
  })
  if (!response.ok) throw new Error(`${uri} answered ${String(response.status)}`)
  const document: unknown = await response.json()
  if (!isKeySet(document)) throw new Error(`${uri} answered no key set`)
  return document
}

/** One issuer's key set, refetched on demand and held for {@link JWKS_TTL_MS}. */
export class KeySetCache {
  private cached: { readonly value: JsonWebKeySet; readonly at: number } | undefined
  private inFlight: Promise<JsonWebKeySet> | undefined

  constructor(
    private readonly uri: string,
    private readonly fetchImpl: typeof globalThis.fetch = globalThis.fetch,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * The keys, from the cache when it still answers.
   *
   * @param stale - force a refetch, used when a token names a key not yet seen.
   * @returns the issuer's key set.
   */
  async get(stale = false): Promise<JsonWebKeySet> {
    if (!stale && this.cached !== undefined && this.now() - this.cached.at < JWKS_TTL_MS) {
      return this.cached.value
    }
    // **A forced refetch does not join the shared request.** Sharing one would
    // make the second caller wait on an answer that was requested before the
    // thing that made it stale, which is the opposite of what asking again is
    // for. The shared request is tracked only for the non-forced path.
    if (!stale && this.inFlight !== undefined) return await this.inFlight
    const pending = fetchKeySet(this.uri, this.fetchImpl).then((value) => {
      this.cached = { value, at: this.now() }
      return value
    })
    if (stale) return await pending
    this.inFlight = pending
    try {
      return await pending
    } finally {
      this.inFlight = undefined
    }
  }
}