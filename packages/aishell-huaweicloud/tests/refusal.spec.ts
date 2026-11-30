/**
 * What a failed request answers, by HTTP's own distinction.
 *
 * ## Why the statuses are not collapsed
 *
 * A 401 means the credential did not authenticate; a 403 means it did and this
 * principal may not do that; a 429 means too many requests. Each has its own
 * remedy — replace the key, fix the policy or the URL, wait — and a mapping
 * that answered one for another sends a person to the wrong place. Measured
 * against a real account: an OBS request to the wrong domain form answers 403
 * `VirtualHostDomainRequired`, and the catalogue answers 429 `APIGW.0308` past
 * five requests a minute.
 */

import { describe, it, expect } from 'vitest'
import { refusalFor } from '../src/http.ts'

describe('refusalFor', () => {
  it('a 401 is the credential', () => {
    expect(refusalFor(401, { error_msg: 'bad key' }).code).toBe('CREDENTIAL_REJECTED')
  })

  it('a 403 is a policy or a URL, not the credential', () => {
    const refusal = refusalFor(403, { error_code: 'RMS.00010006' })
    expect(refusal.code).toBe('FORBIDDEN')
    expect(refusal.message).toContain('IAM policies')
  })

  it('a 429 says to wait rather than to fix anything', () => {
    const refusal = refusalFor(429, { error_code: 'APIGW.0308' })
    expect(refusal.message).toContain('Wait about a minute')
    expect(refusal.message).toContain('APIGW.0308')
  })

  it('any other status quotes it without claiming authority', () => {
    expect(refusalFor(404, 'nope').code).toBe('NO_PROTOCOL')
  })

  it('quotes the body as text when it is not JSON', () => {
    expect(refusalFor(500, '<Error/>').message).toContain('<Error/>')
  })
})
