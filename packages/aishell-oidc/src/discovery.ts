/**
 * What an issuer says about itself, read once and kept.
 *
 * ## Why discovery rather than four configured URLs
 *
 * An OIDC provider publishes its endpoints at a well-known path, and a
 * AI Shell that had to spell out the authorization, token, JWKS and
 * userinfo URLs would drift from the issuer the day the issuer moved one. The
 * only value an operator states is the issuer; everything else is the
 * issuer's own answer, which is also what the ID token's `iss` claim is
 * checked against.
 *
 * ## Why the result is cached
 *
 * Discovery is fetched on the first sign-in that needs it and then held for
 * `DISCOVERY_TTL_MS`. Ordinary requests do not touch it: they verify a cookie,
 * which needs no issuer. A person who signs in twice in one day therefore
 * pays for it once, and a moved endpoint is picked up within the hour.
 *
 * An unreachable issuer is not cached. A failure held for the TTL would keep
 * every sign-in failing after the network came back, and the next attempt is
 * the natural place to learn it has.
 *
 * @module @huaweidevtools/aishell-dsh-oidc/discovery
 */

/** The issuer's own statement of where its endpoints are. */
export interface Discovery {
  /** The issuer identifier, compared against every ID token's `iss`. */
  readonly issuer: string
  readonly authorizationEndpoint: string
  readonly tokenEndpoint: string
  readonly jwksUri: string
  /** Present on providers that implement RP-initiated logout. */
  readonly endSessionEndpoint?: string
}

/** How long one discovery answer is reused. */
export const DISCOVERY_TTL_MS = 60 * 60 * 1000

/** How long one discovery request may take before it is abandoned. */
export const DISCOVERY_TIMEOUT_MS = 10_000

/** The well-known path a provider publishes its metadata at. */
const WELL_KNOWN = '/.well-known/openid-configuration'

function required(document: Record<string, unknown>, key: string, issuer: string): string {
  const value = document[key]
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${issuer} discovery is missing \`${key}\``)
  }
  return value
}

/**
 * Read one issuer's metadata.
 *
 * @param issuer - the issuer identifier, without a trailing slash.
 * @param fetch - the HTTP implementation, injected so a test can answer without a network.
 * @returns the endpoints the provider published.
 * @throws when the document is absent, malformed, or names another issuer.
 */
export async function fetchDiscovery(
  issuer: string,
  fetch: typeof globalThis.fetch = globalThis.fetch,
): Promise<Discovery> {
  // The issuer must not end in a slash before the well-known path is appended:
  // RFC 8414 defines the metadata URL as the issuer with the suffix added, and
  // `https://idp//.well-known/...` is a different path from the one published.
  const base = issuer.endsWith('/') ? issuer.slice(0, -1) : issuer
  const signal = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)
  const response = await fetch(`${base}${WELL_KNOWN}`, { signal, headers: { accept: 'application/json' } })
  if (!response.ok) {
    throw new Error(`${base} discovery answered ${String(response.status)}`)
  }
  const document: unknown = await response.json()
  if (typeof document !== 'object' || document === null || Array.isArray(document)) {
    throw new Error(`${base} discovery is not a JSON object`)
  }
  const record = document as Record<string, unknown>
  const announced = required(record, 'issuer', base)
  // **A document that names another issuer is refused, not followed.** The
  // whole point of discovery is to learn where the issuer this AI Shell
  // trusts sends people; a document naming a different one would redirect
  // every sign-in to a party nobody configured.
  if (announced.replace(/\/$/u, '') !== base) {
    throw new Error(`${base} discovery names issuer ${announced}`)
  }
  const endSession = record.end_session_endpoint
  return {
    issuer: announced,
    authorizationEndpoint: required(record, 'authorization_endpoint', base),
    tokenEndpoint: required(record, 'token_endpoint', base),
    jwksUri: required(record, 'jwks_uri', base),
    ...(typeof endSession === 'string' && endSession.length > 0
      ? { endSessionEndpoint: endSession }
      : {}),
  }
}

/**
 * One issuer's metadata, fetched on first use and reused until it expires.
 *
 * The issuer is fixed at construction because this object belongs to one
 * configured AI Shell: a changed `issuerUrl` is a different object, not a
 * cached value to overwrite.
 */
export class DiscoveryCache {
  private cached: { readonly value: Discovery; readonly at: number } | undefined
  private inFlight: Promise<Discovery> | undefined

  constructor(
    readonly issuer: string,
    private readonly fetchImpl: typeof globalThis.fetch = globalThis.fetch,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * The issuer's endpoints, from the cache when it still answers.
   *
   * Concurrent callers share one request: a person clicking sign-in while a
   * callback from an earlier tab is still settling would otherwise start two
   * discovery fetches in the same second — two chances to see a network blip,
   * both reported as a different failure.
   *
   * @returns the issuer's metadata.
   */
  async get(): Promise<Discovery> {
    if (this.cached !== undefined && this.now() - this.cached.at < DISCOVERY_TTL_MS) {
      return this.cached.value
    }
    if (this.inFlight !== undefined) return await this.inFlight
    const pending = fetchDiscovery(this.issuer, this.fetchImpl)
      .then((value) => {
        this.cached = { value, at: this.now() }
        return value
      })
      .finally(() => { this.inFlight = undefined })
    this.inFlight = pending
    return await pending
  }
}