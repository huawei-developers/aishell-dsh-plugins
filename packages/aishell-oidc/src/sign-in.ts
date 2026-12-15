/**
 * The sign-in flow: one pending authorization at a time, and the ID token it
 * ends with.
 *
 * ## Why one pending authorization, not a map
 *
 * A sign-in is started by a person on this AI Shell's own page, and the
 * browser that started it is the only thing that can finish it. Keeping
 * several would need an id to tell them apart at the callback, and the
 * callback carries nothing but the issuer's echo — the `state` this object
 * generated for the one flow it is holding. A second sign-in therefore
 * replaces the first, and the first one's callback is refused by its `state`
 * rather than being answered by it.
 *
 * ## Why an ID token is not what the browser keeps
 *
 * The issuer's ID token proves who signed in, and this flow verifies it once,
 * at the exchange. It is not the credential a browser holds afterwards: it
 * lives an hour, it is not revocable by this AI Shell, and verifying it on
 * every request would put the issuer in this server's request path. What the
 * browser holds is a session this package signs — see `session.ts`.
 *
 * @module @huaweidevtools/aishell-dsh-oidc/sign-in
 */

import type { KeySetCache } from './jwks.ts'
import { isUnknownKey, verifyIdToken, type IdTokenClaims } from './id-token.ts'
import {
  beginAuthorization,
  exchangeCode,
  readCallback,
  type PendingAuthorization,
  type TokenSet,
} from './protocol.ts'
import type { Session } from './session.ts'
import type { Identity } from './types.ts'

/** One issuer, as this AI Shell is configured to use it. */
export interface IssuerConfig {
  readonly issuer: string
  readonly clientId: string
  readonly scope: string
  /** This server's callback URL, absolute. */
  readonly redirectUri: string
  readonly authorizationEndpoint: string
  readonly tokenEndpoint: string
  readonly keys: KeySetCache
  /** How long a session this AI Shell mints lasts, in milliseconds. */
  readonly lifetimeMs: number
}

/** The display name a person sees when the issuer gives no profile name. */
function displayName(claims: IdTokenClaims): string | undefined {
  const name = claims.name ?? claims.preferred_username
  return typeof name === 'string' && name.length > 0 ? name : undefined
}

function identityOf(claims: IdTokenClaims, issuer: string, expiresAt: number): Identity {
  const name = displayName(claims)
  const groups = Array.isArray(claims.groups) && claims.groups.every(group => typeof group === 'string')
    ? claims.groups as string[]
    : undefined
  return {
    subject: claims.sub,
    issuer,
    expiresAt,
    ...(typeof claims.email === 'string' && claims.email.length > 0 ? { email: claims.email } : {}),
    ...(name === undefined ? {} : { name }),
    ...(groups === undefined ? {} : { groups }),
  }
}

/**
 * The sign-in machine.
 *
 * It owns one fact that outlives a request — the pending authorization — and
 * nothing else. Which identity a browser stands for lives in the cookie it
 * carries, so this object holds no per-person state: two browsers signing in
 * through the same AI Shell each get their own cookie, and the machine is
 * shared because the flow itself is single-use.
 */
export class SignIn {
  private pending: PendingAuthorization | undefined

  constructor(
    private readonly config: IssuerConfig,
    private readonly fetchImpl: typeof globalThis.fetch = globalThis.fetch,
    private readonly now: () => number = Date.now,
  ) {}

  /** Start one authorization, replacing any earlier one. */
  start(): PendingAuthorization {
    const pending = beginAuthorization(
      this.config.authorizationEndpoint,
      this.config.clientId,
      this.config.redirectUri,
      this.config.scope,
      this.now,
    )
    this.pending = pending
    return pending
  }

  /**
   * Drop the pending authorization, so a callback still in flight is refused
   * rather than completing a sign-in the person has just cancelled.
   */
  cancel(): void {
    this.pending = undefined
  }

  /**
   * Finish the authorization the callback belongs to.
   *
   * @param params - the callback's query parameters.
   * @returns the session the browser should hold, or the refusal to show.
   */
  async finish(params: URLSearchParams): Promise<
    | {
      readonly ok: true
      readonly session: Session
      /**
       * The bearer token for the issuer's own services, when one was issued.
       *
       * Returned rather than stored: this class owns the flow, and where a
       * credential lives is the plugin's decision, not the state machine's.
       */
      readonly accessToken?: { readonly token: string; readonly expiresAt?: number }
      readonly refreshToken?: string
    }
    | { readonly ok: false; readonly error: string; readonly description?: string }
  > {
    const pending = this.pending
    // **The code is consumed before it is used, whatever happens next.** A
    // callback delivered twice — a reload, a back button — must not reach the
    // token endpoint a second time; the issuer would refuse it, and the second
    // refusal would be reported as the person's mistake.
    this.pending = undefined
    if (pending === undefined) return { ok: false, error: 'no_authorization_in_progress' }
    const read = readCallback(pending, params, this.now)
    if (!read.ok) return read
    let tokens: TokenSet
    try {
      tokens = await exchangeCode(
        this.config.tokenEndpoint, pending, this.config.clientId, read.code, this.fetchImpl,
      )
    } catch (error) {
      return {
        ok: false,
        error: 'token_exchange_failed',
        description: error instanceof Error ? error.message : String(error),
      }
    }
    let claims: IdTokenClaims
    try {
      // **One refetch on a key this process has not seen**, and no more. An
      // issuer rotates its keys on its own schedule, so a `kid` that was not
      // cached is not a forgery; a `kid` the issuer still does not publish after
      // a fresh read is. The refetch happens only on the failure path, because
      // that is the only place a missing key can show up.
      let keys = await this.config.keys.get()
      try {
        claims = verifyIdToken(tokens.idToken, {
          issuer: this.config.issuer,
          clientId: this.config.clientId,
          nonce: pending.nonce,
          now: this.now,
        }, keys)
      } catch (refusal) {
        // **Retried once, and only for a key this process has not got.** The
        // reason a token fails at a rotation is exactly that its `kid` is not in
        // the cached set; any other refusal — a bad signature against the key
        // that was named, a wrong issuer, an expired token — is a genuine
        // refusal, and refetching the keys would not change it while costing a
        // network request. An unreachable issuer during that request would also
        // replace a precise sentence with a network error.
        if (!isUnknownKey(refusal)) throw refusal
        keys = await this.config.keys.get(true)
        claims = verifyIdToken(tokens.idToken, {
          issuer: this.config.issuer,
          clientId: this.config.clientId,
          nonce: pending.nonce,
          now: this.now,
        }, keys)
      }
    } catch (error) {
      return {
        ok: false,
        error: 'id_token_refused',
        description: error instanceof Error ? error.message : String(error),
      }
    }
    const expiresAt = this.now() + this.config.lifetimeMs
    const identity = identityOf(claims, this.config.issuer, expiresAt)
    // The access token's own lifetime is the issuer's answer, not this AI
    // Shell's session length: the two are independent, and conflating them
    // would present a token the resource server has already stopped accepting.
    const accessExpiresAt = tokens.expiresIn === undefined ? undefined : this.now() + tokens.expiresIn * 1000
    return {
      ok: true,
      session: identity,
      ...(tokens.accessToken === undefined
        ? {}
        : { accessToken: { token: tokens.accessToken, ...(accessExpiresAt === undefined ? {} : { expiresAt: accessExpiresAt }) } }),
      ...(tokens.refreshToken === undefined ? {} : { refreshToken: tokens.refreshToken }),
    }
  }

}