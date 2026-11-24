/**
 * The apply gate on the cost record.
 *
 * `cost.json` is written by `price_resources` from the BSS rating API, so the
 * gate has two ways a correct record can still be wrong at apply time: absent
 * or empty, and stale. Both are checked here; neither re-prices, because that
 * would make apply depend on a live billing call.
 *
 * The stale case is the one worth keeping. The record carries the digest of the
 * configuration it priced, and a configuration edited afterwards describes
 * something that will not be built — the total on screen and the resources
 * about to be created are different designs.
 */

import { describe, it, expect } from 'vitest'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { runCostGate, recordCostConfirmation } from '../src/gates/cost_gate.ts'

/** Write a deployment and run the gate over it. */
async function gate(
  cost: unknown,
  hash: () => Promise<string>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'cost-gate-'))
  try {
    if (cost !== undefined) {
      await writeFile(join(dir, 'cost.json'), JSON.stringify(cost), 'utf8')
    }
    await runCostGate(dir, hash)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** A record `price_resources` would write. */
function record(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    currency: 'CNY',
    period: 'month',
    hours: 730,
    priced_at: '2026-11-07T00:00:00.000Z',
    regions: ['cn-north-4'],
    tf_hash: 'hash-a',
    items: [{ address: 'huaweicloud_compute_instance.web', spec: 'c7.large.2.linux', monthly: 312.44 }],
    unpriced: [],
    total_monthly: 312.44,
    ...overrides,
  }
}

const sameHash = (): Promise<string> => Promise.resolve('hash-a')
const otherHash = (): Promise<string> => Promise.resolve('hash-b')

describe('runCostGate', () => {
  it('passes a current record', async () => {
    await expect(gate(record(), sameHash)).resolves.toBeUndefined()
  })

  it('refuses when cost.json is absent', async () => {
    await expect(gate(undefined, sameHash))
      .rejects.toThrow(/Call price_resources/)
  })

  it('refuses a record with no priced item', async () => {
    // An empty cost is not an approved one: applying it spends money that no
    // figure on screen accounted for.
    await expect(gate(record({ items: [], total_monthly: null }), sameHash))
      .rejects.toThrow(/records no priced resource/)
  })

  it('refuses a record with no inquiry timestamp', async () => {
    await expect(gate(record({ priced_at: undefined }), sameHash))
      .rejects.toThrow(/no inquiry timestamp/)
  })

  it('refuses a record that does not say what it priced', async () => {
    // A record from before the digest existed. Re-quoting is the one action
    // that both satisfies the gate and produces a current figure.
    await expect(gate(record({ tf_hash: undefined }), sameHash))
      .rejects.toThrow(/does not record which configuration/)
  })

  it('refuses a configuration edited after it was priced', async () => {
    await expect(gate(record(), otherHash))
      .rejects.toThrow(/changed after they were priced/)
  })

  it('names the remedy for a stale record', async () => {
    await expect(gate(record(), otherHash))
      .rejects.toThrow(/price_resources again/)
  })

  it('refuses a cost.json that is not valid JSON', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cost-gate-'))
    try {
      await writeFile(join(dir, 'cost.json'), '{ broken', 'utf8')
      await expect(runCostGate(dir, sameHash))
        .rejects.toThrow(/not valid JSON/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('accepts a record whose unpriced list is not empty', async () => {
    // Unpriced resources are reported by price_resources and the user agrees to
    // the total with them visible. The gate's job is that SOMETHING was priced,
    // not that everything was.
    await expect(gate(record({
      unpriced: [{ address: 'huaweicloud_vpc.prod', reason: 'has no price of its own' }],
    }), sameHash)).resolves.toBeUndefined()
  })
})
describe('runCostGate — a plan with nothing to charge for', () => {
  it('passes a record that states nothing is billable', async () => {
    // A network of VPCs, subnets and security groups costs nothing to create.
    // It has no items either, so without the flag this record would be
    // indistinguishable from "everything went unpriced" — and the deployment
    // could never be applied at all.
    await expect(gate(
      record({ items: [], unpriced: [], total_monthly: null, nothing_billable: true }),
      sameHash,
    )).resolves.toBeUndefined()
  })

  it('still refuses an empty record that claims no such thing', async () => {
    // An older record, or one written where every resource went unpriced: the
    // absence of items is a gap, not an approval.
    await expect(gate(
      record({ items: [], unpriced: [{ address: 'a.b', reason: 'no rule' }], total_monthly: null }),
      sameHash,
    )).rejects.toThrow(/records no priced resource/)
  })

  it('holds a nothing-billable record to the same staleness rule', async () => {
    // The exemption is about what the record SAYS, not about checking it less.
    await expect(gate(
      record({ items: [], unpriced: [], total_monthly: null, nothing_billable: true }),
      otherHash,
    )).rejects.toThrow(/changed after they were priced/)
  })

  it('does not read the flag from a non-boolean', async () => {
    // `"true"` is not the writer's shape, and the gate treats anything but a
    // literal true as absent — the safe direction.
    await expect(gate(
      record({ items: [], unpriced: [], nothing_billable: 'true' }),
      sameHash,
    )).rejects.toThrow(/records no priced resource/)
  })
})

describe('runCostGate — a record the user confirmed', () => {
  /** A record whose every billable resource fell unknown, price_resources' shape. */
  function unpricedRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return record({
      items: [],
      total_monthly: null,
      unpriced: [{
        address: 'huaweicloud_compute_instance.web',
        class: 'unknown',
        reason: 'the price catalogue could not be read: HTTP 401',
      }],
      ...overrides,
    })
  }

  it('passes an all-unknown record that carries a written confirmation', async () => {
    // The one escape: the user explicitly agreed to figures from a source the
    // confirmation names. The record itself is unchanged otherwise — the gate
    // still checks it is current, below.
    await expect(gate(unpricedRecord({
      cost_confirmation: { confirmed_at: '2026-11-24T00:00:00.000Z', source: 'BSS on-demand ratings measured 2026-11-23' },
    }), sameHash)).resolves.toBeUndefined()
  })

  it('refuses the same record without a confirmation', async () => {
    // `unknown` is never free and never passes on its own: without the user's
    // agreement the record is a gap, not an approval.
    await expect(gate(unpricedRecord(), sameHash))
      .rejects.toThrow(/records no priced resource/)
  })

  it('refuses a confirmation the writer would not have produced', async () => {
    // A bare flag, a missing timestamp, an empty source: none of these is what
    // `recordCostConfirmation` writes, so none of them is the user's agreement —
    // and the one thing that can pass an unpriced record must not be forgeable
    // by shape.
    await expect(gate(unpricedRecord({ cost_confirmation: true }), sameHash))
      .rejects.toThrow(/records no priced resource/)
    await expect(gate(unpricedRecord({
      cost_confirmation: { confirmed_at: '2026-11-24T00:00:00.000Z', source: '' },
    }), sameHash)).rejects.toThrow(/records no priced resource/)
    await expect(gate(unpricedRecord({
      cost_confirmation: { source: 'a source' },
    }), sameHash)).rejects.toThrow(/records no priced resource/)
  })

  it('holds a confirmed record to the same staleness rule', async () => {
    // The exemption is about what the record SAYS, not about checking it less:
    // a confirmation for a different configuration agrees to figures for a
    // design that will not be built.
    await expect(gate(unpricedRecord({
      cost_confirmation: { confirmed_at: '2026-11-24T00:00:00.000Z', source: 'a source' },
    }), otherHash)).rejects.toThrow(/changed after they were priced/)
  })
})

describe('recordCostConfirmation', () => {
  /** A deployment directory holding the given cost record. */
  async function deployment(cost: Record<string, unknown>): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'cost-confirm-'))
    await writeFile(join(dir, 'cost.json'), JSON.stringify(cost), 'utf8')
    return dir
  }

  /** A record whose every billable resource fell unknown. */
  const allUnknown: Record<string, unknown> = {
    currency: 'CNY',
    priced_at: '2026-11-24T00:00:00.000Z',
    tf_hash: 'hash-a',
    items: [],
    known_free: [],
    unpriced: [{ address: 'huaweicloud_compute_instance.web', class: 'unknown', reason: 'HTTP 401' }],
    total_monthly: null,
  }

  it('writes the confirmation, and the gate then passes', async () => {
    const dir = await deployment(allUnknown)
    try {
      await recordCostConfirmation(dir, 'BSS on-demand ratings measured 2026-11-23')
      const written = JSON.parse(await readFile(join(dir, 'cost.json'), 'utf8')) as {
        cost_confirmation?: { confirmed_at?: unknown, source?: unknown }
      }
      expect(written.cost_confirmation?.source).toBe('BSS on-demand ratings measured 2026-11-23')
      expect(typeof written.cost_confirmation?.confirmed_at).toBe('string')
      // The confirmation is written, so reading the record back through the
      // gate is the end-to-end contract: record, then pass.
      await expect(runCostGate(dir, sameHash)).resolves.toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps every other field of the record as the writer produced it', async () => {
    const dir = await deployment(allUnknown)
    try {
      await recordCostConfirmation(dir, 'a source')
      const written = JSON.parse(await readFile(join(dir, 'cost.json'), 'utf8')) as Record<string, unknown>
      expect(written.tf_hash).toBe('hash-a')
      expect(written.unpriced).toEqual(allUnknown.unpriced)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('refuses a record that already holds priced items', async () => {
    // The gate passes such a record on its quotes; a confirmation there would
    // let a manual source read as the basis of figures the API itself produced.
    const dir = await deployment({
      ...allUnknown,
      items: [{ address: 'huaweicloud_compute_instance.web', monthly: 262.8, class: 'billable' }],
    })
    try {
      await expect(recordCostConfirmation(dir, 'a source'))
        .rejects.toThrow(/already holds 1 priced resource/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('refuses a record that states nothing is billable', async () => {
    const dir = await deployment({
      ...allUnknown,
      unpriced: [],
      nothing_billable: true,
    })
    try {
      await expect(recordCostConfirmation(dir, 'a source'))
        .rejects.toThrow(/nothing billable/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('refuses a degenerate record with neither items nor unpriced entries', async () => {
    // Not a shape price_resources writes for this plan; confirming it would
    // manufacture an approval for a record nobody can interpret.
    const dir = await deployment({ tf_hash: 'hash-a', items: [], unpriced: [] })
    try {
      await expect(recordCostConfirmation(dir, 'a source'))
        .rejects.toThrow(/Call price_resources before confirming/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('refuses when there is no cost record at all', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cost-confirm-'))
    try {
      await expect(recordCostConfirmation(dir, 'a source'))
        .rejects.toThrow(/Call price_resources/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
