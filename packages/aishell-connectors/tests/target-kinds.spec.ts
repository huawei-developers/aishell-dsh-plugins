/**
 * What the add-environment form offers as a connector.
 *
 * ## The rule
 *
 * Only connectors whose `roles` include `target` may be an environment's kind.
 * A `protocol`-only connector (mysql, ssh, tcp) opens a *resource*; a target of
 * that kind would have no operations and no `connect`, so the row would read
 * `served: false` forever — and the person who created it would have no way to
 * learn that the cause was the pick they made from this list.
 *
 * ## Why `roles` and not `kind !== undefined`
 *
 * The wire type marks both `kind` and `protocol` optional, and the Host derives
 * `roles` from the methods a connector implements (§9.2) precisely so a consumer
 * does not have to infer meaning from which fields happen to be present. The two
 * tests agree on today's connectors, which is exactly why a test is needed: the
 * version that reads `kind` alone would start disagreeing the first time a
 * connector declared fields for a different combination, and nothing would throw.
 */

import { describe, it, expect } from 'vitest'
import { targetKinds } from '../src/client/api.ts'
import type { ConnectorRow } from '../src/client/api.ts'

/** One connector, with only the fields the picker reads. */
function connector(id: string, extras: Partial<ConnectorRow>): ConnectorRow {
  return { id, ...extras } as ConnectorRow
}

describe('add-form connector picker', () => {
  it('offers a connector that holds the target role', () => {
    expect(targetKinds([connector('huaweicloud#2', { kind: 'huaweicloud', roles: ['target'] })]))
      .toEqual(['huaweicloud'])
  })

  it('does not offer a protocol-only connector', () => {
    // mysql opens resources; it has no `kind` and cannot serve a target.
    expect(targetKinds([connector('mysql#4', { protocol: 'mysql', roles: ['protocol'] })]))
      .toEqual([])
  })

  it('does not offer a transport-only connector', () => {
    expect(targetKinds([connector('ssh#3', { protocol: 'ssh', roles: ['transport'] })]))
      .toEqual([])
  })

  it('offers a connector holding several roles that includes target', () => {
    // A connector that is both a transport and a target kind is still a valid
    // pick — the role being present is the whole test, not being the only one.
    expect(targetKinds([connector('k8s#5', { kind: 'kubernetes', roles: ['target', 'transport'] })]))
      .toEqual(['kubernetes'])
  })

  it('never offers a kind from a connector without the target role', () => {
    // The case the `kind !== undefined` version would get wrong: a `kind` that is
    // present for some other reason. `roles` says it is not a target.
    expect(targetKinds([connector('odd#9', { kind: 'odd', roles: ['protocol'] })])).toEqual([])
  })

  it('de-duplicates and sorts, so the list is stable across reloads', () => {
    const rows = [
      connector('z#1', { kind: 'zeta', roles: ['target'] }),
      connector('a#2', { kind: 'alpha', roles: ['target'] }),
      connector('z2#3', { kind: 'zeta', roles: ['target'] }),
    ]
    expect(targetKinds(rows)).toEqual(['alpha', 'zeta'])
  })

  it('offers nothing when nothing is installed', () => {
    // The form renders its "install a connector first" notice for this.
    expect(targetKinds([])).toEqual([])
  })
})