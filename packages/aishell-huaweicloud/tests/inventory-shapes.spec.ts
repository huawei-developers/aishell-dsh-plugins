/**
 * The inventory parsers against what a service can actually send.
 *
 * ## The defect this pins
 *
 * A JSON body is whatever the service sent, and an array in it may carry holes:
 * `regions: [null]` is a shape this account's inventory answered with. The
 * summary parser read `.region_id` off each element without checking the element
 * itself, so one hole threw out of the whole call and the model got
 * `Cannot read properties of undefined` instead of the account it asked for.
 *
 * Every level of every parser is read defensively here — the record, the element,
 * and the field — because a shape that reaches one level can reach any of them.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

/** The body the mocked transport answers with. */
let answered: unknown

vi.mock('../src/http.ts', async () => {
  const actual = await vi.importActual<typeof import('../src/http.ts')>('../src/http.ts')
  return {
    ...actual,
    // **The domain lookup answers first, and it is not the body under test.**
    // `domainIdOf` runs before every inventory call; answering it with the
    // inventory body made the transport refuse before a parser was reached.
    signedRequest: vi.fn(async (call: { readonly url: string }) => ({
      ok: true,
      status: 200,
      headers: {},
      truncated: false,
      body: call.url.includes('/v3/auth/domains') ? { domains: [{ id: 'domain-1' }] } : answered,
    })),
  }
})

const { inventorySummary, inventoryTypes, inventoryResources } = await import('../src/inventory.ts')

const credentials = { ak: 'a', sk: 's' }

beforeEach(() => { answered = null })

describe('the summary parser', () => {
  it('answers an empty summary for a body that is not a list', async () => {
    for (const body of [null, {}, 'text', 7]) {
      answered = body
      // oxlint-disable-next-line no-await-in-loop -- one shape at a time: `answered` is shared
      await expect(inventorySummary(credentials)).resolves.toEqual({ providers: [], total: 0 })
    }
  })

  it('skips a provider entry that is nothing', async () => {
    answered = [null, undefined, {}, { provider: 'hws' }]
    const summary = await inventorySummary(credentials)
    expect(summary.providers).toEqual([{ provider: 'hws', types: [] }])
  })

  it('skips a type entry that is nothing', async () => {
    answered = [{ provider: 'hws', types: [null, { type: 't' }] }]
    const summary = await inventorySummary(credentials)
    expect(summary.providers[0]?.types).toEqual([{ type: 't', total: 0, regions: [] }])
  })

  it('skips a region entry that is nothing', async () => {
    // The shape that produced the reported crash.
    answered = [{ provider: 'hws', types: [{ type: 't', regions: [null, { region_id: 'r1', count: 2 }] }] }]
    const summary = await inventorySummary(credentials)
    expect(summary.providers[0]?.types[0]).toEqual({
      type: 't', total: 2, regions: [{ region: 'r1', count: 2 }],
    })
  })

  it('skips a region whose only field is the wrong type', async () => {
    answered = [{ provider: 'hws', types: [{ type: 't', regions: [{ region_id: 'r1', count: 'many' }] }] }]
    const summary = await inventorySummary(credentials)
    expect(summary.providers[0]?.types[0]?.regions).toEqual([])
  })
})

describe('the provider-and-type parser', () => {
  it('skips holes at both levels', async () => {
    answered = { resource_providers: [null, { provider: 'hws', resource_types: [null, { name: 't' }] }] }
    const providers = await inventoryTypes(credentials)
    expect(providers).toEqual([{ provider: 'hws', name: 'hws', types: [{ name: 't', nameLocal: 't' }] }])
  })
})

describe('the resource-page parser', () => {
  it('skips a resource entry that is nothing', async () => {
    answered = { resources: [null, { id: 'r1' }], page_info: {} }
    const page = await inventoryResources(credentials, {})
    expect(page.resources).toEqual([{
      id: 'r1', name: 'r1', provider: '', type: '', region: '', state: '',
    }])
  })

  it('answers an empty page for a body it cannot read', async () => {
    for (const body of [null, {}, 3]) {
      answered = body
      // oxlint-disable-next-line no-await-in-loop -- one shape at a time: `answered` is shared
      await expect(inventoryResources(credentials, {})).resolves.toEqual({ resources: [] })
    }
  })
})
