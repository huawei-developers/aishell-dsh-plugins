/**
 * SDK-HMAC-SHA256 request signing for Huawei Cloud APIs.
 *
 * ## What this module is
 *
 * One pure function: given a method, a URL, headers, a body and an AK/SK pair,
 * return the same request with `Authorization` (and `X-Sdk-Date`) added. It
 * reads no store, opens no socket, and knows nothing about targets.
 *
 * That is the whole role, and it is why it can live in a connector: the
 * credential arrives as an argument rather than being looked up. A signer that
 * reached the credential store would be a second place secrets are read from,
 * and the one an attacker would target.
 *
 * ## The algorithm
 *
 * Huawei Cloud's scheme is simpler than AWS SigV4: the signing key is the SK
 * itself, with no date- or region-derived key chain. The same request signs to a byte-identical `Authorization` header in every region,
 * because the region appears only in the host, which is signed as a header.
 *
 *    1. Canonical request: method, canonical URI, canonical query, canonical
 *       headers, signed-header list, hashed body.
 *    2. String to sign: `SDK-HMAC-SHA256\n<X-Sdk-Date>\n<sha256(canonical)>`.
 *    3. Signature: hex HMAC-SHA256(SK, string-to-sign).
 *
 * @see https://support.huaweicloud.com/api-iam/iam_30_0001.html
 *
 * @module @huaweidevtools/aishell-dsh-huaweicloud/sign
 */

import { createHash, createHmac } from 'node:crypto'

/** Everything one signature needs. */
export interface SigningParams {
  readonly method: string
  readonly url: URL
  readonly headers: Record<string, string>
  readonly body: string
  readonly ak: string
  readonly sk: string
  /** The security token of temporary credentials, when the pair is one. */
  readonly securityToken?: string
}

/** The request, signed. Headers are a new object; the input is untouched. */
export interface SignedRequest {
  readonly method: string
  readonly url: URL
  readonly headers: Record<string, string>
  readonly body: string
}

/** SHA-256, hex. */
function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/** RFC 3986 percent-encoding, which is what the canonical form requires. */
function encodeRfc3986(value: string): string {
  return encodeURIComponent(value)
    .replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
}

/** Canonical query: keys sorted, both sides encoded, joined by `&`. */
function canonicalQuery(params: URLSearchParams): string {
  const pairs: [string, string][] = []
  for (const [key, value] of params.entries()) pairs.push([encodeRfc3986(key), encodeRfc3986(value)])
  pairs.sort(([a], [b]) => a.localeCompare(b))
  return pairs.map(([key, value]) => `${key}=${value}`).join('&')
}

/**
 * Sign one request.
 *
 * @param params - the request and the pair to sign it with.
 * @returns the request with `Authorization` and `X-Sdk-Date` set.
 */
export function signRequest(params: SigningParams): SignedRequest {
  const { method, url, body, ak, sk } = params
  const headers: Record<string, string> = { ...params.headers }

  // `X-Sdk-Date` is YYYYMMDDTHHMMSSZ and must be present *before* the signed
  // header list is computed, so it is written first.
  const sdkDate = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[-:]/g, '')
  headers['X-Sdk-Date'] = sdkDate

  // Canonical headers: lowercased keys, trimmed values, sorted, each on its own
  // line. The signed-header list is those keys in the same order.
  const entries = Object.entries(headers)
    .map(([key, value]): [string, string] => [key.toLowerCase().trim(), value.trim()])
    .sort(([a], [b]) => a.localeCompare(b))
  const canonicalHeaders = entries.map(([key, value]) => `${key}:${value}\n`).join('')
  const signedHeaders = entries.map(([key]) => key).join(';')

  // Canonical URI: no leading/trailing slash at the input, each segment encoded,
  // rejoined with a trailing slash. A root path stays `/`.
  const trimmed = url.pathname.replace(/^\/+|\/+$/g, '')
  const canonicalUri = trimmed === '' ? '/' : `/${trimmed.split('/').map(encodeRfc3986).join('/')}/`

  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri,
    canonicalQuery(url.searchParams),
    canonicalHeaders,
    signedHeaders,
    sha256Hex(body),
  ].join('\n')

  const stringToSign = ['SDK-HMAC-SHA256', sdkDate, sha256Hex(canonicalRequest)].join('\n')
  const signature = createHmac('sha256', sk).update(stringToSign).digest('hex')

  headers['Authorization'] =
    `SDK-HMAC-SHA256 Access=${ak}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  if (params.securityToken !== undefined) headers['X-Security-Token'] = params.securityToken

  return { method, url, headers, body }
}

export { encodeRfc3986 as encodeRfc3986ForTest }