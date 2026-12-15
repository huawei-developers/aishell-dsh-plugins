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
  refreshAccessToken,
  TokenRequestError,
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

  it('is HttpOnly, so no page can read it, and Lax, so the login can finish', () => {
    const header = sessionCookieHeader('v', Date.now() + 60_000, false)
    expect(header).toContain(`${SESSION_COOKIE}=v`)
    expect(header).toContain('HttpOnly')
    // `Strict` would withhold the cookie on the callback's own redirect to the
    // application's root — still part of the issuer's cross-site navigation —
    // and the person would be sent straight back to sign in.
    expect(header).toContain('SameSite=Lax')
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
/**
 * The refresh grant, and the rotation rule that makes it dangerous to repeat.
 *
 * ## What these pin
 *
 * This issuer rotates on every refresh and marks the presented token used; a
 * second presentation is a replay, and a replay revokes the whole
 * authorisation family. So the two properties that matter are checked here
 * rather than assumed: the reply's replacement refresh token is what the caller
 * keeps, and a refusal is reported as an error rather than swallowed.
 */
/** A fetch that answers once and records what it was asked. */
function answering(body: unknown, status = 200) {
  const calls: { readonly form: URLSearchParams }[] = []
  const fetch = (async (_url: unknown, init?: { body?: string }) => {
    calls.push({ form: new URLSearchParams(typeof init?.body === 'string' ? init.body : '') })
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof globalThis.fetch
  return { calls, fetch }
}

describe('renewing an access token', () => {
  it('presents the grant, the refresh token and the client', async () => {
    const { calls, fetch } = answering({ access_token: 'new-access', expires_in: 3600 })
    await refreshAccessToken('https://idp.test/token', 'aishell-dsh', 'old-refresh', fetch)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.form.get('grant_type')).toBe('refresh_token')
    expect(calls[0]!.form.get('refresh_token')).toBe('old-refresh')
    expect(calls[0]!.form.get('client_id')).toBe('aishell-dsh')
  })

  it('returns the rotated refresh token, which the caller must keep', async () => {
    // Keeping the presented value instead would make the next renewal a
    // replay, and this issuer answers a replay by revoking the family.
    const { fetch } = answering({ access_token: 'new-access', refresh_token: 'rotated', expires_in: 60 })
    const renewed = await refreshAccessToken('https://idp.test/token', 'aishell-dsh', 'old', fetch)
    expect(renewed).toEqual({ accessToken: 'new-access', refreshToken: 'rotated', expiresIn: 60 })
  })

  it('omits the refresh token when the issuer did not rotate it', async () => {
    const { fetch } = answering({ access_token: 'new-access' })
    const renewed = await refreshAccessToken('https://idp.test/token', 'aishell-dsh', 'old', fetch)
    expect(renewed).toEqual({ accessToken: 'new-access' })
  })

  it('refuses a reply with no access token', async () => {
    const { fetch } = answering({ expires_in: 60 })
    await expect(refreshAccessToken('https://idp.test/token', 'aishell-dsh', 'old', fetch))
      .rejects.toThrow(/no access token/u)
  })

  it('distinguishes a refusal from a request that never arrived', async () => {
    // **The caller decides whether to keep the refresh token on this, and the
    // two answers lead to opposite decisions.** A refusal means the token is
    // dead; a transport failure means nothing about it at all.
    const refused = (async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })) as
      unknown as typeof globalThis.fetch
    const unreachable = (async () => { throw new TypeError('fetch failed') }) as unknown as typeof globalThis.fetch
    const failing = (async () => new Response('upstream exploded', { status: 503 })) as unknown as typeof globalThis.fetch

    const kindOf = async (fetch: typeof globalThis.fetch): Promise<string> => {
      try {
        await refreshAccessToken('https://idp.test/token', 'aishell-dsh', 'old', fetch)
        return 'succeeded'
      } catch (error) {
        expect(error).toBeInstanceOf(TokenRequestError)
        return (error as TokenRequestError).kind
      }
    }
    const kinds = await Promise.all([kindOf(refused), kindOf(unreachable), kindOf(failing)])
    expect(kinds).toEqual(['refused', 'unreached', 'unreached'])
  })

  it('reads the lifetime from a JWT when the reply states no expires_in', async () => {
    // A JWT access token carries its own `exp`. Without reading it, a provider
    // that stopped sending `expires_in` would produce a token this package
    // treated as never expiring — presented until a resource server said no,
    // with nothing here able to tell why.
    const exp = Math.floor(Date.now() / 1000) + 300
    const payload = Buffer.from(JSON.stringify({ sub: 'p', exp })).toString('base64url')
    const { fetch } = answering({ access_token: `h.${payload}.s` })
    const renewed = await refreshAccessToken('https://idp.test/token', 'aishell-dsh', 'old', fetch)
    expect(renewed.expiresIn).toBeGreaterThan(290)
    expect(renewed.expiresIn).toBeLessThanOrEqual(300)
  })

  it('prefers the endpoint\'s own expires_in over the token\'s exp', async () => {
    // Both may be present. `expires_in` is the protocol's dedicated field; a
    // JWT's `exp` is a second copy of it, and the dedicated one wins.
    const exp = Math.floor(Date.now() / 1000) + 300
    const payload = Buffer.from(JSON.stringify({ exp })).toString('base64url')
    const { fetch } = answering({ access_token: `h.${payload}.s`, expires_in: 30 })
    const renewed = await refreshAccessToken('https://idp.test/token', 'aishell-dsh', 'old', fetch)
    expect(renewed.expiresIn).toBe(30)
  })

  it('leaves a non-JWT token with no stated expiry alone', async () => {
    const { fetch } = answering({ access_token: 'opaque-token' })
    const renewed = await refreshAccessToken('https://idp.test/token', 'aishell-dsh', 'old', fetch)
    expect(renewed).toEqual({ accessToken: 'opaque-token' })
  })

  it('reports an unreadable reply as malformed, not as unreached', async () => {
    // The request did reach the issuer, so the token may well have been spent;
    // treating this as a transport failure would keep a token that is gone.
    const garbled = (async () => new Response('<html>not json</html>', { status: 200 })) as unknown as typeof globalThis.fetch
    let thrown: unknown
    try {
      await refreshAccessToken('https://idp.test/token', 'aishell-dsh', 'old', garbled)
    } catch (error) {
      thrown = error
    }
    expect((thrown as TokenRequestError).kind).toBe('malformed')
  })

  it("reports the issuer's refusal with its status and error code", async () => {
    const { fetch } = answering({ error: 'invalid_grant' }, 400)
    await expect(refreshAccessToken('https://idp.test/token', 'aishell-dsh', 'old', fetch))
      .rejects.toThrow(/400 \(invalid_grant\)/u)
  })
})
