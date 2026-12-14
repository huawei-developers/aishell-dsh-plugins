/**
 * The authorization request, its callback, and the cookie that follows.
 *
 * ## What these pin
 *
 * The three things a login has to get right and that a reader cannot see from
 * a page of code: the authorization request carries a fresh challenge and nonce
 * every time, the callback is checked against the state before its contents are
 * read at all, and a cookie is honoured only when this process signed it.
 *
 * The cookie half matters most: it is the one credential the browser holds, and
 * every request after the login is admitted on it.
 */

import { describe, expect, it } from 'vitest'
import {
  beginAuthorization,
  codeChallenge,
  readCallback,
  type PendingAuthorization,
} from '../src/protocol.ts'
import {
  SESSION_COOKIE,
  decodeSession,
  encodeSession,
  readCookie,
  sessionCookieHeader,
  signingKeyAccount,
  type Session,
} from '../src/session.ts'

const ENDPOINT = 'https://login.example.test/oauth/authorize'
const REDIRECT = 'https://aishell.example.test/aishell/oidc/callback'
const SECRET = Buffer.alloc(32, 7)

function pending(): PendingAuthorization {
  return beginAuthorization(ENDPOINT, 'aishell-dsh', REDIRECT, 'openid email', () => 1_000)
}

describe('an authorization request', () => {
  it('carries the client, redirect, state, nonce and an S256 challenge', () => {
    const started = pending()
    const url = new URL(started.authorizeUrl)
    expect(url.origin + url.pathname).toBe(ENDPOINT)
    expect(url.searchParams.get('response_type')).toBe('code')
    expect(url.searchParams.get('client_id')).toBe('aishell-dsh')
    expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT)
    expect(url.searchParams.get('state')).toBe(started.state)
    expect(url.searchParams.get('nonce')).toBe(started.nonce)
    expect(url.searchParams.get('code_challenge')).toBe(codeChallenge(started.verifier))
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
  })

  it('adds openid when the configured scope omits it', () => {
    const started = beginAuthorization(ENDPOINT, 'aishell-dsh', REDIRECT, 'email profile')
    expect(new URL(started.authorizeUrl).searchParams.get('scope')).toBe('openid email profile')
  })

  it('does not repeat openid when the scope already names it', () => {
    const started = beginAuthorization(ENDPOINT, 'aishell-dsh', REDIRECT, 'openid email')
    expect(new URL(started.authorizeUrl).searchParams.get('scope')).toBe('openid email')
  })

  it('draws a fresh state, verifier and nonce every time', () => {
    // The failure a repeated value would cause is not a crash: the second
    // person's callback would answer the first person's request.
    const first = pending()
    const second = pending()
    expect(first.state).not.toBe(second.state)
    expect(first.verifier).not.toBe(second.verifier)
    expect(first.nonce).not.toBe(second.nonce)
  })

  it('never sends the verifier, which is what makes PKCE worth doing', () => {
    const started = pending()
    expect(started.authorizeUrl).not.toContain(started.verifier)
  })
})

describe('a callback', () => {
  it('yields the code when the state matches', () => {
    const started = pending()
    const read = readCallback(started, new URLSearchParams({ state: started.state, code: 'c-1' }), () => 2_000)
    expect(read).toEqual({ ok: true, code: 'c-1' })
  })

  it("refuses somebody else's state, before reading the code at all", () => {
    const started = pending()
    const read = readCallback(started, new URLSearchParams({ state: 'foreign', code: 'c-1' }), () => 2_000)
    expect(read).toEqual({ ok: false, error: 'state_mismatch' })
  })

  it("refuses an issuer's error that arrived with a foreign state", () => {
    // The refusal has to belong to this request: an error page that gains the
    // right to write "sign-in was cancelled" because it guessed the state is
    // still a page this server never asked for.
    const started = pending()
    const read = readCallback(
      started,
      new URLSearchParams({ state: 'foreign', error: 'access_denied' }),
      () => 2_000,
    )
    expect(read).toEqual({ ok: false, error: 'state_mismatch' })
  })

  it('carries the issuer\'s own error and description through', () => {
    const started = pending()
    const read = readCallback(
      started,
      new URLSearchParams({ state: started.state, error: 'access_denied', error_description: 'The user cancelled' }),
      () => 2_000,
    )
    expect(read).toEqual({ ok: false, error: 'access_denied', description: 'The user cancelled' })
  })

  it('refuses a matching callback that arrived after the request expired', () => {
    const started = pending()
    const read = readCallback(started, new URLSearchParams({ state: started.state, code: 'c' }), () => 24 * 60 * 60 * 1000)
    expect(read).toEqual({ ok: false, error: 'authorization_expired' })
  })

  it('refuses a matching callback that carried no code', () => {
    const started = pending()
    expect(readCallback(started, new URLSearchParams({ state: started.state }), () => 2_000))
      .toEqual({ ok: false, error: 'no_code' })
  })
})

describe('a session cookie', () => {
  const session: Session = {
    subject: 'person-1',
    issuer: 'https://login.example.test',
    expiresAt: 2_000,
    email: 'a@b.test',
    groups: ['ops'],
  }

  it('round-trips the claims this process signed', () => {
    const decoded = decodeSession(encodeSession(session, 'peer-1', SECRET), SECRET, 1_000)
    expect(decoded).toEqual({
      subject: 'person-1',
      issuer: 'https://login.example.test',
      expiresAt: 2_000,
      peerId: 'peer-1',
      email: 'a@b.test',
      groups: ['ops'],
    })
  })

  it('refuses one signed with another key', () => {
    const other = Buffer.alloc(32, 9)
    expect(decodeSession(encodeSession(session, 'peer-1', other), SECRET, 1_000)).toBeUndefined()
  })

  it('refuses one whose claims were rewritten after signing', () => {
    // The whole point of signing: a value the browser can edit is a value the
    // browser can make itself somebody else.
    const value = encodeSession(session, 'peer-1', SECRET)
    const parts = value.split('.')
    const forged = Buffer.from(JSON.stringify({
      v: 'v1', sub: 'admin', iss: session.issuer, exp: 2_000, peer: 'peer-1',
    })).toString('base64')
    expect(decodeSession(`${parts[0]}.${forged}.${parts[2]}`, SECRET, 1_000)).toBeUndefined()
  })

  it('refuses one whose expiry has passed', () => {
    expect(decodeSession(encodeSession(session, 'peer-1', SECRET), SECRET, 2_000)).toBeUndefined()
  })

  it('omits the parts the issuer did not assert', () => {
    const plain: Session = { subject: 'p', issuer: session.issuer, expiresAt: 2_000 }
    const decoded = decodeSession(encodeSession(plain, 'peer-1', SECRET), SECRET, 1_000)
    expect(decoded).not.toHaveProperty('email')
    expect(decoded).not.toHaveProperty('groups')
  })

  it('is HttpOnly and SameSite=Strict, because no page has a use for it', () => {
    const header = sessionCookieHeader('v', Date.now() + 60_000, false)
    expect(header).toContain(`${SESSION_COOKIE}=v`)
    expect(header).toContain('HttpOnly')
    expect(header).toContain('SameSite=Strict')
    expect(header).not.toContain('Secure')
  })

  it('is Secure only on a listener that serves TLS', () => {
    expect(sessionCookieHeader('v', Date.now() + 60_000, true)).toContain('; Secure')
  })

  it('is found among other cookies, and only by its own name', () => {
    const header = `dsh-auth-x=1; ${SESSION_COOKIE}=abc; other=2`
    expect(readCookie(header, SESSION_COOKIE)).toBe('abc')
    expect(readCookie(header, 'dsh-auth-x')).toBe('1')
    expect(readCookie(header, 'absent')).toBeUndefined()
    expect(readCookie(undefined, SESSION_COOKIE)).toBeUndefined()
  })

  it('keys the signing secret to the issuer', () => {
    // Two AI Shells with different issuers on one machine must not verify each
    // other's cookies.
    expect(signingKeyAccount('https://a.test')).not.toBe(signingKeyAccount('https://b.test'))
  })
})