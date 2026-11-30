/**
 * Which connector's form collects one resource's credential.
 *
 * ## The rule under test
 *
 * A resource's credential belongs to its **protocol**, not to the kind of the
 * target holding it. A pod's database password is MySQL's to ask for; the
 * cluster's form asks for a kubeconfig and would put the wrong secret in the
 * right slot.
 *
 * ## Why the protocol has two shapes
 *
 * A protocol names a connector in either of two ways, and both read the same
 * credential:
 *
 *   - **spoken** — `connectStream`, a connector that wraps a stream a transport
 *     already opened. MySQL is this shape.
 *   - **opened** — `connect`, a connector that *is* the edge. SSH is this shape.
 *
 * ## The defect this pins
 *
 * The owner lookup matched only the speaking shape. An SSH hop resolves its
 * transport by protocol, so `targets_route` accepted it and the route named a
 * working way in — and then `resource_credential` refused with "no connector for
 * `ssh` is installed" while `aishell-ssh` was mounted. The two answers to "who
 * serves `ssh`" disagreed, and the route could be written but never
 * authenticated.
 */

import { describe, it, expect, beforeEach } from 'vitest'
import { withScope } from '../src/call.ts'
import { ConnectorsService, type ServiceDeps } from '../src/service.ts'
import { HandleRegistry } from '../src/registry.ts'
import type { Connector, ResourceRecord } from '../src/types.ts'

/** The roster entry a route through a bastion filed. */
const BASTION: ResourceRecord = Object.freeze({
  kind: 'ecs',
  id: 'bastion-a',
  protocol: 'ssh',
  endpoint: { host: '192.0.2.10', port: 22 },
})

/** A target whose owner is the cloud account, holding that one machine. */
const TARGET = Object.freeze({
  label: 'env',
  kind: 'cloud',
  resources: [BASTION],
  route: [],
  serviceRoute: [],
})

/** Every form the service put on screen. */
const forms: { readonly title: string }[] = []

/** A target connector: opens edges to the clusters it owns, none to a machine. */
const cloud: Connector<unknown> = {
  kind: 'cloud',
  label: { en: 'Cloud' },
  // A fixture row needs no drawing; the contract requires one.
  icon: { paths: [], description: { en: 'x' } },
  connectFor: ['cloud-cluster'],
  connect: async () => { throw new Error('not opened in this test') },
  enrollment: [{ method: 'form', schema: { type: 'object' } as never }],
  parse: () => ({ ok: true, auth: {} }),
  describe: () => ({ method: 'none', label: { en: 'Cloud' }, identity: { id: 'cloud' } }),
}

/**
 * A transport that opens an edge and speaks no protocol.
 *
 * This is the shape the lookup missed: `protocol` names it, and it collects a
 * credential with a form, but it declares no `connectStream`.
 */
const hop: Connector<unknown> = {
  protocol: 'ssh',
  label: { en: 'SSH access' },
  icon: { paths: [], description: { en: 'x' } },
  connect: async () => { throw new Error('not opened in this test') },
  enrollment: [{ method: 'form', schema: { type: 'object' } as never }],
  parse: () => ({ ok: true, auth: {} }),
  describe: () => ({ method: 'none', label: { en: 'SSH access' }, identity: { id: 'ssh' } }),
}

/** A protocol connector: speaks MySQL over a stream someone else opened. */
const database: Connector<unknown> = {
  protocol: 'mysql',
  label: { en: 'MySQL' },
  icon: { paths: [], description: { en: 'x' } },
  connectStream: async () => { throw new Error('not opened in this test') },
  enrollment: [{ method: 'form', schema: { type: 'object' } as never }],
  parse: () => ({ ok: true, auth: {} }),
  describe: () => ({ method: 'none', label: { en: 'MySQL' }, identity: { id: 'mysql' } }),
}

/** A transport reached by network position, collecting nothing. */
const direct: Connector<unknown> = {
  protocol: 'tcp',
  label: { en: 'Direct' },
  icon: { paths: [], description: { en: 'x' } },
  connect: async () => { throw new Error('not opened in this test') },
  enrollment: [{ method: 'none' }],
  parse: () => ({ ok: true, auth: {} }),
  describe: () => ({ method: 'none', label: { en: 'Direct' }, identity: { id: 'tcp' } }),
}

/** Build a service over the connectors given, with one target on a roster. */
function make(connectors: readonly Connector<unknown>[], roster: readonly ResourceRecord[]): ConnectorsService {
  const deps: ServiceDeps = {
    readCredential: () => undefined,
    writeCredential: () => true,
    deleteCredential: () => {},
    store: {
      get: (label: string) => (label === TARGET.label ? { ...TARGET, resources: roster } : undefined),
      list: () => [{ ...TARGET, resources: roster }],
      roster: () => roster,
      put: () => {},
      file: () => {},
      remove: () => {},
    } as never,
    askCredentialForm: {
      open: async (request) => {
        forms.push(request as never)
        // Cancelled, so no write reaches the store and the case ends here.
        return { kind: 'cancelled' }
      },
      reveal: () => {},
    },
    hasSession: () => true,
  }
  const service = new ConnectorsService(deps, new HandleRegistry(), 'readOnly')
  for (const connector of connectors) {
    ;(service as unknown as { registerConnector: (c: Connector<unknown>) => () => void })
      .registerConnector(connector)
  }
  return service
}

beforeEach(() => {
  forms.length = 0
})

describe('a resource credential belongs to its protocol', () => {
  it('opens an edge-opening connector\'s form for a hop that speaks its protocol', async () => {
    // The defect: this refused with "no connector for `ssh` is installed"
    // although `aishell-ssh` was right there. A route could be written through
    // the machine and its credential could never be filed.
    const service = make([cloud, hop], [BASTION])
    const result = await withScope({ session: 's1' }, () =>
      service.askCredential({ target: TARGET.label, resource: BASTION.id }))

    // Cancelled, which is the person declining — the point is that they were
    // asked, by the connector that serves the protocol.
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.code).toBe('cancelled')
    expect(forms).toHaveLength(1)
  })

  it('opens a protocol connector\'s form for a resource it speaks to', async () => {
    const databaseEntry: ResourceRecord = { kind: 'rds', id: 'db-a', protocol: 'mysql' }
    const service = make([cloud, database], [databaseEntry])
    await withScope({ session: 's1' }, () => service.askCredential({ target: TARGET.label, resource: databaseEntry.id }))

    expect(forms).toHaveLength(1)
  })

  it('names the route step for a resource a route has not made a way in yet', async () => {
    // An ECS is enumerated with no protocol. Until a hop files one, nothing
    // says which form to draw — and the remedy is the hop, not a package. The
    // message has to name that step: an agent reading "no connector collects
    // this" goes looking for an install it does not need.
    const bare: ResourceRecord = { kind: 'ecs', id: 'machine-a' }
    const service = make([cloud, hop], [bare])
    const result = await withScope({ session: 's1' }, () =>
      service.askCredential({ target: TARGET.label, resource: bare.id }))

    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.code).toBe('route-protocol')
    expect(result.ok ? '' : result.message).toMatch(/targets_route/)
    expect(forms).toHaveLength(0)
  })

  it('names the connector\'s id for a resource the cloud issues a credential for', async () => {
    // A cluster has no protocol: it is entered with a document, not spoken to,
    // so the connector that opens an edge to that kind is what issues it.
    const issuing: Connector<unknown> = {
      ...cloud,
      enrollment: [{
        method: 'issued',
        // The kind this fixture mints for, matching the roster entry below.
        kind: 'cloud-cluster',
        issue: async () => ({ kubeconfig: 'x' }),
      }],
    }
    const clusterEntry: ResourceRecord = { kind: 'cloud-cluster', id: 'c-a' }
    const service = make([issuing], [clusterEntry])
    const result = await withScope({ session: 's1' }, () =>
      service.askCredential({ target: TARGET.label, resource: clusterEntry.id }))

    // The issuer ran and refused nothing: the store could not be written here,
    // which is a different message from "no connector collects a credential".
    expect(result.ok ? '' : result.message).not.toMatch(/no installed connector collects/)
    expect(forms).toHaveLength(0)
  })

  it('says a credential-free protocol needs none, rather than that it is not installed', async () => {
    // `tcp` is how a transport describes itself. The lookup finds it, and it
    // collects nothing — so asking for a credential has an answer, and the
    // answer is "none needed", not "not installed".
    const tcpEntry: ResourceRecord = { kind: 'host', id: 'h-a', protocol: 'tcp' }
    const service = make([direct], [tcpEntry])
    const result = await withScope({ session: 's1' }, () =>
      service.askCredential({ target: TARGET.label, resource: tcpEntry.id }))

    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.message).toMatch(/without a credential/)
    expect(result.ok ? '' : result.message).not.toMatch(/is installed/)
    expect(forms).toHaveLength(0)
  })

  it('refuses a protocol no connector serves, and names the protocol', async () => {
    const orphan: ResourceRecord = { kind: 'rds', id: 'db-b', protocol: 'postgres' }
    const service = make([cloud, hop], [orphan])
    const result = await withScope({ session: 's1' }, () =>
      service.askCredential({ target: TARGET.label, resource: orphan.id }))

    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.message).toMatch(/`postgres`/)
    expect(forms).toHaveLength(0)
  })
})