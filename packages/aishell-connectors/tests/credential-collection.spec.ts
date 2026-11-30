/**
 * Whose card a repeated credential request brings forward.
 *
 * ## The rule under test
 *
 * A credential belongs to the **environment**, not to a conversation, so any
 * conversation may ask for the same one. The first ask puts a card on screen;
 * a later ask has none of its own and finds the first one already collecting.
 *
 * **The reveal must name the session that opened it.** Addressing the one
 * pressing now would raise a form in a conversation holding nothing — measured:
 * two tabs on one target each pressed "Add credential", and the second tab's
 * reveal addressed a card it did not have, while the first tab's card stayed
 * where it was.
 *
 * The collection is keyed by scope alone, which is right: two collectors on one
 * scope would race the same credential-store entry. What was missing is that
 * the key carried no memory of who started it.
 */

import { describe, it, expect, beforeEach } from 'vitest'
import { ConnectorsService, type ServiceDeps } from '../src/service.ts'
import { HandleRegistry } from '../src/registry.ts'
import type { Connector } from '../src/types.ts'
import { withScope } from '../src/call.ts'

/** Every form the service put on screen, and every reveal it asked for. */
let forms: { readonly sessionId: string; readonly title: string }[]
let reveals: string[]

/**
 * Releasing one form's answer, so a second case starts with nothing collecting.
 *
 * The service tracks a collection by scope until its promise settles; a case
 * that left one hanging would make the next case's first ask join it instead of
 * opening a card.
 */
let answers: ((value: { kind: 'cancelled' }) => void)[]

/** A target with a credential form declared, and nothing else. */
const cloud: Connector<unknown> = {
  kind: 'cloud',
  label: { en: 'Cloud' },
  // A fixture row needs no drawing; the contract requires one.
  icon: { paths: [], description: { en: 'x' } },
  enrollment: [{ method: 'form', schema: { type: 'object' } as never }],
  parse: () => ({ ok: true, auth: {} }),
  describe: () => ({ method: 'none', label: { en: 'Cloud' }, identity: { id: 'cloud' } }),
}

/** Dependencies whose form door records what it was asked to do. */
function deps(): ServiceDeps {
  return {
    readCredential: () => undefined,
    writeCredential: () => true,
    deleteCredential: () => {},
    store: {
      get: (label: string) => (label === 'hw' ? { label: 'hw', kind: 'cloud', resources: [], route: [], serviceRoute: [] } : undefined),
      list: () => [],
      roster: () => [],
      set: () => {},
      delete: () => {},
      save: () => {},
      file: () => {},
    } as never,
    askCredentialForm: {
      open: (request) => {
        forms.push(request as never)
        // Held open, so a second ask finds a collection in flight — which is the
        // situation this suite is about.
        return new Promise((resolve) => { answers.push(resolve as never) })
      },
      reveal: (sessionId: string) => { reveals.push(sessionId) },
    },
    hasSession: () => true,
  }
}

/** A service over that connector. */
function make(): ConnectorsService {
  const service = new ConnectorsService(deps(), new HandleRegistry(), 'readOnly')
  ;(service as unknown as { registerConnector: (c: Connector<unknown>) => () => void })
    .registerConnector(cloud)
  return service
}

beforeEach(() => {
  forms = []
  reveals = []
  answers = []
})

describe('two conversations asking for one credential', () => {
  it('opens one form, in the conversation that asked first', async () => {
    const service = make()

    const first = await withScope({ session: 'tab-a' }, () => service.openCredentialForm({ target: 'hw' }))
    const second = await withScope({ session: 'tab-b' }, () => service.openCredentialForm({ target: 'hw' }))

    expect(first.ok && second.ok).toBe(true)
    // One card, not two: the environment holds one credential.
    expect(forms).toHaveLength(1)
    expect(forms[0]?.sessionId).toBe('tab-a')
  })

  it('reveals the first conversation\'s card, not the presser\'s', async () => {
    const service = make()
    await withScope({ session: 'tab-a' }, () => service.openCredentialForm({ target: 'hw' }))
    await withScope({ session: 'tab-b' }, () => service.openCredentialForm({ target: 'hw' }))

    // The defect: `reveal` was handed `tab-b`, which holds no card.
    expect(reveals).toEqual(['tab-a'])
  })

  it('starts a fresh collection once the first one settles', async () => {
    // A collection that ended leaves the map empty, so the next ask is a new
    // form rather than a reveal of one that is gone.
    const service = make()
    await withScope({ session: 'tab-a' }, () => service.openCredentialForm({ target: 'hw' }))
    answers[0]?.({ kind: 'cancelled' })
    // Let the settle handler clear the map before asking again.
    await new Promise(resolve => setTimeout(resolve, 0))

    await withScope({ session: 'tab-b' }, () => service.openCredentialForm({ target: 'hw' }))

    expect(forms).toHaveLength(2)
    expect(forms[1]?.sessionId).toBe('tab-b')
    // A new card has nothing to reveal; the second ask opened one instead.
    expect(reveals).toEqual([])
  })
})