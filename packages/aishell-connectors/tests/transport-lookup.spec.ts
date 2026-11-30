/**
 * Which connector opens one edge, and what a connector's `connectFor` decides.
 *
 * ## The rule under test
 *
 * **A target's kind says how to reach its API, not what listens behind it.** A
 * cloud account is reached by signing an HTTPS request; the cluster inside the
 * account is entered with a kubeconfig, and the machine inside it with SSH.
 * Those answer to different connectors, so the lookup asks the resource's kind
 * first and keeps walking when nothing claims it.
 *
 * The failure this pins is measured: a cloud connector that implemented
 * `connect` without declaring `connectFor` was handed the SSH edge to a machine
 * inside the same account, and failed on it — the edge that worked before adding
 * `connect` was the one it broke.
 */

import { describe, it, expect } from 'vitest'
import { resolveTransport, type MountedConnector } from '../src/resolve.ts'
import type { Connector } from '../src/types.ts'

/** A connector with only the members a lookup reads. */
function connector(extras: Partial<Connector<unknown>>): Connector<unknown> {
  return {
    label: { en: 'x' },
    // A fixture row needs no drawing; the contract requires one.
    icon: { paths: [], description: { en: 'x' } },
    enrollment: [{ method: 'none' }],
    parse: () => ({ ok: true, auth: {} }),
    describe: () => ({ method: 'none', label: { en: 'x' }, identity: { id: 'x' } }),
    ...extras,
  } as Connector<unknown>
}

const noop = async () => { throw new Error('not opened in this test') }

/**
 * The cloud, which enters the cluster it owns and forwards into its pods.
 *
 * Every name it declares carries the provider, so no other connector can produce
 * the same one.
 */
const cloud = connector({
  kind: 'huaweicloud',
  connect: noop,
  connectFor: ['huaweicloud-cce', 'huaweicloud-cce-pod'],
})

/** The cluster, which port-forwards to what it lists. */
const cluster = connector({ kind: 'kubernetes', connect: noop })

/** The host, which speaks SSH on an edge named for its protocol. */
const ssh = connector({ protocol: 'ssh', connect: noop })

/** The fallback, which dials an address from here. */
const direct = connector({ protocol: 'tcp', connect: noop })

const mounted: readonly MountedConnector[] = [
  { id: 'hw', connector: cloud },
  { id: 'k8s', connector: cluster },
  { id: 'ssh', connector: ssh },
  { id: 'tcp', connector: direct },
]

/** Which connector a lookup chose, or the refusal code. */
function chosen(hop: Parameters<typeof resolveTransport>[0], holdersKind: string | undefined,
  protocol: string | undefined, candidates = mounted): string {
  const found = resolveTransport(hop, holdersKind, protocol, candidates)
  return found.ok ? found.mounted.id : found.code
}

describe('resolveTransport', () => {
  it('gives a cluster to the cloud that named its kind, not to the cloud by the holder', () => {
    // A cluster is a resource of the cloud target. The cloud is what can enter
    // it, because the cloud issues its kubeconfig.
    expect(chosen({ resource: { kind: 'huaweicloud-cce', id: 'mycluster' } }, 'huaweicloud', undefined))
      .toBe('hw')
  })

  it('gives an SSH edge to the connector that speaks SSH', () => {
    // The edge that broke when `connect` was added without `connectFor`: a
    // machine inside a cloud target is not the cloud's to open.
    const hop = { resource: { kind: 'ecs', id: 'bastion-1', endpoint: { host: '10.0.0.1', port: 22 } } }
    expect(chosen(hop, 'huaweicloud', 'ssh')).toBe('ssh')
  })

  it('resolves a cloud pod by its name alone, from any target', () => {
    // A declared kind is global: `cce-pod` is the cloud's wherever the hop is
    // written, because the name says whose it is and nothing consults the holder.
    const hop = { resource: { kind: 'huaweicloud-cce-pod', id: 'mysql-0', namespace: 'prod' } }
    expect(chosen(hop, 'huaweicloud', undefined)).toBe('hw')
    expect(chosen(hop, 'kubernetes', undefined)).toBe('hw')
  })

  it('leaves a cluster pod to the cluster that listed it', () => {
    // `pod` is not declared by any connector, so it resolves through the holder:
    // only a Kubernetes target lists one, and a hop filed anywhere else names a
    // resource nothing there can reach.
    const hop = { resource: { kind: 'pod', id: 'mysql-0', namespace: 'prod' } }
    expect(chosen(hop, 'kubernetes', undefined)).toBe('k8s')
    expect(chosen(hop, 'huaweicloud', undefined)).toBe('NO_TRANSPORT')
  })

  it('gives a pod in a cluster target to the cluster', () => {
    // No `connectFor` on the cluster connector: every resource it holds is one
    // it can reach, so its own kind is the answer.
    expect(chosen({ resource: { kind: 'pod', id: 'mysql-0' } }, 'kubernetes', undefined)).toBe('k8s')
  })

  it('falls back to a direct dial when nothing claims the edge and it has an address', () => {
    const hop = { resource: { kind: 'unknown', id: 'x', endpoint: { host: '10.0.0.9', port: 1 } } }
    expect(chosen(hop, 'huaweicloud', undefined)).toBe('tcp')
  })

  it('refuses when nothing claims the edge and it has no address', () => {
    expect(chosen({ resource: { kind: 'unknown', id: 'x' } }, 'huaweicloud', undefined)).toBe('NO_TRANSPORT')
  })

  it('does not hand an edge to a connector that declared a kind but no connect', () => {
    // A third-party connector that names `cce` but cannot open an edge must not
    // shadow the cloud that can.
    const talker = connector({ kind: 'other', connectFor: ['huaweicloud-cce'] })
    expect(chosen({ resource: { kind: 'huaweicloud-cce', id: 'mycluster' } }, 'huaweicloud', undefined,
      [{ id: 'other', connector: talker }, ...mounted])).toBe('hw')
  })
})