/**
 * Which credential opens a zero-hop edge.
 *
 * ## Two shapes, and one answer each
 *
 * A route of zero means the last edge enters the resource itself, and what
 * authenticates that edge depends on **why** its connector was chosen —
 * `TransportLookup.by`:
 *
 *   - `declared` — the connector names the resource's kind in `connectFor`, or
 *     speaks the hop's protocol. An ECS reached with SSH is a machine to log in
 *     to; its own key is what does it. A cluster the cloud names is the same: the
 *     cloud issues a kubeconfig for it, filed under the cluster.
 *   - `holder` — the connector serves the kind of the *target* holding the
 *     resource. A pod has no address and no transport, so the cluster
 *     port-forwards to it, and the cluster's kubeconfig makes that work.
 *
 * ## The defect this pins
 *
 * The branch used to try the resource's credential first for every clause and
 * fall back to the target's. Measured: a Redis password stored under a pod was
 * handed to the Kubernetes connector as though it were a kubeconfig — and with
 * no resource credential, the same code worked, so the two answers disagreed and
 * the wrong one came first. Reading a pod's password was the ordinary case once
 * identification started telling people which password to store.
 */

import { describe, it, expect } from 'vitest'
import { walkRoute } from '../src/walk.ts'
import type { Connector } from '../src/types.ts'

/** Scopes the walk asked for a credential, in order. */
const scopes: { target: string; resource?: string }[] = []

/** An SSH transport, chosen by protocol — the `declared` clause. */
const ssh: Connector<unknown> = {
  protocol: 'ssh',
  label: { en: 'ssh' },
  icon: { paths: [], description: { en: 'x' } },
  enrollment: [{ method: 'form', schema: {} as never }],
  parse: () => ({ ok: true, auth: {} }),
  describe: () => ({ method: 'none', label: { en: 'ssh' }, identity: { id: 's' } }),
  connect: async () => ({
    stream: undefined as never, ops: [], credential: 'none',
    run: async () => ({}), close: async () => {},
  }),
}

/** A Kubernetes transport, chosen by the holder's kind — the `holder` clause. */
const kubernetes: Connector<unknown> = {
  kind: 'kubernetes',
  label: { en: 'k8s' },
  icon: { paths: [], description: { en: 'x' } },
  enrollment: [{ method: 'form', schema: {} as never }],
  parse: () => ({ ok: true, auth: {} }),
  describe: () => ({ method: 'none', label: { en: 'k8s' }, identity: { id: 'k' } }),
  connect: async () => ({
    stream: undefined as never, ops: [], credential: 'none',
    run: async () => ({}), close: async () => {},
  }),
}

function deps(mounted: Connector<unknown>[], kindOf: string, protocol: string | undefined) {
  return {
    mounted: mounted.map((connector, index) => ({ id: `c${String(index)}`, connector })),
    readCredential: (scope: { target: string; resource?: string }) => {
      scopes.push(scope)
      // The two scopes hold different values, so which one was read is visible
      // in the answer as well as in the list.
      return scope.resource === undefined ? { kubeconfig: 'TARGET' } : { password: 'RESOURCE' }
    },
    kindOf: () => kindOf,
    rosterEntry: () => ({
      ...(protocol === undefined ? {} : { protocol }),
      endpoint: { host: '10.0.0.1', port: 22 },
    }),
    serviceAddress: async () => ({ host: 'x', port: 1 }),
  }
}

describe('a zero-hop edge', () => {
  it('is given the resource credential when the connector was chosen by protocol', async () => {
    // An ECS reached with SSH: the machine's own key opens it.
    scopes.length = 0
    await walkRoute(
      deps([ssh], 'huaweicloud', 'ssh') as never,
      'hw-prod',
      [],
      { kind: 'ecs', id: 'bastion' },
      false,
    )
    expect(scopes[0]).toEqual({ target: 'hw-prod', resource: 'bastion' })
  })

  it('is given the target credential when the connector serves the holder', async () => {
    // A pod: the cluster port-forwards, so the cluster's kubeconfig opens it. The
    // resource's own password is what the protocol connector needs, not this.
    scopes.length = 0
    await walkRoute(
      deps([kubernetes], 'kubernetes', 'redis') as never,
      'k3s-test',
      [],
      { kind: 'pod', id: 'redis-0', namespace: 'default' },
      false,
    )
    expect(scopes[0]).toEqual({ target: 'k3s-test' })
    expect(scopes.some(scope => scope.resource === 'redis-0')).toBe(false)
  })
})

describe('a hop edge', () => {
  it('is given the holder credential when the connector serves the holder', async () => {
    // **The same rule the zero-hop edge follows, and it was the half not applied.**
    // A hop written as the pod itself is resolved by the holder clause: the
    // cluster port-forwards to it, so the cluster's kubeconfig is what opens the
    // edge. Measured: the hop branch read the resource's credential first, so the
    // pod's Redis password reached the Kubernetes connector in place of a
    // kubeconfig, which it refused as a kubeconfig it could not read.
    scopes.length = 0
    await walkRoute(
      deps([kubernetes], 'kubernetes', 'redis') as never,
      'k3s-test',
      [{ target: 'k3s-test', resource: { kind: 'pod', id: 'redis-0', namespace: 'default', endpoint: { port: 6379 } } }],
      { kind: 'pod', id: 'redis-0', namespace: 'default' },
      false,
    )
    expect(scopes[0]).toEqual({ target: 'k3s-test' })
    expect(scopes.some(scope => scope.resource === 'redis-0')).toBe(false)
  })
})
