/**
 * The BSS endpoint a credential is served by, discovered rather than assumed.
 *
 * ## Why there are two hosts, and why nothing in the credential says which
 *
 * BSS is deployed twice: `bss.myhuaweicloud.com` serves China-site accounts,
 * `bss-intl.myhuaweicloud.com` international-site ones, and the two account
 * systems are isolated. The international host's own spelling matters — it is
 * `bss-intl`, the label the hcloud API metadata already carries (the one
 * `permission/registry.ts` strips its `-intl` suffix for), not `bssintl`:
 * that spelling does not resolve in public DNS, while `bss-intl` resolves into
 * the ap-southeast-3 gateway. A credential from one site signing a call to
 * the other's endpoint answers 401/403 — auth refused — while every OTHER
 * Huawei Cloud API this plugin calls is regional or global and works under
 * either, so nothing else in the toolset fails first to point at BSS.
 *
 * The store holds secrets and nothing else (see `credentials.ts`), so there is
 * no site field to read: the only observable fact is the 401/403 itself. So
 * the host is probed — China endpoint first, the international endpoint on an
 * auth refusal — and the answer cached per access key for the process. A
 * China-site account costs no extra call: its first 200 pins the host and
 * every later call goes straight there.
 *
 * @module @huaweidevtools/aishell-dsh-deploy/bss-endpoint
 */

import { signedHttp } from './auth-http.ts'
import { loadCredentials, type Credentials } from './credentials.ts'
import { PermissionRefusalError } from './permission/gate.ts'

/** The China-site BSS endpoint. */
const CHINA_ENDPOINT = 'https://bss.myhuaweicloud.com'

/** The international-site BSS endpoint. */
const INTL_ENDPOINT = 'https://bss-intl.myhuaweicloud.com'

/**
 * What one BSS call produced.
 *
 * `status` is the HTTP status, or 0 when no endpoint was reached — the same
 * marker `credentials.ts` draws from the verifier, for the same distinction:
 * an auth refusal is a fact about the account, a transport failure is a fact
 * about the network.
 */
export interface BssResponse {
  readonly status: number
  /** The response body, or the transport error's message when `status` is 0. */
  readonly body: string
  /** The endpoint that produced this outcome, so a failure names where it failed. */
  readonly endpoint: string
}

/** The endpoint a call resolved to, so failures name where they came from. */
const endpointByAk = new Map<string, string>()

/**
 * Send one signed request to whichever BSS endpoint this account is served by.
 *
 * The path is BSS's own (`/v2/bills/ratings/on-demand-resources`); the host is
 * chosen here, which is the whole point — callers state WHAT they ask, never
 * WHERE it goes, so there is no second hardcoded host to drift.
 *
 * @param method - the HTTP method.
 * @param path - the BSS API path, starting with `/`.
 * @param body - the request body ('' for a GET).
 * @param credentials - the pair to sign with; omitted to read the store.
 * @returns the response, with `status` 0 when no endpoint was reached.
 * @throws PermissionRefusalError — a policy refusal is a decision, not a
 *   transport failure, and folding it into `status` 0 would report a rule as a
 *   network blip.
 */
export async function signedBssHttp(
  method: 'GET' | 'POST',
  path: string,
  body: string,
  credentials?: Credentials,
): Promise<BssResponse> {
  const resolved = credentials ?? await loadCredentials()
  const first = endpointByAk.get(resolved.ak) ?? CHINA_ENDPOINT
  const firstResponse = await callBss(method, path, body, resolved, first)
  if (!isAuthRefusal(firstResponse.status)) {
    if (firstResponse.status === 200) endpointByAk.set(resolved.ak, first)
    return firstResponse
  }

  // The endpoint refused the credential itself. On the China endpoint that is
  // what an international-site account looks like from the outside, so the
  // other endpoint is asked once; on the international endpoint (a cached host
  // that stopped accepting this key) the same symmetry applies. Any non-auth
  // answer from the second endpoint — 200 or a business error — is a fact
  // about the request rather than the site, and pins the host.
  const second = first === CHINA_ENDPOINT ? INTL_ENDPOINT : CHINA_ENDPOINT
  const secondResponse = await callBss(method, path, body, resolved, second)
  if (!isAuthRefusal(secondResponse.status)) {
    endpointByAk.set(resolved.ak, second)
    return secondResponse
  }
  return secondResponse
}

/**
 * Whether a status is the account being refused, as against the request being
 * refused.
 *
 * Only 401 and 403 say the endpoint does not serve this credential. A 400 is a
 * malformed request the other endpoint would repeat, a 5xx an endpoint failing
 * that retrying elsewhere would mask — neither is site evidence, so neither
 * triggers the fallback.
 *
 * @param status - the HTTP status.
 * @returns whether the status refuses the account.
 */
function isAuthRefusal(status: number): boolean {
  return status === 401 || status === 403
}

/**
 * Send one request to one named endpoint.
 *
 * @param method - the HTTP method.
 * @param path - the BSS API path.
 * @param body - the request body.
 * @param credentials - the pair to sign with.
 * @param endpoint - the BSS endpoint to call.
 * @returns the response, with `status` 0 when the endpoint was not reached.
 */
async function callBss(
  method: 'GET' | 'POST',
  path: string,
  body: string,
  credentials: Credentials,
  endpoint: string,
): Promise<BssResponse> {
  try {
    const response = await signedHttp(method, new URL(`${endpoint}${path}`), body, {}, credentials)
    return { status: response.status, body: response.body, endpoint }
  } catch (error) {
    if (error instanceof PermissionRefusalError) throw error
    return {
      status: 0,
      body: error instanceof Error ? error.message : String(error),
      endpoint,
    }
  }
}

/** Forget every learned endpoint. For a test that must not inherit one. */
export function resetBssEndpointCache(): void {
  endpointByAk.clear()
}
