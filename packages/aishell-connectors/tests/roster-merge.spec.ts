/**
 * Filing a resource twice must not forget what the first write learned.
 *
 * ## The rule under test
 *
 * Two writers file roster entries: an enumeration files what the system reports,
 * and `setRoute` files a hop's protocol so its credential form becomes reachable.
 * Neither knows about the other's fields, and a merge that spread only the
 * arriving record would let each erase the other's work.
 *
 * The case that makes it visible: a person writes a route through `bastion-1`
 * with `protocol: 'ssh'`, which is what makes its key form reachable. An
 * enumeration afterwards reports the same machine — with an address, and with no
 * protocol, because a cloud knows a machine and not what speaks on it. If the
 * enumeration replaces the entry, `resource_credential` answers "no protocol
 * recorded", and the person who just wrote the route cannot supply the key it
 * needs.
 *
 * The mirror case is the same defect from the other side: a hop that carries
 * `kind`/`id` alone must not erase the address an enumeration learned, or the
 * edge dials nothing.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileTargetStore } from '../src/store.ts'

/** A store in a throwaway home, holding one configured target. */
let dir = ''
let store: FileTargetStore

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aishell-roster-'))
  store = new FileTargetStore(dir)
  store.put({ label: 'hw-prod', kind: 'huaweicloud' })
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('filing a roster entry', () => {
  it('keeps the protocol a route filed when an enumeration reports the same machine without one', () => {
    store.file('hw-prod', { kind: 'ecs', id: 'bastion-1', endpoint: { host: '10.0.0.1', port: 22 }, protocol: 'ssh' })
    store.file('hw-prod', { kind: 'ecs', id: 'bastion-1', endpoint: { host: '10.0.0.1', port: 22 } })

    expect(store.roster('hw-prod')).toEqual([
      { kind: 'ecs', id: 'bastion-1', endpoint: { host: '10.0.0.1', port: 22 }, protocol: 'ssh' },
    ])
  })

  it('keeps the address an enumeration filed when a hop names only the resource', () => {
    store.file('hw-prod', { kind: 'rds', id: 'rds-prod', protocol: 'mysql', endpoint: { host: '10.0.3.7', port: 3306 } })
    store.file('hw-prod', { kind: 'rds', id: 'rds-prod' })

    expect(store.roster('hw-prod')).toEqual([
      { kind: 'rds', id: 'rds-prod', protocol: 'mysql', endpoint: { host: '10.0.3.7', port: 3306 } },
    ])
  })

  it('takes a value that contradicts the stored one, because the arriving report is newer', () => {
    store.file('hw-prod', { kind: 'rds', id: 'rds-prod', protocol: 'mysql', endpoint: { host: '10.0.3.7', port: 3306 } })
    store.file('hw-prod', { kind: 'rds', id: 'rds-prod', protocol: 'postgresql', endpoint: { host: '10.0.4.8', port: 5432 } })

    expect(store.roster('hw-prod')).toEqual([
      { kind: 'rds', id: 'rds-prod', protocol: 'postgresql', endpoint: { host: '10.0.4.8', port: 5432 } },
    ])
  })

  it('tells two pods of one name apart by namespace', () => {
    store.file('hw-prod', { kind: 'pod', id: 'mysql-0', namespace: 'prod' })
    store.file('hw-prod', { kind: 'pod', id: 'mysql-0', namespace: 'default' })

    expect(store.roster('hw-prod')).toHaveLength(2)
  })
})