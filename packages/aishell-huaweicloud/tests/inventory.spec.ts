/**
 * Which read answers which question, and what each one costs.
 *
 * ## The rule under test
 *
 * `apiexplorer` answers how to call an API; `inventory` answers what the account
 * owns. Two different questions, two different services, and the split exists
 * because filing them together made one tool carry three unrelated levels, five
 * filtering arguments and a host of its own.
 *
 * What these cases pin is the turning point inside `inventory`: a caller that
 * named nothing is asking what exists and gets a count, and one that named a
 * region is asking to see resources. Measured, the count is 1.1 KB and the
 * resources are 42 KB a page — so choosing the wrong one is not a matter of
 * taste.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

/** One response `signedRequest` will answer, in order. */
type Answer = { readonly status: number; readonly body: unknown }

const answers: Answer[] = []
const requested: string[] = []

// The module under test reaches the cloud through `signedRequest`; intercepting
// it keeps the cases about shape and choice rather than about signing.
vi.mock('../src/http.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/http.ts')>()
  return {
    ...actual,
    signedRequest: vi.fn(async (call: { readonly url: string }) => {
      requested.push(call.url)
      const next = answers.shift() ?? { status: 200, body: null }
      return { ...next, ok: next.status < 400, headers: {}, truncated: false }
    }),
  }
})

const { inventoryResources, inventorySummary, inventoryTypes } = await import('../src/inventory.ts')
const { takeInventory } = await import('../src/index.ts')

/** One account's domain, which every path is scoped by. */
const DOMAIN = { status: 200, body: { domains: [{ id: 'domain-1' }] } }

/** The credential the calls sign with; nothing about it is under test. */
const credentials = { ak: 'ak', sk: 'sk' }

beforeEach(() => {
  answers.length = 0
  requested.length = 0
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('inventory', () => {
  it('scopes every path by the account domain, learned from IAM', async () => {
    answers.push(DOMAIN, { status: 200, body: { resource_providers: [] } })
    await inventoryTypes(credentials)
    // The domain id is not a project id: measured, a project id answers
    // `RMS.00010006, domainId:<account>`.
    expect(requested[0]).toContain('/v3/auth/domains')
    expect(requested[1]).toContain('/resource-manager/domains/domain-1/')
  })

  it('counts what exists, per provider, type and region', async () => {
    answers.push(DOMAIN, {
      status: 200,
      body: [{
        provider: 'vpc',
        types: [{ type: 'vpcs', regions: [{ region_id: 'cn-north-4', count: 2 }] }],
      }],
    })
    const summary = await inventorySummary(credentials)
    expect(summary.total).toBe(2)
    expect(summary.providers[0]).toEqual({
      provider: 'vpc',
      types: [{ type: 'vpcs', total: 2, regions: [{ region: 'cn-north-4', count: 2 }] }],
    })
  })

  it('answers six fields of a resource rather than the whole record', async () => {
    // Measured: a real page is 42 KB of `properties`, checksums and endpoint
    // ids for twenty resources; the six fields a caller acts on are a tenth.
    answers.push(DOMAIN, {
      status: 200,
      body: {
        resources: [{
          id: 'r-1', name: 'vpc-test-01', provider: 'vpc', type: 'vpcs',
          region_id: 'cn-north-4', state: 'Normal',
          properties: { huge: 'x'.repeat(1000) },
          checksum: 'abc',
        }],
        page_info: { next_marker: 'm-1' },
      },
    })
    const page = await inventoryResources(credentials, { limit: 1 })
    expect(page.resources[0]).toEqual({
      id: 'r-1', name: 'vpc-test-01', provider: 'vpc', type: 'vpcs', region: 'cn-north-4', state: 'Normal',
    })
    expect(page.nextMarker).toBe('m-1')
  })

  it('passes only the filters the service honours', async () => {
    answers.push(DOMAIN, { status: 200, body: { resources: [] } })
    await inventoryResources(credentials, { region: 'cn-north-4', name: 'vpc-test-01', limit: 5 })
    // Measured: `provider=` is ignored and `type=` is refused by this route,
    // so neither is a filter this offers.
    expect(requested[1]).toContain('region_id=cn-north-4')
    expect(requested[1]).toContain('name=vpc-test-01')
    expect(requested[1]).toContain('limit=5')
    expect(requested[1]).not.toContain('provider=')
  })

  it('omits the next marker when there is no next page', async () => {
    answers.push(DOMAIN, { status: 200, body: { resources: [], page_info: {} } })
    const page = await inventoryResources(credentials, {})
    expect(page.nextMarker).toBeUndefined()
  })

  it('refuses when IAM reports no domain, rather than guessing one', async () => {
    answers.push({ status: 200, body: { domains: [] } })
    await expect(inventorySummary(credentials)).rejects.toThrow(/domain id/)
  })
})

describe('which level a call takes', () => {
  // The split the two operations exist for: a caller that named nothing is
  // asking what exists, and one that named a region is asking to see things.
  // Getting it backwards answers 1.1 KB when 42 KB was wanted, or the reverse.
  const auth = { ak: 'ak', sk: 'sk' }

  it('counts when nothing is named', async () => {
    answers.push(DOMAIN, { status: 200, body: [] })
    const answer = await takeInventory(auth, {}) as { total?: number }
    expect(answer.total).toBe(0)
    expect(requested[1]).toContain('/all-resources/summary')
  })

  it('lists when a region is named, even without `detail`', async () => {
    answers.push(DOMAIN, { status: 200, body: { resources: [] } })
    const answer = await takeInventory(auth, { region: 'cn-north-4' }) as { resources?: unknown[] }
    expect(answer.resources).toEqual([])
    expect(requested[1]).toContain('/all-resources?')
    expect(requested[1]).toContain('region_id=cn-north-4')
  })

  it('lists when `detail` asks for it and nothing is named', async () => {
    answers.push(DOMAIN, { status: 200, body: { resources: [] } })
    await takeInventory(auth, { detail: true })
    expect(requested[1]).toContain('/all-resources?')
  })

  it('lists the type names when `types` asks for them', async () => {
    answers.push(DOMAIN, { status: 200, body: { resource_providers: [] } })
    const answer = await takeInventory(auth, { types: true }) as { providers?: unknown[] }
    expect(answer.providers).toEqual([])
    expect(requested[1]).toContain('/all-providers')
  })
})
