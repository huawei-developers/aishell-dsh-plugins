/**
 * What the balance summary says when the BSS calls behind it fail.
 *
 * An empty balances list is a conclusion about money — "this account holds
 * nothing" — and a call that never answered is not that conclusion. These
 * tests pin the split: the half of the summary that answered is reported with
 * its data, and `error` names the half that did not, with the endpoint and
 * status that failed.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

/** What the stubbed endpoint answers per BSS path. */
let byPath: Record<string, { status: number, body: string }>

vi.mock('../src/bss-endpoint.ts', () => ({
  signedBssHttp: async (_method: string, path: string) => {
    const preset = byPath[path.split('?')[0] ?? path]
    if (preset === undefined) {
      return { status: 404, body: 'no preset', endpoint: 'https://bss.myhuaweicloud.com' }
    }
    return { status: preset.status, body: preset.body, endpoint: 'https://bss.myhuaweicloud.com' }
  },
}))

const { queryBalanceSummary } = await import('../src/tools/balance_summary.ts')

const BALANCES_PATH = '/v2/accounts/customer-accounts/balances'
const COUPONS_PATH = '/v2/promotions/benefits/coupons'

/** One usable balance and one zero-balance reward account, as the API sends it. */
const BALANCES_BODY = JSON.stringify({
  account_balances: [
    { account_type: 1, amount: 100.5, currency: 'CNY' },
    { account_type: 5, amount: 0, currency: 'CNY' },
  ],
})

/** One cash coupon with a remaining balance. */
const COUPONS_BODY = JSON.stringify({
  count: 1,
  user_coupons: [
    { coupon_id: 'CP1', coupon_type: 1, balance: 25, expire_time: '2026-12-31T00:00:00Z' },
  ],
})

beforeEach(() => {
  byPath = {}
})

describe('queryBalanceSummary', () => {
  it('reports balances and coupons when both queries answer', async () => {
    byPath[BALANCES_PATH] = { status: 200, body: BALANCES_BODY }
    byPath[COUPONS_PATH] = { status: 200, body: COUPONS_BODY }
    const summary = await queryBalanceSummary()
    expect(summary.error).toBeUndefined()
    // The zero-balance reward entry is noise and is filtered.
    expect(summary.balances).toEqual([
      { account_type: 1, account_type_name: '余额', amount: 100.5, currency: 'CNY' },
    ])
    expect(summary.coupons.total_balance).toBe(25)
  })

  it('keeps the balances and names the coupons a refused query left unread', async () => {
    byPath[BALANCES_PATH] = { status: 200, body: BALANCES_BODY }
    byPath[COUPONS_PATH] = { status: 401, body: '{"error_code":"IAM.0001"}' }
    const summary = await queryBalanceSummary()
    expect(summary.balances.length).toBe(1)
    expect(summary.coupons).toEqual({ count: 0, total_balance: null, items: [] })
    expect(summary.error).toContain('coupons')
    expect(summary.error).toContain('HTTP 401')
    expect(summary.error).toContain('bss.myhuaweicloud.com')
  })

  it('names both halves when neither query answers', async () => {
    byPath[BALANCES_PATH] = { status: 403, body: '' }
    byPath[COUPONS_PATH] = { status: 401, body: '' }
    const summary = await queryBalanceSummary()
    expect(summary.error).toContain('balances')
    expect(summary.error).toContain('coupons')
  })

  it('reports a transport failure as an unread summary, not an empty account', async () => {
    byPath[BALANCES_PATH] = { status: 0, body: 'fetch failed: ECONNREFUSED' }
    byPath[COUPONS_PATH] = { status: 0, body: 'fetch failed: ECONNREFUSED' }
    const summary = await queryBalanceSummary()
    expect(summary.error).toContain('ECONNREFUSED')
    expect(summary.balances).toEqual([])
  })

  it('reports a 200 whose body is not JSON', async () => {
    byPath[BALANCES_PATH] = { status: 200, body: '<html>' }
    byPath[COUPONS_PATH] = { status: 200, body: COUPONS_BODY }
    const summary = await queryBalanceSummary()
    expect(summary.error).toContain('balances')
    expect(summary.error).toContain('not JSON')
    expect(summary.coupons.total_balance).toBe(25)
  })
})
