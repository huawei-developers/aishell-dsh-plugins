/**
 * The middle tier: writes are allowed, and every one of them is asked about.
 *
 * ## What this tier is for
 *
 * A person watching an agent work a production account wants it able to change
 * something *this once*. Making them flip a switch and flip it back is a promise
 * nobody keeps, and leaving it writable for the session is how a stray call lands
 * on a database at four in the morning. So the middle tier allows the write and
 * puts a card in front of each one.
 *
 * ## What the gate owes it
 *
 * `authorize` must let the write through — refusing would make the tier equal to
 * `read-only` — and `needsConfirmation` must be true for it and false for the
 * other two. The card itself lives in the tool, which is the only party holding
 * an agent; a service that tried to raise it would have nothing to raise it on.
 */

import { describe, it, expect } from 'vitest'
import { ConnectorsService, type ServiceDeps } from '../src/service.ts'
import { permitsWrite, type Permission } from '../src/types.ts'
import { HandleRegistry } from '../src/registry.ts'
import { withScope } from '../src/call.ts'
import type { Connector } from '../src/types.ts'

/** What the target offers: one read and one write. */
const cloud: Connector<unknown> = {
  kind: 'cloud',
  label: { en: 'Cloud' },
  // A fixture row needs no drawing; the contract requires one.
  icon: { paths: [], description: { en: 'x' } },
  enrollment: [{ method: 'form', schema: { type: 'object' } as never }],
  parse: () => ({ ok: true, auth: {} }),
  describe: () => ({ method: 'none', label: { en: 'Cloud' }, identity: { id: 'cloud' } }),
  targetOps: [
    { name: 'list_things', description: 'read', readOnly: true, runsOn: 'target', args: { type: 'object' }, output: { type: 'json' } },
    { name: 'delete_thing', description: 'write', readOnly: false, runsOn: 'target', args: { type: 'object' }, output: { type: 'json' } },
  ],
  run: async () => ({ ran: true }),
}

/** Dependencies over one target. */
function deps(): ServiceDeps {
  return {
    // The gate is the subject; a missing credential would refuse for a different
    // reason and make the assertion about the wrong rule.
    readCredential: () => ({ ak: 'ak', sk: 'sk' }),
    writeCredential: () => true,
    deleteCredential: () => {},
    store: {
      get: (label: string) => (label === 'hw-prod'
        ? { label: 'hw-prod', kind: 'cloud', resources: [], route: [], serviceRoute: [] }
        : undefined),
      list: () => [],
      roster: () => [],
      set: () => {},
      delete: () => {},
      save: () => {},
      file: () => {},
    } as never,
    hasSession: () => true,
  }
}

/** A service over that connector, at a given posture. */
function make(posture: Permission = 'readOnly'): ConnectorsService {
  const service = new ConnectorsService(deps(), new HandleRegistry(), posture)
  ;(service as unknown as { registerConnector: (c: Connector<unknown>) => () => void })
    .registerConnector(cloud)
  return service
}

describe('the three tiers', () => {
  it('permits a write at two of them and at neither of the other', () => {
    // The predicate the gate is built on. A single wrong answer here turns one
    // tier into another without any test of the gate noticing.
    expect(permitsWrite('readOnly')).toBe(false)
    expect(permitsWrite('approvedWrite')).toBe(true)
    expect(permitsWrite('autonomousWrite')).toBe(true)
  })

  it('asks for confirmation only at the middle tier', () => {
    expect(withScope({ session: 's' }, () => make('readOnly').needsConfirmation('hw-prod'))).toBe(false)
    expect(withScope({ session: 's' }, () => make('approvedWrite').needsConfirmation('hw-prod'))).toBe(true)
    expect(withScope({ session: 's' }, () => make('autonomousWrite').needsConfirmation('hw-prod'))).toBe(false)
  })
})

describe('the gate at the middle tier', () => {
  it('lets the write run, which is what makes it a tier of its own', async () => {
    const service = make('approvedWrite')
    const answer = await withScope({ session: 's' }, async () => {
      return await service.runTarget('hw-prod', 'delete_thing', {})
    })

    expect(answer).toEqual({ ran: true })
  })

  it('still refuses at read-only', async () => {
    const service = make('readOnly')
    await expect(withScope({ session: 's' }, async () => {
      return await service.runTarget('hw-prod', 'delete_thing', {})
    })).rejects.toMatchObject({ code: 'READ_ONLY' })
  })
})

describe('which calls the card is asked about', () => {
  it('treats a declared read as a read at every tier', () => {
    // A card in front of a listing would train the person to dismiss it.
    expect(make('approvedWrite').callReadsOnly('hw-prod', 'list_things', {})).toBe(true)
  })

  it('treats a declared write as a write', () => {
    expect(make('approvedWrite').callReadsOnly('hw-prod', 'delete_thing', {})).toBe(false)
  })

  it('treats an operation it cannot find as a write', () => {
    // The call is about to be refused for another reason; the stricter answer
    // costs nothing and never under-reports a mutation.
    expect(make('approvedWrite').callReadsOnly('hw-prod', 'absent', {})).toBe(false)
  })
})

describe('setting a tier', () => {
  it('records a departure from the posture and reports it', () => {
    const service = make('readOnly')
    const seen: string[] = []
    service.attachRecorder({ modeChanged: (_s: string, _t: string, from: string, to: string) => { seen.push(`${from}->${to}`) } } as never)

    withScope({ session: 's' }, () => service.setWritable('hw-prod', 'approvedWrite'))

    expect(seen).toEqual(['readOnly->approvedWrite'])
    expect(withScope({ session: 's' }, () => service.permission('hw-prod'))).toBe('approvedWrite')
  })

  it('returns to the posture by removing the entry, not by writing it back', () => {
    // Two spellings of one answer is how a pair reads as pinned when it is only
    // defaulting. Removing the entry is what makes the map a record of
    // differences.
    const service = make('readOnly')
    withScope({ session: 's' }, () => {
      service.setWritable('hw-prod', 'autonomousWrite')
      service.setWritable('hw-prod', 'readOnly')
      expect(service.permission('hw-prod')).toBe('readOnly')
    })
    // Moving the posture moves every pair that never departed from it.
    const moved = make('approvedWrite')
    withScope({ session: 's' }, () => {
      moved.setWritable('hw-prod', 'approvedWrite')
      expect(moved.permission('hw-prod')).toBe('approvedWrite')
    })
  })
})