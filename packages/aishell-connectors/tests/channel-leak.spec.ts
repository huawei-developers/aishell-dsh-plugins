/**
 * A channel that fails to open must release what the walk already opened.
 *
 * ## The defect this pins
 *
 * `openChannel` walks the route first and gets back `opened` — the live edges,
 * in opening order. Everything after that either produces a handle or has to
 * release them, and the failures in between are ordinary refusals:
 *
 *   - no transport produced a stream (`NO_TRANSPORT`),
 *   - the resource has no credential of its own (`NO_CREDENTIAL`),
 *   - the protocol connector's `connectStream` refuses the credential.
 *
 * Before the guard was added those three sat between the walk and
 * `registry.add` with no `try` around them, so the edges the walk had just
 * opened stayed open with **no handle id for anyone to close them** — a wrong
 * password behind a private cluster leaked the SSH connection and its
 * port-forward on every retry.
 *
 * The test drives the third case because it is the one a person hits: the walk
 * succeeds, and the protocol layer refuses.
 */

import { describe, it, expect } from 'vitest'
import { ConnectorsService, type ServiceDeps } from '../src/service.ts'
import { withScope } from '../src/call.ts'
import type { Connector } from '../src/types.ts'

/** A target with one resource, reached through one hop. */
const target = {
  label: 'cluster',
  kind: 'k8s',
  resources: [{ kind: 'mysql', id: 'db-0', protocol: 'mysql' }],
  route: [],
  serviceRoute: [],
}

/** Counts the closes that actually happened. */
const closes: string[] = []

/** A duplex that records its own close. */
function countedStream(name: string) {
  return {
    name,
    end() { closes.push(name) },
    destroy() { closes.push(name) },
    on() { return this },
    once() { return this },
    off() { return this },
    emit() { return true },
    write() { return true },
  }
}

/** The transport edge: opens a stream, and records its own close. */
const transport: Connector<unknown> = {
  kind: 'k8s',
  label: { en: 'Kubernetes' },
  // A fixture row needs no drawing; the contract requires one.
  icon: { paths: [], description: { en: 'x' } },
  enrollment: [{ method: 'none' }],
  parse: () => ({ ok: true, auth: {} }),
  describe: () => ({ method: 'none', label: { en: 'Kubernetes' }, identity: { id: 'k8s' } }),
  connect: async () => ({
    // The edge's socket: what the walk hands the next hop, and what the guard
    // has to release when a later step refuses.
    stream: countedStream('edge') as never,
    ops: [],
    credential: 'none',
    run: async () => ({}),
    close: async () => { closes.push('edge') },
  }),
}

/** The protocol edge: its `connectStream` refuses, which is the failure under test. */
const protocol: Connector<unknown> = {
  protocol: 'mysql',
  label: { en: 'MySQL' },
  icon: { paths: [], description: { en: 'x' } },
  enrollment: [{ method: 'form', schema: {} as never }],
  parse: () => ({ ok: true, auth: { password: 'x' } as never }),
  describe: () => ({ method: 'none', label: { en: 'MySQL' }, identity: { id: 'mysql' } }),
  connectStream: async () => { throw new Error('CREDENTIAL_REJECTED: the password was refused') },
}

/** Build the service over those two connectors and the one target. */
function make(): ConnectorsService {
  const deps: ServiceDeps = {
    readCredential: (scope) => (scope.resource === undefined ? { password: 'target' } : { password: 'wrong' }),
    writeCredential: () => true,
    deleteCredential: () => {},
    store: {
      get: (label: string) => (label === target.label ? (target as never) : undefined),
      all: () => [target as never],
      roster: () => [target.resources[0] as never],
      put: () => {},
      file: () => {},
      remove: () => {},
    } as never,
    hasSession: () => true,
  }
  const service = new ConnectorsService(deps)
  service.registerConnector(transport)
  service.registerConnector(protocol)
  return service
}

describe('opening a channel that fails midway releases the walk', () => {
  it('closes the edges the walk opened when the protocol layer refuses', async () => {
    closes.length = 0
    const service = make()

    await withScope({ session: 'conversation-1' }, async () => {
      await expect(
        service.openChannel('cluster', { kind: 'mysql', id: 'db-0' }),
      ).rejects.toThrow(/CREDENTIAL_REJECTED|password/)
    })

    // **The assertion is on the edge, not on the error.** The refusal is
    // expected; what the defect left behind was an open edge channel with no
    // handle naming it — the closes list is the only witness to that.
    expect(closes).toContain('edge')
  })

  it('releases once per open, not once per retry', async () => {
    // **A retry must not accumulate edges.** The defect's signature was that each
    // attempt left one more open edge behind; a single retry turning two closes
    // into four is the arithmetic that proves the guard is on every path.
    closes.length = 0
    const service = make()

    await withScope({ session: 'conversation-1' }, async () => {
      await expect(service.openChannel('cluster', { kind: 'mysql', id: 'db-0' })).rejects.toThrow()
      await expect(service.openChannel('cluster', { kind: 'mysql', id: 'db-0' })).rejects.toThrow()
    })

    expect(closes.filter(name => name === 'edge')).toHaveLength(2)
  })
})