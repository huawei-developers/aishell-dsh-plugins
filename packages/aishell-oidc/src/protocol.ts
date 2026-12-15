/**
 * PKCE, the callback, and the exchange.
 *
 * ## Why the redirect goes to this server's own origin
 *
 * The application is a web server. The person signs in from a page it serves,
 * and the issuer sends the browser back to a path on that same server — so the
 * callback lands on the listener that is already there, rather than on a
 * second server this process would have to open for one sign-in.
 *
 * Redirecting to the application's own origin also means the cookie the
 * callback sets is on the same authority the next request goes to. A loopback
 * port chosen at sign-in time would be a second authority, and the page would
 * then hold a session there that it never uses again.
 *
 * ## Why PKCE rather than a client secret
 *
 * The client is public: whatever this build holds, it holds on a machine the
 * person can read, so a secret shipped here would be a secret everybody holds.
 * PKCE makes the authorization code usable only by whoever started the flow,
 * because the verifier never leaves this process until the exchange. That is
 * RFC 8252's requirement for a client that cannot keep a secret, and it is
 * what an issuer enforces for a client registered as `native` — the kind this
 * package is meant to be registered as.
 *
 * @module @huaweidevtools/aishell-dsh-oidc/protocol
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

/** The path this server answers the issuer's redirect on. */
export const CALLBACK_PATH = '/aishell/oidc/callback'

/** The path a person is sent to start a sign-in. */
export const SIGN_IN_PATH = '/aishell/oidc/sign-in'

/** The path that ends one. */
export const SIGN_OUT_PATH = '/aishell/oidc/sign-out'

/** How long one in-flight authorization is honored. */
export const AUTHORIZATION_TIMEOUT_MS = 5 * 60 * 1000

/**
 * Bytes behind one `state`, one `nonce` and one verifier.
 *
 * 32 bytes encode to 43 base64url characters, which is the shortest verifier
 * RFC 7636 allows (it must be 43–128 characters) and well past the 128 bits of
 * entropy the same section asks for. The other two values only have to be
 * unguessable, so the same length serves them.
 */
const RANDOM_BYTES = 32

/** One in-flight authorization: what the callback is checked against. */
export interface PendingAuthorization {
  /** The value echoed back in `state`, tying the callback to this request. */
  readonly state: string
  /** The secret whose SHA-256 digest was sent as `code_challenge`. */
  readonly verifier: string
  /** Echoed in the ID token, proving the token answers this request. */
  readonly nonce: string
  /** The exact redirect URI sent to the issuer, which the exchange must repeat. */
  readonly redirectUri: string
  /** The URL the browser is sent to. */
  readonly authorizeUrl: string
  /** When this authorization stops being accepted, in milliseconds. */
  readonly expiresAt: number
}

/** Base64url without padding, which both PKCE and `state` require. */
export function base64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/u, '')
}

/** The S256 code challenge for one verifier; the only method this client offers. */
export function codeChallenge(verifier: string): string {
  return base64Url(createHash('sha256').update(verifier).digest())
}

/**
 * Build one authorization request.
 *
 * @param authorizationEndpoint - from the issuer's discovery.
 * @param clientId - the client this AI Shell registered.
 * @param redirectUri - this server's callback URL, absolute.
 * @param scope - the scopes to ask for; `openid` is required and added when absent.
 * @param now - the current time in milliseconds.
 * @returns what the browser is sent to, and what the callback is checked against.
 */
export function beginAuthorization(
  authorizationEndpoint: string,
  clientId: string,
  redirectUri: string,
  scope: string,
  now: () => number = Date.now,
): PendingAuthorization {
  const state = base64Url(randomBytes(RANDOM_BYTES))
  const verifier = base64Url(randomBytes(RANDOM_BYTES))
  const nonce = base64Url(randomBytes(RANDOM_BYTES))
  const url = new URL(authorizationEndpoint)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', clientId)
  url.searchParams.set('redirect_uri', redirectUri)
  url.searchParams.set('scope', scope.split(/\s+/u).includes('openid') ? scope : `openid ${scope}`.trim())
  url.searchParams.set('state', state)
  url.searchParams.set('nonce', nonce)
  url.searchParams.set('code_challenge', codeChallenge(verifier))
  url.searchParams.set('code_challenge_method', 'S256')
  return {
    state,
    verifier,
    nonce,
    redirectUri,
    authorizeUrl: url.href,
    expiresAt: now() + AUTHORIZATION_TIMEOUT_MS,
  }
}

/** Whether two opaque strings are equal, in time independent of where they differ. */
export function sameOpaqueString(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8')
  const b = Buffer.from(right, 'utf8')
  return a.byteLength === b.byteLength && timingSafeEqual(a, b)
}

/**
 * The callback's answer: the code to exchange, or the issuer's own refusal.
 *
 * `error` values come from the authorization endpoint and are shown to the
 * person, because they say something the person can act on — a consent screen
 * they dismissed, a scope the client was not granted.
 */
export type CallbackResult =
  | { readonly ok: true; readonly code: string }
  | { readonly ok: false; readonly error: string; readonly description?: string }

/**
 * Check one callback against the authorization this process started.
 *
 * @param pending - the authorization being awaited.
 * @param params - the callback's query parameters.
 * @param now - the current time in milliseconds.
 * @returns the code, or why the callback is not an answer to this request.
 */
export function readCallback(
  pending: PendingAuthorization,
  params: URLSearchParams,
  now: () => number = Date.now,
): CallbackResult {
  // **The state is checked first, before the error branch.** An issuer's error
  // response says nothing about who asked, so a refused sign-in arriving with
  // somebody else's state is not this request's refusal to report.
  const state = params.get('state')
  if (state === null || !sameOpaqueString(state, pending.state)) {
    return { ok: false, error: 'state_mismatch' }
  }
  if (now() > pending.expiresAt) return { ok: false, error: 'authorization_expired' }
  const error = params.get('error')
  if (error !== null && error.length > 0) {
    const description = params.get('error_description')
    return {
      ok: false,
      error,
      ...(description === null || description.length === 0 ? {} : { description }),
    }
  }
  const code = params.get('code')
  if (code === null || code.length === 0) return { ok: false, error: 'no_code' }
  return { ok: true, code }
}

/** What the token endpoint answered, narrowed to what this service reads. */
/**
 * What the token endpoint answered.
 *
 * The ID token proves who signed in and is verified here. The access token is
 * a different thing and is kept for a different reason: it is what this AI
 * Shell presents to services that accept the issuer's own authorisation, and
 * nothing in this package reads it — a caller does, through `ctx.oidc`.
 *
 * The refresh token is kept only when the issuer granted `offline_access`; it
 * is what lets an access token be renewed without sending the person back
 * through the browser.
 */
export interface TokenSet {
  readonly idToken: string
  /** Bearer token for the issuer's own resource servers. */
  readonly accessToken?: string
  /** Renews the access token, when `offline_access` was granted. */
  readonly refreshToken?: string
  /** The access token's lifetime, in seconds, when the issuer stated one. */
  readonly expiresIn?: number
}

/** How long one token request may take. */
const TOKEN_TIMEOUT_MS = 15_000

/**
 * Why a token request failed, in the terms the caller can act on.
 *
 * **The distinction is load-bearing, and it is not a diagnostic nicety.** A
 * refresh token that the issuer *refused* is dead: presenting it again is a
 * replay, and this issuer revokes the whole authorisation family for one. A
 * request that never reached the issuer proves nothing about the token, and
 * discarding it would throw away a perfectly good chain.
 *
 * `refused` is the issuer's own answer — an HTTP response with an OAuth error.
 * `unreached` is a transport failure: no response, a timeout, a 5xx. The
 * token's fate is unknown in the second case, and the caller keeps it.
 *
 * `malformed` is a response the endpoint sent that cannot be read at all. It is
 * neither: the request reached the issuer, so the token may well have been
 * spent, and the caller must treat it as refused.
 */
export type TokenFailureKind = 'refused' | 'unreached' | 'malformed'

/** A token request that did not produce tokens. */
export class TokenRequestError extends Error {
  constructor(message: string, readonly kind: TokenFailureKind) {
    super(message)
    this.name = 'TokenRequestError'
  }
}

/**
 * What the token endpoint answered, parsed.
 *
 * The reply is the issuer's document, so every member is read defensively: the
 * endpoint is allowed to add fields, and a malformed one is a refusal rather
 * than a crash in whatever consumes the result.
 */
export interface TokenReply {
  readonly idToken?: string
  readonly accessToken?: string
  readonly refreshToken?: string
  readonly expiresIn?: number
}

/**
 * The lifetime an access token states for itself, when it is a JWT.
 *
 * `expires_in` and a JWT's `exp` say the same thing, and the issuer is allowed
 * to publish either or both. Reading `exp` is the only way to know the lifetime
 * of a provider that stopped sending `expires_in`, and a token assumed to live
 * forever is one that is presented until a resource server rejects it — with
 * nothing here able to tell why.
 *
 * A token that is not a JWT, or whose payload cannot be read, answers
 * `undefined`; it is opaque, and the caller falls back to what the endpoint
 * stated.
 *
 * @param token - the access token as the endpoint returned it.
 * @param now - the current time in milliseconds.
 * @returns seconds until it expires, when the token states that.
 */
function jwtLifetimeSeconds(token: string, now: number): number | undefined {
  const parts = token.split('.')
  if (parts.length !== 3) return undefined
  let payload: unknown
  try {
    payload = JSON.parse(Buffer.from(parts[1]!.replaceAll('-', '+').replaceAll('_', '/'), 'base64').toString('utf8'))
  } catch {
    return undefined
  }
  if (typeof payload !== 'object' || payload === null) return undefined
  const exp = (payload as Record<string, unknown>).exp
  if (typeof exp !== 'number' || !Number.isFinite(exp)) return undefined
  const remaining = Math.floor(exp - now / 1000)
  return remaining > 0 ? remaining : undefined
}

/** One POST to the token endpoint, with the issuer's refusal reported as an error. */
async function postTokenEndpoint(
  tokenEndpoint: string,
  form: URLSearchParams,
  fetch: typeof globalThis.fetch,
  now: () => number,
): Promise<TokenReply> {
  // A public client authenticates with `none`; sending a secret here would be
  // sending one that anybody holding this build can read.
  let response: Response
  let text: string
  try {
    response = await fetch(tokenEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: form.toString(),
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    })
    text = await response.text()
  } catch (error) {
    // **No response at all.** The request may or may not have arrived; the
    // token's fate is unknown, and only the caller knows what it is safe to do
    // about that.
    throw new TokenRequestError(
      `the token endpoint could not be reached: ${error instanceof Error ? error.message : String(error)}`,
      'unreached',
    )
  }
  if (!response.ok) {
    // **The status, and the error code when the body is the standard OAuth
    // one.** The body is not echoed: it is the issuer's, it can carry anything
    // the issuer chose to put there, and this string ends up on a page a
    // browser renders. A person who needs the detail gets it from the issuer's
    // own logs; this page tells them which step failed.
    let code: string | undefined
    try {
      const body: unknown = JSON.parse(text)
      if (typeof body === 'object' && body !== null) {
        const reported = (body as Record<string, unknown>).error
        if (typeof reported === 'string' && reported.length > 0 && reported.length <= 64) code = reported
      }
    } catch {
      // Not JSON, so there is no code to read; the status is the whole answer.
    }
    // A server-side failure is not the token's fault: the issuer rejected the
    // request before asking about the credential.
    const kind: TokenFailureKind = response.status >= 500 ? 'unreached' : 'refused'
    throw new TokenRequestError(
      `the token endpoint answered ${String(response.status)}${code === undefined ? '' : ` (${code})`}`,
      kind,
    )
  }
  let document: unknown
  try {
    document = JSON.parse(text)
  } catch {
    throw new TokenRequestError('the token endpoint answered something other than JSON', 'malformed')
  }
  if (typeof document !== 'object' || document === null) {
    throw new TokenRequestError('the token endpoint answered no object', 'malformed')
  }
  const record = document as Record<string, unknown>
  return {
    ...(typeof record.id_token === 'string' && record.id_token.length > 0 ? { idToken: record.id_token } : {}),
    ...(typeof record.access_token === 'string' && record.access_token.length > 0
      ? { accessToken: record.access_token }
      : {}),
    ...(typeof record.refresh_token === 'string' && record.refresh_token.length > 0
      ? { refreshToken: record.refresh_token }
      : {}),
    ...((() => {
      // The endpoint's own statement wins when both are present: it is the
      // protocol's dedicated field, and a JWT's `exp` is a second copy of it.
      if (typeof record.expires_in === 'number' && Number.isFinite(record.expires_in) && record.expires_in > 0) {
        return { expiresIn: record.expires_in }
      }
      const fromToken = typeof record.access_token === 'string' ? jwtLifetimeSeconds(record.access_token, now()) : undefined
      return fromToken === undefined ? {} : { expiresIn: fromToken }
    })()),
  }
}

/**
 * Exchange an authorization code for tokens.
 *
 * @param tokenEndpoint - from the issuer's discovery.
 * @param pending - the authorization the code answers.
 * @param clientId - the client the code was issued to.
 * @param code - the code from the callback.
 * @param fetch - the HTTP implementation, injected for the tests.
 * @returns the tokens; the ID token is required, because it is what proves who signed in.
 * @throws when the endpoint refuses, or answers without an ID token.
 */
export async function exchangeCode(
  tokenEndpoint: string,
  pending: PendingAuthorization,
  clientId: string,
  code: string,
  fetch: typeof globalThis.fetch = globalThis.fetch,
  now: () => number = Date.now,
): Promise<TokenSet> {
  const reply = await postTokenEndpoint(tokenEndpoint, new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: pending.redirectUri,
    client_id: clientId,
    // The verifier, not the challenge: this is the half that proves the
    // exchange comes from whoever started the authorization.
    code_verifier: pending.verifier,
  }), fetch, now)
  if (reply.idToken === undefined) {
    throw new TokenRequestError('the token endpoint answered no ID token; the openid scope is required', 'malformed')
  }
  return {
    idToken: reply.idToken,
    ...(reply.accessToken === undefined ? {} : { accessToken: reply.accessToken }),
    ...(reply.refreshToken === undefined ? {} : { refreshToken: reply.refreshToken }),
    ...(reply.expiresIn === undefined ? {} : { expiresIn: reply.expiresIn }),
  }
}

/** What a refresh produced. The reply carries no ID token, and that is correct. */
export interface RefreshedTokens {
  readonly accessToken: string
  /** The replacement refresh token, when the issuer rotated it. */
  readonly refreshToken?: string
  readonly expiresIn?: number
}

/**
 * Renew an access token with a refresh token.
 *
 * **The reply may carry a new refresh token, and the caller must keep it.**
 * An issuer that rotates marks the presented one used; presenting it again is
 * a replay, and a replay revokes the whole authorisation family (RFC 9700
 * §4.14.2). Holding the old value would therefore not merely fail — it would
 * end every session that authorisation had.
 *
 * @param tokenEndpoint - from the issuer's discovery.
 * @param clientId - the client the refresh token was issued to.
 * @param refreshToken - the token to present.
 * @param fetch - the HTTP implementation, injected for the tests.
 * @returns the new access token, and any replacement refresh token.
 * @throws when the issuer refuses, or answers without an access token.
 */
export async function refreshAccessToken(
  tokenEndpoint: string,
  clientId: string,
  refreshToken: string,
  fetch: typeof globalThis.fetch = globalThis.fetch,
  now: () => number = Date.now,
): Promise<RefreshedTokens> {
  const reply = await postTokenEndpoint(tokenEndpoint, new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId,
  }), fetch, now)
  if (reply.accessToken === undefined) {
    throw new TokenRequestError('the token endpoint answered no access token', 'malformed')
  }
  return {
    accessToken: reply.accessToken,
    ...(reply.refreshToken === undefined ? {} : { refreshToken: reply.refreshToken }),
    ...(reply.expiresIn === undefined ? {} : { expiresIn: reply.expiresIn }),
  }
}
