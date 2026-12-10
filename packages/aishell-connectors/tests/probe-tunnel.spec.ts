/**
 * A credential probe reaches the target's service the way every other call does.
 *
 * ## The defect this pins
 *
 * A private cluster's API server answers only from inside its network, so its
 * target carries a `serviceRoute` through a bastion. `run` receives that walk's
 * stream and `probe` did not: the signature took only the credential, so the
 * probe dialled the API server's address from where AI Shell runs. On a public
 * endpoint that works; on a private one it hangs until the socket gives up, and
 * the badge stays on "checking" for as long as the person waits.
 *
 * **The framework owns the route, so the framework walks it.** A connector that
 * rebuilt the bastion hop itself would be re-implementing the walk, and the
 * three places it could get that wrong are the credential, the address and the
 * unwind.
 *
 * ## What is asserted
 *
 * The probe is handed the stream the walk produced, the walk's channels are
 * released on the way out, and a target with no `serviceRoute` is probed with no
 * stream at all.
 */

import { describe, it, expect } from 'vitest'
import { ConnectorsService, type ServiceDeps } from '../src/service.ts'
import { withScope } from '../src/call.ts'
import type { Connector, ProbeResult } from '../src/types.ts'

/** The duplex a walked route ends with. */
function stream() {
  return { end() {}, destroy() {}, on() { return this }, once() { return this }, write() { return true } } as never
}

/** Every probe's argument, so a missing stream leaves a witness. */
const seen: { readonly auth: unknown; readonly upstream: unknown }[] = []
/** Every channel close. */
const closed: string[] = []

/** A transport that opens a channel and records what it produced. */
function transport(streamName: string): Connector<unknown> {
  return {
    protocol: 'ssh',
    label: { en: 'ssh' },
    icon: { paths: [], description: { en: 'x' } },
    enrollment: [{ method: 'form', schema: {} as never }],
    parse: () => ({ ok: true, auth: {} }),
    describe: () => ({ method: 'none', label: { en: 'ssh' }, identity: { id: 'ssh' } }),
    connect: async () => ({
      stream: stream(),
      ops: [],
      credential: 'none',
      run: async () => ({}),
      close: async () => { closed.push(streamName) },
    }),
  }
}

/** The target connector whose probe is measured. */
function cluster(): Connector<unknown> {
  return {
    kind: 'kubernetes',
    label: { en: 'Kubernetes' },
    icon: { paths: [], description: { en: 'x' } },
    enrollment: [{ method: 'form', schema: {} as never }],
    parse: () => ({ ok: true, auth: {} }),
    describe: () => ({ method: 'none', label: { en: 'Kubernetes' }, identity: { id: 'k' } }),
    serviceAddress: async () => ({ host: '10.0.0.1', port: 6443 }),
    probe: async (auth: unknown, upstream?: unknown): Promise<ProbeResult> => {
      seen.push({ auth, upstream })
      return { outcome: 'verified', checkedAt: Date.now() }
    },
  }
}

/** A service over one target, with the given route face. */
function service(serviceRoute: readonly unknown[]): ConnectorsService {
  const record = {
    label: 'k3s',
    kind: 'kubernetes',
    resources: [],
    route: [],
    serviceRoute,
  }
  const bastion = {
    label: 'hw-prod',
    kind: 'huaweicloud',
    resources: [{ kind: 'ecs', id: 'bastion-1', endpoint: { host: '198.51.100.7', port: 22 }, protocol: 'ssh' }],
    route: [],
    serviceRoute: [],
  }
  const deps: ServiceDeps = {
    readCredential: () => ({ kubeconfig: 'kc' }),
    writeCredential: () => true,
    deleteCredential: () => {},
    store: {
      get: (label: string) => (label === 'k3s' ? (record as never) : label === 'hw-prod' ? (bastion as never) : undefined),
      all: () => [record as never, bastion as never],
      roster: (label: string) => (label === 'k3s' ? [] : bastion.resources as never),
      put: () => {},
      file: () => {},
      remove: () => {},
    } as never,
    hasSession: () => true,
  }
  const framework = new ConnectorsService(deps)
  framework.registerConnector(transport('bastion') as Connector<unknown>)
  framework.registerConnector(cluster())
  return framework
}

describe('probing a credential', () => {
  it('hands the probe the stream the service route walked', async () => {
    seen.length = 0
    closed.length = 0
    const framework = service([{
      target: 'hw-prod',
      resource: { kind: 'ecs', id: 'bastion-1', endpoint: { host: '198.51.100.7', port: 22 } },
      protocol: 'ssh',
    }])

    const outcome = await withScope({ session: 's1' }, async () => await framework.probeTarget('k3s'))
    expect(outcome.ok).toBe(true)
    // The probe received a stream, which is the whole point: without it the
    // connector would dial an address the private network does not answer.
    expect(seen).toHaveLength(1)
    expect(seen[0]?.upstream).toBeDefined()
    // And the walk's channels were released: a probe is one question, not a
    // handle left open until its TTL.
    expect(closed).toEqual(['bastion'])
  })

  it('probes with no stream when the target has no service route', async () => {
    seen.length = 0
    closed.length = 0
    const framework = service([])

    const outcome = await withScope({ session: 's1' }, async () => await framework.probeTarget('k3s'))
    expect(outcome.ok).toBe(true)
    expect(seen).toHaveLength(1)
    // A public endpoint is dialled directly: no route to walk, no stream to hand.
    expect(seen[0]?.upstream).toBeUndefined()
    expect(closed).toEqual([])
  })
})