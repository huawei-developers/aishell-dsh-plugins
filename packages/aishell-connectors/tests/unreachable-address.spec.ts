/**
 * What a failed dial says, when the roster knows something the dial does not.
 *
 * ## The two situations one sentence used to cover
 *
 * `NO_TRANSPORT` means the address is right and the path is not. That is true of
 * both of these, and they have opposite repairs:
 *
 *   - **A server whose only reported address is its VPC one.** Dialling it from
 *     outside the VPC can never work, so another attempt is the one thing that
 *     cannot help. The answer is a route into that network.
 *   - **A server with no address facts at all.** Then the network genuinely is
 *     the question, and the plain refusal is the honest answer.
 *
 * Measured, the second reading was applied to the first case: an account whose
 * listings reported only `172.16.x` addresses left a caller retrying a dial that
 * had no way to succeed.
 *
 * ## Why the probe is a closed local port
 *
 * The refusal has to come from a real dial, and a closed port on the loopback
 * address fails the same way an unreachable host does without depending on any
 * network being up. What is asserted is the message, not the platform's code.
 */

import { describe, it, expect } from 'vitest'
import { ConnectorsService, type ServiceDeps } from '../src/service.ts'
import { HandleRegistry } from '../src/registry.ts'
import { directConnector } from '../src/direct.ts'
import type { Connector, ResourceRecord } from '../src/types.ts'

/**
 * A closed loopback port used as the dial target.
 *
 * **The address has to be the one the message names**, because that is the
 * discriminator the annotation uses: a refusal is rewritten only when it reports
 * failing on this resource's own address. So the entry's endpoint and its
 * `privateHost` are the same string, which is the real shape too — an
 * enumeration records the address it reports, and a connection dials that
 * address.
 */
const CLOSED = { host: '127.0.0.1', port: 1 }

/** An environment holding one machine, with the facts the test states. */
function machine(facts?: Readonly<Record<string, unknown>>): ResourceRecord {
  return {
    kind: 'ecs',
    id: 'grape-master-001',
    endpoint: CLOSED,
    // The same address the dial used, which is what a real roster holds.
    ...(facts === undefined ? {} : { facts: { ...facts, privateHost: CLOSED.host } }),
  }
}

/** A service over one environment holding `resources`. */
function make(resources: readonly ResourceRecord[]): ConnectorsService {
  const rows = [{ label: 'cloud', kind: 'ecs', resources: [...resources], route: [], serviceRoute: [] }]
  const deps: ServiceDeps = {
    readCredential: () => ({}),
    writeCredential: () => true,
    deleteCredential: () => {},
    store: {
      get: (label: string) => rows.find(row => row.label === label) as never,
      all: () => rows as never,
      roster: (label: string) => rows.find(row => row.label === label)?.resources ?? [],
      put: () => {},
      file: () => {},
      remove: () => {},
    } as never,
    hasSession: () => true,
  }
  const service = new ConnectorsService(deps, new HandleRegistry(), 'readOnly')
  ;(service as unknown as { registerConnector: (c: Connector<unknown>) => () => void })
    .registerConnector(directConnector as Connector<unknown>)
  return service
}

/** The refusal one connection attempt produced, as its message. */
async function refusal(service: ConnectorsService, id = 'grape-master-001'): Promise<string> {
  try {
    await service.openChannel('cloud', { kind: 'ecs', id })
    throw new Error('the connection was expected to fail')
  } catch (error) {
    return (error as { message?: string }).message ?? String(error)
  }
}

describe('a dial that fails for a private-only address', () => {
  it('names the private address and says the repair is a route, not a retry', async () => {
    const message = await refusal(make([machine({
      addresses: ['172.16.2.31'],
    })]))
    expect(message).toMatch(/only the private address/)
    // The address the entry reports is the address the message names, so a caller
    // can tell which dial failed.
    expect(message).toMatch(/127\.0\.0\.1/)
    expect(message).toMatch(/targets_route/)
    // The sentence that stops the retry loop.
    expect(message).toMatch(/not another dial/)
  })

  it('leaves a plain refusal when the server also has a public address', async () => {
    // A public address would have been the one dialled, so the private one is
    // not the explanation — saying it was would mislead in the other direction.
    const message = await refusal(make([machine({
      privateHost: '172.16.2.31',
      publicHost: '1.92.126.251',
    })]))
    expect(message).not.toMatch(/only the private address/)
  })

  it('leaves a plain refusal when the roster recorded no addresses', async () => {
    // Nothing was enumerated about where this host lives, so the network is
    // genuinely the question and the message must not invent a classification.
    const message = await refusal(make([machine()]))
    expect(message).not.toMatch(/only the private address/)
  })

  it('does not rewrite a NO_TRANSPORT that is not about this address', async () => {
    // **The code is shared by eight producers.** A route with no hop and a
    // protocol with no connector both raise `NO_TRANSPORT`, and telling a caller
    // "this address is private" when the fault is a missing connector sends it
    // looking in the wrong place. The discriminator is that a dial failure names
    // the address, so a refusal with the same code and a different subject keeps
    // its own message.
    //
    // This entry has the private-address facts and **no endpoint**, so nothing is
    // dialled: the refusal comes from the walk and names no address.
    const factsOnly = make([{ kind: 'ecs', id: 'grape-worker-002', facts: { privateHost: '172.16.2.31' } }])
    const message = await refusal(factsOnly, 'grape-worker-002')
    expect(message).not.toMatch(/only the private address/)
    expect(message).toMatch(/grape-worker-002/)
  })
})