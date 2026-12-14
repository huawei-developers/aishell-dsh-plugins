/**
 * The ID token: what the issuer signs about the person who just signed in.
 *
 * ## Why it is verified here rather than trusted
 *
 * The token arrives through the browser, on the redirect the issuer sends it
 * to, and every part of it is attacker-controlled until the signature is
 * checked against the issuer's own keys. So the checks run in the order that
 * rejects the cheapest forgery first: the algorithm, then the signature, then
 * the claims.
 *
 * ## What each claim is for
 *
 * - `iss` — the token came from the issuer this AI Shell configured, not
 *   from another provider that happens to sign with a key of the same name.
 * - `aud` — the token was minted for this client. A token issued to another
 *   application would otherwise sign its holder in here.
 * - `exp` / `iat` — the token is current. `iat` is checked too, because a
 *   token dated in the future is not current either, and accepting one would
 *   let a caller hold a credential that never expires from this process's
 *   point of view.
 * - `nonce` — this token answers the request this process started. Without
 *   it, a token obtained elsewhere could be replayed into a flow somebody
 *   else began.
 *
 * @module @huaweidevtools/aishell-dsh-oidc/id-token
 */

import { createPublicKey, verify as verifySignature, type JsonWebKeyInput } from 'node:crypto'
import { sameOpaqueString } from './protocol.ts'

/** The claims this service reads; a provider may carry more, and they are kept. */
export interface IdTokenClaims {
  readonly iss: string
  readonly sub: string
  readonly aud: string | readonly string[]
  readonly exp: number
  readonly iat?: number
  readonly nonce?: string
  readonly email?: string
  readonly groups?: readonly string[]
  readonly [claim: string]: unknown
}

/** One public key as the issuer published it, in JWK form. */
export interface IssuerKey {
  readonly kty?: string
  readonly kid?: string
  readonly use?: string
  readonly [member: string]: unknown
}

/** The set of keys an issuer publishes. */
export interface JsonWebKeySet {
  readonly keys: readonly IssuerKey[]
}

/**
 * How far a token's `iat` may sit in this process's future.
 *
 * **Applied to `iat` and deliberately not to `exp`.** A token issued a few
 * seconds ahead is a clock difference between two machines, and refusing it
 * would fail a sign-in that is otherwise perfect. An `exp` that has passed is
 * the token saying it is done, and honouring it for a skew window would keep a
 * session alive past the moment its issuer said it ends — the one claim this
 * package exists not to stretch.
 */
const CLOCK_SKEW_SECONDS = 60

/** The only signature algorithm this client accepts. */
const ALGORITHM = 'RS256'

/**
 * Why a token was refused, in the terms the person reading the page can act on.
 *
 * `reason` is the one refusal a caller may act on rather than report: an
 * unknown key is what a rotation looks like, so the caller refetches the
 * issuer's key set once. Every other refusal is the token's own answer and is
 * reported as it stands.
 */
export class IdTokenRefusal extends Error {
  constructor(message: string, readonly reason?: 'unknown-key') {
    super(message)
    this.name = 'IdTokenRefusal'
  }
}

/**
 * Whether a refusal is the one a caller can do something about.
 *
 * A rotation publishes a key this process has not cached, so the token that
 * names it looks exactly like a forgery until the set is read again. Nothing
 * else has a second answer.
 *
 * @param error - whatever a verification threw.
 * @returns true only for a refusal naming a key the issuer had not been asked for.
 */
export function isUnknownKey(error: unknown): boolean {
  return error instanceof IdTokenRefusal && error.reason === 'unknown-key'
}

/**
 * Decode one JWS segment.
 *
 * A segment that is not base64url JSON is a refusal, not a crash: the token
 * arrived over the wire and every part of it is untrusted, so a malformed one
 * has to be reported the same way as any other bad token rather than escaping
 * as a `SyntaxError` the caller has no way to classify.
 *
 * @param segment - one dotted segment of the compact JWS.
 * @param name - what the segment is, for the refusal's message.
 * @returns the decoded JSON value.
 */
function decodeSegment(segment: string, name: string): unknown {
  try {
    return JSON.parse(Buffer.from(segment.replaceAll('-', '+').replaceAll('_', '/'), 'base64').toString('utf8'))
  } catch {
    throw new IdTokenRefusal(`the ID token ${name} is not base64url JSON`)
  }
}

/** The key with this `kid`, as a Node public key; `undefined` when the issuer published none. */
function publicKeyOf(jwks: JsonWebKeySet, kid: string | undefined): ReturnType<typeof createPublicKey> | undefined {
  // **A token without a `kid` is matched only when the set holds one key.** With
  // several, a missing `kid` cannot say which was used, and trying each in turn
  // would make an attacker's key expensive to rule out rather than cheap.
  const candidates = kid === undefined
    ? (jwks.keys.length === 1 ? [...jwks.keys] : [])
    : jwks.keys.filter(key => key.kid === kid)
  for (const key of candidates) {
    if (key.kty !== 'RSA') continue
    try {
      // The published member set is the issuer's, and `createPublicKey`
      // validates the ones a JWK needs on its own; the cast is the boundary
      // between a document this process did not write and Node's own type.
      return createPublicKey({ key: { ...key }, format: 'jwk' } as unknown as JsonWebKeyInput)
    } catch {
      continue
    }
  }
  return undefined
}

/**
 * Verify one ID token and return its claims.
 *
 * @param token - the compact JWS as the token endpoint returned it.
 * @param expected - the issuer, the client, the nonce this process sent, and the current time.
 * @param jwks - the issuer's published keys.
 * @returns the verified claims.
 * @throws {@link IdTokenRefusal} naming the first check that failed.
 */
export function verifyIdToken(
  token: string,
  expected: {
    readonly issuer: string
    readonly clientId: string
    readonly nonce: string
    readonly now: () => number
  },
  jwks: JsonWebKeySet,
): IdTokenClaims {
  const parts = token.split('.')
  if (parts.length !== 3) throw new IdTokenRefusal('the ID token is not a compact JWS')
  const [encodedHeader, encodedPayload, encodedSignature] = parts as [string, string, string]
  const header = decodeSegment(encodedHeader, 'header') as Record<string, unknown> | null
  if (typeof header !== 'object' || header === null) throw new IdTokenRefusal('the ID token header is not an object')
  // **`alg` is compared to the one algorithm, never read as a choice.** `none`
  // and `HS256` are the two classic forgeries here: the first claims no
  // signature, the second signs with the public key as an HMAC secret.
  if (header.alg !== ALGORITHM) throw new IdTokenRefusal(`the ID token algorithm is ${String(header.alg)}, not ${ALGORITHM}`)
  const key = publicKeyOf(jwks, typeof header.kid === 'string' ? header.kid : undefined)
  if (key === undefined) throw new IdTokenRefusal('the issuer published no key matching this ID token', 'unknown-key')
  const signed = Buffer.from(`${encodedHeader}.${encodedPayload}`, 'utf8')
  const signature = Buffer.from(encodedSignature.replaceAll('-', '+').replaceAll('_', '/'), 'base64')
  let verified: boolean
  try {
    verified = verifySignature('RSA-SHA256', signed, key, signature)
  } catch {
    // **A signature of the wrong length throws rather than answering false.**
    // Node rejects the empty and malformed cases by raising, so a refusal has
    // to be produced here or the caller sees its own runtime's message where a
    // sentence about the token belongs.
    throw new IdTokenRefusal('the ID token signature is not a usable RSA signature')
  }
  if (!verified) {
    throw new IdTokenRefusal('the ID token signature does not verify')
  }
  const claims = decodeSegment(encodedPayload, 'payload') as Partial<IdTokenClaims> | null
  if (typeof claims !== 'object' || claims === null) throw new IdTokenRefusal('the ID token payload is not an object')
  if (claims.iss !== expected.issuer) {
    throw new IdTokenRefusal(`the ID token was issued by ${String(claims.iss)}, not ${expected.issuer}`)
  }
  const audience = claims.aud
  const audiences = typeof audience === 'string' ? [audience] : Array.isArray(audience) ? audience : []
  if (!audiences.includes(expected.clientId)) {
    throw new IdTokenRefusal('the ID token was issued for another client')
  }
  if (typeof claims.exp !== 'number' || claims.exp * 1000 <= expected.now()) {
    throw new IdTokenRefusal('the ID token has expired')
  }
  const skew = CLOCK_SKEW_SECONDS * 1000
  if (typeof claims.iat === 'number' && claims.iat * 1000 > expected.now() + skew) {
    throw new IdTokenRefusal('the ID token was issued in the future')
  }
  // The nonce is present whenever the authorization request carried one, and
  // this client always carries one: a token without it answers no request this
  // process made.
  if (typeof claims.nonce !== 'string' || !sameOpaqueString(claims.nonce, expected.nonce)) {
    throw new IdTokenRefusal('the ID token answers a different authorization request')
  }
  if (typeof claims.sub !== 'string' || claims.sub.length === 0) {
    throw new IdTokenRefusal('the ID token names no subject')
  }
  return claims as IdTokenClaims
}