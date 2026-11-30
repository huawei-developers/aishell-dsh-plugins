/**
 * What the account already holds.
 *
 * ## Why this is its own operation
 *
 * It answers a different question from `apiexplorer`. The catalogue says **how
 * to call an API** — its path, its parameters, its body. This says **what
 * exists** in the account, which is the first question a deployment asks and
 * none of a contract's answers.
 *
 * Both are reads against Huawei Cloud, and grouping them by that fact alone put
 * unrelated levels, filtering arguments and a separate service's host inside one
 * tool. They belong apart for the same reason `list_ecs` and `list_rds` are
 * apart from `apiexplorer`: one is documentation, the others are inventory.
 *
 * ## Why there is a summary and not just a listing
 *
 * A listing of everything an account owns spans every service and every region,
 * and a page of it is mostly `properties` nobody asked for — measured, 42 KB, of
 * which the fields a caller reads are 3.3. So the first question is answered by
 * a count: measured, the whole account in 1.1 KB, per provider, per type, per
 * region. A caller that then wants the resources says which region, and pages
 * through them.
 *
 * ## The domain id is the account, and IAM is where it is learned
 *
 * Every path is scoped by a **domain** id. Measured, passing a project id
 * instead answers `RMS.00010006, domainId:<account>`, and the account's own id
 * comes from `GET /v3/auth/domains` beside the name a person recognises. A
 * credential carries neither, so this asks.
 *
 * ## Which service this is
 *
 * The paths are `/v1/resource-manager/...`, which the catalogue still lists
 * under `RMS` and also under `CONFIG`. Measured, both catalogues carry the same
 * operation against the same `rms.<region>` host — the second is the newer name
 * for the same API — so this calls the paths directly and depends on neither
 * catalogue entry. A key that may read one may not read the other, and which it
 * is does not change where a request goes.
 *
 * ## What does not narrow a listing
 *
 * Measured against a real account: `provider=` is accepted and silently
 * ignored, and `type=` is refused with `RMS.00010002, type is invalid`. Only
 * `region_id`, `name` and `id` narrow it, which is why those are the filters the
 * operation takes.
 *
 * @module @huaweidevtools/aishell-dsh-huaweicloud/inventory
 */

import { ToolRefusal } from '@huaweidevtools/aishell-dsh-connectors'
import { refusalFor, signedRequest, type CloudCredentials } from './http.ts'

/**
 * A regional host of the inventory service.
 *
 * **Which region does not matter** — the service answers about the whole account
 * from any of them. `cn-north-4` is used because it is the one every China-site
 * account holds and it answered from here.
 */
const INVENTORY_HOST = 'https://rms.cn-north-4.myhuaweicloud.com'

/** How many resources one page holds. */
const PAGE_SIZE = 100

/** One provider the inventory knows, and the resource types it files under it. */
export interface InventoryProvider {
  readonly provider: string
  /** What a person calls it, such as `弹性云服务器 ECS`. */
  readonly name: string
  readonly types: readonly { readonly name: string; readonly nameLocal: string }[]
}

/** What the account holds, counted before anything is listed. */
export interface InventorySummary {
  readonly providers: readonly {
    readonly provider: string
    readonly types: readonly {
      readonly type: string
      readonly total: number
      readonly regions: readonly { readonly region: string; readonly count: number }[]
    }[]
  }[]
  /** Every resource the inventory reports, across all providers and regions. */
  readonly total: number
}

/** One resource the inventory reports. */
export interface InventoryResource {
  /** The system's own identifier, which an API call takes. */
  readonly id: string
  readonly name: string
  readonly provider: string
  readonly type: string
  readonly region: string
  /** The inventory's own state: `Normal`, `Running`, and the like. */
  readonly state: string
}

/** One page of resources, and where the next one starts. */
export interface InventoryPage {
  readonly resources: readonly InventoryResource[]
  /** Present exactly when another page exists. */
  readonly nextMarker?: string
}

/** The account's own domain id, which every path below is scoped by. */
async function domainIdOf(credentials: CloudCredentials): Promise<string> {
  const response = await signedRequest({
    credentials,
    method: 'GET',
    url: 'https://iam.myhuaweicloud.com/v3/auth/domains',
    headers: { 'X-Language': 'zh-cn' },
  })
  if (!response.ok) throw refusalFor(response.status, response.body)
  const body = response.body as { domains?: { id?: unknown }[] } | null
  const id = body?.domains?.[0]?.id
  if (typeof id !== 'string' || id === '') {
    throw new ToolRefusal(
      'NO_ENDPOINT',
      'IAM reported no domain id for this credential, so the account\'s inventory cannot be read. Check that '
      + 'the key belongs to an IAM user of an account rather than to a project-scoped key.',
    )
  }
  return id
}

/** One inventory request, against a path from the service's own root. */
async function inventory(credentials: CloudCredentials, path: string): Promise<unknown> {
  const response = await signedRequest({
    credentials,
    method: 'GET',
    url: `${INVENTORY_HOST}/v1/resource-manager/domains/${await domainIdOf(credentials)}${path}`,
  })
  if (!response.ok) throw refusalFor(response.status, response.body)
  return response.body
}

/**
 * The provider and type names the inventory knows.
 *
 * **Trimmed to what a caller acts on.** The catalogue's own answer is 71 KB of
 * console URLs, categories and endpoint ids; the names a request is built from
 * are 20.
 */
export async function inventoryTypes(credentials: CloudCredentials): Promise<readonly InventoryProvider[]> {
  const body = await inventory(credentials, '/all-providers') as
    { resource_providers?: unknown } | null
  return (Array.isArray(body?.resource_providers) ? body.resource_providers : []).flatMap((raw) => {
    const entry = raw as { provider?: unknown; display_name?: unknown; resource_types?: unknown } | null
    if (typeof entry?.provider !== 'string') return []
    const types = (Array.isArray(entry.resource_types) ? entry.resource_types : []).flatMap((t) => {
      const type = t as { name?: unknown; display_name?: unknown } | null
      if (typeof type?.name !== 'string') return []
      return [{
        name: type.name,
        nameLocal: typeof type.display_name === 'string' ? type.display_name : type.name,
      }]
    })
    return [{
      provider: entry.provider,
      name: typeof entry.display_name === 'string' ? entry.display_name : entry.provider,
      types,
    }]
  })
}

/** What the account holds, counted per provider, type and region. */
export async function inventorySummary(credentials: CloudCredentials): Promise<InventorySummary> {
  const body = await inventory(credentials, '/all-resources/summary')
  const providers = (Array.isArray(body) ? body : []).flatMap((raw) => {
    const entry = raw as { provider?: unknown; types?: unknown } | null
    if (typeof entry?.provider !== 'string') return []
    const types = (Array.isArray(entry.types) ? entry.types : []).flatMap((t) => {
      // **Every level is read defensively, including the array's items.** A JSON
      // body is whatever the service sent; `regions: [null]` is a shape this
      // parser hit in practice, and reading `.region_id` off it threw out of the
      // whole inventory call — the model got a property error instead of the
      // account it asked for.
      const type = t as { type?: unknown; regions?: unknown } | null
      if (typeof type?.type !== 'string') return []
      const regions = (Array.isArray(type.regions) ? type.regions : []).flatMap((r) => {
        const region = r as { region_id?: unknown; count?: unknown } | null
        if (typeof region?.region_id !== 'string' || typeof region.count !== 'number') return []
        return [{ region: region.region_id, count: region.count }]
      })
      return [{ type: type.type, total: regions.reduce((sum, r) => sum + r.count, 0), regions }]
    })
    return [{ provider: entry.provider, types }]
  })
  return {
    providers,
    total: providers.reduce((sum, p) => sum + p.types.reduce((s, t) => s + t.total, 0), 0),
  }
}

/**
 * One page of the account's resources.
 *
 * **The fields a caller acts on, not the whole record.** A resource carries its
 * `properties`, checksum, timestamps and endpoint ids — measured, 42 KB a page
 * where those fields are under a tenth of it. The rest is one `ShowResourceById`
 * call away when it is actually needed.
 *
 * @param credentials - the account's pair.
 * @param query - which region, which name, and where the page starts.
 */
export async function inventoryResources(
  credentials: CloudCredentials,
  query: { readonly region?: string; readonly name?: string; readonly id?: string
    readonly limit?: number; readonly marker?: string },
): Promise<InventoryPage> {
  const params = new URLSearchParams({ limit: String(Math.min(query.limit ?? PAGE_SIZE, 200)) })
  if (query.region !== undefined) params.set('region_id', query.region)
  if (query.name !== undefined) params.set('name', query.name)
  if (query.id !== undefined) params.set('id', query.id)
  if (query.marker !== undefined) params.set('marker', query.marker)
  const body = await inventory(credentials, `/all-resources?${params.toString()}`) as
    { resources?: unknown; page_info?: { next_marker?: unknown } } | null
  const resources = (Array.isArray(body?.resources) ? body.resources : []).flatMap((raw) => {
    const entry = raw as {
      id?: unknown; name?: unknown; provider?: unknown; type?: unknown
      region_id?: unknown; state?: unknown
    } | null
    if (typeof entry?.id !== 'string') return []
    return [{
      id: entry.id,
      name: typeof entry.name === 'string' ? entry.name : entry.id,
      provider: typeof entry.provider === 'string' ? entry.provider : '',
      type: typeof entry.type === 'string' ? entry.type : '',
      region: typeof entry.region_id === 'string' ? entry.region_id : '',
      state: typeof entry.state === 'string' ? entry.state : '',
    }]
  })
  const nextMarker = body?.page_info?.next_marker
  return {
    resources,
    ...(typeof nextMarker === 'string' && nextMarker !== '' ? { nextMarker } : {}),
  }
}