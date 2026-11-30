/**
 * A resource whose roster entry names no protocol is asked, and the answer is
 * filed.
 *
 * ## The state this repairs
 *
 * A pod's `containerPort` declares a number and no application protocol, so a
 * cluster enumeration files the port and nothing else. Without a protocol the
 * channel offers only the transport's own operations — an `exec` where a database
 * handle would be — and the model has no way to reach the software inside.
 *
 * ## What must not happen along the way
 *
 * Identification walks the same route a connection does, and it must do so
 * **without the resource's own credential**: a probe carrying a password is the
 * guess this exists to replace. The transport's credential is a different matter
 * — a bastion's key is what makes the far side reachable at all — so the walk is
 * given it, and the protocol password is not.
 *
 * The probe channels are released before the connection is opened; a probe that
 * left one open would be a second connection to the same port, and the stream it
 * read has bytes on it the protocol would take for its own.
 */

import { describe, it, expect } from 'vitest'
import { ConnectorsService, type ServiceDeps } from '../src/service.ts'
import { withScope } from '../src/call.ts'
import type { Connector, ResourceRecord } from '../src/types.ts'

/** One resource that nobody has named a protocol for. */
const anonymous: ResourceRecord = { kind: 'pod', id: 'example', namespace: 'default' }

/** The target holding it, with the port it listens on. */
const target = {
  label: 'cluster',
  kind: 'k8s',
  resources: [{ ...anonymous, endpoint: { port: 12345 } }] as ResourceRecord[],
  route: [],
  serviceRoute: [],
}

/** Every close, so a probe channel that was not released leaves a witness. */
const closes: string[] = []
/** Every probe, in order, and what it was asked over. */
const probes: string[] = []

/** A duplex stand-in: a probe writes and reads nothing. */
function silentStream(name: string) {
  return {
    end() { closes.push(name) },
    destroy() { closes.push(name) },
    on() { return this },
    once() { return this },
    off() { return this },
    emit() { return true },
    write() { return true },
    prependListener() { return this },
    removeListener() { return this },
  }
}

/** The transport edge: reaches the port, and records its own close. */
const transport: Connector<unknown> = {
  kind: 'k8s',
  label: { en: 'Kubernetes' },
  icon: { paths: [], description: { en: 'x' } },
  enrollment: [{ method: 'none' }],
  parse: () => ({ ok: true, auth: {} }),
  describe: () => ({ method: 'none', label: { en: 'Kubernetes' }, identity: { id: 'k8s' } }),
  connect: async () => ({
    stream: silentStream('edge') as never,
    ops: [],
    credential: 'none',
    run: async () => ({}),
    close: async () => { closes.push('edge') },
  }),
}

/** The protocol edge: it recognises itself, and records that it was asked. */
const redis: Connector<unknown> = {
  protocol: 'redis',
  label: { en: 'Redis' },
  icon: { paths: [], description: { en: 'x' } },
  enrollment: [{ method: 'form', schema: {} as never }],
  parse: () => ({ ok: true, auth: { password: 'p' } as never }),
  describe: () => ({ method: 'none', label: { en: 'Redis' }, identity: { id: 'redis' } }),
  identify: async () => { probes.push('redis'); return true },
  connectStream: async () => ({
    ops: [],
    credential: 'none',
    run: async () => ({}),
    close: async () => {},
  }),
}

/** A protocol that answers no to everything, so the search has to continue. */
const mysql: Connector<unknown> = {
  protocol: 'mysql',
  label: { en: 'MySQL' },
  icon: { paths: [], description: { en: 'x' } },
  enrollment: [{ method: 'form', schema: {} as never }],
  parse: () => ({ ok: true, auth: { user: 'u', password: 'p' } as never }),
  describe: () => ({ method: 'none', label: { en: 'MySQL' }, identity: { id: 'mysql' } }),
  identify: async () => { probes.push('mysql'); return false },
  connectStream: async () => ({
    ops: [],
    credential: 'none',
    run: async () => ({}),
    close: async () => {},
  }),
}

/** What the store was asked to file. */
const filed: ResourceRecord[] = []

function make(): ConnectorsService {
  const deps: ServiceDeps = {
    // **Bastion has a credential, the pod has none.** That is the measured shape
    // of an unknown pod behind a private cluster, and it is what proves the probe
    // does not need the resource's password to ask what the port speaks.
    readCredential: (scope) => (scope.resource === undefined ? { kubeconfig: 'kc' } : undefined),
    writeCredential: () => true,
    deleteCredential: () => {},
    store: {
      get: (label: string) => (label === target.label ? (target as never) : undefined),
      all: () => [target as never],
      roster: () => [target.resources[0] as never],
      put: () => {},
      file: (_label: string, record: ResourceRecord) => { filed.push(record) },
      remove: () => {},
    } as never,
    hasSession: () => true,
  }
  const service = new ConnectorsService(deps)
  service.registerConnector(transport)
  service.registerConnector(mysql)
  service.registerConnector(redis)
  return service
}

describe('a resource with no protocol', () => {
  it('asks every connector in order and files the one that claims it', async () => {
    closes.length = 0
    probes.length = 0
    filed.length = 0
    const service = make()

    await withScope({ session: 'conversation-1' }, async () => {
      // **Identification succeeds and the connection is refused for its own
      // reason.** A probe carries no password, so a resource that never had one
      // still needs `aishell__resource_credential` — and that is the correct
      // answer: the protocol was learned, the secret is the person's to add.
      await expect(service.openChannel('cluster', anonymous)).rejects.toThrow(/no credential is stored/)
    })

    expect(probes).toEqual(['mysql', 'redis'])
    // **Filed onto the roster**, so the next call reads it instead of asking
    // again — the same merge rule a route hop's protocol follows.
    expect(filed.some(record => record.kind === 'pod' && record.id === 'example' && record.protocol === 'redis')).toBe(true)
  })

  it('releases every probe channel before the connection is opened', async () => {
    closes.length = 0
    probes.length = 0
    const service = make()

    await withScope({ session: 'conversation-1' }, async () => {
      await expect(service.openChannel('cluster', anonymous)).rejects.toThrow()
    })

    // Both probes ran, and each edge was closed. A probe that left one open would
    // be a second connection the far side counts, and its leftovers would be read
    // by the protocol as its own reply.
    expect(closes.filter(name => name === 'edge').length).toBeGreaterThanOrEqual(probes.length)
  })
})
