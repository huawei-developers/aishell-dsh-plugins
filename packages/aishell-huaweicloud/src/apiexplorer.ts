/**
 * Reading the API catalogue, which is what a caller needs before it can call one.
 *
 * ## Why a separate operation and not just `request`
 *
 * `request` sends what it is given. Before it can send anything a caller has to
 * know facts it cannot guess: the service's short name, the path and method of
 * the API, and the parameters that operation declares. The catalogue answers
 * them, and it is a service of its own hosted once per deployment.
 *
 * ## The levels, and how a caller reaches each
 *
 * The catalogue is one host answering several questions, each a GET on its own
 * path. They are told apart by which of the arguments are present, which is the
 * shape this operation keeps:
 *
 * ```
 * nothing                          → the services, with how many APIs each publishes
 * productshort                     → that service's APIs, one page at a time
 * productshort + apiName           → that API's contract
 * productshort + regions: true     → the regions it is available in, with project ids
 * productshort + endpoints: true   → the per-region endpoint hosts
 * ```
 *
 * Region and endpoint are separate levels because a caller's next step differs:
 * they answer where to send a request, and the others answer what to send.
 *
 * ## Why every answer is cut down
 *
 * The catalogue answers with its own documentation model — a swagger, and list
 * entries carrying ids, swagger ids, group ids, SDK flags and more fields nobody
 * reads. Measured on a real account, one service's API list is
 * 75 KB of which the name, summary and tag a caller needs are 9.7; one API's
 * swagger is 48 KB of which the contract is 11. So each answer keeps the fields
 * that answer the question and drops the rest, and `compact: false` is the
 * escape hatch for the full document.
 *
 * ## A service with no APIs is a state, not an empty answer
 *
 * The catalogue lists every service the cloud markets, and a third of them
 * publish no API: measured, 56 of 311 entries carry `has_data: false` and
 * `api_count: 0`, and 34 more carry `has_data: true` with `api_count: 0` anyway
 * — so `api_count` is the number that decides, not the flag. Asking any of them
 * for an API list answers `count: 0`, and so does asking for a name that is not
 * a service at all: they are indistinguishable in that answer. One catalogue
 * call tells them apart, and it runs only when a page comes back empty, so the
 * common path pays nothing for the diagnosis.
 *
 * @module @huaweidevtools/aishell-dsh-huaweicloud/apiexplorer
 */

import { ToolRefusal } from '@huaweidevtools/aishell-dsh-connectors'
import { apiDocument, contractFrom, type Contract } from './contract.ts'
import { refusalFor, signedRequest, type CloudCredentials } from './http.ts'

/**
 * The host the catalogue answers on.
 *
 * **One regional spelling, because there is no regionless one** — measured,
 * `apiexplorer.myhuaweicloud.com` does not resolve. Two deployments exist and a
 * key reads both, so this picks the one that holds the larger catalogue: measured
 * against one real account, the China host lists 311 services and the
 * international one 154, and the international host's extra entries are its own
 * billing service.
 *
 * **The endpoint and region answers are the same on both** — measured, `v4/regions`
 * and `v1/groups` return identical lists from either host — so what the choice
 * actually decides is which documentation set a contract is read from.
 */
const CATALOGUE_HOST = 'https://apiexplorer.cn-north-4.myhuaweicloud.com'

/**
 * Chinese labels, because the catalogue indexes services by them.
 *
 * The swagger declares `X-Language: zh-cn | en-us`; without it the answers are
 * English summaries for a catalogue whose service names are Chinese. The keys a
 * caller passes are unaffected — they are API names, which are language-free.
 */
const CATALOGUE_HEADERS = { 'X-Language': 'zh-cn' } as const

/** The page size for a listing, matching what the catalogue allows at most. */
const PAGE_SIZE = 100

/** One service, as the catalogue describes it. */
export interface ServiceEntry {
  /** The group it is filed under, such as `计算`. */
  readonly group: string
  /** Its display name. */
  readonly name: string
  /** The short name every other level takes. */
  readonly productshort: string
  /** How many APIs the catalogue documents for it; zero means none. */
  readonly apiCount: number
  /**
   * Whether it is an account-wide service rather than a regional one.
   *
   * A global service answers on one host — IAM, BSS — where a regional one is
   * reached per region. It decides which of `endpoints` a caller should read.
   */
  readonly isGlobal: boolean
}

/** One API, as the listing describes it. */
export interface ApiEntry {
  readonly name: string
  readonly summary: string
  readonly tags: string
}

/** One regional spelling of a service's endpoint. */
export interface EndpointEntry {
  readonly region: string
  readonly host: string
}

/** One region a service is sold in. */
export interface RegionEntry {
  readonly region: string
  readonly name: string
  /** Whether this account's project there can use the service. */
  readonly hasPermission: boolean
  readonly projectId: string
}

/** Everything one call to the catalogue can answer. */
export interface CatalogueAnswer {
  readonly services?: readonly ServiceEntry[]
  readonly apis?: {
    readonly productshort: string
    readonly entries: readonly ApiEntry[]
    readonly total: number
    readonly offset: number
    /** Where the next page starts, present exactly when there is one. */
    readonly nextOffset?: number
  }
  readonly contract?: Contract
  /** The full swagger, when a caller asked for it by name. */
  readonly swagger?: unknown
  readonly regions?: readonly RegionEntry[]
  readonly endpoints?: readonly EndpointEntry[]
}

/** Sign one catalogue request and answer its body. */
async function get(
  credentials: CloudCredentials,
  path: string,
  host: string = CATALOGUE_HOST,
): Promise<unknown> {
  const response = await signedRequest({
    credentials,
    method: 'GET',
    url: `${host}${path}`,
    headers: { ...CATALOGUE_HEADERS },
  })
  if (!response.ok) throw refusalFor(response.status, response.body)
  return response.body
}

/** One service's catalogue entry, or nothing when the catalogue does not list it. */
async function serviceOf(
  credentials: CloudCredentials,
  productshort: string,
): Promise<ServiceEntry | undefined> {
  return (await services(credentials)).find(entry => entry.productshort === productshort)
}

/** Every service the catalogue lists, flattened from its groups. */
async function services(credentials: CloudCredentials): Promise<ServiceEntry[]> {
  const body = await get(credentials, '/v4/products') as
    { groups?: { name?: unknown; products?: unknown }[] } | null
  return (body?.groups ?? []).flatMap((group) => {
    const groupName = typeof group.name === 'string' ? group.name : ''
    if (!Array.isArray(group.products)) return []
    return group.products.flatMap((raw) => {
      const entry = raw as { name?: unknown; productshort?: unknown; api_count?: unknown; is_global?: unknown } | null
      if (typeof entry?.productshort !== 'string' || entry.productshort === '') return []
      return [{
        group: groupName,
        name: typeof entry.name === 'string' ? entry.name : entry.productshort,
        productshort: entry.productshort,
        apiCount: typeof entry.api_count === 'number' ? entry.api_count : 0,
        isGlobal: entry.is_global === true,
      }]
    })
  })
}

/**
 * One page of a service's APIs.
 *
 * @param credentials - the account's pair.
 * @param productshort - the service.
 * @param offset - where this page starts.
 * @param limit - how many to ask for.
 */
async function apiPage(
  credentials: CloudCredentials,
  productshort: string,
  offset: number,
  limit: number,
): Promise<NonNullable<CatalogueAnswer['apis']>> {
  const query = new URLSearchParams({
    productshort,
    limit: String(limit),
    offset: String(offset),
  })
  const body = await get(credentials, `/v2/apis?${query.toString()}`) as
    { count?: unknown; apis?: unknown } | null
  const total = typeof body?.count === 'number' ? body.count : 0
  const entries = (Array.isArray(body?.apis) ? body.apis : []).flatMap((raw) => {
    const entry = raw as { name?: unknown; summary?: unknown; tags?: unknown } | null
    if (typeof entry?.name !== 'string' || entry.name === '') return []
    return [{
      name: entry.name,
      summary: typeof entry.summary === 'string' ? entry.summary : '',
      tags: typeof entry.tags === 'string' ? entry.tags : '',
    }]
  })
  // **The next offset, not a boolean.** `has_more` made a caller add `offset`
  // and the page size itself, and a page that came back short left it computing
  // a start the catalogue would not agree with.
  const hasMore = offset + entries.length < total
  return {
    productshort,
    entries,
    total,
    offset,
    ...(hasMore ? { nextOffset: offset + entries.length } : {}),
  }
}

/**
 * The regions a service is sold in, for this account.
 *
 * **`apiName` is accepted and changes nothing.** Measured against a real
 * account, `v4/regions` answers the same regions with and without it — the
 * catalogue resolves availability per service, not per operation. It is taken
 * anyway so a caller holding both can ask the question it means, rather than
 * having to learn that the argument is inert.
 *
 * @param credentials - the account's pair.
 * @param productshort - the service.
 * @param apiName - ignored: the catalogue resolves availability per service.
 */
async function regionsOf(
  credentials: CloudCredentials,
  productshort: string,
  apiName?: string,
): Promise<RegionEntry[]> {
  const query = new URLSearchParams({ product_short: productshort })
  if (apiName !== undefined) query.set('api_name', apiName)
  const body = await get(credentials, `/v4/regions?${query.toString()}`) as
    { regions?: unknown } | null
  return (Array.isArray(body?.regions) ? body.regions : []).flatMap((raw) => {
    const entry = raw as {
      region_id?: unknown; name?: unknown; name_cn?: unknown
      has_permission?: unknown; projects?: { project_id?: unknown }
    } | null
    if (typeof entry?.region_id !== 'string' || entry.region_id === '') return []
    return [{
      region: entry.region_id,
      name: typeof entry.name_cn === 'string' ? entry.name_cn
        : typeof entry.name === 'string' ? entry.name : entry.region_id,
      hasPermission: entry.has_permission === true,
      projectId: typeof entry.projects?.project_id === 'string' ? entry.projects.project_id : '',
    }]
  })
}

/** The endpoint host a service answers on, in each region. */
async function endpointsOf(credentials: CloudCredentials, productshort: string): Promise<EndpointEntry[]> {
  const query = new URLSearchParams({ productshort, limit: String(PAGE_SIZE), offset: '0' })
  const body = await get(credentials, `/v1/groups?${query.toString()}`) as
    { groups?: unknown } | null
  return (Array.isArray(body?.groups) ? body.groups : []).flatMap((raw) => {
    const entry = raw as { region_id?: unknown; domain_url?: unknown }
    if (typeof entry.region_id !== 'string' || typeof entry.domain_url !== 'string') return []
    return [{ region: entry.region_id, host: entry.domain_url }]
  })
}

/** What one call to the catalogue asked for. */
export interface CatalogueQuery {
  readonly productshort?: string
  readonly apiName?: string
  /** Ask for the service's regions instead of its APIs. */
  readonly regions?: boolean
  /** Ask for the service's endpoint hosts instead of its APIs. */
  readonly endpoints?: boolean
  /** Return the full swagger instead of the flattened contract. */
  readonly compact?: boolean
  readonly limit?: number
  readonly offset?: number
}

/**
 * Answer one catalogue query.
 *
 * @param credentials - the account's pair.
 * @param query - which level to answer.
 * @returns the answer, flattened to what a caller acts on.
 * @throws ToolRefusal when the service publishes no API, which is a fact the
 *         catalogue holds and an API listing cannot express.
 */
export async function askCatalogue(
  credentials: CloudCredentials,
  query: CatalogueQuery,
): Promise<CatalogueAnswer> {
  const productshort = query.productshort

  if (productshort === undefined) {
    if (query.apiName !== undefined || query.regions === true || query.endpoints === true) {
      throw new ToolRefusal(
        'UNKNOWN_OPERATION',
        '`apiName`, `regions` and `endpoints` all need a `productshort`. Call `apiexplorer` with no arguments '
        + 'to learn the service names.',
      )
    }
    return { services: await services(credentials) }
  }

  // **The API list is the answer; the catalogue is not a prerequisite for it.**
  // Measured: reading the catalogue costs about two seconds and the API list
  // more, so re-reading every service on each question doubled the latency to
  // 11.7 seconds. The empty answer an unknown service gives is explained in the
  // refusal instead, and the catalogue is read only to explain it.
  if (query.endpoints === true) return { endpoints: await endpointsOf(credentials, productshort) }
  if (query.regions === true) {
    return { regions: await regionsOf(credentials, productshort, query.apiName) }
  }
  if (query.apiName !== undefined) {
    const document = await apiDocument(credentials, CATALOGUE_HOST, productshort, query.apiName)
    if (query.compact === false) return { swagger: document }
    return { contract: contractFrom(document, productshort, query.apiName) }
  }

  const offset = typeof query.offset === 'number' && query.offset >= 0 ? query.offset : 0
  const limit = typeof query.limit === 'number' && query.limit > 0
    ? Math.min(query.limit, PAGE_SIZE)
    : PAGE_SIZE
  const apis = await apiPage(credentials, productshort, offset, limit)
  if (apis.total === 0) {
    // **An empty page has more than one cause, and the answer must say which.**
    // The catalogue holds services that publish no API at all — measured, a
    // third of its entries — and an invented short name answers the same way.
    // A catalogue call tells them apart, and it runs only when there is
    // something to explain, so the common path pays nothing.
    const known = await serviceOf(credentials, productshort)
    throw new ToolRefusal(
      'UNKNOWN_OPERATION',
      known === undefined
        ? `\`${productshort}\` is not a service in the API catalogue, so it publishes no API. Call `
          + '`apiexplorer` with no arguments to list the service short names.'
        : `\`${productshort}\` (${known.name}) publishes no API in the catalogue, so there is no contract to `
          + 'read. Its usage is documented rather than called.',
    )
  }
  return { apis }
}