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
import { CALLBACK_PATH, SIGN_IN_PATH, SIGN_OUT_PATH, refreshAccessToken, TokenRequestError } from './protocol.ts'
import {
  SESSION_COOKIE,
  accessTokenAccount,
  clearedCookieHeader,
  decodeSession,
  encodeSession,
  readCookie,
  sessionCookieHeader,
  signingKeyAccount,
  type StoredAccessToken,
} from './session.ts'
import { Oidc, type AccessToken } from './service.ts'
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
 * for is created through that service. `webServer` is the server whose request
 * path carries the sign-in, the callback and the sign-out.
 *
 * Without every one of them there is no login to replace and no surface to
 * replace it on, so the plugin does not activate: a composition that keeps the
 * framework's own authentication is the operator's choice, not a failure.
 */
export const inject = ['connection', 'connection.authentication', 'webServer']

/** Settings schema for this entry. */
export interface Config {
  /** The issuer identifier. Defaults to the product's own provider. */
  issuerUrl: string
  /** The client this AI Shell registered with the issuer. */
  clientId: string
  /**
   * The scopes to ask for; `openid` is always included.
   *
   * `offline_access` is in the default because a bearer token for the issuer's
   * other services has to be renewable: without it the issuer grants no refresh
   * token and `accessToken()` starts answering `undefined` an hour after the
   * person signed in.
   */
  scope: string
  /** Whether a sign-out also ends the session at the issuer. */
  endSessionOnSignOut: boolean
  /** How many hours one signed-in session lasts. */
  sessionHours: number
}

/**
 * Settings schema for this entry.
 *
 * **None of these is `.volatile()`, and that is the honest choice.** A volatile
 * field is updated in place without remounting the plugin, which is right for a
 * value read per call — an upstream URL, a timeout. Every field here is read
 * once, at mount, and each one bakes into something that cannot be swapped
 * underneath a live session:
 *
 * - `issuerUrl` decides the signing-key account and the discovery object.
 * - `clientId` and `scope` are baked into a flow whose callback may already be
 *   in flight at the issuer.
 * - `sessionHours` bounds every cookie this process has handed out.
 *
 * A plain field remounts the plugin when it changes, which is exactly the
 * behaviour wanted: the old cookies become unverifiable, everybody signs in
 * again, and no session outlives the configuration that issued it.
 */
export const Config = z.object({
  issuerUrl: z.string().default(DEFAULT_ISSUER_URL),
  clientId: z.string().default('aishell-dsh'),
  scope: z.string().default('openid email profile offline_access'),
  endSessionOnSignOut: z.boolean().default(true),
  sessionHours: z.number().step(1).min(1).max(168).default(12),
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
  // Bounded because the description can carry a value the issuer put on the
  // wire — an `iss` from an ID token, a status line from the token endpoint —
  // and a page is not the place to render whatever length that turns out to be.
  // The escaping that makes it safe inside HTML is applied when the page is
  // assembled below.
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
 * Answer the sign-in, callback and sign-out paths, register the verifier, and
 * provide `ctx.oidc`.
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
   * Kept apart from the in-flight builds because the two answer different
   * questions: a built flow can be asked something, which a sign-out does, and
   * a build that has not resolved cannot be asked anything.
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
   * The stored bearer token, as it sits between calls.
   *
   * Read and written through the credential store rather than a field: the
   * token outlives the process, and a restart must not lose the one thing a
   * renewal needs. `undefined` from a read means either "never stored" or
   * "stored but unreadable", and both mean the same to a caller.
   */
  const readStored = (): StoredAccessToken | undefined => {
    let raw: string | undefined
    try {
      raw = credentials.get(accessTokenAccount(issuer))
    } catch {
      return undefined
    }
    if (raw === undefined) return undefined
    try {
      const parsed = JSON.parse(raw) as StoredAccessToken
      return typeof parsed.token === 'string' && parsed.token.length > 0 ? parsed : undefined
    } catch {
      return undefined
    }
  }

  const writeStored = (value: StoredAccessToken | undefined): void => {
    try {
      if (value === undefined) {
        credentials.delete(accessTokenAccount(issuer))
        return
      }
      credentials.set(accessTokenAccount(issuer), JSON.stringify(value))
    } catch {
      // A store that refused the write leaves the previous value in place. The
      // caller still receives the token it asked for; only the next read pays.
    }
  }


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

  /**
   * This plugin's own paths, answered on the request waterfall.
   *
   * ## Why none of them is a route
   *
   * Connection's trust fence refuses `Sec-Fetch-Site: cross-site` before any
   * route is matched, and `auth: 'anonymous'` does not exempt a route — the
   * fence is applied ahead of the policy. The waterfall runs *before* dispatch,
   * so a listener here never reaches it.
   *
   * **All of them have to be here, and the reason is a chain rather than any
   * single endpoint.** The issuer redirects the browser to the
   * callback from its own origin; the callback answers with a redirect to the
   * application's root; and that root, with no session yet, answers with a
   * redirect to sign-in. The browser labels the whole navigation cross-site, so
   * sign-in — reached only through that chain — is refused as well when it is a
   * route. Sign-out is on the same chain for the same reason: it is reached
   * from a page the issuer's navigation led to.
   *
   * ## The page request
   *
   * **Left to the framework.** A page request with no session of ours is still a
   * request the chain of providers has to be asked about: sign-in is one provider
   * among however many the deployment mounted, and a host or launch token beside
   * it may admit the browser without anybody signing in. Redirecting here decided
   * that question before the chain ran, which is how mounting this plugin
   * replaced a working page with a login wall.
   *
   * The sign-in path is therefore reached by asking for it, and an application
   * that wants a login before its first screen links to it.
   *
   * The cookie is *read* inside the verifier, not admitted: the registry creates
   * this request's Peer as a side effect of verifying, and the request is about
   * to be dispatched, where the framework asks the registry itself.
   *
   * ## Every other path is left alone
   *
   * `next()` is called for anything not named here, so the framework's own
   * routes — and its fence in front of them — behave exactly as they did before
   * this plugin was mounted.
   */
  ctx.on('webserver/request', async (request, response, next) => {
    const url = new URL(request.url ?? '/', 'http://dsh.invalid')
    const method = request.method ?? 'GET'

    if (url.pathname === SIGN_IN_PATH) {
      if (method !== 'GET') {
        response.writeHead(405, { 'cache-control': 'no-store', allow: 'GET' }).end()
        return
      }
      const started = await signInFor(request)
      if (started === undefined) {
        refuse(response, 503, 'issuer_unreachable')
        return
      }
      redirect(response, started.start().authorizeUrl)
      return
    }

    if (url.pathname === CALLBACK_PATH) {
      if (method !== 'GET') {
        response.writeHead(405, { 'cache-control': 'no-store', allow: 'GET' }).end()
        return
      }
      const started = await signInFor(request)
      if (started === undefined) {
        refuse(response, 503, 'issuer_unreachable')
        return
      }
      const finished = await started.finish(url.searchParams)
      if (!finished.ok) {
        // **Logged, because the page cannot carry the reason.** The person sees
        // "Sign-in failed (state_mismatch)" and nothing more; why it mismatched —
        // a restart between the halves of the flow, a callback that reached
        // a different port — is only visible in the operator's log.
        ctx.logger('aishell-oidc').warn(
          `callback refused: ${finished.error}${finished.description === undefined ? '' : ` (${finished.description})`}`,
        )
        // 401: the person is not signed in, and the page says why. A 5xx would
        // claim this server broke, and every one of these is the issuer's or
        // the person's answer.
        refuse(response, 401, finished.error, finished.description)
        return
      }
      const session = finished.session
      const id = sessionId(session.subject, session.expiresAt)
      const value = encodeSession(session, id, key)
      ctx.logger('aishell-oidc').info(`signed in as ${session.subject}`)
      // **The bearer token is stored apart from the session.** They are
      // different credentials with different audiences and lifetimes: the
      // session is what this AI Shell admits a browser with, and the token is
      // what the issuer's own services admit this AI Shell with. Only the token
      // is persisted, because it is the one that has to outlive a restart — the
      // session cookie lives on the person's browser.
      if (finished.accessToken !== undefined) {
        const stored: StoredAccessToken = {
          token: finished.accessToken.token,
          ...(finished.accessToken.expiresAt === undefined ? {} : { expiresAt: finished.accessToken.expiresAt }),
          ...(finished.refreshToken === undefined ? {} : { refreshToken: finished.refreshToken }),
        }
        try {
          credentials.set(accessTokenAccount(issuer), JSON.stringify(stored))
        } catch {
          // **A store that refused the write does not fail the sign-in.**
          // The person is signed in either way; what is lost is the ability to
          // call the issuer's other services until they sign in again. Failing
          // here would throw away a session that was already granted.
          ctx.logger('aishell-oidc').warn('the access token could not be stored')
        }
      }
      // **A page that navigates on, rather than a redirect to the root.**
      //
      // A `303 Location: /` here would be followed as part of the issuer's
      // navigation, so the request for the root still carries
      // `Sec-Fetch-Site: cross-site` — and the trust fence refuses that before
      // the application is reached. The fence is inside the framework's own
      // dispatch, which the waterfall's `next()` delegates to, so no listener
      // here can pass a cross-site request through it.
      //
      // A same-origin page that replaces its own location starts a *new*
      // navigation, labelled `same-origin`, and that one the framework admits.
      // The cookie is set on this response, which the page's own request then
      // carries — `Lax` sends it on the top-level navigation that loaded this
      // page.
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'",
        'set-cookie': sessionCookieHeader(value, session.expiresAt, ctx.webServer.protocol === 'https:'),
      })
      response.end('<!doctype html><meta charset="utf-8"><title>AI Shell</title>'
        + '<script>location.replace("/")</script>')
      return
    }

    if (url.pathname === SIGN_OUT_PATH) {
      if (method !== 'GET') {
        response.writeHead(405, { 'cache-control': 'no-store', allow: 'GET' }).end()
        return
      }
      // **A cross-site navigation is refused here, because no outer layer
      // does it.** This endpoint answers on the waterfall, so the trust fence
      // that would have refused such a request never sees it, and the cookie
      // is `SameSite=Lax` — which *does* travel on a cross-site top-level GET.
      // Without this check, any page could sign a person out with an `<img>`.
      //
      // `same-site` rather than only `same-origin`: the check is about which
      // *site* started the navigation, and a same-site one came from this
      // application.
      const site = request.headers['sec-fetch-site']
      if (site !== undefined && site !== 'same-origin' && site !== 'same-site' && site !== 'none') {
        response.writeHead(403, { 'cache-control': 'no-store' }).end()
        return
      }
      const value = readCookie(cookieHeader(request.headers), SESSION_COOKIE)
      const decoded = value === undefined ? undefined : decodeSession(value, key, Date.now())
      if (decoded !== undefined) {
        const held = peers.get(decoded.peerId)
        peers.delete(decoded.peerId)
        if (held !== undefined) await held.dispose()
      }
      // **Nothing is awaited here, and that is deliberate.** A sign-out is the one
      // request a person makes when they want to stop being signed in; waiting on
      // a discovery fetch that happens to be in flight — up to ten seconds — would
      // hold the redirect behind a network round trip that cannot change the answer.
      const origin = originOf(request, ctx.webServer.protocol)
      // **Both of these act only for the session that asked.** A request with no
      // cookie reaches this anonymous endpoint too, and it has no business
      // ending a pending authorization or clearing the actor of the person who
      // *is* signed in. There is one process-wide `current`, so an
      // unconditional clear here would let any caller strip the attribution off
      // the next record.
      if (decoded !== undefined) {
        if (origin !== undefined) flows.get(origin)?.cancel()
        current = undefined
        // **The bearer token goes with the session.** It is the credential a
        // caller presents to the issuer's other services, and a sign-out that
        // left it in the store would keep `accessToken()` answering after the
        // person asked to stop being signed in — the session would be gone
        // from this AI Shell while the token still worked everywhere else.
        writeStored(undefined)
      }
      const protocol = ctx.webServer.protocol
      const endSession = config.endSessionOnSignOut ? endSessions.get(origin ?? '') : undefined
      const target = endSession === undefined || origin === undefined
        ? '/'
        : (() => {
          const url = new URL(endSession)
          // **`client_id` is what makes `post_logout_redirect_uri` mean
          // anything.** The issuer validates the redirect only for a named
          // client; without one it falls back to its own default and this
          // parameter is silently dropped — the browser then lands wherever
          // that default points, which for a provider that configured none is
          // an empty `Location`.
          url.searchParams.set('client_id', config.clientId)
          url.searchParams.set('post_logout_redirect_uri', `${origin}/`)
          return url.href
        })()
      redirect(response, target, clearedCookieHeader(protocol === 'https:'))
      return
    }

    // **The page is the framework's to admit, not this plugin's.** An index
    // request with no session of ours is not a request that failed: sign-in is
    // one provider in a chain, and whatever provider the deployment mounted
    // beside it — a launch token, a host token — may still admit the browser.
    // Redirecting here would decide that question before the chain was asked,
    // which is how mounting this plugin turned a working page into a login wall.
    //
    // What remains this plugin's own are the sign-in, callback and sign-out
    // paths above. A person reaches sign-in by asking for it, and an application
    // that wants a login before its first screen points at that path itself.
    await next()
  })
  // The service the audit trail reads. It answers for the person whose request
  // is being served — the most recent verified cookie — which is what a
  // request-scoped actor means in every other surface here.
  //
  // Constructed for its provider side effect: extending `Service` registers the
  // instance as `ctx.oidc`, and the constructor's arguments are the reader.
  //
  // The disposer is the context's: Cordis withdraws a service when the fiber
  // that provided it unloads, which is the same fiber this effect belongs to.
  /**
   * The stored bearer token, renewed when it has expired.
   *
   * ## Why a renewal is serialized
   *
   * This issuer rotates on every refresh and treats a re-presented token as a
   * replay, revoking the whole authorisation family when it sees one. Two
   * concurrent renewals would therefore not merely race — the loser's replay
   * would end the session both callers were trying to keep. One in-flight
   * promise, shared by every caller, is the only shape that is safe against
   * that.
   *
   * ## Why an expired token with no refresh token reads as absent
   *
   * The issuer said when the token stops working. Handing it out anyway turns
   * a stale credential into a 401 from the resource server, which reads like a
   * permissions problem and sends the person looking in the wrong place.
   *
   * ## Why a token with no stated expiry is handed out rather than renewed
   *
   * The issuer is allowed to publish no `expires_in`. Guessing an expiry and
   * renewing on every call would hammer the token endpoint, and — with this
   * issuer's rotation rule — every one of those renewals is another chance to
   * trip the replay detector. Handing the token out instead costs at most one
   * 401 from the resource server, which names the real problem.
   */
  let renewing: Promise<StoredAccessToken | undefined> | undefined

  const refreshEndpoint = async (): Promise<string | undefined> => {
    try {
      return (await discovery.get()).tokenEndpoint
    } catch (error) {
      ctx.logger('aishell-oidc').warn(
        `discovery of ${issuer} failed while renewing a token: ${error instanceof Error ? error.message : String(error)}`,
      )
      return undefined
    }
  }

  const renew = async (stored: StoredAccessToken): Promise<StoredAccessToken | undefined> => {
    if (stored.refreshToken === undefined) return undefined
    const endpoint = await refreshEndpoint()
    if (endpoint === undefined) return undefined
    try {
      const renewed = await refreshAccessToken(endpoint, config.clientId, stored.refreshToken)
      const now = Date.now()
      const next: StoredAccessToken = {
        token: renewed.accessToken,
        // **The rotated token replaces the presented one.** Keeping the old
        // value would make the next renewal a replay.
        ...(renewed.refreshToken === undefined
          ? (stored.refreshToken === undefined ? {} : { refreshToken: stored.refreshToken })
          : { refreshToken: renewed.refreshToken }),
        ...(renewed.expiresIn === undefined ? {} : { expiresAt: now + renewed.expiresIn * 1000 }),
      }
      writeStored(next)
      return next
    } catch (error) {
      const said = error instanceof Error ? error.message : String(error)
      // **Whether the pair survives depends on whether the issuer answered.**
      //
      // A refusal — `invalid_grant` and the like — means the refresh token is
      // dead: it expired, the grant was revoked, or a replay already ended the
      // family. Presenting it again would fail the same way, or end whatever
      // was left, so it is dropped and the caller is told the token is gone.
      //
      // A request that never reached the issuer proves nothing about the token.
      // Dropping it there would throw away a good chain over one bad minute of
      // network, and force a sign-in that was not needed. It stays, and the
      // next call tries again.
      const refused = !(error instanceof TokenRequestError) || error.kind !== 'unreached'
      ctx.logger('aishell-oidc').warn(
        `the access token could not be renewed${refused ? '' : ' (the request never reached the issuer; keeping it)'}: ${said}`,
      )
      if (refused) writeStored(undefined)
      return undefined
    }
  }

  const readStoredToken = async (): Promise<AccessToken | undefined> => {
    const stored = readStored()
    if (stored === undefined) return undefined
    if (stored.expiresAt === undefined || stored.expiresAt > Date.now()) {
      return { token: stored.token, ...(stored.expiresAt === undefined ? {} : { expiresAt: stored.expiresAt }) }
    }
    renewing ??= renew(stored).finally(() => { renewing = undefined })
    const renewed = await renewing
    if (renewed === undefined) return undefined
    return { token: renewed.token, ...(renewed.expiresAt === undefined ? {} : { expiresAt: renewed.expiresAt }) }
  }

  void new Oidc(ctx, () => current, readStoredToken)
}

export type { Session } from './session.ts'