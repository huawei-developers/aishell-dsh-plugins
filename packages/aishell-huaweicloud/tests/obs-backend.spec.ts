/**
 * The `s3` backend arguments an OBS bucket needs.
 *
 * ## What was measured
 *
 * A real bucket in `cn-north-4`, probed with no credentials so only the service's
 * own answer decides:
 *
 * ```
 * https://<bucket>.obs.cn-north-4.myhuaweicloud.com/      200
 * https://obs.cn-north-4.myhuaweicloud.com/<bucket>/      403
 * ```
 *
 * The path-style request answers
 * `403 VirtualHostDomainRequired: Virtual host domain is required while
 * accessing a specific bucket` — the same error `terraform init` reported while
 * these arguments said `use_path_style=true`. The mistake was not a guess about
 * OBS's capabilities; it was an assertion in a comment that the service's own
 * error contradicts.
 *
 * ## The three defects these cases pin
 *
 *   1. **`use_path_style=true`** on a bucket that requires the virtual-host
 *      form, which is every bucket whose name is a legal DNS label.
 *   2. **`region=` with an empty value** when the URI named an endpoint instead.
 *      A present key holding nothing is not an absent key: the backend reads it
 *      and answers `Missing region value`.
 *   3. **An endpoint that already contains the bucket name.** Terraform prefixes
 *      the bucket itself, so the name arrived twice and the service reported a
 *      missing key on a bucket nobody had asked for.
 */

import { describe, it, expect } from 'vitest'
import { backendConfigArgs, parseStateUri } from '../src/terraform.ts'
import { ToolRefusal } from '@huaweidevtools/aishell-dsh-connectors'

/** The arguments of one state URI, as `terraform init` would receive them. */
function argsOf(uri: string): readonly string[] {
  return backendConfigArgs(parseStateUri(uri))
}

/** One named argument's value, or nothing when it was not passed. */
function valueOf(args: readonly string[], name: string): string | undefined {
  const found = args.find(arg => arg.startsWith(`-backend-config=${name}=`))
  return found?.slice(`-backend-config=${name}=`.length)
}

describe('addressing style', () => {
  it('uses the virtual-host form for a bucket whose name is a DNS label', () => {
    // The measured case: `bucket` is a legal host label, and the service
    // answered 200 only for the virtual-host URL.
    const args = argsOf('obs://bucket/state?region=cn-north-4')
    expect(valueOf(args, 'use_path_style')).toBe('false')
  })

  it('falls back to the path form for a bucket no host label can name', () => {
    // **Not a correctness claim about OBS — the only addressable form.** A name
    // with a dot reads as several labels, so virtual-host addressing cannot
    // reach it and nothing else is left.
    const args = argsOf('obs://my.bucket/state?region=cn-north-4')
    expect(valueOf(args, 'use_path_style')).toBe('true')
  })
})

describe('the region argument', () => {
  it('is passed when the URI named a region', () => {
    expect(valueOf(argsOf('obs://bucket/state?region=cn-north-4'), 'region')).toBe('cn-north-4')
  })

  it('is omitted, not emptied, when the URI named an endpoint instead', () => {
    // **An empty value is a different failure from an absent one.** The backend
    // reads a present `region` key and answers `Missing region value`; the
    // remedy a person needs ("give the bucket's region or its endpoint") is not
    // what that error says.
    const args = argsOf('obs://bucket/state?endpoint=https://obs.example.internal')
    expect(valueOf(args, 'region')).toBeUndefined()
    expect(args.some(arg => arg === '-backend-config=region=')).toBe(false)
  })
})

describe('an endpoint that names the bucket is refused', () => {
  it('refuses before terraform can build the doubled URL', () => {
    // The measured second failure: with the bucket host in `endpoint`, the
    // request went to a bucket whose name was the concatenation and the service
    // answered `NoSuchKey` — a message that names no mistake a person can fix.
    expect(() => argsOf('obs://bucket/state?endpoint=https://bucket.obs.cn-north-4.myhuaweicloud.com'))
      .toThrow(ToolRefusal)
  })

  it('says what to pass instead', () => {
    // A refusal naming only the conflict leaves the caller to guess the correct
    // spelling, which is the same defect the settings write had.
    try {
      argsOf('obs://bucket/state?endpoint=https://bucket.obs.cn-north-4.myhuaweicloud.com')
      throw new Error('the call was expected to be refused')
    } catch (error) {
      expect(error).toBeInstanceOf(ToolRefusal)
      const message = error instanceof Error ? error.message : ''
      expect(message).toMatch(/service's address/)
      expect(message).toMatch(/obs\.cn-north-4\.myhuaweicloud\.com/)
    }
  })

  it('accepts an endpoint that does not contain the bucket', () => {
    const args = argsOf('obs://bucket/state?endpoint=https://obs.cn-north-4.myhuaweicloud.com')
    expect(valueOf(args, 'endpoints')).toContain('https://obs.cn-north-4.myhuaweicloud.com')
  })
})

describe('the arguments that stop the backend asking AWS', () => {
  it('keeps every skip flag, because each suppresses a request OBS does not answer', () => {
    const args = argsOf('obs://bucket/state?region=cn-north-4')
    for (const flag of [
      'skip_credentials_validation',
      'skip_region_validation',
      'skip_requesting_account_id',
      'skip_metadata_api_check',
    ]) {
      expect(valueOf(args, flag), `${flag} is not passed`).toBe('true')
    }
  })
})