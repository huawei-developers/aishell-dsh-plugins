/**
 * The one funnel every signed request passes through.
 *
 * ## Why the domain allowlist is here and not at each call site
 *
 * `request` takes a URL straight from the model, and every request carries an
 * `Authorization` header containing the account's access key id. Without a
 * check, a URL naming any host at all sends that header there: a typo, a
 * hallucinated endpoint, or an injected instruction is enough to hand the AK to
 * a third party. The same absence lets the request reach anything the process
 * can reach — a loopback service, a cloud metadata endpoint.
 *
 * So the check lives at the funnel, not at callers. A caller free to opt out is
 * the way this gets bypassed.
 *
 * ## What is deliberately strict
 *
 * `https:` only, because an `http:` request puts the access key on the wire in
 * cleartext, and a signature offers no protection when it travels unprotected
 * beside the key id it was derived from. And `.myhuaweicloud.com` **with the
 * leading dot**, so it matches a subdomain and never `evilmyhuaweicloud.com`.
 *
 * @module @huaweidevtools/aishell-dsh-huaweicloud/http
 */

import { ToolRefusal } from '@huaweidevtools/aishell-dsh-connectors'
import { signRequest } from './sign.ts'
import { signObsRequest } from './obs-sign.ts'

/**
 * The domains this connector will sign for.
 *
 * Every public-cloud endpoint is a subdomain of the one entry: `ecs.<region>`,
 * `obs.<region>`, `<bucket>.obs.<region>`, `bss`, `iam.<region>`,
 * `apiexplorer.<region>`.
 */
const ALLOWED_DOMAINS = ['.myhuaweicloud.com'] as const

/**
 * How much of a response body is kept.
 *
 * The timeout bounds how long an API may take, not how much it may return: a
 * listing endpoint answers a very large document quickly, and the result goes
 * straight to the model. 4 MB is above every response this connector consumes
 * and well below what would crowd out a conversation.
 */
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024

/** How long one request may take. */
const REQUEST_TIMEOUT_MS = 30_000

/** The credential one signed request uses. */
export interface CloudCredentials {
  readonly ak: string
  readonly sk: string
  readonly securityToken?: string
}

/** One signed call's inputs. */
export interface SignedCall {
  readonly credentials: CloudCredentials
  readonly method: string
  readonly url: string
  readonly body?: string
  readonly headers?: Record<string, string>
}

/** What a signed call answered. */
export interface SignedResponse {
  readonly status: number
  readonly ok: boolean
  /** The parsed body when it was JSON, the text otherwise. */
  readonly body: unknown
  /**
   * The response headers, lower-cased by `fetch`.
   *
   * Carried because a caller sometimes needs one: an async API answers its
   * location in `Location`, and a support request is filed with the
   * `X-Request-Id` the service stamped on the reply. Neither is in the body.
   */
  readonly headers: Record<string, string>
  /** Whether `body` was cut at the size limit. */
  readonly truncated: boolean
}

/**
 * Whether a URL may be signed for.
 *
 * @param url - the parsed request URL.
 * @throws ToolRefusal when the scheme or the domain is not one this connector
 *         signs for. A refusal rather than a `false`, because every caller here
 *         would turn the `false` into the same refusal anyway.
 */
function assertSignable(url: URL): void {
  if (url.protocol !== 'https:') {
    throw new ToolRefusal(
      'PROTOCOL_MISMATCH',
      `${url.protocol}//${url.host} is not https, so the request would put the access key on the wire in `
      + 'cleartext. Huawei Cloud API endpoints are all https.',
    )
  }
  const host = url.hostname.toLowerCase()
  const allowed = ALLOWED_DOMAINS.some(domain => host.endsWith(domain) && host.length > domain.length)
  if (!allowed) {
    throw new ToolRefusal(
      'NO_TRANSPORT',
      `${url.host} is not a Huawei Cloud endpoint. This connector signs with the account's access key, so it `
      + `sends requests only to ${ALLOWED_DOMAINS.join(', ')}. Check the URL.`,
    )
  }
}

/**
 * Whether a host is OBS.
 *
 * OBS endpoints take two forms — global `obs.<region>.myhuaweicloud.com` and
 * bucket-style `<bucket>.obs.<region>.myhuaweicloud.com` — and OBS speaks a
 * different signature scheme from every other service, so the dispatch has to
 * recognise both. The rule matches both and nothing else: `ecs`, `rds`, `bss`
 * and `iam` never contain `.obs.`.
 *
 * @param host - the request's hostname.
 */
function isObsHost(host: string): boolean {
  return host.startsWith('obs.') || host.includes('.obs.')
}

/** The signed request, ready to send. */
export interface SignedRequest {
  readonly method: string
  readonly url: URL
  readonly headers: Record<string, string>
  readonly body: string
}

/**
 * Sign one request with the scheme its service speaks.
 *
 * **Two schemes, chosen by host, because the services use two.** IAM and every
 * regional API take SDK-HMAC-SHA256; OBS takes its own V2 scheme
 * (HMAC-SHA1, base64, `Authorization: OBS <AK>:<sig>`). A single signer would
 * put the wrong header on half the endpoints . An OBS request signed
 * with SDK-HMAC answers 403.
 *
 * @param credentials - the account's pair.
 * @param method - HTTP method.
 * @param url - the parsed request URL.
 * @param headers - caller headers; the signer may add its own.
 * @param body - request body, `''` for none.
 */
export function sign(call: {
  readonly credentials: CloudCredentials
  readonly method: string
  readonly url: URL
  readonly headers: Record<string, string>
  readonly body: string
}): SignedRequest {
  const headers: Record<string, string> = { Host: call.url.host, ...call.headers }
  const obs = isObsHost(call.url.hostname)

  if (obs) {
    // OBS bodies may be XML or binary; a JSON content type would be a claim
    // about a body this connector did not write. The caller supplies one when
    // it has one, and it participates in the signature.
    signObsRequest({
      method: call.method,
      url: call.url,
      headers,
      body: call.body,
      ak: call.credentials.ak,
      sk: call.credentials.sk,
      ...(call.credentials.securityToken === undefined
        ? {}
        : { securityToken: call.credentials.securityToken }),
    })
    return { method: call.method, url: call.url, headers, body: call.body }
  }

  // Every regional API this connector calls takes JSON.
  const signed = signRequest({
    method: call.method,
    url: call.url,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: call.body,
    ak: call.credentials.ak,
    sk: call.credentials.sk,
    ...(call.credentials.securityToken === undefined
      ? {}
      : { securityToken: call.credentials.securityToken }),
  })
  return signed
}

/**
 * Sign one request and send it.
 *
 * @param call - the call and the credential to sign it with.
 * @returns the status and body, with `truncated` when the body was cut.
 */
export async function signedRequest(call: SignedCall): Promise<SignedResponse> {
  let url: URL
  try {
    url = new URL(call.url)
  } catch {
    throw new ToolRefusal('NO_TRANSPORT', `that is not a URL: ${call.url}`)
  }
  assertSignable(url)

  const signed = sign({
    credentials: call.credentials,
    method: call.method,
    url,
    headers: { ...call.headers },
    body: call.body ?? '',
  })

  let response: Response
  try {
    response = await fetch(signed.url, {
      method: signed.method,
      headers: signed.headers,
      ...(signed.body === '' ? {} : { body: signed.body }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    // A network failure is a refusal, not a bare error: the caller needs to
    // know it can fix the address or the route, and `connect ECONNREFUSED`
    // says neither and names no next step.
    throw new ToolRefusal(
      'NO_TRANSPORT',
      `cannot reach ${url.host} from here: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  const text = await response.text()
  const truncated = text.length > MAX_RESPONSE_BYTES
  const kept = truncated ? text.slice(0, MAX_RESPONSE_BYTES) : text

  let body: unknown = kept
  try {
    body = kept === '' ? null : (JSON.parse(kept) as unknown)
  } catch {
    // A non-JSON body is what the API said, not a failure to parse it.
  }
  const headers: Record<string, string> = {}
  response.headers.forEach((value, name) => { headers[name.toLowerCase()] = value })
  return { status: response.status, ok: response.ok, body, headers, truncated }
}

/** The detail one failed response carries, as a reader needs it. */
function failureDetail(body: unknown): string {
  return typeof body === 'object' && body !== null ? JSON.stringify(body) : String(body)
}

/**
 * The refusal one non-2xx response becomes, by what the status means.
 *
 * **401, 403 and 429 are three different facts, and collapsing them costs a
 * person a working key or a valid request.**
 *
 * - 401 is "this credential did not authenticate", whose remedy is to replace it.
 * - 403 is "it authenticated and this principal may not do that" — a policy, a
 *   project, or, measured against a real OBS bucket, a request sent to the wrong
 *   domain form, which answers `VirtualHostDomainRequired`. Reporting that as a
 *   refused credential sent a model to ask somebody to swap a key that worked.
 * - 429 is "too many requests" — measured, the API catalogue allows five a
 *   minute per endpoint and answers `APIGW.0308` past that. Its remedy is to
 *   wait, and a refusal that read as a protocol failure invited the retry that
 *   kept the budget exhausted.
 *
 * Every other status is the system answering about the request itself.
 *
 * @param status - the HTTP status.
 * @param body - the response body, whose message names the system's own reason.
 */
export function refusalFor(status: number, body: unknown): ToolRefusal {
  const detail = failureDetail(body).slice(0, 800)
  if (status === 401) {
    return new ToolRefusal('CREDENTIAL_REJECTED', `Huawei Cloud answered 401: ${detail}`)
  }
  if (status === 403) {
    return new ToolRefusal(
      'FORBIDDEN',
      `Huawei Cloud answered 403, so the request was not allowed: ${detail} Check the account's IAM policies, `
      + 'the project the request is scoped to, and — for an object store — the domain form of the URL.',
    )
  }
  if (status === 429) {
    return new ToolRefusal(
      'NO_PROTOCOL',
      'Huawei Cloud answered 429: the request rate is over the limit for this endpoint, so nothing ran. '
      + `Wait about a minute before calling again, and make fewer calls: ${detail}`,
    )
  }
  return new ToolRefusal('NO_PROTOCOL', `Huawei Cloud answered ${status}: ${detail}`)
}

export { ALLOWED_DOMAINS as allowedDomainsForTest, assertSignable as assertSignableForTest, isObsHost as isObsHostForTest }