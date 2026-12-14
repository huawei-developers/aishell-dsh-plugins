/**
 * The ID token's verification order, and what each check rejects.
 *
 * ## The defect this pins
 *
 * The token arrives through the browser, on a redirect to this server, from an
 * address any page can reach. Everything in it is attacker-controlled until
 * the signature is checked against the issuer's own keys, and the two classic
 * forgeries — `alg: none`, and an HMAC signing with the published key as the
 * secret — are both accepted by a verifier that reads `alg` as a choice rather
 * than comparing it to one algorithm.
 *
 * ## What is asserted
 *
 * A token this process can mint — the test holds the private key — is accepted
 * only when every claim matches; and each claim is refused on its own, so a
 * failure names the one that was wrong rather than surfacing as "invalid".
 */

import { describe, expect, it } from 'vitest'
import { createHmac, generateKeyPairSync, sign as signWith, type KeyObject } from 'node:crypto'
import { isUnknownKey, verifyIdToken, IdTokenRefusal, type JsonWebKeySet } from '../src/id-token.ts'

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const other = generateKeyPairSync('rsa', { modulusLength: 2048 })

const KID = 'test-key'
const ISSUER = 'https://login.example.test'
const CLIENT = 'aishell-dsh'
const NONCE = 'nonce-abcdef'

/** The issuer's JWKS as it would be published. */
const jwks: JsonWebKeySet = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: KID } as never] }

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/u, '')
}

/** One signed token over `claims`, with the header the caller chose. */
function token(
  claims: Record<string, unknown>,
  options: { readonly header?: Record<string, unknown>; readonly key?: KeyObject } = {},
): string {
  const header = base64url(JSON.stringify(options.header ?? { alg: 'RS256', typ: 'JWT', kid: KID }))
  const payload = base64url(JSON.stringify(claims))
  const signature = signWith('RSA-SHA256', Buffer.from(`${header}.${payload}`, 'utf8'), options.key ?? privateKey)
  return `${header}.${payload}.${base64url(signature)}`
}

function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000)
  return { iss: ISSUER, sub: 'person-1', aud: CLIENT, exp: now + 300, iat: now, nonce: NONCE, ...overrides }
}

function verify(value: string, now = () => Date.now()) {
  return verifyIdToken(value, { issuer: ISSUER, clientId: CLIENT, nonce: NONCE, now }, jwks)
}

describe('an ID token', () => {
  it('verifies when every claim matches', () => {
    const verified = verify(token(claims()))
    expect(verified.sub).toBe('person-1')
    expect(verified.email).toBeUndefined()
  })

  it('carries the profile claims it was signed with', () => {
    const verified = verify(token(claims({ email: 'a@b.test', name: 'A Person', groups: ['ops'] })))
    expect(verified.email).toBe('a@b.test')
    expect(verified.groups).toEqual(['ops'])
  })

  it('refuses alg none, which claims no signature at all', () => {
    const header = base64url(JSON.stringify({ alg: 'none', typ: 'JWT' }))
    const payload = base64url(JSON.stringify(claims()))
    expect(() => verify(`${header}.${payload}.`)).toThrow(IdTokenRefusal)
    expect(() => verify(`${header}.${payload}.`)).toThrow(/algorithm/u)
  })

  it('refuses an HMAC signature made with the published key as the secret', () => {
    // The forgery that works against a verifier which lets the token pick its
    // algorithm: everyone can read the public key, so everyone can sign with
    // it once it is used as an HMAC secret.
    const header = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT', kid: KID }))
    const payload = base64url(JSON.stringify(claims()))
    const secret = publicKey.export({ type: 'spki', format: 'pem' })
    const signature = base64url(createHmac('sha256', secret).update(`${header}.${payload}`).digest())
    expect(() => verify(`${header}.${payload}.${signature}`)).toThrow(/algorithm/u)
  })

  it('refuses a signature from another key', () => {
    expect(() => verify(token(claims(), { key: other.privateKey }))).toThrow(/signature/u)
  })

  it('refuses another issuer, even when the signature is valid', () => {
    expect(() => verify(token(claims({ iss: 'https://elsewhere.test' })))).toThrow(/issued by/u)
  })

  it('refuses a token minted for another client', () => {
    expect(() => verify(token(claims({ aud: 'some-other-app' })))).toThrow(/another client/u)
  })

  it('accepts an audience array that names this client', () => {
    expect(verify(token(claims({ aud: ['other', CLIENT] }))).sub).toBe('person-1')
  })

  it('refuses an expired token', () => {
    const now = Math.floor(Date.now() / 1000)
    expect(() => verify(token(claims({ exp: now - 1 })))).toThrow(/expired/u)
  })

  it('refuses a token issued in the future beyond the clock skew', () => {
    const now = Math.floor(Date.now() / 1000)
    expect(() => verify(token(claims({ iat: now + 3600 })))).toThrow(/future/u)
  })

  it('accepts a token issued a few seconds ahead, inside the skew', () => {
    const now = Math.floor(Date.now() / 1000)
    expect(verify(token(claims({ iat: now + 5 }))).sub).toBe('person-1')
  })

  it('refuses a token answering a different authorization request', () => {
    expect(() => verify(token(claims({ nonce: 'somebody-else' })))).toThrow(/different authorization/u)
  })

  it('refuses a token with no nonce at all', () => {
    const withoutNonce = claims()
    delete withoutNonce.nonce
    expect(() => verify(token(withoutNonce))).toThrow(/different authorization/u)
  })

  it('refuses a token naming no subject', () => {
    expect(() => verify(token(claims({ sub: '' })))).toThrow(/no subject/u)
  })

  it('refuses a key set that published no matching kid, and says a refetch may help', () => {
    // The one refusal a caller can act on: a rotation publishes a key this
    // process has not cached, and the token naming it looks like a forgery
    // until the issuer is asked again.
    const foreign: JsonWebKeySet = { keys: [{ ...other.publicKey.export({ format: 'jwk' }), kid: 'other' } as never] }
    let thrown: unknown
    try {
      verifyIdToken(token(claims()), { issuer: ISSUER, clientId: CLIENT, nonce: NONCE, now: Date.now }, foreign)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(IdTokenRefusal)
    expect((thrown as Error).message).toMatch(/no key matching/u)
    expect(isUnknownKey(thrown)).toBe(true)
  })

  it('marks every other refusal as one a refetch cannot fix', () => {
    // A bad signature against the key that *was* named is the token's answer,
    // not a stale key set. Refetching there would cost a request and change
    // nothing, so the caller must be able to tell the two apart.
    const locked: JsonWebKeySet = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: KID } as never] }
    let thrown: unknown
    try {
      verifyIdToken(token(claims(), { key: other.privateKey }), {
        issuer: ISSUER, clientId: CLIENT, nonce: NONCE, now: Date.now,
      }, locked)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(IdTokenRefusal)
    expect(isUnknownKey(thrown)).toBe(false)
  })

  it('refuses a segment that is not base64url JSON, rather than crashing', () => {
    // The token arrived over the wire; a malformed part has to be reported the
    // way any other bad token is, not escape as a SyntaxError the caller has
    // no way to classify.
    expect(() => verify('not-a-jwt')).toThrow(/not a compact JWS/u)
    expect(() => verify('!!!.!!!.!!!')).toThrow(IdTokenRefusal)
  })
})