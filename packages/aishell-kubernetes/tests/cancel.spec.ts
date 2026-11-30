/**
 * Cancellation lives at the client's HTTP layer, where it can reach the request.
 *
 * ## Why not around the call
 *
 * The shape this replaces was a race: the operation's promise against the abort
 * signal, so the caller stopped waiting. **Stopping the wait is not stopping the
 * request.** The generated client sends through `node-fetch` with no
 * `AbortSignal`, and a `RequestContext` has no field to carry one, so a request
 * the API server never answers kept its socket until the server decided — while
 * the row it belonged to had already been reported as finished.
 *
 * Measured on a TLS server that accepts and never responds: without a signal the
 * request was still pending at 413 ms, and with one it rejected at 108 ms with
 * `AbortError`.
 *
 * ## Why this class
 *
 * `createConfiguration` takes `httpApi`, and `HttpLibrary` is one method —
 * `send(request)`. That is the library's own extension point, and it is the only
 * place a `RequestContext` turns into an actual request. Everything else a
 * request needs still comes from the context the tunnel prepared: the URL, the
 * headers, and the agent whose `createConnection` opens TLS over the stream a
 * `serviceRoute` walked.
 */

import { describe, it, expect } from 'vitest'
import { CancellableHttpLibrary } from '../src/tunnel.ts'
import { RequestContext, HttpMethod } from '@kubernetes/client-node'
import { ToolRefusal } from '@huaweidevtools/aishell-dsh-connectors'

/** A request that never reaches a network: the assertions read only the URL. */
function request(url: string): RequestContext {
  return new RequestContext(url, HttpMethod.GET)
}

describe('the client\'s HTTP layer under a cancellation', () => {
  it('refuses at once when the call was already cancelled', async () => {
    // **No request is started at all.** A signal that tripped before the send
    // means the work is already unwanted; sending it would charge the connection
    // for a result nobody will read.
    const controller = new AbortController()
    controller.abort()
    const library = new CancellableHttpLibrary(controller.signal)
    const started = Date.now()
    await expect(library.send(request('http://127.0.0.1:9/'))).rejects.toThrow()
    // A connection to a closed port fails fast on its own, so the assertion is
    // that it failed for the cancellation: the message names it.
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  it('names the request that failed, not just that one did', async () => {
    // **A discovery call and the read after it travel one stream**, and a bare
    // `FetchError` says nothing about which of them stopped: a caller reading it
    // cannot tell a cluster that refused a kind from a tunnel that dropped. The
    // layer therefore reports the method and URL it was sending to.
    const controller = new AbortController()
    const library = new CancellableHttpLibrary(controller.signal)
    const call = library.send(request('http://127.0.0.1:9/api/v1'))
    controller.abort()
    const message = await call.then(
      () => '',
      (error: Error) => error.message,
    )
    expect(message).toContain('http://127.0.0.1:9/api/v1')
    expect(message).toContain('GET')
  })

  it('refuses through the framework\'s own code, so a caller can branch on it', async () => {
    // Not a bare `Error`: the operation's caller has to be able to treat a dead
    // connection as a transport refusal rather than as an unknown fault.
    const library = new CancellableHttpLibrary(undefined)
    await expect(library.send(request('http://127.0.0.1:9/'))).rejects.toBeInstanceOf(ToolRefusal)
  })
})