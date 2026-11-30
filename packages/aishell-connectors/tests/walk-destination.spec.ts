/**
 * When a route hop *is* the resource being opened, the walk stops on it.
 *
 * ## The rule under test
 *
 * A machine written into a target's `route` is how it became a way in — the
 * bastion a private database sits behind. Asking for that same machine
 * afterwards means opening **it**, not passing through it, and the difference is
 * the `next` the connector receives:
 *
 *   - `next` present → "enter this host and carry these bytes to that address"
 *     (a forwarded pipe),
 *   - `next` absent → "this host is the destination" (a session it can run on).
 *
 * ## The failure this pins
 *
 * Measured against a target configured as
 * `route: [{ resource: { kind: 'ecs', id: 'bastion' }, protocol: 'ssh' }]` and
 * then `connect(target, { kind: 'ecs', id: 'bastion' })`:
 *
 * ```
 * hop 0: ref=bastion next=bastion
 * ```
 *
 * The walk entered the bastion and told it to forward to its own address. An SSH
 * connector reading that builds a forwarded channel, so the destination was
 * handed a pipe with no operations — the bastion was reachable as a way in and
 * not as a machine, even though it is the same machine.
 */

import { describe, it, expect } from 'vitest'
import { walkRoute, type WalkDeps } from '../src/walk.ts'
import type { Connector, ConnectorChannel, ResourceRef, RouteHop } from '../src/types.ts'

/** What every `connect` in this suite was asked for. */
interface Call {
  readonly ref: ResourceRef
  readonly next: ResourceRef | undefined
}

/** A connector that records each edge it opened. */
function recorder(calls: Call[], extras: Partial<Connector<unknown>>): Connector<unknown> {
  return {
    label: { en: 'x' },
    icon: { paths: [], description: { en: 'x' } },
    enrollment: [{ method: 'none' }],
    parse: () => ({ ok: true, auth: {} }),
    describe: () => ({ method: 'none', label: { en: 'x' }, identity: { id: 'x' } }),
    connect: async (_auth, ref, next): Promise<ConnectorChannel<unknown>> => {
      calls.push({ ref, next })
      return {
        ops: [],
        // A forwarding edge produces a stream; a session does not. The suite only
        // reads what `connect` was told, so the value is an empty stand-in.
        stream: { destroy() {} } as never,
        credential: 'none',
        run: async () => ({}),
        close: async () => {},
      }
    },
    ...extras,
  } as Connector<unknown>
}

/** The roster entry every hop resolves through. */
const ROSTER = [
  { kind: 'ecs', id: 'bastion', protocol: 'ssh', endpoint: { host: '10.0.0.1', port: 22 } },
  { kind: 'ecs', id: 'jump', protocol: 'ssh', endpoint: { host: '10.0.0.2', port: 22 } },
  { kind: 'rds', id: 'db', protocol: 'mysql', endpoint: { host: '10.0.0.3', port: 3306 } },
]

/** The walk's surroundings, over one mounted connector. */
function deps(connectors: readonly { readonly id: string; readonly connector: Connector<unknown> }[]): WalkDeps {
  return {
    mounted: connectors,
    readCredential: () => ({ username: 'ops', privateKey: 'k' }),
    kindOf: label => (label === 'env' ? 'cloud' : undefined),
    rosterEntry: (_label, ref) => ROSTER.find(entry => entry.kind === ref.kind && entry.id === ref.id),
    serviceAddress: async () => ({ host: '10.0.0.9', port: 6443 }),
  }
}

/** The bastion as a route hop. */
const bastionHop: RouteHop = { resource: { kind: 'ecs', id: 'bastion' }, protocol: 'ssh' }

describe('a hop that is the destination ends the walk', () => {
  it('opens the bastion itself, with no next', async () => {
    const calls: Call[] = []
    const ssh = recorder(calls, { protocol: 'ssh' })

    await walkRoute(deps([{ id: 'ssh', connector: ssh }]), 'env', [bastionHop],
      { kind: 'ecs', id: 'bastion' }, false)

    // **One edge, and it is a session.** The defect walked one hop whose `next`
    // was the bastion's own address.
    expect(calls).toHaveLength(1)
    expect(calls[0]?.next).toBeUndefined()
  })

  it('stops before the hops behind it', async () => {
    // The hops after the destination lead somewhere the caller did not name, so
    // walking them would open edges to machines this call never asked for.
    const calls: Call[] = []
    const ssh = recorder(calls, { protocol: 'ssh' })

    await walkRoute(deps([{ id: 'ssh', connector: ssh }]), 'env',
      [bastionHop, { resource: { kind: 'ecs', id: 'jump' }, protocol: 'ssh' }],
      { kind: 'ecs', id: 'bastion' }, false)

    expect(calls).toHaveLength(1)
    expect(calls[0]?.ref.id).toBe('bastion')
    expect(calls[0]?.next).toBeUndefined()
  })

  it('still forwards through the bastion to a database', async () => {
    // **The reason the hop exists is unchanged.** Reaching `db` walks the bastion
    // and hands it the database as its destination.
    const calls: Call[] = []
    const ssh = recorder(calls, { protocol: 'ssh' })

    await walkRoute(deps([{ id: 'ssh', connector: ssh }]), 'env', [bastionHop],
      { kind: 'rds', id: 'db' }, false)

    expect(calls).toHaveLength(1)
    expect(calls[0]?.next).toMatchObject({ kind: 'rds', id: 'db' })
  })

  it('leaves a serviceRoute alone', async () => {
    // **A service route's destination is the target's own service**, which no hop
    // names; `stopAt` is what would otherwise mistake the last hop for it.
    const calls: Call[] = []
    const ssh = recorder(calls, { protocol: 'ssh' })

    await walkRoute(deps([{ id: 'ssh', connector: ssh }]), 'env', [bastionHop],
      { kind: 'cloud', id: 'env' }, true)

    expect(calls).toHaveLength(1)
    // Reaching the service means forwarding to its address, never opening the
    // hop as a session.
    expect(calls[0]?.next).toMatchObject({ endpoint: { host: '10.0.0.9', port: 6443 } })
  })
})