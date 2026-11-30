/**
 * A credential the system issues, and the door it has to name on the way in.
 *
 * ## The rule under test
 *
 * A connector that declares more than one enrollment parses by the same
 * discriminant: `parse(value, via)`. An access key pair typed into a form and a
 * kubeconfig obtained from a system are different credentials checked against
 * different arms, so the `via` the framework passes decides which arm runs.
 *
 * ## The defect this pins
 *
 * `fileCredential` passed `'form'` unconditionally, which was correct while a
 * form was the only way in. An issued credential then went through the form's
 * arm and was refused — measured against the real connector, a cluster whose
 * cloud answered with a valid kubeconfig failed with "an access key ID (AK) is
 * required", so a person could not obtain a cluster credential at all and the
 * refusal named a field they had no way to supply.
 *
 * The failure is invisible to a single-enrollment connector, which is why the
 * connector here declares both.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { withScope } from '../src/call.ts'
import { ConnectorsService, type ServiceDeps } from '../src/service.ts'
import { HandleRegistry } from '../src/registry.ts'
import type { Connector } from '../src/types.ts'

/** What the connector was asked to parse, and under which enrollment. */
const parsedAs: { value: unknown; via: string }[] = []

/** What reached the credential store. */
const written: { scope: unknown; auth: unknown }[] = []

/** The roster entry the issuer is asked about. */
const cluster = { kind: 'cloud-cluster', id: 'c1', namespace: 'cn-north-4' }

/** A cloud connector: an account key by form, a cluster document by issuance. */
const cloud: Connector<unknown> = {
  kind: 'cloud',
  label: { en: 'Cloud' },
  // A fixture row needs no drawing; the contract requires one.
  icon: { paths: [], description: { en: 'x' } },
  // The kinds this connector opens an edge to. It is also how the framework
  // finds the connector that can obtain one of those resource's credentials —
  // a resource with no protocol has no other way to be matched to an issuer.
  connectFor: ['cloud-cluster'],
  connect: async () => { throw new Error('not opened in this test') },
  enrollment: [
    { method: 'form', schema: { type: 'object' } as never },
    {
      method: 'issued',
      // The kind this fixture mints for; a row reads it to decide whether to
      // offer the control.
      kind: 'cloud-cluster',
      issue: async (auth, request) => {
        if (request.resource.kind !== 'cloud-cluster') throw new Error('not mine to issue')
        return { kubeconfig: `issued-with-${JSON.stringify(auth)}` }
      },
    },
  ],
  parse(value, via) {
    parsedAs.push({ value, via })
    // The two arms are mutually exclusive on purpose: a value filed under the
    // wrong one has to fail here, or the assertion below proves nothing.
    const raw = value as { ak?: unknown; kubeconfig?: unknown }
    if (via === 'issued') {
      return typeof raw.kubeconfig === 'string'
        ? { ok: true, auth: { kubeconfig: raw.kubeconfig } }
        : { ok: false, error: 'issued nothing' }
    }
    return typeof raw.ak === 'string'
      ? { ok: true, auth: { ak: raw.ak } }
      : { ok: false, error: 'an access key ID (AK) is required' }
  },
  describe: () => ({ method: 'none', label: { en: 'Cloud' }, identity: { id: 'cloud' } }),
}

/** One form answer the person gave, so a case can say what happened. */
type FormAnswer = { kind: 'cancelled' } | { kind: 'submitted'; value: Record<string, unknown> }

/** The deps: one target, one cluster on its roster, one account key in the store. */
function deps(formAnswer: FormAnswer = { kind: 'cancelled' }): ServiceDeps {
  return {
    readCredential: scope => (scope.resource === undefined ? { ak: 'ak', sk: 'sk' } : undefined),
    writeCredential: (scope, auth) => { written.push({ scope, auth }); return true },
    deleteCredential: () => {},
    store: {
      get: (label: string) => (label === 'hw' ? { label: 'hw', kind: 'cloud', resources: [cluster], route: [], serviceRoute: [] } : undefined),
      list: () => [],
      roster: (label: string) => (label === 'hw' ? [cluster] : []),
      set: () => {},
      delete: () => {},
      save: () => {},
      file: () => {},
    } as never,
    // The form is a door a case can watch: every case says what a person did
    // when it opened, because the failures here are about which door was used.
    askCredentialForm: {
      open: async (request) => { forms.push(request); return formAnswer },
      reveal: () => {},
    },
    hasSession: () => true,
  }
}

/** Every form the service put on screen, in order. */
const forms: { readonly title: string; readonly schema: unknown }[] = []

/** A service with the cloud connector mounted, and one target using it. */
function make(formAnswer?: FormAnswer): ConnectorsService {
  const service = new ConnectorsService(deps(formAnswer), new HandleRegistry(), 'readOnly')
  // Registered rather than assigned: `registerConnector` is what every real
  // mount goes through, so a test that bypassed it could pass against a shape
  // the service never holds.
  ;(service as unknown as { registerConnector: (c: Connector<unknown>) => () => void })
    .registerConnector(cloud)
  return service
}

/** Both recorders clear per case: they are module-level so an assertion can read
 *  what a single call did, and a suite that accumulated across cases would report
 *  a count no single call produced. */
beforeEach(() => {
  parsedAs.length = 0
  written.length = 0
  forms.length = 0
})

describe('an issued credential is parsed under its own enrollment', () => {
  it('files a document the system issued', async () => {
    const result = await make().askCredential({ target: 'hw', resource: 'c1', namespace: 'cn-north-4' })
    expect(result.ok).toBe(true)
    // The value the issuer produced is the value that reached the store, which
    // is the claim a caller depends on: nothing between them rewrote it.
    expect(written).toHaveLength(1)
    expect(written[0]?.auth).toEqual({ kubeconfig: 'issued-with-{"ak":"ak","sk":"sk"}' })
  })

  it('tells `parse` which door the value came in by', async () => {
    await make().askCredential({ target: 'hw', resource: 'c1', namespace: 'cn-north-4' })
    // `form` here is what made the real connector refuse a valid kubeconfig.
    expect(parsedAs).toEqual([{ value: { kubeconfig: 'issued-with-{"ak":"ak","sk":"sk"}' }, via: 'issued' }])
  })

  it('asks the issuer for the resource the scope names', async () => {
    // The issuer reads `resource.kind` off the roster rather than off the call,
    // because a caller names an id and the kind is what the enumeration filed.
    const refused = await make().askCredential({ target: 'hw', resource: 'absent', namespace: 'cn-north-4' })
    expect(refused.ok).toBe(false)
    expect(written).toHaveLength(0)
  })
})

describe('a target\'s own credential is the form\'s, not the issuer\'s', () => {
  it('opens the form rather than asking the system for a document', async () => {
    // The issuer asks for a roster entry, and a target's own credential names
    // none — so taking the issued branch here asked for a resource that does not
    // exist and refused with "has no credential of its own" *while the person's
    // form was the answer a moment away*.
    const service = make()
    const result = await withScope({ session: 's1' }, () => service.askCredential({ target: 'hw' }))
    expect(forms).toHaveLength(1)
    // Declined, which is a person's answer — the point is that they were asked.
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.code).toBe('cancelled')
    expect(written).toHaveLength(0)
  })
})

describe('the panel asks for the same credential the tool does', () => {
  it('obtains an issued credential without drawing a form', async () => {
    // A cluster's row has no fields to type into, and drawing the account's
    // access-key form over it would put the wrong secret in the right slot.
    const service = make()
    const result = await withScope({ session: 's1' }, () => service.openCredentialForm({ target: 'hw', resource: 'c1', namespace: 'cn-north-4' }))
    expect(result.ok).toBe(true)
    expect(forms).toHaveLength(0)
    // The collection is started and not awaited, so this waits for it to land.
    await vi.waitFor(() => { expect(written).toHaveLength(1) })
    expect(written[0]?.auth).toEqual({ kubeconfig: 'issued-with-{"ak":"ak","sk":"sk"}' })
  })
})