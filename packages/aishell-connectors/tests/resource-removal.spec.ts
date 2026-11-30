/**
 * Forgetting one visited resource: what goes with it, and why it all has to.
 *
 * ## The rule under test
 *
 * A roster entry is what a **route** names its hops by, and a route may name a
 * hop in another target's roster (`RouteHop.target`). So deleting the entry is
 * never a one-record change:
 *
 *   - every hop that named it must come out of its route, in this target and in
 *     any other;
 *   - its credential must be deleted, because the scope it was filed under now
 *     names nothing.
 *
 * ## Why the hop removal is not optional
 *
 * `setRoute` checks that every hop's resource is in a roster before it writes.
 * A route left pointing at a deleted entry therefore cannot be rewritten into a
 * working one — the person has to enumerate the resource again first. That is
 * the failure this suite exists to keep out: the removal has to leave the
 * registry in a state where every route it touched is still writable.
 *
 * The cross-target case is the one a single-target implementation misses. A
 * bastion lives in `hw-shared`'s roster and `hw-prod`'s route names it by
 * `target: 'hw-shared'`; deleting it from `hw-shared` breaks `hw-prod`.
 */

import { describe, it, expect, beforeEach } from 'vitest'
import { ConnectorsService, type ServiceDeps } from '../src/service.ts'
import { HandleRegistry } from '../src/registry.ts'
import type { Connector } from '../src/types.ts'

/** One target record, as the index holds it. */
function target(label: string, kind: string, route?: unknown[], serviceRoute?: unknown[]) {
  return {
    label,
    kind,
    resources: [],
    ...(route === undefined ? {} : { route }),
    ...(serviceRoute === undefined ? {} : { serviceRoute }),
  }
}

/** A connector that serves the kind the targets below use. */
const connector: Connector<unknown> = {
  kind: 'cloud',
  label: { en: 'Cloud' },
  // A fixture row needs no drawing; the contract requires one.
  icon: { paths: [], description: { en: 'x' } },
  enrollment: [{ method: 'none' }],
  parse: () => ({ ok: true, auth: {} }),
  describe: () => ({ method: 'none', label: { en: 'Cloud' }, identity: { id: 'cloud' } }),
}

/** Rosters per target, and the credentials deleted. */
let rosters: Record<string, { kind: string; id: string; namespace?: string }[]>
let deleted: { target: string; resource?: string; namespace?: string }[]
let written: Record<string, Record<string, unknown>>

/**
 * The index, as this suite's deps see it.
 *
 * A hand-built one rather than `FileTargetStore`: the subject is what the
 * service does across targets, and a real file would make every assertion read
 * it back through the same code under test.
 */
function store() {
  return {
    all: () => Object.keys(written).map(label => ({ ...written[label], label })),
    get: (label: string) => (written[label] === undefined ? undefined : { ...written[label], label }),
    put: (record: { label: string }) => { written[record.label] = { ...record } },
    remove: (label: string) => { delete written[label] },
    roster: (label: string) => rosters[label] ?? [],
    file: () => {},
    removeResource: (label: string, kind: string, id: string, namespace?: string) => {
      rosters[label] = (rosters[label] ?? []).filter(
        entry => !(entry.kind === kind && entry.id === id && entry.namespace === namespace),
      )
    },
  }
}

/** A deps object over that index. */
function deps(): ServiceDeps {
  return {
    // A credential filed under the entry's own scope: the report's `credential`
    // is read from the store rather than assumed, so a target credential is not
    // what this answers about.
    readCredential: scope => (scope.resource === undefined ? undefined : { key: 'k' }),
    writeCredential: () => true,
    deleteCredential: (scope) => { deleted.push(scope as never) },
    store: store() as never,
    hasSession: () => true,
  }
}

/** A service over one connector, with the two targets this suite needs. */
function make(): ConnectorsService {
  const service = new ConnectorsService(deps(), new HandleRegistry(), 'readOnly')
  ;(service as unknown as { registerConnector: (c: Connector<unknown>) => () => void })
    .registerConnector(connector)
  return service
}

beforeEach(() => {
  deleted = []
  written = {}
  rosters = {
    'hw-shared': [{ kind: 'ecs', id: 'jump-1' }],
    'hw-prod': [{ kind: 'ecs', id: 'rds-1' }],
  }
})

describe('removing a visited resource', () => {
  it('deletes the entry and its credential', () => {
    written['hw-shared'] = target('hw-shared', 'cloud')
    const report = make().removeResource('hw-shared', 'jump-1')

    expect(report.removed).toBe(true)
    expect(report.credential).toBe(true)
    expect(rosters['hw-shared']).toEqual([])
    expect(deleted).toEqual([{ target: 'hw-shared', resource: 'jump-1' }])
  })

  it('takes the hop out of another target\'s route, and says which', () => {
    // The case a single-target implementation misses: `hw-prod` names the
    // bastion by `target: 'hw-shared'`.
    written['hw-shared'] = target('hw-shared', 'cloud')
    written['hw-prod'] = target('hw-prod', 'cloud', [
      { target: 'hw-shared', resource: { kind: 'ecs', id: 'jump-1' }, protocol: 'ssh' },
    ])

    const report = make().removeResource('hw-shared', 'jump-1')

    expect(report.hops).toEqual([
      { target: 'hw-prod', field: 'route', resource: 'ecs/jump-1' },
    ])
    // The route is gone entirely, because it had one hop and that hop was it.
    // An empty list is written as an absence — `setRoute` documents an empty
    // array as "direct", and the two spellings must not both exist.
    expect(written['hw-prod']?.route).toBeUndefined()
  })

  it('leaves the hops that did not name it', () => {
    written['hw-shared'] = target('hw-shared', 'cloud')
    written['hw-prod'] = target('hw-prod', 'cloud', [
      { target: 'hw-shared', resource: { kind: 'ecs', id: 'jump-1' }, protocol: 'ssh' },
      { resource: { kind: 'ecs', id: 'rds-1' }, protocol: 'ssh' },
    ])

    make().removeResource('hw-shared', 'jump-1')

    // The second hop names no `target`, so it refers to `hw-prod`'s own roster
    // and is untouched.
    expect(written['hw-prod']?.route).toEqual([
      { resource: { kind: 'ecs', id: 'rds-1' }, protocol: 'ssh' },
    ])
  })

  it('takes the hop out of a serviceRoute too', () => {
    // The other face. A private cluster reaches its API server through the same
    // bastion, on `serviceRoute` rather than `route`.
    written['hw-shared'] = target('hw-shared', 'cloud')
    written['hw-prod'] = target('hw-prod', 'cloud', undefined, [
      { target: 'hw-shared', resource: { kind: 'ecs', id: 'jump-1' }, protocol: 'ssh' },
    ])

    const report = make().removeResource('hw-shared', 'jump-1')

    expect(report.hops).toEqual([
      { target: 'hw-prod', field: 'serviceRoute', resource: 'ecs/jump-1' },
    ])
    expect(written['hw-prod']?.serviceRoute).toBeUndefined()
  })

  it('matches a hop that omits `target` when it is this target\'s own route', () => {
    // `hop.target` absent means "the roster of the target this route belongs
    // to" — the same rule `walkRoute` applies. A removal that skipped this case
    // would leave a target's own route pointing at a deleted entry.
    rosters['hw-shared'] = [{ kind: 'ecs', id: 'jump-1' }]
    written['hw-shared'] = target('hw-shared', 'cloud', [
      { resource: { kind: 'ecs', id: 'jump-1' }, protocol: 'ssh' },
    ])

    const report = make().removeResource('hw-shared', 'jump-1')

    expect(report.hops).toEqual([
      { target: 'hw-shared', field: 'route', resource: 'ecs/jump-1' },
    ])
    expect(written['hw-shared']?.route).toBeUndefined()
  })

  it('does not touch a hop in another target that merely shares the id', () => {
    // `jump-1` in `hw-prod`\'s own roster is a different resource. Only the
    // holder's roster decides, and only for a hop that names that holder.
    rosters['hw-prod'] = [{ kind: 'ecs', id: 'jump-1' }]
    written['hw-shared'] = target('hw-shared', 'cloud')
    written['hw-prod'] = target('hw-prod', 'cloud', [
      { resource: { kind: 'ecs', id: 'jump-1' }, protocol: 'ssh' },
    ])

    const report = make().removeResource('hw-shared', 'jump-1')

    expect(report.hops).toEqual([])
    expect(written['hw-prod']?.route).toHaveLength(1)
  })

  it('reports no credential when none was filed under the entry', () => {
    // **The report is read, not assumed.** A delete whose write failed is
    // swallowed by the plugin, so `credential: true` would claim a secret was
    // removed when it is still in the store.
    written['hw-shared'] = target('hw-shared', 'cloud')
    const service = new ConnectorsService({
      ...deps(),
      readCredential: () => undefined,
    }, new HandleRegistry(), 'readOnly')
    ;(service as unknown as { registerConnector: (c: Connector<unknown>) => () => void })
      .registerConnector(connector)

    const report = service.removeResource('hw-shared', 'jump-1')

    expect(report.removed).toBe(true)
    expect(report.credential).toBe(false)
  })

  it('answers nothing removed for an entry that is not there', () => {
    written['hw-shared'] = target('hw-shared', 'cloud')
    const report = make().removeResource('hw-shared', 'absent')

    expect(report).toEqual({ removed: false, hops: [], credential: false })
    expect(deleted).toEqual([])
  })

  it('keeps the other field of a record it rewrites', () => {
    // The loop writes `route` and `serviceRoute` in two passes over one record;
    // the second pass must not drop what the first wrote.
    written['hw-shared'] = target('hw-shared', 'cloud')
    written['hw-prod'] = target('hw-prod', 'cloud', [
      { target: 'hw-shared', resource: { kind: 'ecs', id: 'jump-1' }, protocol: 'ssh' },
      { resource: { kind: 'ecs', id: 'rds-1' }, protocol: 'ssh' },
    ])

    make().removeResource('hw-shared', 'jump-1')

    expect(written['hw-prod']?.route).toEqual([
      { resource: { kind: 'ecs', id: 'rds-1' }, protocol: 'ssh' },
    ])
  })
})