/**
 * The browser session this service signs, and the cookie that carries it.
 *
 * ## Why a cookie of its own rather than a DSH one
 *
 * The framework's default browser cookie is a launch token the process prints
 * once: every browser holding that URL is the same person, and the process
 * cannot tell them apart. That is the whole point of the default — one person
 * running a local harness. Where the login belongs to an identity provider,
 * the browser instead has to stand for a named party that provider vouched
 * for, so a signed-in browser gets a different cookie, with a different name,
 * and this service is the only thing that can mint one.
 *
 * ## What is inside
 *
 * The subject and the display fields, the expiry, and nothing that grants
 * anything: reaching a target is still the target's own credential. The
 * cookie is `HttpOnly`, so no script can read it, and `SameSite=Lax`, which is
 * the only attribute that lets the sign-in complete.
 *
 * **`Lax`, so a person who follows a link to the application stays signed in.**
 * Opening the application from somewhere else — a link pasted into a chat, a
 * bookmark on another site — is a cross-site top-level navigation. `Strict`
 * withholds the cookie there, so a signed-in person would be sent back to sign
 * in for no reason. `Lax` sends it on exactly that kind of navigation and
 * withholds it everywhere else: no cross-site POST, and no cross-site
 * subresource request.
 *
 * The one thing this exposes — a cross-site GET to sign-out, which `Lax`
 * would let carry the cookie — is already guarded at that endpoint: it acts
 * only for a request that carried a *valid* cookie, and a forged navigation
 * carrying a real one belongs to the person whose browser sent it.
 *
 * ## Why it is signed rather than stored
 *
 * A cookie the process could only recognize by looking it up would need the
 * sessions held somewhere that survives a reload. A signature over the claims
 * needs only the signing key, which is the same record the framework's own
 * browser authentication already keeps; a restart keeps every valid cookie.
 *
 * @module @huaweidevtools/aishell-dsh-oidc/session
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

/** The name every session cookie of this service carries. */
export const SESSION_COOKIE = 'aishell-oidc-session'

/** What the browser is signed in as. */
export interface Session {
  /** The issuer's stable subject identifier for this person. */
  readonly subject: string
  readonly issuer: string
  /** When the session stops being honoured, in milliseconds. */
  readonly expiresAt: number
  readonly email?: string
  /** Group or role claims the issuer asserted, read by nothing yet and kept for attribution. */
  readonly groups?: readonly string[]
  /** Display name, when the issuer publishes one in the profile scope. */
  readonly name?: string
}

/**
 * One session as this process holds it: what the cookie verifies to.
 *
 * `peerId` is the session's identity for the Peer map, and it is the *same
 * value* the cookie carries. Keying that map by anything the cookie does not
 * cover would let two different claims resolve to one entry; keying it by the
 * claims themselves means a value the browser cannot edit is the only thing
 * that selects a Peer.
 */
export interface VerifiableSession extends Session {
  /** The identity the session's Peer is filed under. */
  readonly peerId: string
}

const VERSION = 'v1'

function body(session: Session, peerId: string): string {
  // A fixed field order, so the signature covers one spelling of the claims:
  // JSON.stringify's key order follows insertion, and two encodings of the
  // same session must not both verify.
  return Buffer.from(JSON.stringify({
    v: VERSION,
    sub: session.subject,
    iss: session.issuer,
    exp: session.expiresAt,
    peer: peerId,
    ...(session.email === undefined ? {} : { email: session.email }),
    ...(session.name === undefined ? {} : { name: session.name }),
    ...(session.groups === undefined ? {} : { groups: session.groups }),
  }), 'utf8').toString('base64')
}

function signature(secret: Buffer, payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/u, '')
}

/**
 * Serialize one session into a signed cookie value.
 *
 * @param session - the claims to carry.
 * @param peerId - the Peer this session was admitted as.
 * @param secret - the signing key.
 * @returns the cookie value, with no attributes attached.
 */
export function encodeSession(session: Session, peerId: string, secret: Buffer): string {
  const payload = body(session, peerId)
  return `${VERSION}.${payload}.${signature(secret, payload)}`
}

/**
 * Verify one cookie value back to its session.
 *
 * @param value - the cookie value as received.
 * @param secret - the signing key.
 * @param now - the current time, in milliseconds.
 * @returns the session and its Peer, or `undefined` for anything this process did not sign or has expired.
 */
export function decodeSession(value: string, secret: Buffer, now: number): VerifiableSession | undefined {
  const parts = value.split('.')
  if (parts.length !== 3) return undefined
  const [version, payload, encoded] = parts as [string, string, string]
  if (version !== VERSION) return undefined
  const expected = signature(secret, payload)
  const actual = Buffer.from(encoded, 'utf8')
  const wanted = Buffer.from(expected, 'utf8')
  if (actual.byteLength !== wanted.byteLength || !timingSafeEqual(actual, wanted)) return undefined
  let claims: unknown
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'))
  } catch {
    return undefined
  }
  if (typeof claims !== 'object' || claims === null) return undefined
  const record = claims as Record<string, unknown>
  if (record.v !== VERSION
    || typeof record.sub !== 'string'
    || typeof record.iss !== 'string'
    || typeof record.exp !== 'number'
    || typeof record.peer !== 'string') return undefined
  if (record.exp <= now) return undefined
  const groups = Array.isArray(record.groups) && record.groups.every(group => typeof group === 'string')
    ? record.groups as string[]
    : undefined
  return {
    subject: record.sub,
    issuer: record.iss,
    expiresAt: record.exp,
    peerId: record.peer,
    ...(typeof record.email === 'string' ? { email: record.email } : {}),
    ...(typeof record.name === 'string' ? { name: record.name } : {}),
    ...(groups === undefined ? {} : { groups }),
  }
}

/**
 * Read one cookie value out of a request's `Cookie` header.
 *
 * @param header - the header as received, or `undefined`.
 * @param name - the cookie to find.
 * @returns its value, or `undefined` when the request does not carry it.
 */
export function readCookie(header: string | undefined, name: string): string | undefined {
  if (header === undefined) return undefined
  for (const segment of header.split(';')) {
    const at = segment.indexOf('=')
    if (at === -1) continue
    if (segment.slice(0, at).trim() !== name) continue
    return segment.slice(at + 1).trim()
  }
  return undefined
}

/**
 * The `Set-Cookie` attributes for one session.
 *
 * `Secure` follows the listener's own protocol, never a forwarded header: only
 * the process terminating TLS knows whether the cookie will travel over it,
 * and a `Secure` cookie handed over plain HTTP is one the browser silently
 * drops.
 *
 * @param value - the signed value.
 * @param expiresAt - absolute expiry, in milliseconds.
 * @param secure - whether the receiving listener serves TLS.
 * @param now - the moment the header is written, in milliseconds.
 * @returns the header value.
 */
export function sessionCookieHeader(value: string, expiresAt: number, secure: boolean, now = Date.now()): string {
  const maxAge = Math.max(0, Math.floor((expiresAt - now) / 1000))
  const attributes = [
    `${SESSION_COOKIE}=${value}`,
    `Max-Age=${String(maxAge)}`,
    'Path=/',
    `Expires=${new Date(expiresAt).toUTCString()}`,
    'HttpOnly',
    'SameSite=Lax',
  ]
  if (secure) attributes.push('Secure')
  return attributes.join('; ')
}

/** The header that clears the cookie. */
export function clearedCookieHeader(secure: boolean): string {
  const attributes = [`${SESSION_COOKIE}=`, 'Max-Age=0', 'Path=/', 'HttpOnly', 'SameSite=Lax']
  if (secure) attributes.push('Secure')
  return attributes.join('; ')
}

/**
 * The scope a signing key lives under in the credential store.
 *
 * Derived from the issuer so two AI Shells configured with different issuers
 * on one machine cannot verify each other's cookies, and a changed issuer is a
 * different key rather than the same key reused for a different audience.
 *
 * @param issuer - the configured issuer.
 * @returns the account name for the credential store.
 */
export function signingKeyAccount(issuer: string): string {
  return `oidc/${createHash('sha256').update(issuer).digest('hex').slice(0, 16)}`
}

/**
 * The credential-store account one issuer's bearer token lives under.
 *
 * A separate account from the signing key, and derived the same way: the two
 * are different secrets with different lifetimes, and one being replaced must
 * not disturb the other. Keeping the issuer in the derivation means a second
 * AI Shell pointed at a different provider reads its own token.
 *
 * @param issuer - the configured issuer.
 * @returns the account name for the credential store.
 */
export function accessTokenAccount(issuer: string): string {
  return `oidc-token/${createHash('sha256').update(issuer).digest('hex').slice(0, 16)}`
}

/** What the credential store holds for one issuer's bearer token. */
export interface StoredAccessToken {
  readonly token: string
  /** Absolute expiry in milliseconds, when the issuer published one. */
  readonly expiresAt?: number
  /** The refresh token that renews it, when `offline_access` was granted. */
  readonly refreshToken?: string
}