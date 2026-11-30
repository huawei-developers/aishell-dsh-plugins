/**
 * Two acts, two questions.
 *
 * ## The rule under test
 *
 * `writable(session, target)` answers whether a conversation may change a real
 * system — a cloud resource, a cluster. It says nothing about whether the
 * conversation's agent may reshape AI Shell's own registry or point a route
 * somewhere, and the two must not be decided by one answer: a conversation that
 * may write one account is not thereby licensed to delete another account and
 * every credential filed under it.
 *
 * So the distinction this suite pins is:
 *
 *   - **Execution** reads `writable` and refuses with `READ_ONLY`. There is no
 *     dialog: a grant obtained from the conversation that asked would be one
 *     the conversation gave itself.
 *   - **Configuration** reads no permission at all. It asks the person, every
 *     time, and the answer authorises one change and leaves no authority behind.
 *
 * The service is driven directly because that is where both answers land; the
 * tools' own `confirm` plumbing is a rendering of the same split.
 */

import { describe, it, expect, beforeEach } from 'vitest'
import { ConnectorsService, type ServiceDeps } from '../src/service.ts'
import type { Permission } from '../src/types.ts'
import { withScope } from '../src/call.ts'
import { HandleRegistry } from '../src/registry.ts'

/** One target, as the store holds it. */
const target = {
  label: 'hw-prod',
  kind: 'huaweicloud',
  description: 'production account',
  resources: [],
  route: [],
  serviceRoute: [],
}

/** Frames the recorder pushed to the browser face. */
let announced: Array<{ kind: string; data: Record<string, unknown> }> = []

/**
 * Build a service over an in-memory store.
 *
 * The connector declares one read operation and one write, so the gate can be
 * driven without a real cloud: what either operation does is irrelevant to
 * whether it was allowed to run.
 */
function make(options?: { readonly posture?: Permission; readonly onPut?: (record: unknown) => void }): ConnectorsService {
  const deps: ServiceDeps = {
    readCredential: () => ({ ak: 'test', sk: 'test' }),
    writeCredential: () => true,
    deleteCredential: () => {},
    store: {
      get: (label: string) => (label === target.label ? (target as never) : undefined),
      all: () => [target as never],
      roster: () => [],
      put: (record: unknown) => { options?.onPut?.(record) },
      file: () => {},
      remove: () => {},
    } as never,
    hasSession: () => true,
  }
  const service = new ConnectorsService(deps, new HandleRegistry(), options?.posture ?? 'readOnly')
  service.attachRecorder({
    targetChanged: () => {},
    modeChanged: (session: string, name: string, from: boolean, to: boolean) => {
      announced.push({ kind: 'mode-changed', data: { session, target: name, from, to } })
    },
    targetBusy: () => {},
    handleChanged: () => {},
    opFinished: () => {},
  } as never)
  service.registerConnector({
    id: 'test',
    kind: 'huaweicloud',
    description: 'a connector that declares one read and one write',
    needsCredential: true,
    targetOps: [
      { name: 'list_ecs', description: 'read', readOnly: true, args: {}, output: {}, runsOn: 'target' },
      { name: 'delete_ecs', description: 'write', readOnly: false, args: {}, output: {}, runsOn: 'target' },
    ],
    run: async () => ({ ran: true }),
  } as never)
  return service
}

beforeEach(() => { announced = [] })

describe('execution — a read-only pair refuses and asks nobody', () => {
  it('refuses a write with READ_ONLY and never opens a dialog', async () => {
    // The service has no confirmation channel at all, and it must not need one:
    // a refusal here is answered by the person from their own panel, and a model
    // that could raise a card would be a model that can be talked into it.
    const service = make()
    const refusal = await withScope({ session: 'conversation-1' }, async () => {
      return await service.runTarget('hw-prod', 'delete_ecs', {}).catch((error: unknown) => error)
    })

    expect(refusal).toMatchObject({ code: 'READ_ONLY' })
  })

  it('lets a read through with no authority at all', async () => {
    // `delete_ecs` above is the control: the same service, the same pair, and the
    // reading half of the declaration passes. Investigating is what read-only is
    // for.
    const service = make()
    const answer = await withScope({ session: 'conversation-1' }, async () => {
      return await service.runTarget('hw-prod', 'list_ecs', {})
    })

    expect(answer).toEqual({ ran: true })
  })

  it('lets a write through once the person widens the pair', async () => {
    // The widening comes from `setWritable`, which only a surface calls. Nothing
    // in the refusal path can reach it.
    const service = make()
    const answer = await withScope({ session: 'conversation-1' }, async () => {
      service.setWritable('hw-prod', 'autonomousWrite')
      return await service.runTarget('hw-prod', 'delete_ecs', {})
    })

    expect(answer).toEqual({ ran: true })
  })
})

describe('configuration — no permission governs it', () => {
  it('writes a route in a read-only session', async () => {
    // **The point of the split.** `writable` is false here, and the route is
    // still written: a route reaches nothing by itself, and the operation that
    // sends bytes through it is authorized on its own line every time it runs.
    // A read-only session that may not configure a route could never repair the
    // one it needs to investigate.
    let written: unknown
    const service = make({ onPut: record => { written = record } })
    const outcome = await withScope({ session: 'conversation-1' }, async () => {
      return await service.setRoute('hw-prod', [])
    })

    expect(outcome.ok).toBe(true)
    expect(written).toMatchObject({ label: 'hw-prod' })
    // And nothing about authority moved.
    expect(withScope({ session: 'conversation-1' }, () => service.writable('hw-prod'))).toBe(false)
  })

  it('adds a target in a session that knows none, and grants nothing', async () => {
    // A fresh AI Shell has an empty registry, so no pair exists to consult.
    // Registration is a change to AI Shell; it must not be blocked by a
    // permission about changing a real system.
    let written: unknown
    const service = make({ onPut: record => { written = record } })
    const outcome = await withScope({ session: 'conversation-1' }, async () => {
      return service.setTarget({ label: 'hw-stg', kind: 'huaweicloud' }, { create: true })
    })

    expect(outcome.ok).toBe(true)
    expect(written).toMatchObject({ label: 'hw-stg', kind: 'huaweicloud' })
    // The new target starts at the posture, which is the only authority that
    // exists for it, and the person grants it from the panel.
    expect(withScope({ session: 'conversation-1' }, () => service.writable('hw-stg'))).toBe(false)
  })

  it('checks a route without writing one, so a card is raised only over a valid change', async () => {
    // `dryRun` is what lets the tool ask the person *after* the change would be
    // accepted: a card raised over a hop the roster does not hold asks somebody
    // to approve a non-event.
    let writes = 0
    const service = make({ onPut: () => { writes += 1 } })
    const outcome = await withScope({ session: 'conversation-1' }, async () => {
      return await service.setRoute('hw-prod', [], [], { dryRun: true })
    })

    expect(outcome.ok).toBe(true)
    expect(writes).toBe(0)
  })
})