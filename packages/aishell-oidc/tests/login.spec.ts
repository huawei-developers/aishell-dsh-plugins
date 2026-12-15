/**
 * What the login actually buys: every request the browser makes afterwards.
 *
 * ## The claim this pins
 *
 * "Signed in" has to mean more than a page that drew. DSH admits a request by
 * asking `connection.authentication`, which tries its registrations in order
 * and takes the first that answers with a Peer. This package registers a
 * verifier there, so a browser holding its cookie reaches a Peer. Every
 * request the framework admits through that registry — the API bridge, the
 * exact fetch routes, the index page — then reaches it as the owner.
 *
 * ## Why the unauthenticated half is asserted too
 *
 * A verifier that answered with a Peer for *every* request would pass the
 * first half and be a login that admits anybody. The absent cookie, the
 * foreign cookie and the expired cookie each have to fall through, so an AI
 * Shell that keeps the launch token still works with this plugin mounted.
 *
 * The plugin is mounted for real, over a stub registry and a stub web server:
 * what is under test is the registration and the answer it gives, not the
 * framework's dispatch, which the upstream's own suite covers.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { PeerScope } from '@deepseek-ai/dsh-client-connection'
import { createCredentialsStore } from '@huaweidevtools/aishell-dsh-credentials-store'
import { apply, Config, inject, name, SESSION_COOKIE } from '../src/index.ts'
import { encodeSession, signingKeyAccount, type Session } from '../src/session.ts'

/** What one mounted plugin left behind, so a test can ask it questions. */
interface Mounted {
  readonly verifier: ((request: Record<string, unknown>) => PeerScope | undefined) | undefined
  readonly routes: ReadonlyMap<string, { readonly handler: (request: unknown, response: unknown) => unknown }>
  readonly peers: readonly string[]
  /** How many `webserver/request` listeners the plugin registered. */
  readonly requestListeners: number
  /** The context the plugin was mounted on, so a test can drive its waterfall. */
  readonly ctx: Context
}

const ISSUER = 'https://login.example.test'

/**
 * Mount the plugin over stubs.
 *
 * The credential store is the real one and is redirected by `vitest.setup.ts`
 * into a temp directory, so the signing key this creates is the test process's
 * own and never the developer's.
 */
async function mount(overrides: { readonly sessionHours?: number } = {}): Promise<Mounted> {
  const verifiers: ((request: Record<string, unknown>) => PeerScope | undefined)[] = []
  const routes = new Map<string, { readonly handler: (request: unknown, response: unknown) => unknown }>()
  const peers: string[] = []
  const ctx = new Context()
  // **The waterfall is how the callback is reached.** Cordis dispatches
  // `webserver/request` listeners on the context itself, so the count is read
  // off the real event registry rather than from a stub.
  let requestListeners = 0
  const on = ctx.on.bind(ctx) as (...args: unknown[]) => unknown
  ctx.on = ((...args: unknown[]) => {
    if (args[0] === 'webserver/request') requestListeners += 1
    return on(...args)
  }) as typeof ctx.on
  // The three services the plugin injects, provided before it activates: a
  // real Cordis context would have them from the composed profile.
  const authentication = {
    register(provider: { authenticate: (request: Record<string, unknown>) => PeerScope | undefined }) {
      verifiers.push(provider.authenticate)
      return () => { verifiers.length = 0 }
    },
  }
  ctx.provide('connection.authentication', authentication as never)
  ctx.provide('webServer', {
    protocol: 'https:',
    getOrigin: () => 'https://aishell.example.test',
    register(route: { kind: string; path: string; handler: (request: unknown, response: unknown) => unknown }) {
      routes.set(route.path, { handler: route.handler })
      return () => { routes.delete(route.path) }
    },
  } as never)
  ctx.provide('connection', {
    authentication,
    createPeer(options: { principal: { kind: string } }) {
      peers.push(options.principal.kind)
      const peer = {
        id: `peer-${String(peers.length)}`,
        principal: options.principal,
        signal: new AbortController().signal,
        interactions: 'answer',
        ctx: { effect: () => () => {} },
        dispose: async () => {},
      } as unknown as PeerScope
      return peer
    },
  } as never)
  // **Resolved through the real schema, not hand-built.** `apply` reads plain
  // fields; a `Config` that left any of them `.volatile()` would hand it a
  // wrapper object instead, and a hand-built fixture here would never notice.
  // The loader resolves the schema the same way before it calls `apply`.
  await apply(ctx, Config({
    issuerUrl: ISSUER,
    ...(overrides.sessionHours === undefined ? {} : { sessionHours: overrides.sessionHours }),
  }))
  return { verifier: verifiers[0], routes, peers, requestListeners, ctx }
}

/**
 * The signing key the mount created, read back through the store.
 *
 * The plugin writes it under a name derived from the issuer, into the same
 * credential store every other secret here uses — which `vitest.setup.ts` has
 * redirected into a temp directory, so this reads the test process's own key
 * and never the developer's.
 */
function keyFor(issuer: string): Buffer {
  const stored = createCredentialsStore().get(signingKeyAccount(issuer))
  if (stored === undefined) throw new Error('the mount created no signing key')
  return Buffer.from(stored, 'base64')
}

const session: Session = { subject: 'person-1', issuer: ISSUER, expiresAt: Date.now() + 60_000 }

function request(cookie?: string): Record<string, unknown> {
  return { headers: new Headers(cookie === undefined ? {} : { cookie }) }
}

describe('the plugin as mounted', () => {
  it('is named and declares the services it needs to replace a login', async () => {
    const mounted = await mount()
    expect(name).toBe('aishell-oidc')
    // The registry it registers in, the handle it creates Peers through, and
    // the server its routes go on: all three, or the plugin must not activate.
    expect(inject).toEqual(['connection', 'connection.authentication', 'webServer'])
    expect(mounted.verifier).toBeDefined()
  })

  it('admits a browser holding a cookie this process signed', async () => {
    const mounted = await mount()
    const value = encodeSession(session, 'peer-1', keyFor(ISSUER))
    const peer = mounted.verifier!(request(`${SESSION_COOKIE}=${value}`))
    expect(peer).toBeDefined()
    // The login replaced *who the browser is*; the principal is still the
    // person this Host belongs to, which is what the authorization layer reads.
    expect(mounted.peers).toEqual(['owner'])
  })

  it('answers the same Peer for every request of one session', async () => {
    const mounted = await mount()
    const value = encodeSession(session, 'peer-1', keyFor(ISSUER))
    const first = mounted.verifier!(request(`${SESSION_COOKIE}=${value}`))
    const second = mounted.verifier!(request(`${SESSION_COOKIE}=${value}`))
    // A fresh Peer per request would drop every registration the previous
    // request made on it; the session is one party, not one request.
    expect(first?.id).toBe(second?.id)
    expect(mounted.peers).toEqual(['owner'])
  })

  it('falls through when the browser holds no cookie', async () => {
    const mounted = await mount()
    expect(mounted.verifier!(request())).toBeUndefined()
    expect(mounted.peers).toEqual([])
  })

  it('falls through for a cookie this process did not sign', async () => {
    const mounted = await mount()
    const foreign = encodeSession(session, 'peer-1', Buffer.alloc(32, 77))
    expect(mounted.verifier!(request(`${SESSION_COOKIE}=${foreign}`))).toBeUndefined()
    expect(mounted.peers).toEqual([])
  })

  it('falls through for a cookie whose lifetime ended', async () => {
    const mounted = await mount()
    const stale = encodeSession({ ...session, expiresAt: Date.now() - 1 }, 'peer-1', keyFor(ISSUER))
    expect(mounted.verifier!(request(`${SESSION_COOKIE}=${stale}`))).toBeUndefined()
  })

  it('mounts no routes at all, and answers all three endpoints on the waterfall', async () => {
    const mounted = await mount()
    // **Not one route, and that is the point.** Every endpoint this plugin owns
    // lies on one navigation chain the browser labels cross-site — the issuer's
    // redirect to the callback, the callback's redirect to the root, and the
    // root's redirect to sign-in. Connection's trust fence refuses a cross-site
    // request before any route is matched, and `auth: 'anonymous'` does not
    // exempt a route. The waterfall runs ahead of that fence.
    expect([...mounted.routes.keys()]).toEqual([])
    expect(mounted.requestListeners).toBeGreaterThan(0)
  })
})
/** Drive one request through the plugin's listeners, as the web server does. */
async function dispatch(
  ctx: Context,
  url: string,
  method = 'GET',
): Promise<{
  readonly next: boolean
  readonly status: number | undefined
  readonly cookie: string | undefined
  readonly location: string | undefined
}> {
  let next = false
  let status: number | undefined
  let cookie: string | undefined
  let location: string | undefined
  const response = {
    writeHead(code: number, headers: Record<string, string> = {}) {
      status = code
      cookie = headers['set-cookie']
      location = headers.location
      return response
    },
    end() {},
  }
  // The listeners read only the method, the URL and the headers, so a
  // structural stand-in is what the dispatch needs; the real carrier supplies
  // a full `IncomingMessage`.
  await ctx.waterfall(
    'webserver/request',
    { method, url, headers: { host: '127.0.0.1:3080' } } as never,
    response as never,
    async () => { next = true },
  )
  return { next, status, cookie, location }
}

/**
 * The waterfall is the seam the callback arrives on.
 *
 * ## The defect this pins
 *
 * The issuer redirects the browser from its own origin, so the navigation
 * carries `Sec-Fetch-Site: cross-site`. Connection's trust fence refuses that
 * before any route is matched, and `auth: 'anonymous'` does not exempt a route
 * — the fence runs ahead of the policy. A callback registered as a route is
 * therefore a 403 on every real sign-in, which is exactly what happened.
 *
 * The waterfall runs ahead of dispatch, so a listener that answers there never
 * reaches the fence. What this pins is that the listener acts on the callback's
 * own path and passes everything else through: a plugin that swallowed every
 * request would be a much worse bug than the one it fixed.
 */
describe('the request waterfall the callback rides on', () => {
  it('passes a request for any other path through', async () => {
    const mounted = await mount()
    const outcome = await dispatch(mounted.ctx, '/api/session/list')
    expect(outcome.next).toBe(true)
    expect(outcome.status).toBeUndefined()
  })

  it('takes over the callback path and answers it, without passing it on', async () => {
    const mounted = await mount()
    // The answer is a refusal either way — no authorization was started, and
    // this fixture has no reachable issuer — but which refusal it is depends on
    // discovery. What matters here is the seam: the request is answered by this
    // plugin and never reaches the trust fence, which would have refused it as
    // cross-site before any route ran.
    const outcome = await dispatch(mounted.ctx, '/aishell/oidc/callback?code=x&state=y')
    expect(outcome.next).toBe(false)
    expect(outcome.status).toBeGreaterThanOrEqual(400)
  })

  it('answers a non-GET on the callback path with 405, without asking the flow', async () => {
    const mounted = await mount()
    const outcome = await dispatch(mounted.ctx, '/aishell/oidc/callback', 'POST')
    expect(outcome.next).toBe(false)
    expect(outcome.status).toBe(405)
  })
})
