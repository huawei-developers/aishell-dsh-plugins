/**
 * A hop's unknown resource has two causes, and the refusal has to say which.
 *
 * ## The two causes
 *
 * `setRoute` looks a hop's resource up in the roster of **who holds it**: the
 * hop's own `target`, or — when it names none — the environment the route belongs
 * to. A resource that is not there is either
 *
 *   - **not enumerated yet**, which a listing repairs, or
 *   - **enumerated somewhere else and named without a `target`**, which no amount
 *     of listing this environment repairs.
 *
 * Measured: a caller wrote `serviceRoute: [{ protocol: 'ssh', resource: { kind:
 * 'ecs', id: 'bastion' } }]` on a Kubernetes environment whose roster held pods.
 * The refusal said "list what it can reach first, so the enumeration files it" —
 * advice that cannot work, because the machine was listed by another environment
 * and the hop simply never named it. The caller read that as "this hop cannot be
 * written at all".
 *
 * ## What is asserted
 *
 * The message's **repair**, not its wording: the branch that can be fixed by
 * naming another environment has to say so, and only that branch says it.
 */

import { describe, it, expect } from 'vitest'
import { ConnectorsService, type ServiceDeps } from '../src/service.ts'
import { HandleRegistry } from '../src/registry.ts'
import type { Connector, ResourceRecord } from '../src/types.ts'
import { withScope } from '../src/call.ts'

/** The environment the route is written on, holding no machine. */
const OWN = { label: 'cluster', kind: 'k8s', resources: [{ kind: 'pod', id: 'mysql-0' }] as ResourceRecord[],
  route: [], serviceRoute: [] }

/** The environment that enumerated the machine. */
const OTHER = { label: 'cloud', kind: 'cloud', resources: [{ kind: 'ecs', id: 'bastion' }] as ResourceRecord[],
  route: [], serviceRoute: [] }

/** Neither connector needs to open anything: the refusal comes first. */
function connector(kind: string): Connector<unknown> {
  return {
    kind,
    label: { en: kind },
    icon: { paths: [], description: { en: kind } },
    enrollment: [{ method: 'none' }],
    parse: () => ({ ok: true, auth: {} }),
    describe: () => ({ method: 'none', label: { en: kind }, identity: { id: kind } }),
  } as Connector<unknown>
}

/** A service over both environments, each with its own roster. */
function make(): ConnectorsService {
  const rows = [OWN, OTHER]
  const deps: ServiceDeps = {
    readCredential: () => ({ ak: 'x', sk: 'y' }),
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
  for (const kind of ['k8s', 'cloud']) {
    ;(service as unknown as { registerConnector: (c: Connector<unknown>) => () => void })
      .registerConnector(connector(kind))
  }
  return service
}

/** The refusal of one route, as its message. */
async function refuse(service: ConnectorsService, hop: Record<string, unknown>): Promise<string> {
  const outcome = await withScope({ session: 'conversation-1' },
    () => service.setRoute('cluster', [hop as never]))
  if (outcome.ok) throw new Error('the route was accepted where it was expected to be refused')
  return outcome.message
}

describe('a hop whose resource is not in its roster', () => {
  it('names the other environment when the resource exists elsewhere', async () => {
    // The measured case: the machine was enumerated by `cloud`, and the hop named
    // it as if `cluster` held it.
    const message = await refuse(make(), { resource: { kind: 'ecs', id: 'bastion' } })
    expect(message).toMatch(/another environment/)
    expect(message).toMatch(/"target"/)
  })

  it('asks for a listing when no environment has listed it', async () => {
    // The ordinary case: the resource is simply unknown, and a listing is the
    // repair. Offering the cross-environment advice here would send the caller
    // looking for an environment that holds nothing either.
    const message = await refuse(make(), { resource: { kind: 'ecs', id: 'never-listed' } })
    // The repair is the enumeration, and the message names it rather than some
    // other surface — an earlier wording said "ask the person to add it", which
    // pointed at no surface at all.
    expect(message).toMatch(/Run the enumeration that covers it/)
    expect(message).toMatch(/targets_run/)
    expect(message).not.toMatch(/another environment/)
  })

  it('says nothing about placement when the hop already named its holder', async () => {
    // **A hop with a `target` was looked up in the right roster already**, so the
    // only remaining cause is that the listing has not run.
    const message = await refuse(make(), { target: 'cloud', resource: { kind: 'ecs', id: 'never-listed' } })
    expect(message).toMatch(/Run the enumeration that covers it/)
    expect(message).toMatch(/targets_run/)
    expect(message).not.toMatch(/another environment/)
  })
})
