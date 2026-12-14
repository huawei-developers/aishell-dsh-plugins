/**
 * The OIDC plugin: it replaces the browser login with the identity provider's own.
 *
 * ## What it replaces, and what it leaves alone
 *
 * DSH's default browser authentication is a launch token the process prints
 * once: whoever holds the URL is the owner, and the process cannot tell two
 * browsers apart. That is the right answer for one person running a harness on
 * their own machine. It is the wrong one where the browser login belongs to an
 * identity provider at all — which is the case this package exists for.
 *
 * This plugin answers a different question — **who is this browser**, according
 * to an identity provider — and registers that answer beside the framework's
 * own. `connection.authentication` tries its registrations in order and takes
 * the first that returns a Peer, so a request carrying this plugin's cookie is
 * admitted by it and never reaches the launch token.
 *
 * What it leaves alone is everything else: a target's credential is the
 * target's, a session's authority is the session's, and an AI Shell mounted
 * without this plugin loses only the actor on an audit record.
 *
 * ## Why the browser holds a session of this AI Shell's own
 *
 * The ID token is what proves who signed in, and it is verified once, at the
 * exchange. It is not what the browser holds afterwards: it lives an hour, it
 * is not revocable by this AI Shell, and verifying it on every request would
 * put the issuer in this server's request path. The browser holds a session
 * this service signs — `HttpOnly`, `SameSite=Strict`, a lifetime this
 * AI Shell chose — and a sign-out clears it here and now.
 *
 * ## Why the default issuer is a hosted one
 *
 * The product's own identity provider lives at
 * <https://login.aishell.openbuildlab.com>, and an AI Shell that says nothing
 * gets that. An operator running their own provider states `issuerUrl`; the
 * endpoints come from that issuer's discovery document, so nothing else moves.
 *
 * @module @huaweidevtools/aishell-dsh-oidc
 */

import { randomBytes } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-client-connection'
import type { ConnectionTrustRequest, PeerScope } from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { createCredentialsStore } from '@huaweidevtools/aishell-dsh-credentials-store'
import { DiscoveryCache } from './discovery.ts'
import { KeySetCache } from './jwks.ts'
import { CALLBACK_PATH, SIGN_IN_PATH, SIGN_OUT_PATH } from './protocol.ts'
import {
  SESSION_COOKIE,
  clearedCookieHeader,
  decodeSession,
  encodeSession,
  readCookie,
  sessionCookieHeader,
  signingKeyAccount,
} from './session.ts'
import { Oidc } from './service.ts'
import { SignIn, type IssuerConfig } from './sign-in.ts'
import type { Identity } from './types.ts'

export { CALLBACK_PATH, SIGN_IN_PATH, SIGN_OUT_PATH } from './protocol.ts'
export { SESSION_COOKIE } from './session.ts'


/** The issuer an AI Shell gets when it names none. */
export const DEFAULT_ISSUER_URL = 'https://login.aishell.openbuildlab.com'

/** Stable Cordis plugin name. */
export const name = 'aishell-oidc'

/**
 * What this plugin needs before it can replace a login.
 *
 * `connection.authentication` is the registry the verifier is registered in —
 * a nested service of its own, so its dotted name is what `inject` names.
 * `connection` is needed beside it because the Peer a verified session speaks
 * for is created through that service. `webServer` is the server whose routes
 * carry the sign-in, the callback and the sign-out.
 *
 * Without all three there is no login to replace and no surface to replace it
 * on, so the plugin does not activate: a composition that keeps the framework's
 * own authentication is the operator's choice, not a failure.
 */
export const inject = ['connection', 'connection.authentication', 'webServer']

/** Settings schema for this entry. */
export interface Config {
  /** The issuer identifier. Defaults to the product's own provider. */
  issuerUrl: string
  /** The client this AI Shell registered with the issuer. */
  clientId: string
  /** The scopes to ask for; `openid` is always included. */
  scope: string
  /** Whether a sign-out also ends the session at the issuer. */
  endSessionOnSignOut: boolean
  /** How many hours one signed-in session lasts. */
  sessionHours: number
}

export const Config = z.object({
  issuerUrl: z.string().default(DEFAULT_ISSUER_URL).volatile(),
  clientId: z.string().default('aishell-dsh').volatile(),
  scope: z.string().default('openid email profile').volatile(),
  endSessionOnSignOut: z.boolean().default(true).volatile(),
  sessionHours: z.number().step(1).min(1).max(168).default(12).volatile(),
})

/** The requester's own authority: where the issuer is told to send the browser back. */
function originOf(request: IncomingMessage, protocol: string): string | undefined {
  const host = request.headers.host
  if (typeof host !== 'string' || host.length === 0) return undefined
  return `${protocol}//${host}`
}

/** The `Cookie` header as a string, from either carrier's header shape. */
function cookieHeader(headers: ConnectionTrustRequest['headers']): string | undefined {
  if (headers instanceof Headers) return headers.get('cookie') ?? undefined
  const value = headers.cookie
  return typeof value === 'string' ? value : undefined
}

/** Write one redirect, owning the response. */
function redirect(response: ServerResponse, location: string, cookie?: string): void {
  response.writeHead(303, {
    'cache-control': 'no-store',
    location,
    'referrer-policy': 'no-referrer',
    ...(cookie === undefined ? {} : { 'set-cookie': cookie }),
  })
  response.end()
}

/** Escape the five characters that would end a text node or an attribute. */
function escaped(text: string): string {
  return text.replace(/[<>&"']/gu, (character) => {
    switch (character) {
      case '<': return '&lt;'
      case '>': return '&gt;'
      case '&': return '&amp;'
      case '"': return '&quot;'
      default: return '&#39;'
    }
  })
}

/** Write one refusal page, owning the response. */
function refuse(response: ServerResponse, status: number, error: string, description?: string): void {
  response.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
    'referrer-policy': 'no-referrer',
  })
  // Escaped for HTML above; bounded here because the description can carry a
// value the issuer put on the wire — an `iss` from an ID token, a status line
// from the token endpoint — and a page is not the place to render whatever
// length that turns out to be.
  const reason = (description === undefined ? error : `${error}: ${description}`).slice(0, 300)
  response.end('<!doctype html><meta charset="utf-8"><title>AI Shell</title>'
    + '<p style="font:16px system-ui;margin:4rem auto;max-width:32rem;line-height:1.5">'
    + `Sign-in failed (${escaped(reason)}). Close this window and try again.</p>`)
}

/**
 * Read one stored signing key, creating one on first use.
 *
 * The key lives in the same credential store every other secret in this
 * distribution uses, under an account derived from the issuer: two AI Shells
 * with different issuers on one machine therefore cannot verify each other's
 * cookies, and a changed issuer is a different key rather than the same one
 * used for a different audience.
 *
 * **A store that refuses the write does not fail the mount.** The store is
 * already a keyring-then-file-then-memory chain, and the memory rung is reached
 * when the machine has no keyring — a session keyed there is valid for this
 * process and gone on the next start, which is a worse login but a working
 * one. Throwing here would instead take down a plugin whose login is the only
 * way into the application.
 *
 * @param credentials - the machine's credential store.
 * @param issuer - the configured issuer.
 * @returns the 32-byte key the cookies are signed with.
 */
function signingKey(credentials: ReturnType<typeof createCredentialsStore>, issuer: string): Buffer {
  const account = signingKeyAccount(issuer)
  try {
    const existing = credentials.get(account)
    if (existing !== undefined) {
      const decoded = Buffer.from(existing, 'base64')
      if (decoded.byteLength === 32) return decoded
      // A stored value of the wrong length cannot sign anything; regenerating
      // it invalidates every cookie minted with the old one, which is the
      // correct outcome for a key that was already unusable.
    }
    const created = randomBytes(32)
    credentials.set(account, created.toString('base64'))
    return created
  } catch {
    // The store could not be read or written. A key nothing else knows is
    // still a key: every cookie this process issues verifies against it, and a
    // restart invalidates them — which is the same outcome as the memory rung.
    return randomBytes(32)
  }
}

/** The token id one session's Peer is keyed by: the person and the expiry. */
function sessionId(subject: string, expiresAt: number): string {
  return `${subject}\u0000${String(expiresAt)}`
}

/**
 * Put the sign-in, callback and sign-out routes on the web server, register
 * the verifier, and provide `ctx.oidc`.
 */
export function apply(ctx: Context, config: Config): void {
  const issuer = config.issuerUrl.replace(/\/$/u, '')
  const credentials = createCredentialsStore()
  const key = signingKey(credentials, issuer)
  const discovery = new DiscoveryCache(issuer)
  const peers = new Map<string, PeerScope>()
  /**
   * One flow per origin, once it has been built.
   *
   * Kept apart from the in-flight builds below because they answer different
   * questions: this one says "ask this flow something", which a sign-out does,
   * and a build that has not resolved cannot be asked anything.
   */
  const flows = new Map<string, SignIn>()
  /** One build per origin, so two clicks in one moment share a flow. */
  const builds = new Map<string, Promise<SignIn | undefined>>()
  /** The issuer's end-session endpoint per origin, when it published one. */
  const endSessions = new Map<string, string>()
  /**
   * The person the last verified request spoke for.
   *
   * **A request-scoped read of a process-wide field, and the field is the
   * honest part.** `identity()` is read while a record is written, with no
   * request object in hand, so the only answer available is the last admitted
   * one. That is exact while one person is using the AI Shell — which is what
   * one AI Shell is — and it is the actor on the next record, which is the
   * nearest attribution this seam can offer. A fabricated name would be worse
   * than the honest answer, and there is nothing to fabricate it from.
   */
  let current: Identity | undefined

  /**
   * The flow for the authority this request arrived on, once discovery has answered.
   *
   * Keyed by origin, because the redirect URI is absolute and the issuer
   * checks it against the client's registration: a request that reached this
   * server as `http://127.0.0.1:8080` and one that reached it as
   * `https://aishell.example.test` are answered by two different redirect
   * URIs, and reusing one for the other produces a sign-in the issuer refuses.
   *
   * The build is shared per origin, so two sign-in clicks in the same moment —
   * a double click, a reload, a second tab — reach the issuer through one flow
   * rather than racing to replace each other's pending authorization. A failed
   * build is not kept: the next request tries again, which is what makes a
   * transient network failure recoverable without a restart.
   */
  const signInFor = async (request: IncomingMessage): Promise<SignIn | undefined> => {
    // **The request's own authority, never the listener's.** `getOrigin()` reads
    // the address this server bound, which is `127.0.0.1:0` behind a proxy and
    // an unrelated authority in front of one — and it throws before the
    // listener has bound a port. The `Host` header is what the browser used to
    // reach this server, which is exactly what the issuer must send it back to.
    const origin = originOf(request, ctx.webServer.protocol)
    if (origin === undefined) return undefined
    const built = flows.get(origin)
    if (built !== undefined) return built
    const running = builds.get(origin)
    if (running !== undefined) return await running
    const build = discovery.get()
      .then((metadata) => {
        const signIn = new SignIn({
          issuer: metadata.issuer,
          clientId: config.clientId,
          scope: config.scope,
          redirectUri: `${origin}${CALLBACK_PATH}`,
          authorizationEndpoint: metadata.authorizationEndpoint,
          tokenEndpoint: metadata.tokenEndpoint,
          keys: new KeySetCache(metadata.jwksUri),
          lifetimeMs: config.sessionHours * 60 * 60 * 1000,
        } satisfies IssuerConfig)
        if (metadata.endSessionEndpoint !== undefined) endSessions.set(origin, metadata.endSessionEndpoint)
        flows.set(origin, signIn)
        return signIn
      })
      .catch((error: unknown) => {
        ctx.logger('aishell-oidc').warn(
          `discovery of ${issuer} failed: ${error instanceof Error ? error.message : String(error)}`,
        )
        return undefined
      })
      .finally(() => { builds.delete(origin) })
    builds.set(origin, build)
    return await build
  }

  /** The Peer one verified session speaks for, created on first sight. */
  const peerFor = (id: string): PeerScope => {
    const held = peers.get(id)
    if (held !== undefined && !held.signal.aborted) return held
    // **Owner, and deliberately.** A signed-in browser is the person this Host
    // belongs to. Declaring a narrower principal would need an authorization
    // layer that reads it, and this package does not own that; what it owns is
    // who the browser is, which is what the login replaced.
    const peer = ctx.connection.createPeer({ principal: { kind: 'owner' }, interactions: 'answer' })
    peers.set(id, peer)
    peer.ctx.effect(() => () => { peers.delete(id) }, 'aishell-oidc: peer')
    return peer
  }

  /**
   * Verify one request's cookie.
   *
   * **Signed, never trusted.** The signature covers the claims, so a value this
   * process did not mint cannot name a subject; and the claims carry the
   * session id the Peer is keyed by, so a resumed session reaches the same Peer
   * its earlier requests made and keeps every registration they left behind.
   */
  const authenticate = (request: ConnectionTrustRequest): PeerScope | undefined => {
    const value = readCookie(cookieHeader(request.headers), SESSION_COOKIE)
    if (value === undefined) return undefined
    const decoded = decodeSession(value, key, Date.now())
    if (decoded === undefined) return undefined
    // Expiry is checked on read as well as on the cookie, so a session that
    // ended between two requests stops being an actor immediately.
    current = decoded.expiresAt <= Date.now() ? undefined : decoded
    return peerFor(decoded.peerId)
  }

  // Read through the nested service by its own name rather than through the
  // connection handle: the registry is a service in its own right, and the
  // handle's interface has not promised to carry it since the seam was added.
  // `inject` names it, so it is present by the time this runs.
  ctx.effect(
    () => ctx.get('connection.authentication')!.register({ authenticate }),
    'aishell-oidc: verifier',
  )

  // **The redirect that makes the login reachable.** The framework refuses an
  // unauthenticated request for the index with a bare 401, which a person on a
  // browser reads as a broken application. This listener runs before dispatch
  // and sends a page request with no session to the sign-in route instead, so
  // the first thing anybody sees is the issuer's own login.
  //
  // Only a page request is redirected. API calls, assets and websocket
  // upgrades keep the framework's own refusal: a fetch that followed a
  // redirect would arrive at the issuer's HTML and fail somewhere less legible,
  // and an upgrade cannot follow one at all.
  //
  // **The cookie is checked here without admitting it.** Calling the verifier
  // would create this request's Peer as a side effect, and the request is about
  // to be dispatched again — where the framework asks the registry and the
  // verifier would then return that same Peer. A read that answers "is there a
  // live session" is all the redirect decision needs.
  const hasSession = (headers: ConnectionTrustRequest['headers']): boolean => {
    const value = readCookie(cookieHeader(headers), SESSION_COOKIE)
    return value !== undefined && decodeSession(value, key, Date.now()) !== undefined
  }

  ctx.on('webserver/request', async (request, response, next) => {
    const method = request.method ?? 'GET'
    const url = new URL(request.url ?? '/', 'http://dsh.invalid')
    const acceptsHtml = (request.headers.accept ?? '').includes('text/html')
    if (method !== 'GET' || !acceptsHtml) { await next(); return }
    if (url.pathname !== '/' && !url.pathname.endsWith('.html')) { await next(); return }
    if (hasSession(request.headers)) { await next(); return }
    redirect(response, SIGN_IN_PATH)
  })

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: SIGN_IN_PATH,
    auth: 'anonymous',
    handler: async (request, response) => {
      const started = await signInFor(request)
      if (started === undefined) {
        refuse(response, 503, 'issuer_unreachable')
        return
      }
      redirect(response, started.start().authorizeUrl)
    },
  }), 'aishell-oidc: sign-in route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: CALLBACK_PATH,
    auth: 'anonymous',
    handler: async (request, response) => {
      const started = await signInFor(request)
      if (started === undefined) {
        refuse(response, 503, 'issuer_unreachable')
        return
      }
      const url = new URL(request.url ?? '/', 'http://dsh.invalid')
      const finished = await started.finish(url.searchParams)
      if (!finished.ok) {
        // 401: the person is not signed in, and the page says why. A 5xx would
        // claim this server broke, and every one of these is the issuer's or
        // the person's answer.
        refuse(response, 401, finished.error, finished.description)
        return
      }
      const session = finished.session
      const id = sessionId(session.subject, session.expiresAt)
      const value = encodeSession(session, id, key)
      // Back to the application's root. The redirect that started this carried
      // no `next` parameter: the login here replaces access to the whole
      // application, so every path a person could have asked for is behind the
      // same door they have now opened.
      redirect(response, '/', sessionCookieHeader(value, session.expiresAt, ctx.webServer.protocol === 'https:'))
    },
  }), 'aishell-oidc: callback route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: SIGN_OUT_PATH,
    auth: 'anonymous',
    handler: async (request, response) => {
      const value = readCookie(cookieHeader(request.headers), SESSION_COOKIE)
      const decoded = value === undefined ? undefined : decodeSession(value, key, Date.now())
      if (decoded !== undefined) {
        const held = peers.get(decoded.peerId)
        peers.delete(decoded.peerId)
        if (held !== undefined) await held.dispose()
      }
      // **Nothing is awaited here, and that is deliberate.** A sign-out is the one
// request a person makes when they want to stop being signed in; waiting on a
// discovery fetch that happens to be in flight — up to ten seconds — would
// hold the redirect behind a network round trip that cannot change the answer.
// The flow is only asked whether it has a pending authorization to drop, and a
// flow still being built has none.
      const origin = originOf(request, ctx.webServer.protocol)
      if (origin !== undefined) flows.get(origin)?.cancel()
      current = undefined
      const protocol = ctx.webServer.protocol
      const endSession = config.endSessionOnSignOut ? endSessions.get(origin ?? '') : undefined
      const target = endSession === undefined || origin === undefined
        ? '/'
        : (() => {
          const url = new URL(endSession)
          url.searchParams.set('post_logout_redirect_uri', `${origin}/`)
          return url.href
        })()
      redirect(response, target, clearedCookieHeader(protocol === 'https:'))
    },
  }), 'aishell-oidc: sign-out route')

  // The service the audit trail reads. It answers for the person whose request
  // is being served — the most recent verified cookie — which is what a
  // request-scoped actor means in every other surface here.
  //
  // Constructed for its provider side effect: extending `Service` registers the
  // instance as `ctx.oidc`, and the constructor's arguments are the reader.
  //
  // The disposer is the context's: Cordis withdraws a service when the fiber
  // that provided it unloads, which is the same fiber this effect belongs to.
  void new Oidc(ctx, () => current)
}

export type { Session } from './session.ts'