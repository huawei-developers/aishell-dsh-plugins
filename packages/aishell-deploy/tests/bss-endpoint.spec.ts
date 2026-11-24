/**
 * The endpoint a credential is served by, discovered by the refusal that says
 * it is not.
 *
 * BSS is deployed once per site with isolated account systems, and nothing in
 * the stored credential names the site — so the 401/403 a wrong-site call
 * answers with is the only fact available. These tests pin what that discovery
 * does: which answers are site evidence and which are not, when the second
 * endpoint is consulted, and what a failure of both endpoints reports.
 *
 * The HTTP layer is stubbed at `auth-http`, the funnel every signed call goes
 * through, so the assertions see real routing decisions rather than a
 * re-implementation of them.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

/** What the stubbed HTTP layer answers per endpoint origin. */
let byOrigin: Record<string, { status: number, body: string } | { throw: string }>
/** Every signed request the stub saw, in order. */
const seen: string[] = []

vi.mock('../src/auth-http.ts', () => ({
  signedHttp: async (_method: string, url: URL) => {
    seen.push(url.origin)
    const preset = byOrigin[url.origin]
    if (preset === undefined) throw new Error(`no preset for ${url.origin}`)
    if ('throw' in preset) throw new Error(preset.throw)
    return { status: preset.status, headers: {}, body: preset.body }
  },
}))

const { signedBssHttp, resetBssEndpointCache } = await import('../src/bss-endpoint.ts')
const { listResourceSpecs, listServiceResourceTypes } = await import('../src/bss.ts')

const CHINA = 'https://bss.myhuaweicloud.com'
const INTL = 'https://bss-intl.myhuaweicloud.com'
/** A China-site and an international-site credential, as the store holds them. */
const chinaCreds = { ak: 'AK-CN', sk: 'SK' }
const intlCreds = { ak: 'AK-INTL', sk: 'SK' }

/** Answer 200 with a body from one endpoint. */
const ok = (body: string): { status: number, body: string } => ({ status: 200, body })

beforeEach(() => {
  byOrigin = {}
  seen.length = 0
  resetBssEndpointCache()
})

describe('the endpoint a credential is served by', () => {
  it('answers from the China endpoint and never tries the international one', async () => {
    byOrigin[CHINA] = ok('{}')
    const response = await signedBssHttp('GET', '/v2/products/service-resources', '', chinaCreds)
    expect(response.status).toBe(200)
    expect(response.endpoint).toBe(CHINA)
    expect(seen).toEqual([CHINA])
  })

  it('falls to the international endpoint when the China one refuses the credential', async () => {
    // 401 is what an international-site credential looks like from the China
    // endpoint: the account system on the far side does not know it.
    byOrigin[CHINA] = { status: 401, body: '{"error_code":"IAM.0001"}' }
    byOrigin[INTL] = ok('{"infos":[]}')
    const response = await signedBssHttp('GET', '/v2/products/service-resources', '', intlCreds)
    expect(response.status).toBe(200)
    expect(response.endpoint).toBe(INTL)
    expect(seen).toEqual([CHINA, INTL])
  })

  it('pins the endpoint after it answers, so later calls make one request', async () => {
    byOrigin[CHINA] = { status: 403, body: '' }
    byOrigin[INTL] = ok('{}')
    await signedBssHttp('GET', '/x', '', intlCreds)
    await signedBssHttp('GET', '/x', '', intlCreds)
    expect(seen).toEqual([CHINA, INTL, INTL])
  })

  it('falls back the other way when a pinned endpoint stops accepting the key', async () => {
    // A cached answer is a cache, not a verdict: the credential it was learned
    // for can be revoked, and the symmetric fallback covers that.
    byOrigin[CHINA] = { status: 401, body: '' }
    byOrigin[INTL] = ok('{}')
    await signedBssHttp('GET', '/x', '', intlCreds)
    byOrigin[INTL] = { status: 401, body: '' }
    byOrigin[CHINA] = ok('{}')
    const response = await signedBssHttp('GET', '/x', '', intlCreds)
    expect(response.status).toBe(200)
    expect(response.endpoint).toBe(CHINA)
    expect(seen).toEqual([CHINA, INTL, INTL, CHINA])
  })

  it('reports the second refusal when both endpoints refuse the credential', async () => {
    byOrigin[CHINA] = { status: 401, body: '{"error_code":"IAM.0001"}' }
    byOrigin[INTL] = { status: 401, body: '{"error_code":"IAM.0001"}' }
    const response = await signedBssHttp('GET', '/x', '', intlCreds)
    expect(response.status).toBe(401)
    // The last refusal names the international endpoint, so the caller's
    // failure message does not send the reader to fix the China one.
    expect(response.endpoint).toBe(INTL)
  })

  it('does not treat a business error as site evidence', async () => {
    // A 400 says the request was wrong, which the other endpoint would repeat;
    // falling over would mask the real answer behind a second one.
    byOrigin[CHINA] = { status: 400, body: '{"error_code":"CBC.99006006"}' }
    const response = await signedBssHttp('GET', '/x', '', chinaCreds)
    expect(response.status).toBe(400)
    expect(response.endpoint).toBe(CHINA)
    expect(seen).toEqual([CHINA])
  })

  it('reports a transport failure as status 0 without trying the other endpoint', async () => {
    // A network error says nothing about which site serves the account — only
    // that nothing was reached. Treating it as site evidence would double every
    // offline failure.
    byOrigin[CHINA] = { throw: 'fetch failed: ECONNREFUSED' }
    const response = await signedBssHttp('GET', '/x', '', chinaCreds)
    expect(response.status).toBe(0)
    expect(response.body).toContain('ECONNREFUSED')
    expect(response.endpoint).toBe(CHINA)
    expect(seen).toEqual([CHINA])
  })
})

describe('the catalogue queries through the site-aware endpoint', () => {
  it('maps a refused spec query to an explicit failure, naming the endpoint', async () => {
    byOrigin[CHINA] = { status: 401, body: '{"error_code":"IAM.0001"}' }
    byOrigin[INTL] = { status: 401, body: '{"error_code":"IAM.0001"}' }
    const outcome = await listResourceSpecs(intlCreds, {
      serviceType: 'hws.service.type.elb',
      resourceType: 'hws.resource.type.elbv2',
      region: 'ap-southeast-1',
    })
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.failure).toContain('HTTP 401')
      expect(outcome.failure).toContain('bss-intl.myhuaweicloud.com')
    }
  })

  it('answers the spec query from the endpoint that serves the credential', async () => {
    byOrigin[CHINA] = { status: 401, body: '' }
    byOrigin[INTL] = ok(
      '{"cloud_service_basics":[{"resource_spec":"elbv2.basic.default"},{"resource_spec":""}]}',
    )
    const outcome = await listResourceSpecs(intlCreds, {
      serviceType: 'hws.service.type.elb',
      resourceType: 'hws.resource.type.elbv2',
      region: 'ap-southeast-1',
    })
    expect(outcome).toEqual({ ok: true, codes: ['elbv2.basic.default'] })
  })

  it('maps a non-JSON catalogue answer to a failure rather than an empty list', async () => {
    byOrigin[CHINA] = ok('<html>login page</html>')
    const outcome = await listServiceResourceTypes(chinaCreds, 'hws.service.type.ec2')
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.failure).toContain('was not JSON')
  })

  it('reads the service resource types a catalogue returns', async () => {
    byOrigin[CHINA] = ok(
      '{"infos":[{"basic_info":{"resource_type_code":"hws.resource.type.vm"}},'
      + '{"basic_info":{"resource_type_code":"hws.resource.type.vm.image"}}]}',
    )
    const outcome = await listServiceResourceTypes(chinaCreds, 'hws.service.type.ec2')
    expect(outcome).toEqual({
      ok: true,
      codes: ['hws.resource.type.vm', 'hws.resource.type.vm.image'],
    })
  })

  it('treats a catalogue with no infos as empty, not as a failure', async () => {
    byOrigin[CHINA] = ok('{}')
    const outcome = await listServiceResourceTypes(chinaCreds, 'hws.service.type.ec2')
    expect(outcome).toEqual({ ok: true, codes: [] })
  })
})
