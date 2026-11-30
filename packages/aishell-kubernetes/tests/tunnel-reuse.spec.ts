/**
 * One stream carries one TLS connection, so a second request reuses it.
 *
 * ## The failure this pins
 *
 * `TunnelAgent.createConnection` opens TLS **over the forwarded stream**, not
 * over a fresh socket. With connections not reused, every request opened another
 * TLS layer on that same stream: two layers read one byte stream, race for its
 * frames, and one of them never completes.
 *
 * Measured on a cluster whose network, credential and certificate were all
 * confirmed working — the same kubeconfig answering `kubectl get node` from
 * inside the network: `list_pods`, which issues one API request, answered; `get`,
 * which issues a discovery request and then the read itself, never produced a
 * result, and the only diagnostic printed was a `TLS ServerName` deprecation
 * notice.
 *
 * ## What is asserted, and what is not
 *
 * The constructor's options, because they are the whole contract: `keepAlive`
 * is what makes `https.Agent` hold a socket for the next request, and
 * `maxSockets: 1` says a second concurrent connection is not available either —
 * the stream could not carry one.
 *
 * A test that drove two real requests through this agent would need a TLS server
 * whose socket arrives on a stream, which is the tunnel itself; asserting the
 * options is the part that can be checked without recreating one.
 */

import { describe, it, expect } from 'vitest'
import { PassThrough } from 'node:stream'
import { TunnelAgent, tunnelMiddleware, type TunnelledServer } from '../src/tunnel.ts'

/** What TLS is told it is talking to; the handshake never runs here. */
const SERVER: TunnelledServer = { host: '127.0.0.1', port: 6443, skipTlsVerify: true }

/** The options the agent was constructed with. */
function optionsOf(agent: TunnelAgent): { readonly keepAlive?: boolean; readonly maxSockets?: number } {
  return (agent as unknown as { options: { keepAlive?: boolean; maxSockets?: number } }).options
}

describe('the tunnel agent', () => {
  it('reuses its connection rather than opening a second TLS layer', () => {
    // Without this the second request for a `get` — the discovery call, then the
    // read — puts a fresh TLS layer on a stream the first one is still reading.
    expect(optionsOf(new TunnelAgent(new PassThrough(), SERVER)).keepAlive).toBe(true)
  })

  it('holds one connection, which is all the stream can carry', () => {
    // A forwarded channel is one TCP flow. Two concurrent sockets would race for
    // the same bytes, which is the same fault reached by another road.
    expect(optionsOf(new TunnelAgent(new PassThrough(), SERVER)).maxSockets).toBe(1)
  })

  it('opens its handshake over the stream it was given', () => {
    // The mechanism: the forwarded channel is the only route to the API server,
    // so a connection opened anywhere else would not reach it.
    const stream = new PassThrough()
    const agent = new TunnelAgent(stream, SERVER)
    expect((agent as unknown as { stream: PassThrough }).stream).toBe(stream)
  })
  it('hands every request the same agent, not a fresh one', async () => {
    // **An agent is a connection pool, and a new one has nothing in it.** Building
    // one per request therefore reuses nothing: each request opens its own TLS
    // over the forwarded stream, and the second reads the first's bytes — the
    // `ssl3_read_bytes:unexpected message` a two-request operation reports.
    const middleware = tunnelMiddleware(new PassThrough(), SERVER)
    const seen: unknown[] = []
    const context = { setAgent: (agent: unknown) => { seen.push(agent) } }
    await middleware.pre(context)
    await middleware.pre(context)
    expect(seen).toHaveLength(2)
    // The same object both times: one pool, so the connection the first request
    // opened is the one the second finds.
    expect(seen[0]).toBe(seen[1])
  })
})
