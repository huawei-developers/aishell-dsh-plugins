/**
 * Which RPC endpoints accept a request with no conversation.
 *
 * ## The rule this pins
 *
 * The configuration page is `main`, and its slot is `scope: 'root'` — it has no
 * conversation to name. An endpoint that files a fact about the *environment*
 * therefore has to work without a session, or the page cannot use it. The client
 * half of this contract states that in each function's doc: `No session, because
 * the roster belongs to the environment`.
 *
 * **An endpoint that demands one anyway fails in the worst shape**: the request
 * is well formed, the store is healthy, and the person reads a red line about a
 * session under a confirmation dialog that has nothing to do with sessions.
 * Measured: forgetting a roster entry from the page answered `this endpoint needs
 * the session it is acting for`.
 *
 * ## What is asserted
 *
 * Every endpoint that files environment state answers with no `session`, and one
 * that does take a session still refuses an invented name.
 */

import { describe, it, expect } from 'vitest'
import { ConnectorsService } from '../src/service.ts'
import { endpointsFor } from '../src/rpc.ts'

/** The roster entry the removal cases act on. */
const entry = { kind: 'pod', id: 'redis-0', namespace: 'default' }

/** What the store holds, as the endpoints read it. */
const target = {
  label: 'k3s',
  kind: 'kubernetes',
  resources: [entry],
  route: [],
  serviceRoute: [],
}

/** A framework over a store that holds one target and one roster entry. */
function framework(): ConnectorsService {
  return new ConnectorsService({
    readCredential: () => undefined,
    writeCredential: () => true,
    deleteCredential: () => {},
    store: {
      get: (label: string) => (label === target.label ? (target as never) : undefined),
      all: () => [target as never],
      roster: () => [entry as never],
      put: () => {},
      file: () => {},
      remove: () => {},
      removeResource: () => {},
    } as never,
    hasSession: (session: string) => session === 'live',
  } as never)
}

describe('an endpoint that files environment state', () => {
  it('removes a roster entry with no session', async () => {
    // The configuration page's own case: no conversation exists to name.
    const endpoint = endpointsFor(framework())['resource/remove']
    expect(endpoint).toBeDefined()
    if (endpoint === undefined) return
    const answer = await endpoint({ target: 'k3s', id: 'redis-0', namespace: 'default', kind: 'pod' })
    // An envelope rather than a throw proves the endpoint ran: a session
    // requirement would have refused before reaching the removal.
    expect(answer).toMatchObject({ hops: expect.any(Array) })
  })

  it('still checks a session that was named', async () => {
    // Optional is not unchecked: an invented name is refused exactly as a
    // session-required endpoint refuses it.
    const endpoint = endpointsFor(framework())['resource/remove']
    if (endpoint === undefined) return
    await expect(endpoint({
      target: 'k3s', id: 'redis-0', namespace: 'default', kind: 'pod', session: 'invented',
    })).rejects.toThrow(/no conversation named/u)
  })
})