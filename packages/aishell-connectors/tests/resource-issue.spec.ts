/**
 * The configuration page's door to a credential its system mints.
 *
 * ## The gap this pins
 *
 * A cluster's kubeconfig is issued by the cloud on request; there are no fields
 * to type. The page's only credential path drew a connector-declared form, and a
 * form over a kubeconfig slot asks for the wrong secret in the right place — so
 * the page could not obtain one at all, and the value was reachable only from a
 * conversation.
 *
 * `issueResourceCredential` is that path. It resolves the owner the same way the
 * tool's arm does, refuses a resource whose credential a person has to supply,
 * and files what the system returned through one shared write.
 */

import { describe, it, expect, beforeEach } from 'vitest'
import { ConnectorsService, type ServiceDeps } from '../src/service.ts'
import { HandleRegistry } from '../src/registry.ts'
import type { Connector } from '../src/types.ts'

/** What the issuer was asked for, and what reached the store. */
let issued: { target: string; resource: { kind: string; id: string; namespace?: string } }[]
let written: { scope: unknown; auth: unknown }[]

/** The two roster entries: one the system issues for, one it does not. */
const cluster = { kind: 'cloud-cluster', id: 'c1', namespace: 'cn-north-4' }
const database = { kind: 'cloud-rds', id: 'rds-1', namespace: 'cn-north-4', protocol: 'mysql' }

/** A cloud connector that mints a cluster's credential and cannot type a password. */
const cloud: Connector<unknown> = {
  kind: 'cloud',
  label: { en: 'Cloud' },
  // A fixture row needs no drawing; the contract requires one.
  icon: { paths: [], description: { en: 'x' } },
  connectFor: ['cloud-cluster'],
  connect: async () => { throw new Error('not opened in this test') },
  enrollment: [
    { method: 'form', schema: { type: 'object' } as never },
    {
      method: 'issued',
      // The kind this fixture mints for; a row reads it to decide whether to
      // offer the control.
      kind: 'cluster',
      issue: async (_auth, request) => {
        issued.push({ target: request.target, resource: request.resource })
        return { kubeconfig: 'issued-document' }
      },
    },
  ],
  parse(value, via) {
    const raw = value as { kubeconfig?: unknown }
    return via === 'issued' && typeof raw.kubeconfig === 'string'
      ? { ok: true, auth: { kubeconfig: raw.kubeconfig } }
      : { ok: false, error: 'not an issued document' }
  },
  describe: () => ({ method: 'none', label: { en: 'Cloud' }, identity: { id: 'cloud' } }),
}

/** Dependencies over a target holding both roster entries. */
function deps(): ServiceDeps {
  return {
    readCredential: scope => (scope.resource === undefined ? { ak: 'ak', sk: 'sk' } : undefined),
    writeCredential: (scope, auth) => { written.push({ scope, auth }); return true },
    deleteCredential: () => {},
    store: {
      get: (label: string) => (label === 'hw'
        ? { label: 'hw', kind: 'cloud', resources: [cluster, database], route: [], serviceRoute: [] }
        : undefined),
      list: () => [],
      roster: (label: string) => (label === 'hw' ? [cluster, database] : []),
      set: () => {},
      delete: () => {},
      save: () => {},
      file: () => {},
    } as never,
    hasSession: () => true,
  }
}

/** A service with the cloud connector mounted. */
function make(): ConnectorsService {
  const service = new ConnectorsService(deps(), new HandleRegistry(), 'readOnly')
  ;(service as unknown as { registerConnector: (c: Connector<unknown>) => () => void })
    .registerConnector(cloud)
  return service
}

beforeEach(() => {
  issued = []
  written = []
})

describe('obtaining a credential the system issues', () => {
  it('asks for the roster entry\'s kind, which the page did not have to restate', async () => {
    // The scope names an id; the kind is what the enumeration filed it under.
    const result = await make().issueResourceCredential({ target: 'hw', resource: 'c1', namespace: 'cn-north-4' })

    expect(result.ok).toBe(true)
    expect(issued).toEqual([{
      target: 'hw',
      resource: { kind: 'cloud-cluster', id: 'c1', namespace: 'cn-north-4' },
    }])
    expect(written).toEqual([{
      scope: { target: 'hw', resource: 'c1', namespace: 'cn-north-4' },
      auth: { kubeconfig: 'issued-document' },
    }])
  })

  it('refuses a target\'s own credential, which names no resource', async () => {
    // The issuer is asked *for a resource*; a target names none, so this is not
    // the call that obtains one.
    const result = await make().issueResourceCredential({ target: 'hw' })

    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.code).toBe('enrollment-failed')
    expect(issued).toEqual([])
  })

  it('refuses a resource whose credential a person has to supply', async () => {
    // A database's password is not minted by anything. The owner resolution
    // finds it has a protocol and looks for the connector that speaks it —
    // absent here — and `unknown-target` is that refusal's own code, which the
    // page shows as a sentence. What this case is about is the outcome: nothing
    // was issued and nothing was filed.
    const result = await make().issueResourceCredential({
      target: 'hw', resource: 'rds-1', namespace: 'cn-north-4',
    })

    expect(result.ok).toBe(false)
    expect(issued).toEqual([])
    expect(written).toEqual([])
  })

  it('refuses an id the roster does not hold', async () => {
    const result = await make().issueResourceCredential({ target: 'hw', resource: 'absent' })

    expect(result.ok).toBe(false)
    expect(written).toEqual([])
  })

  it('refuses a target that does not exist', async () => {
    const result = await make().issueResourceCredential({ target: 'nope', resource: 'c1' })

    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.code).toBe('unknown-target')
  })
})