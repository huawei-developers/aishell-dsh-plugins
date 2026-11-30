/**
 * Authority: who may change what, and whether the change reaches the page.
 *
 * ## Why this suite exists
 *
 * The panel's permission pill was reported as "does not update until I reload".
 * The write worked — a reload showed the new mode — so the defect had to be in
 * the **announcement**, not the store. This spec drives the real service and pins
 * the three steps that can each break that path:
 *
 *   1. `setWritable` records the change against the posture correctly;
 *   2. it announces `mode-changed` with the session the framework resolved;
 *   3. the announcement reaches the stream the browser reads, carrying the same
 *      session string the page used — because the panel filters on equality, and
 *      a mismatch would deliver a frame the surface discards.
 *
 * Step 3 is the one no unit test of the store can reach, and it is the one that
 * produces exactly the reported symptom: correct state, invisible change.
 */

import { describe, it, expect, beforeEach } from 'vitest'
import { ConnectorsService, type ServiceDeps } from '../src/service.ts'
import type { Permission } from '../src/types.ts'
import { withScope } from '../src/call.ts'
import { HandleRegistry } from '../src/registry.ts'
import type { Recorder } from '../src/record.ts'

/** One target, as the store holds it. */
const target = {
  label: 'hw-prod',
  kind: 'huaweicloud',
  description: 'production account',
  resources: [],
  route: [],
  serviceRoute: [],
}

/** A store holding that one target. */
const store = {
  get: (label: string) => (label === target.label ? (target as never) : undefined),
  list: () => [target as never],
  set: () => {},
  delete: () => {},
  save: () => {},
}

/** Frames the recorder pushed to the browser face. */
let announced: Array<{ kind: string; data: Record<string, unknown> }> = []

/** Build the service over an in-memory store and a recording stream. */
function make(startupPosture: Permission = 'readOnly'): ConnectorsService {
  const deps: ServiceDeps = {
    readCredential: () => undefined,
    writeCredential: () => true,
    deleteCredential: () => {},
    store: store as never,
    hasSession: () => true,
  }
  const service = new ConnectorsService(deps, new HandleRegistry(), startupPosture)
  // The recorder is what reaches the browser: `modeChanged` calls both
  // `ctx.emit` (host-only) and this face (the stream). Only the face travels,
  // which is why the symptom was "state is right, screen is stale".
  // Only the face the panel hears is needed, so the rest are no-ops. The
  // parameter types come from `Recorder`, which is what keeps a change to the
  // announcement's shape from passing silently through a cast.
  service.attachRecorder({
    targetChanged: () => {},
    modeChanged: (session: string, name: string, from: boolean, to: boolean) => {
      announced.push({ kind: 'mode-changed', data: { session, target: name, from, to } })
    },
    targetBusy: () => {},
    handleChanged: () => {},
    opFinished: () => {},
  } as unknown as Recorder)
  return service
}

beforeEach(() => { announced = [] })

describe('authority — a change reaches the page', () => {
  it('announces a grant with the session the caller established', () => {
    const service = make('readOnly')
    const session = 'conversation-1'

    const landed = withScope({ session }, () => service.setWritable('hw-prod', 'autonomousWrite'))

    expect(landed).toBe(true)
    expect(announced).toHaveLength(1)
    // **The session on the frame must be the one the page sent.** The panel
    // keeps `event.session === sessionId`; any normalisation on either side that
    // differs here makes the frame arrive and be discarded, which is a change
    // nobody sees and no error.
    expect(announced[0]!.data['session']).toBe(session)
    expect(announced[0]!.data['to']).toBe('autonomousWrite')
    expect(announced[0]!.data['from']).toBe('readOnly')
  })

  it('announces a revoke back to the posture', () => {
    const service = make('autonomousWrite')
    const session = 'conversation-1'

    withScope({ session }, () => service.setWritable('hw-prod', 'readOnly'))

    expect(announced).toHaveLength(1)
    expect(announced[0]!.data['to']).toBe('readOnly')
    expect(announced[0]!.data['from']).toBe('autonomousWrite')
  })

  it('says nothing when the value already held, because nothing changed', () => {
    const service = make('autonomousWrite')
    withScope({ session: 'conversation-1' }, () => service.setWritable('hw-prod', 'autonomousWrite'))

    // No frame for a no-op: a surface redrawing on a frame that carries no change
    // is a surface that can disagree with the gate about how many writes landed.
    expect(announced).toEqual([])
  })

  it('refuses a label no target holds, and announces nothing', () => {
    const service = make('readOnly')
    const landed = withScope({ session: 'conversation-1' }, () => service.setWritable('nope', 'autonomousWrite'))

    expect(landed).toBe(false)
    expect(announced).toEqual([])
  })

  it('grants one target without touching another', () => {
    // §9.3: authority is per (session, target). A grant on one must not be a
    // grant on all — that was the conversation-wide switch this replaced.
    const twoTargets = {
      ...store,
      get: (label: string) =>
        label === 'hw-prod' || label === 'stg-01'
          ? ({ ...target, label } as never)
          : undefined,
    }
    const service = new ConnectorsService({
      readCredential: () => undefined,
      writeCredential: () => true,
      deleteCredential: () => {},
      store: twoTargets as never,
      hasSession: () => true,
    }, new HandleRegistry(), 'readOnly')
    const seen: boolean[] = []
    service.attachRecorder({ modeChanged: () => {} } as never)

    withScope({ session: 'conversation-1' }, () => {
      service.setWritable('hw-prod', 'autonomousWrite')
      seen.push(service.writable('hw-prod'))
      seen.push(service.writable('stg-01'))
    })

    expect(seen).toEqual([true, false])
  })
})
describe('setTarget — a route is not this method\'s to write', () => {
  it('drops a route handed to it, so hop validation cannot be skipped', () => {
    // **`setRoute` is where a route is checked** — hop shape, cycles, the "at
    // most one route" rule. `setTarget` spreading `record` let a caller hand it a
    // route and skip every one of those, which is what its own comment said must
    // not happen. The store write is the observable: whatever lands there has
    // been validated or not, and this asserts "not".
    const written: Record<string, unknown>[] = []
    const service = new ConnectorsService({
      readCredential: () => undefined,
      writeCredential: () => true,
      deleteCredential: () => {},
      store: {
        get: () => undefined,
        all: () => [],
        roster: () => [],
        put: (record: Record<string, unknown>) => { written.push(record) },
        file: () => {},
        remove: () => {},
      } as never,
      hasSession: () => true,
    }, new HandleRegistry(), 'readOnly')

    service.setTarget({
      label: 'new-one',
      kind: 'huaweicloud',
      // A hop that names no target and no resource is not something `setRoute`
      // would accept; handing it here must not store it either.
      route: [{ resource: { kind: 'ecs', id: 'x' } }],
    } as never, { create: true })

    expect(written).toHaveLength(1)
    expect(written[0]).not.toHaveProperty('route')
    expect(written[0]).not.toHaveProperty('serviceRoute')
    expect(written[0]?.['label']).toBe('new-one')
  })
})
