/**
 * The permission gate: which way a tier move points, and when a card is stale.
 *
 * ## What is under test
 *
 * The control asks before **every** move, so the question is no longer "does this
 * direction ask" — it is "which way is this move, and which sentence does the
 * card need". Widening hands the agent authority it did not have; narrowing only
 * takes it back. The two are not the same risk, and a card written for one
 * describes the wrong thing when shown for the other.
 *
 * The predicates are imported from the panel's own write module rather than
 * restated here, so the test fails if the shipped decision changes.
 */

import { describe, it, expect } from 'vitest'
import { gateStillAsks, widensAuthority, type PermissionTier, type TargetRow } from '../src/client/api.ts'

/** One row, with only the fields the gate reads set to something. */
function row(label: string, permission: PermissionTier): TargetRow {
  return { label, permission, writable: permission !== 'readOnly' } as TargetRow
}

describe('permission gate — which way a move points', () => {
  it('counts leaving read-only as granting authority', () => {
    // The move whose consequence is not undoable by moving back: a write that
    // landed in that moment stays landed.
    expect(widensAuthority('readOnly', 'approvedWrite')).toBe(true)
  })

  it('counts dropping the per-write approval as granting authority', () => {
    // Writes stop being shown to a person one at a time. Less to warn about than
    // leaving read-only, and still not narrowing.
    expect(widensAuthority('approvedWrite', 'autonomousWrite')).toBe(true)
  })

  it('does not count a step back as granting authority', () => {
    expect(widensAuthority('autonomousWrite', 'approvedWrite')).toBe(false)
    expect(widensAuthority('approvedWrite', 'readOnly')).toBe(false)
  })

  it('is a strict escalation, so a tier is never a widening of itself', () => {
    // A control that reported a no-op move as a widening would raise a card over
    // a change nobody asked for.
    for (const tier of ['readOnly', 'approvedWrite', 'autonomousWrite'] as const) {
      expect(widensAuthority(tier, tier)).toBe(false)
    }
  })

  it('reads the order from one place', () => {
    // `readOnly < approvedWrite < autonomousWrite` is what every surface draws
    // left to right; a second spelling of that order is how a control ends up
    // pointing the other way.
    expect(widensAuthority('readOnly', 'autonomousWrite')).toBe(true)
    expect(widensAuthority('autonomousWrite', 'readOnly')).toBe(false)
  })
})

describe('permission gate — the snapshot decides whether it still asks', () => {
  it('stays open while the target is there and still read-only', () => {
    expect(gateStillAsks('hw-prod', [row('hw-prod', 'readOnly'), row('stg-01', 'readOnly')])).toBe(true)
  })

  it('closes when the target was widened elsewhere', () => {
    // Another tab, the agent, or a tool — whoever did it. The card would
    // otherwise keep asking "leave read-only?" about a target that already has.
    expect(gateStillAsks('hw-prod', [row('hw-prod', 'autonomousWrite')])).toBe(false)
  })

  it('closes when the target moved to the middle tier elsewhere', () => {
    // The card asks whether to leave read-only. A pair already at `confirm` has
    // answered that question, so the card is asking about a settled fact —
    // whichever of the two write-permitting tiers it landed on.
    expect(gateStillAsks('hw-prod', [row('hw-prod', 'approvedWrite')])).toBe(false)
  })

  it('closes when the target is gone from the registry', () => {
    // A card naming a row the list no longer holds cannot be confirmed into
    // anything: `setPermission` would refuse the label.
    expect(gateStillAsks('hw-prod', [row('stg-01', 'readOnly')])).toBe(false)
  })

  it('stays open when a different target changed', () => {
    // `stg-01` becoming writable says nothing about whether `hw-prod` may be.
    expect(gateStillAsks('hw-prod', [row('hw-prod', 'readOnly'), row('stg-01', 'autonomousWrite')])).toBe(true)
  })

  it('is a no-op when no gate is open', () => {
    expect(gateStillAsks(undefined, [row('hw-prod', 'readOnly')])).toBe(false)
  })
})