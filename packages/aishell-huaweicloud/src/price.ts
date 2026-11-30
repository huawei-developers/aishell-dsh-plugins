/**
 * Pricing one product against the account's own on-demand rates.
 *
 * ## What BSS can and cannot answer
 *
 * The rating API takes **a product description** and returns what this account
 * pays for it. It does not publish a price list for a region, which is why the
 * operation is `price` and not "list the region's prices": the useful question
 * is "what does this flavour in this zone cost", and only that one has an
 * endpoint.
 *
 * ## Two hosts, and no field saying which
 *
 * BSS is deployed twice — `bss.myhuaweicloud.com` for China-site accounts and
 * `bss-intl.myhuaweicloud.com` for international ones — and the two account
 * systems are isolated, so a credential from one signing the other's endpoint is
 * refused with 401/403. Nothing in the credential says which site it belongs to,
 * and a site belongs to the deployment rather than to the account's key, so the
 * host is **probed**: China first, international on an auth refusal, cached per
 * access key.
 *
 * A China-site account costs no extra call — its first success pins the host.
 * The international spelling matters: it is `bss-intl`, which resolves, not
 * `bssintl`, which does not.
 *
 * @module @huaweidevtools/aishell-dsh-huaweicloud/price
 */

import { ToolRefusal } from '@huaweidevtools/aishell-dsh-connectors'
import { signedRequest, type CloudCredentials } from './http.ts'

/** The China-site BSS endpoint. */
const CHINA_ENDPOINT = 'https://bss.myhuaweicloud.com'

/** The international-site BSS endpoint. */
const INTL_ENDPOINT = 'https://bss-intl.myhuaweicloud.com'

/**
 * Which host each access key answers under.
 *
 * Per access key, not global: two accounts in one process can belong to the two
 * sites, and a cached host from one would send the other's inquiries to an
 * endpoint that refuses them.
 */
const siteOf = new Map<string, string>()

/** One product to price, in BSS's own vocabulary. */
export interface PriceQuery {
  /** The BSS service family, e.g. `hws.service.type.ec2`. */
  readonly serviceType: string
  /** The BSS resource type, e.g. `hws.resource.type.vm`. */
  readonly resourceType: string
  /** The spec code the catalogue sells. */
  readonly spec: string
  readonly region: string
  readonly availabilityZone?: string
  /** The capacity, for a product sold by size. */
  readonly size?: number
  /** How many units. A month of on-demand hours is 730. */
  readonly hours?: number
}

/** One priced result. */
export interface Priced {
  /** What this account pays. */
  readonly amount: number
  /** The list price it was discounted from. */
  readonly listAmount: number
  readonly currency: string
}

/** The response after a call to one site. */
interface BssResponse {
  readonly status: number
  readonly body: string
}

/**
 * Sign and send one BSS request, to the site this key answers under.
 *
 * **The probe is the point.** A China-site account's first call succeeds and
 * pins the host; an international account's first call is refused and the
 * refusal itself is what names the site. A credential with no site field is
 * exactly why this has to be learned rather than read.
 *
 * @param credentials - the account's pair.
 * @param method - HTTP method.
 * @param path - the API path.
 * @param body - request body.
 */
async function bssCall(
  credentials: CloudCredentials,
  method: string,
  path: string,
  body: string,
): Promise<BssResponse> {
  const known = siteOf.get(credentials.ak)
  const hosts = known === undefined ? [CHINA_ENDPOINT, INTL_ENDPOINT] : [known]

  let last: BssResponse = { status: 0, body: 'no BSS endpoint answered' }
  for (const host of hosts) {
    // Sequential, and it has to be: the second host is only tried when the
    // first refused, which is the answer being awaited.
    // eslint-disable-next-line no-await-in-loop
    const sent = await signedRequest({
      credentials,
      method,
      url: `${host}${path}`,
      ...(body === '' ? {} : { body }),
    })
    const answered: BssResponse = { status: sent.status, body: typeof sent.body === 'string' ? sent.body : JSON.stringify(sent.body) }
    if (answered.status === 200) {
      siteOf.set(credentials.ak, host)
      return answered
    }
    // 401/403 is the site refusing the account, which is what sends the probe
    // to the other host. Any other status is a real answer about the request.
    if (answered.status !== 401 && answered.status !== 403) return answered
    last = answered
  }
  return last
}

/** The region's project id, which every regional inquiry is scoped by. */
async function projectIdFor(credentials: CloudCredentials, region: string): Promise<string> {
  const projects = await signedRequest({
    credentials,
    method: 'GET',
    url: 'https://iam.myhuaweicloud.com/v3/auth/projects',
  })
  const body = projects.body as { projects?: { id?: unknown; name?: unknown }[] } | null
  const match = (body?.projects ?? []).find(
    project => typeof project.name === 'string' && project.name.includes(region),
  )
  if (typeof match?.id !== 'string') {
    throw new ToolRefusal(
      'NO_ENDPOINT',
      `this account has no project in \`${region}\`. Check the region name, or list the account's projects with `
      + '`request` against `GET https://iam.myhuaweicloud.com/v3/auth/projects`.',
    )
  }
  return match.id
}

/**
 * The unit BSS said it wanted, when it said so.
 *
 * The body nests it twice: `…[msg]:{"error_code":"CBC.6050","error_msg":
 * "Convert from value measure(9) to measure unit(4) error"}` — JSON inside a
 * string inside JSON. The number after "measure unit" is the one to resubmit,
 * and a batch that used one unit answers correctly on the second attempt.
 */
function measureCorrection(detail: string): number | undefined {
  const match = /measure unit\((\d+)\)/.exec(detail)
  if (match?.[1] === undefined) return undefined
  const unit = Number(match[1])
  return Number.isSafeInteger(unit) ? unit : undefined
}

/**
 * The measure id for `Duration` hours.
 *
 * ****Pricing `s6.small.1.linux` in
 * `cn-north-4` for 730 hours: `4` answers 51.1 CNY — a month of hours — while
 * `5` answers 0.8517 and `6` answers 0.0142, which are the same figure divided
 * by 60 and by 3600. Every other id is refused with `CBC.99006050`, "incorrect
 * usage measurement unit", and that refusal carries **no number to correct
 * from** — which is why the first attempt must already be right rather than
 * relying on the `measure unit(N)` retry below.
 */
const HOURS_MEASURE_ID = 4

/** The unit a first attempt uses, which the correction above replaces. */
const FIRST_ATTEMPT_UNIT = HOURS_MEASURE_ID

/**
 * Price one product.
 *
 * @param credentials - the account's pair.
 * @param query - the product to price.
 * @returns what the account pays, or a refusal naming why the API would not.
 */
export async function priceOne(credentials: CloudCredentials, query: PriceQuery): Promise<Priced> {
  const projectId = await projectIdFor(credentials, query.region)
  const usageValue = query.hours ?? 730

  const ask = async (unit: number): Promise<BssResponse> => await bssCall(
    credentials,
    'POST',
    '/v2/bills/ratings/on-demand-resources',
    JSON.stringify({
      project_id: projectId,
      inquiry_precision: 1,
      product_infos: [{
        id: 'quote',
        cloud_service_type: query.serviceType,
        resource_type: query.resourceType,
        resource_spec: query.spec,
        region: query.region,
        ...(query.availabilityZone === undefined ? {} : { available_zone: query.availabilityZone }),
        ...(query.size === undefined ? {} : { resource_size: query.size }),
        usage_factor: 'Duration',
        usage_value: usageValue,
        usage_measure_id: unit,
        subscription_num: 1,
      }],
    }),
  )

  let answer = await ask(FIRST_ATTEMPT_UNIT)
  const correction = measureCorrection(answer.body)
  if (answer.status !== 200 && correction !== undefined) answer = await ask(correction)

  if (answer.status !== 200) {
    // CBC.6074 means the account carries no billing item for this product —
    // not sold on-demand here, or not enabled. Retrying cannot change it, so
    // the message says so rather than inviting one.
    const detail = answer.body.includes('CBC.6074')
      ? 'The account has no billing item for this product: it is not sold on-demand in this region, or not '
        + 'enabled on the account. Retrying answers the same way.'
      : `HTTP ${String(answer.status)}: ${answer.body.slice(0, 400)}`
    throw new ToolRefusal('NO_PROTOCOL', `BSS would not price this product. ${detail}`)
  }

  const parsed = JSON.parse(answer.body) as {
    currency?: unknown
    product_rating_results?: { id?: unknown; amount?: unknown; official_website_amount?: unknown }[]
  }
  const result = (parsed.product_rating_results ?? []).find(one => one.id === 'quote')
  const amount = Number(result?.amount)
  const listAmount = Number(result?.official_website_amount)
  if (!Number.isFinite(amount)) {
    throw new ToolRefusal(
      'NO_PROTOCOL',
      `BSS answered without an amount for this product: ${answer.body.slice(0, 300)}`,
    )
  }
  return {
    amount,
    // The account's own figure is the one to quote; the list price would
    // overstate the bill by the account's discount.
    listAmount: Number.isFinite(listAmount) ? listAmount : amount,
    currency: typeof parsed.currency === 'string' ? parsed.currency : 'CNY',
  }
}

/** Forget the probed site, for a test or a credential change. */
export function resetBssSite(): void {
  siteOf.clear()
}