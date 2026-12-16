/**
 * Huawei Cloud as an operations target.
 *
 * ## What this connector is
 *
 * A **target kind and not a transport**. An AK/SK pair signs HTTPS requests; it
 * cannot open a TCP connection. So this connector declares `targetOps` and
 * `run`, and declares no `connect`: reaching a database inside the account's
 * VPC is a *route* through a bastion, and the bastion is a resource with its own
 * credential that another connector opens.
 *
 * Its `run` takes no `upstream` for the same reason: the account's API is a
 * public endpoint, so there is no `serviceRoute` to walk and no stream to hand
 * over. `setRoute` refuses one on this target, and that refusal is the honest
 * answer rather than an unimplemented argument.
 *
 * ## Why `request` carries a classifier
 *
 * `request` sends an arbitrary method and URL, so one boolean cannot say whether
 * a call reads: `GET /v1/servers` does and `DELETE /v1/servers/x` does not.
 * `isReadOnlyCall` consults the shipped registry — a table of the API catalog's
 * query operations — and answers per call. It is pure and reads `args` only, so
 * a call can never earn its own permission by making a request first.
 *
 * ## What is not here
 *
 * No `serviceAddress`: the API is already reachable from this host, so there is
 * no address for a route to carry and `setRoute` refuses a `serviceRoute` here.
 *
 * @module @huaweidevtools/aishell-dsh-huaweicloud
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Duplex } from 'node:stream'
import type {
  AuthDescription,
  Connector,
  ConnectorChannel,
  Endpoint,
  Enrollment,
  RunContext,
  OpSpec,
  ParseResult,
  ProbeResult,
  ResourceRecord,
  ResourceRef,
} from '@huaweidevtools/aishell-dsh-connectors'
import { ToolRefusal } from '@huaweidevtools/aishell-dsh-connectors'
import type { BackgroundHooks } from '@huaweidevtools/aishell-dsh-connectors'
import { refusalFor, signedRequest } from './http.ts'
import { askCatalogue, type CatalogueAnswer } from './apiexplorer.ts'
import {
  CLUSTER_KIND,
  CLUSTER_POD_KIND,
  clusterChannel,
  clusterIssue,
  clusterPortForward,
} from './cluster.ts'
import { registerCloudGuidance } from './prompt.ts'
import { inventoryResources, inventorySummary, inventoryTypes } from './inventory.ts'
import { bodyShape, extractFields } from './fields.ts'
import { priceOne } from './price.ts'
import {
  applyInBackground,
  assertUsableDirectory,
  parseStateUri,
  parseTerraformArgs,
  terraformBinary,
  terraformEnv,
} from './terraform.ts'
import { isReadOnlyPermitted } from './registry.ts'

/**
 * What a person supplies for one account.
 *
 * `region` is deliberately absent. It is where one request goes, not a property
 * of the account: the signature carries no region, so the same request signs
 * identically in every region, and an account spans all of them. It is
 * an argument of each operation that needs one.
 */
/**
 * What can be filed under this connector's name.
 *
 * **The account's key pair, or one cluster's kubeconfig.** The first is the
 * target's own credential and signs every request; the second is a resource's,
 * issued by the cloud for the cluster it belongs to and used to enter it. They
 * are separate scopes in the store, so neither is ever mistaken for the other.
 */
export type HuaweiCloudAuth =
  | {
    readonly ak: string
    readonly sk: string
    /** Present when the pair is a temporary credential. */
    readonly securityToken?: string
  }
  | {
    /** A cluster's credential, as the cloud issued it. */
    readonly kubeconfig: string
  }

const ENROLLMENT: readonly Enrollment[] = [{
  method: 'form',
  // Built with schemastery and serialized, so the credential page draws these
  // fields without knowing anything about this connector.
  schema: z.object({
    // **`comment` is the field's name on screen; `description` is the sentence
    // under it.** The keys are this connector's spelling of the facts — `ak` and
    // `sk` are what the cloud's own API calls them — and a person reading a form
    // needs the words the console uses.
    ak: z.string().required().comment('Access Key').description('Access key ID of the account.'),
    sk: z.string().required().role('secret').comment('Secret Key').description('Secret access key. Never displayed back.'),
    securityToken: z.string().role('secret').comment('Security Token')
      .description('Only for a temporary credential. Leave empty for a permanent key pair.'),
  }).toJSON(),
}, {
  /**
   * A cluster's credential, issued by the cloud.
   *
   * **The account's key pair is the whole request.** A cluster the account owns
   * is entered with a kubeconfig the cloud issues on demand, so there is no form
   * to fill: this connector asks the cluster's regional endpoint with the
   * credential the target already holds, and hands the document back for the
   * framework to file under the cluster's own scope.
   *
   * It is declared on the target's enrollment rather than on a resource of its
   * own, because the document belongs to the resource the roster filed — the
   * cluster — and the framework needs one place to ask the connector for it.
   */
  method: 'issued',
  // **The one kind this account mints for, declared rather than buried in
  // `issue`.** A surface decides whether to offer the control from this, and the
  // refusal below is the second line of defence for a caller that did not ask.
  kind: CLUSTER_KIND,
  issue: async (auth, request) => {
    if (request.resource.kind !== CLUSTER_KIND) {
      throw new ToolRefusal(
        'UNKNOWN_RESOURCE',
        `this account issues a credential for \`${CLUSTER_KIND}\`, and \`${request.resource.kind}\` is not one of those.`,
      )
    }
    // The entry's `namespace` carries the region the enumeration found it in;
    // the project is that region's own, which is what the certificate endpoint
    // is scoped by.
    const region = request.resource.namespace
    if (region === undefined || region === '') {
      throw new ToolRefusal(
        'NO_ENDPOINT',
        `\`${request.resource.id}\` does not say which region it was found in. List the clusters again so the `
        + 'enumeration records it.',
      )
    }
    const project = await projectId(auth as HuaweiCloudAuth, region)
    return await clusterIssue(credentialsOf(auth as HuaweiCloudAuth), {
      name: request.resource.id,
      region,
      projectId: project,
    })
  },
}]

/**
 * The settings this connector declares, by key.
 *
 * **One list, because two would drift.** The schema below says what a form
 * draws; `validate` says what a write may contain. A key added to one and
 * forgotten in the other is either a field nobody can save or a name that is
 * refused although the form offers it.
 */
const STATE_SETTINGS = ['terraformBackend'] as const

/**
 * This account's own configuration: where its terraform state lives.
 *
 * **It is configuration, not a credential.** A state location is an address a
 * person set, and a model reads it from `targets_list` to know what an apply is
 * about to touch; a credential is a secret kept where the agent cannot read it.
 * Putting the two in one record would hide the address from the only reader that
 * needs it, and would demand the key again every time the address changed.
 *
 * **One per account, not one per directory.** A state location is a deployment's
 * address, so two deployments are two accounts' worth of state — two targets,
 * each holding its own.
 */
const CONFIG: NonNullable<Connector<HuaweiCloudAuth>['config']> = {
  // Serialized schemastery, in the same form an enrollment uses, so the
  // configuration surface draws it without knowing what the field means.
  schema: z.object({
    terraformBackend: z.string().comment('Terraform Backend').description(
      'Where this account\'s terraform state lives: an absolute path or `file://` URI for a file on this '
      + 'machine, `obs://bucket/key?region=<r>` for a shared store, or `?endpoint=<url>` for a bucket that is '
      + 'not on the public cloud. Leave empty if this account deploys no terraform.',
    ),
  }).toJSON(),

  /**
   * Check the address before it is stored.
   *
   * **A malformed address is refused here, not at the first apply.** By then a
   * person has approved a deployment and the failure arrives on an operation
   * that names no field — and the whole value of the address is that terraform
   * can find the state it wrote last time.
   */
  validate(value) {
    const raw = (value ?? {}) as Record<string, unknown>
    // **A key this connector does not declare is refused, not dropped.** The
    // stored config is built only from the keys below, so an unrecognized one
    // used to vanish: `{ terraformState: 'obs://…' }` was answered `ok` with an
    // empty config, which a caller reads as "saved" while nothing changed and
    // the next `terraform_plan` failed saying the address was still unset.
    //
    // Naming the accepted keys in the refusal is what makes it actionable: the
    // caller learns the spelling it needed, which is the one thing a mistyped
    // setting cannot tell it.
    const unknown = Object.keys(raw).filter(key =>
      !(STATE_SETTINGS as readonly string[]).includes(key))
    if (unknown.length > 0) {
      return {
        ok: false,
        error: `${unknown.join(', ')} ${unknown.length === 1 ? 'is not a setting' : 'are not settings'} this `
          + `connector declares. It accepts: ${STATE_SETTINGS.join(', ')}.`,
      }
    }

    const uri = raw.terraformBackend
    if (uri === undefined || uri === '') return { ok: true, config: {} }
    if (typeof uri !== 'string') return { ok: false, error: 'the state address has to be text' }
    try {
      parseStateUri(uri)
    } catch (error) {
      return { ok: false, error: error instanceof ToolRefusal ? error.message : String(error) }
    }
    return { ok: true, config: { terraformBackend: uri } }
  },
}

/**
 * The IAM user a token response names.
 *
 * `POST /v3/auth/tokens` answers `{ token: { user: { name, domain: { name } } } }`
 * — measured against a real account, where both names were the same. The user's
 * own name is the answer: an IAM user belongs to a domain, and two domains may
 * each hold a user called the same thing.
 *
 * @param body - the parsed response body.
 * @returns the user name, or nothing when the body is not the shape IAM sends.
 */
function iamUserNameOf(body: unknown): string | undefined {
  const token = (body as { token?: { user?: { name?: unknown } } } | undefined)?.token
  const name = token?.user?.name
  return typeof name === 'string' && name !== '' ? name : undefined
}

/** A region is a per-request argument, so every operation that needs one says
 *  so in its schema rather than reading a stored default. */
const regionArg = {
  type: 'string',
  description: 'Region for this request, e.g. `cn-north-4`. Not a property of the account.',
  required: true,
} as const

/** The operations a cloud account offers on the target itself. */
const TARGET_OPS: readonly OpSpec[] = [
  {
    name: 'list_ecs',
    description:
      'List the ECS instances in one region, with the addresses the account reports for them. Every page is '
      + 'read, so an answer is the whole region and not its first page. This is also what files those servers '
      + 'into the roster — `targets_connect` can name one only after a listing has returned it. A region you '
      + 'do not know comes from `inventory` or `list_zones`.',
    readOnly: true,
    runsOn: 'target',
    args: {
      type: 'object',
      additionalProperties: false,
      properties: { region: regionArg },
    },
    output: { type: 'json' },
  },
  {
    name: 'list_rds',
    description: 'List the RDS instances in one region, each with the protocol its own datastore declares.',
    readOnly: true,
    runsOn: 'target',
    args: {
      type: 'object',
      additionalProperties: false,
      properties: { region: regionArg },
    },
    output: { type: 'json' },
  },
  {
    name: 'list_cce',
    description:
      'List the CCE clusters this account has, with the Kubernetes version, state and API endpoint each '
      + 'reports. Omit `region` to list every region the account has a project in — a cluster exists in one '
      + 'region, and a caller that does not know which would otherwise have to try them one at a time.',
    readOnly: true,
    runsOn: 'target',
    args: {
      type: 'object',
      additionalProperties: false,
      properties: {
        region: {
          type: 'string',
          description: 'Region to list, e.g. `cn-north-4`. Omit to list every region the account can reach.',
        },
      },
    },
    output: { type: 'json' },
  },
  {
    name: 'request',
    description:
      'Send one signed request to any Huawei Cloud API. Use `apiexplorer` first to learn the endpoint and '
      + 'parameters. Reads are permitted in a read-only session; a call that changes state needs write access. '
      + 'Answers `{ status, headers, body }`, plus `truncated` when the body was cut at 4 MB. '
      + 'Pass `fields` — JSONPath selectors such as `$.servers[*].name` — to read only the values you need: '
      + 'the answer then carries `fields: [{ path, value, missing }]` in place of `body`, a single match is '
      + 'unwrapped, and `hint` names the body shape when a selector matched nothing.',
    // Declared writable: the operation *can* write. Which calls do is the
    // registry's answer, per call, below.
    readOnly: false,
    runsOn: 'target',
    args: {
      type: 'object',
      additionalProperties: false,
      properties: {
        method: {
          type: 'string',
          enum: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD'],
          required: true,
        },
        url: { type: 'string', description: 'Full URL, e.g. https://ecs.cn-north-4.myhuaweicloud.com/v1/...', required: true },
        body: { type: 'string', description: 'Request body for POST/PUT, as JSON text.' },
        headers: { type: 'json', description: 'Extra headers.' },
        fields: {
          type: 'array',
          items: { type: 'string' },
          description:
            'JSONPath selectors to read out of the response, such as ["$.servers[*].name"]. Supports ' +
            'array wildcards ([*]), indices ([0]), filters ([?(@.x>0)]) and recursive descent (..); a plain ' +
            'dot path works too. When given, the body is not returned — only these values. A non-JSON '
            + 'body comes back as text with a `hint` saying why it could not be read.',
        },
      },
    },
    output: { type: 'json' },
    isReadOnlyCall: (args) => {
      const call = args as { method?: unknown; url?: unknown }
      if (typeof call.method !== 'string' || typeof call.url !== 'string') return false
      try {
        return isReadOnlyPermitted(call.method, new URL(call.url)).allowed
      } catch {
        // An unparsable URL is not a read. Failure here costs one refused query;
        // the opposite default is an unasked-for change to production.
        return false
      }
    },
  },
  {
    name: 'terraform_apply',
    description:
      'Apply a terraform configuration in a directory, with the state location this target is configured with. '
      + 'Runs for minutes and answers a job id. '
      + 'The directory holds the `.tf` you wrote. Where the state lives is the target\'s configuration, set once '
      + 'by the person with `aishell__targets_config`; it is never written into the configuration the agent edits.',
    readOnly: false,
    runsOn: 'target',
    background: true,
    args: {
      type: 'object',
      additionalProperties: false,
      properties: {
        dir: {
          type: 'string',
          description: 'Directory holding the configuration, relative to the session directory.',
          required: true,
        },
        timeoutMs: { type: 'number', description: 'End the run after this many milliseconds. Omit for no deadline.' },
      },
    },
    output: { type: 'json' },
  },
  {
    name: 'terraform_plan',
    description:
      'Plan a terraform configuration in a directory, with the state location this target is configured with. '
      + 'Answers the plan text; a plan with '
      + 'pending changes is a success, not a failure. Background: a plan of a real network takes minutes.',
    // **A plan changes no resource**, so it is a read: a read-only session runs
    // one to see what an apply would do before asking anybody to allow it.
    readOnly: true,
    runsOn: 'target',
    background: true,
    args: {
      type: 'object',
      additionalProperties: false,
      properties: {
        dir: { type: 'string', description: 'Directory holding the configuration, relative to the session directory.', required: true },
        timeoutMs: { type: 'number', description: 'End the run after this many milliseconds.' },
      },
    },
    output: { type: 'json' },
  },
  {
    name: 'terraform_import',
    description:
      'Adopt a resource that already exists into this configuration\'s state, so later applies manage it instead of '
      + 'creating a second one. Write the resource block in the `.tf` first: terraform refuses an address the '
      + 'configuration does not declare. Answers a job id.',
    // **It changes no resource**, so it is a read: what it writes is the
    // deployment's record of what exists, and a plan run afterwards reports the
    // resource as managed. Creating, modifying and destroying are `apply`'s.
    readOnly: true,
    runsOn: 'target',
    background: true,
    args: {
      type: 'object',
      additionalProperties: false,
      properties: {
        dir: {
          type: 'string',
          description: 'Directory holding the configuration, relative to the session directory.',
          required: true,
        },
        address: {
          type: 'string',
          description: 'Resource address the configuration declares, such as `huaweicloud_vpc.main`.',
          required: true,
        },
        id: {
          type: 'string',
          description: 'The id the resource\'s own system uses; what the provider\'s import syntax takes.',
          required: true,
        },
        timeoutMs: { type: 'number', description: 'End the run after this many milliseconds. Omit for no deadline.' },
      },
    },
    output: { type: 'json' },
  },
  {
    name: 'price',
    description:
      'Quote what this account pays for one product on demand, from BSS. Give the BSS service type and resource '
      + 'type and the spec the catalogue sells; the answer is one month of hours. It prices ONE product — a plan '
      + 'with count = 3 is three calls, and a figure with no spec cannot be quoted at all.',
    readOnly: true,
    runsOn: 'target',
    args: {
      type: 'object',
      additionalProperties: false,
      properties: {
        serviceType: { type: 'string', description: 'BSS service family, e.g. `hws.service.type.ec2`.', required: true },
        resourceType: { type: 'string', description: 'BSS resource type, e.g. `hws.resource.type.vm`.', required: true },
        spec: { type: 'string', description: 'The spec code the catalogue sells.', required: true },
        region: { type: 'string', required: true },
        availabilityZone: { type: 'string', description: 'Price for one zone, when the product is sold per zone.' },
        hours: { type: 'number', description: 'How many hours to price. Defaults to a month, 730.' },
      },
    },
    output: { type: 'json' },
  },
  {
    name: 'list_zones',
    description:
      'List the regions this account has a project in, and the availability zones of one region. It answers '
      + 'availability, not prices: BSS prices one product at a time, which is what `price` is for.',
    readOnly: true,
    runsOn: 'target',
    args: {
      type: 'object',
      additionalProperties: false,
      properties: {
        region: { type: 'string', description: 'Omit to list every region the account has a project in.' },
      },
    },
    output: { type: 'json' },
  },
  {
    name: 'apiexplorer',
    description:
      'Look up the API catalogue, which is what tells you how to call a service with `request`. '
      + 'No arguments lists every service with how many APIs each publishes — the `productshort` every other '
      + 'level takes. A `productshort` lists that service\'s APIs, one page at a time. A `productshort` and an '
      + '`apiName` give that API\'s contract: every operation, its path and method, and each parameter with the '
      + 'body\'s fields flattened to paths. `regions: true` lists the regions the service is sold in, with the '
      + 'project id each request is scoped by. `endpoints: true` lists the host it answers on per region. '
      + 'The contract is compact by default — pass `compact: false` for the full swagger.',
    readOnly: true,
    runsOn: 'target',
    args: {
      type: 'object',
      additionalProperties: false,
      properties: {
        productshort: {
          type: 'string',
          description: 'Service short name, from `apiexplorer` with no arguments. e.g. `ECS`, `VPC`, `RDS`.',
        },
        apiName: {
          type: 'string',
          description: 'API name within the service, e.g. `ListServersDetails`. Needs `productshort`.',
        },
        compact: {
          type: 'boolean',
          description:
            'With `apiName`: return the flattened contract (default `true`) rather than the full swagger. '
            + 'The swagger is a document; the contract is what a request needs.',
        },
        regions: {
          type: 'boolean',
          description: 'List the regions the service is sold in, with project ids. Needs `productshort`.',
        },
        endpoints: {
          type: 'boolean',
          description: 'List the per-region endpoint hosts of the service. Needs `productshort`.',
        },
        limit: { type: 'integer', description: 'Page size for the API list. At most 100.' },
        offset: { type: 'integer', description: 'Where the API list page starts.' },
      },
    },
    output: { type: 'json' },
  },
  {
    name: 'inventory',
    description:
      'A map of what this account owns, across every service and region. With no arguments it answers a '
      + 'summary: how many resources exist per provider, per type, per region. `types: true` answers the '
      + 'provider and resource-type names a filtered listing needs. A filter — or `detail: true` — lists '
      + 'resources one page at a time; pass a page\'s `nextMarker` back as `marker`. Filters are `region` and '
      + '`name`; the service ignores a provider filter and rejects a type filter. '
      // **A map, not a roster.** This service reports what exists and where, from a
      // summary index: an entry has no address and no protocol, so it is not
      // something a connection can name. Saying so is what keeps a caller from
      // finding a server here and then wondering why `targets_connect` refuses it
      // — the answer is one call further on, not at this one.
      + '**A resource found here is not yet connectable.** This answers whereabouts and nothing about how to '
      + 'reach it; take the `region` from an entry and run the per-service enumeration there (`list_ecs`, '
      + '`list_rds`, `list_cce`), which is what files an address the other calls can name. '
      // A money question is not a resource question, and this listing cannot answer
      // it: promising otherwise is what sends a caller to the wrong service.
      + 'It says nothing about balances, bills or spending, which live in BSS.',
    readOnly: true,
    runsOn: 'target',
    args: {
      type: 'object',
      additionalProperties: false,
      properties: {
        types: {
          type: 'boolean',
          description: 'List the provider and resource-type names the inventory knows, instead of resources.',
        },
        region: { type: 'string', description: 'List only this region, e.g. `cn-north-4`.' },
        name: { type: 'string', description: 'List only resources with this name.' },
        detail: {
          type: 'boolean',
          description: 'List resources even when no filter is given. Default is the summary.',
        },
        limit: { type: 'integer', description: 'Page size when listing. At most 200.' },
        marker: { type: 'string', description: 'Where the next page starts, from a previous answer\'s `nextMarker`.' },
      },
    },
    output: { type: 'json' },
  },
]

/**
 * The account's key pair, or a refusal that says what to do.
 *
 * **A cluster's kubeconfig is not an account key**, so an operation that signs a
 * request cannot run under one. The refusal says which credential is missing,
 * because a model handed "no key" after filing a kubeconfig would try again with
 * the same value.
 */
function credentialsOf(auth: HuaweiCloudAuth): { ak: string; sk: string; securityToken?: string } {
  const pair = auth as { ak?: unknown; sk?: unknown; securityToken?: unknown }
  if (typeof pair?.ak !== 'string' || pair.ak === '' || typeof pair.sk !== 'string' || pair.sk === '') {
    throw new ToolRefusal(
      'NO_CREDENTIAL',
      'this target has no access key pair, and the request has to be signed with one. '
      + 'Call `aishell__target_credential` so the person can add it, then retry.',
    )
  }
  return {
    ak: pair.ak,
    sk: pair.sk,
    ...(pair.securityToken === undefined ? {} : { securityToken: pair.securityToken as string }),
  }
}

/**
 * One address of an instance, as the cloud reports it.
 *
 * `OS-EXT-IPS:type` is the field that says which kind it is — `floating` for a
 * public address, `fixed` for the private one — and `OS-EXT-IPS:port_id` is the
 * interface it sits on. A listing that reads only `addr` gets whichever network
 * the object lists first.
 */
interface EcsAddress {
  readonly addr?: unknown
  readonly 'OS-EXT-IPS:type'?: unknown
  readonly 'OS-EXT-IPS:port_id'?: unknown
}

/**
 * The address a route should dial, out of what the cloud reported.
 *
 * ## Why the floating address wins
 *
 * An instance has two addresses and the account reports both. The private one is
 * reachable only from inside the VPC, so a connection that starts on this
 * machine and dials it is refused — measured, every server in the account
 * carried a `172.16.x` / `10.10.x` address and seventeen of them also carried a
 * floating IP that the listing never surfaced. Reading the first address in the
 * object made the whole account reachable only through a route, which for a
 * directly-reachable instance is a route nobody needed.
 *
 * ## Why the fallback is not silent
 *
 * A private address is still the right answer for an instance with no public
 * one — a database behind a bastion is exactly that. So the choice is made here
 * and the caller can see which kind it got: the record carries a `public`
 * marker, and the refusal for an unreachable private address names it.
 *
 * @param networks - the instance's `addresses` map, network name to addresses.
 * @returns the private and public addresses it reports, either absent.
 */
function ecsAddresses(networks: unknown): { hosts: string[]; privateHost?: string; publicHost?: string } {
  if (networks === null || typeof networks !== 'object') return { hosts: [] }
  const all = Object.values(networks as Record<string, unknown>)
    .flatMap(entries => (Array.isArray(entries) ? entries : []) as EcsAddress[])
  const hostOf = (entry: EcsAddress): string | undefined =>
    typeof entry.addr === 'string' && entry.addr !== '' ? entry.addr : undefined
  const floating = all
    .filter(entry => entry['OS-EXT-IPS:type'] === 'floating')
    .flatMap(entry => hostOf(entry) ?? [])
  // `fixed` is the cloud's own label; an entry that states neither is taken as
  // private, which is what a network with no public address reports.
  const fixed = all
    .filter(entry => entry['OS-EXT-IPS:type'] !== 'floating')
    .flatMap(entry => hostOf(entry) ?? [])
  return {
    hosts: [...new Set([...floating, ...fixed])],
    ...(fixed.length === 0 ? {} : { privateHost: fixed[0] }),
    ...(floating.length === 0 ? {} : { publicHost: floating[0] }),
  }
}

/**
 * One instance as the roster takes it.
 *
 * **The name is the id.** A route names a resource the way a person says it, and
 * the credential is filed under that name. The cloud's uuid is not kept: nothing
 * addresses an instance by it — a connection dials the address, and a route names
 * the machine.
 *
 * Exported for the spec: this is where the address choice is made, and it is a
 * decision with a wrong answer — the first address in the object is the private
 * one, and a listing that took it made every server in an account reachable only
 * through a route.
 */
export function ecsRecord(raw: unknown): ResourceRecord | undefined {
  const server = raw as {
    id?: unknown
    name?: unknown
    addresses?: unknown
    status?: unknown
    flavor?: { id?: unknown }
  } | null
  if (typeof server?.id !== 'string' || server.id === '') return undefined
  // **The public address is what a route dials when there is one.** See
  // {@link ecsAddresses}: the private one is only reachable from inside the VPC.
  const { hosts, privateHost, publicHost } = ecsAddresses(server.addresses)
  const dial = publicHost ?? privateHost
  return {
    kind: 'ecs',
    // A server the cloud never named has nothing to address by, so the uuid is
    // the fallback rather than a second identifier nobody can say.
    id: typeof server.name === 'string' && server.name !== '' ? server.name : server.id,
    ...(dial === undefined ? {} : { endpoint: { host: dial, port: 22 } }),
    // **The facts a caller would otherwise pay a second request for.** A
    // listing is the one call everybody makes; leaving state and the address
    // inventory out of it turned "which of these is running" into one request
    // per question.
    facts: {
      ...(typeof server.status === 'string' ? { status: server.status } : {}),
      ...(typeof server.flavor?.id === 'string' ? { flavor: server.flavor.id } : {}),
      ...(publicHost === undefined ? {} : { publicHost }),
      ...(privateHost === undefined ? {} : { privateHost }),
      ...(hosts.length === 0 ? {} : { addresses: hosts }),
    },
  }
}

/**
 * One database as the roster takes it.
 *
 * The protocol comes from the instance's own `datastore.type` — the account
 * holds that fact. Inferring it from the port would be right until somebody
 * moved a database to `13306`, and wrong silently on that day.
 */
function rdsRecord(raw: unknown): ResourceRecord | undefined {
  const instance = raw as { id?: unknown; name?: unknown; datastore?: { type?: unknown }; private_ips?: unknown } | null
  if (typeof instance?.id !== 'string' || instance.id === '') return undefined
  const type = instance.datastore?.type
  const protocol = typeof type === 'string' ? DATABASE_PROTOCOLS[type.toUpperCase()] : undefined
  const address = Array.isArray(instance.private_ips) && typeof instance.private_ips[0] === 'string'
    ? instance.private_ips[0]
    : undefined
  return {
    kind: 'rds',
    // The name is what a route and a credential key say, and the uuid is kept
    // only as the fallback for an instance the cloud never named.
    id: typeof instance.name === 'string' && instance.name !== '' ? instance.name : instance.id,
    ...(protocol === undefined ? {} : { protocol }),
    ...(address === undefined ? {} : { endpoint: { host: address, port: DEFAULT_DB_PORT[protocol ?? ''] ?? 3306 } }),
  }
}

/** What each datastore type is called here. A type not in the table gets no
 *  protocol, which is honest: the connector does not speak it. */
const DATABASE_PROTOCOLS: Record<string, string> = {
  MYSQL: 'mysql',
  POSTGRESQL: 'postgresql',
  SQLSERVER: 'sqlserver',
}

/**
 * How many servers one ECS listing page carries.
 *
 * Measured on a live account: `/cloudservers/detail` answers 25 servers when
 * `limit` is absent and accepts up to 1000. The catalogue's own documentation
 * says 100, which is also the value that keeps a response under the 4 MB the
 * transport allows for a large server object.
 */
const ECS_PAGE_SIZE = 100

/** The port each known protocol listens on, for the roster's cached endpoint. */
const DEFAULT_DB_PORT: Record<string, number> = {
  mysql: 3306,
  postgresql: 5432,
  sqlserver: 1433,
}

/** The body of a list response, or an empty list. */
function itemsOf(body: unknown, key: string): unknown[] {
  const raw = body as Record<string, unknown> | null
  const items = raw?.[key]
  return Array.isArray(items) ? items : []
}

/** Run one API call and return its body. */
async function call(
  auth: HuaweiCloudAuth,
  method: string,
  url: string,
  body?: string,
  headers?: Record<string, string>,
): Promise<unknown> {
  const response = await signedRequest({
    credentials: credentialsOf(auth),
    method,
    url,
    ...(body === undefined ? {} : { body }),
    ...(headers === undefined ? {} : { headers }),
  })
  // The API refused, and its own code is what a person needs to see. This is not
  // a statement about this connector, so the refusal quotes the system.
  if (!response.ok) throw refusalFor(response.status, response.body)
  return response.body
}

export const huaweicloudConnector: Connector<HuaweiCloudAuth> = {
  kind: 'huaweicloud',
  label: { en: 'Huawei Cloud', zh: '华为云' },
  // **A cloud outline, not a vendor's logo.** This framework renders the mark in
  // one `currentColor` and knows nothing about the product behind it; drawing a
  // brand would be both a licence question and the wrong claim, since a connector
  // is this repository's code rather than the cloud's.
  icon: {
    paths: [
      'M4.6 10.8a2.6 2.6 0 0 1 .3-5.2 3.6 3.6 0 0 1 6.9 1 2.2 2.2 0 0 1-.3 4.2',
      'M4.6 10.8h6.9',
    ],
    description: { en: 'Huawei Cloud', zh: '华为云' },
  },
  enrollment: ENROLLMENT,

  // This target kind's own configuration: where its terraform state lives.
  config: CONFIG,

  /**
   * One credential, in whichever shape it was obtained.
   *
   * **Two shapes, because the account holds two kinds of secret.** Its own
   * access key is typed by a person; a cluster's kubeconfig is issued by the
   * cloud. The `via` argument is what tells them apart, so the value is checked
   * against the door it came in by rather than against both at once — a
   * kubeconfig filed as an account key would be a credential nothing can sign
   * with.
   */
  parse(value: unknown, via: Enrollment['method']): ParseResult<HuaweiCloudAuth> {
    const raw = value as { ak?: unknown; sk?: unknown; securityToken?: unknown; kubeconfig?: unknown }
    if (via === 'issued') {
      // The document is the cluster's credential, and its content is checked by
      // the Kubernetes client rather than here: this connector does not own the
      // format, and a second opinion about it would drift from the first.
      if (typeof raw.kubeconfig !== 'string' || raw.kubeconfig.trim() === '') {
        return { ok: false, error: 'the cluster issued no kubeconfig, so nothing can be filed for it' }
      }
      return { ok: true, auth: { kubeconfig: raw.kubeconfig } as unknown as HuaweiCloudAuth }
    }
    if (typeof raw.ak !== 'string' || raw.ak.trim() === '') {
      return { ok: false, error: 'an access key ID (AK) is required' }
    }
    if (typeof raw.sk !== 'string' || raw.sk.trim() === '') {
      return { ok: false, error: 'a secret access key (SK) is required' }
    }
    return {
      ok: true,
      auth: {
        ak: raw.ak.trim(),
        sk: raw.sk.trim(),
        ...(typeof raw.securityToken === 'string' && raw.securityToken !== ''
          ? { securityToken: raw.securityToken.trim() }
          : {}),
      },
    }
  },

  describe(auth: HuaweiCloudAuth): AuthDescription {
    // **A cluster's credential names itself, and says nothing usable.** A
    // kubeconfig carries its cluster in `clusters[].name`; the certificate in it
    // never appears, for the same reason the secret key never does.
    const kubeconfig = (auth as { kubeconfig?: unknown }).kubeconfig
    if (typeof kubeconfig === 'string') {
      return {
        method: 'kubeconfig',
        label: { en: 'Cluster kubeconfig', zh: '集群 kubeconfig' },
        identity: { id: clusterNameIn(kubeconfig) },
      }
    }
    // **The id is all a pair can say about itself.** An access key names no
    // account: the IAM user behind it is known only by asking IAM, which is what
    // the probe does and why `name` is left for it. The AK is masked, and the SK
    // never appears — the identity is stored in plaintext in the index, which
    // the agent can read, so it must not carry anything usable.
    const pair = auth as { ak: string; securityToken?: string }
    const visible = pair.ak.length > 8 ? `${pair.ak.slice(0, 4)}****${pair.ak.slice(-4)}` : '****'
    return {
      method: pair.securityToken === undefined ? 'ak_sk' : 'ak_sk_sts',
      label: { en: 'Access key', zh: '访问密钥' },
      identity: { id: visible },
    }
  },

  /**
   * Whether this account's pair works.
   *
   * `GET /v3/auth/projects` is the cheapest call that proves it: no project is
   * required, it costs one round trip, and a refused pair answers 401/403. That
   * is the distinction the answer needs — `rejected` means replace the key,
   * anything else means try again later.
   *
   * **No `upstream`, because the API this asks is on the public internet.** The
   * framework hands a probe the stream it walked for the target's own service;
   * a cloud account's service is IAM at a fixed public address, so a route there
   * would be a route to nothing, and the stream is never walked for one.
   */
  async probe(auth: HuaweiCloudAuth): Promise<ProbeResult> {
    const checkedAt = Date.now()
    try {
      // **One round trip answers both questions.** `POST /v3/auth/tokens` is how
      // IAM proves a key pair: 401 on the signed request means it was refused,
      // and the body of an accepted one names the IAM user it belongs to.
      //
      // **No `scope`.** A scoped request needs the domain or project the token
      // is for, and a credential carries neither — measured against a real
      // account, an unscoped AK/SK request is accepted and its `token.user.name`
      // is the account's own IAM user.
      const body = JSON.stringify({
        auth: {
          identity: {
            methods: ['hw_ak_sk'],
            hw_ak_sk: { access: { key: credentialsOf(auth).ak }, secret: { key: credentialsOf(auth).sk } },
          },
        },
      })
      const response = await signedRequest({
        credentials: credentialsOf(auth),
        method: 'POST',
        url: 'https://iam.myhuaweicloud.com/v3/auth/tokens',
        headers: { 'Content-Type': 'application/json;charset=utf8' },
        body,
      })
      if (response.status === 401 || response.status === 403) {
        return {
          outcome: 'rejected',
          reason: `Huawei Cloud refused the access key (HTTP ${String(response.status)})`,
          checkedAt,
        }
      }
      if (!response.ok) {
        // A 5xx or a redirect is the service, not the key. Recording it as
        // `rejected` would send somebody to replace a working credential.
        return { outcome: 'unknown', reason: `Huawei Cloud answered ${String(response.status)}`, checkedAt }
      }
      const name = iamUserNameOf(response.body)
      return { outcome: 'verified', checkedAt, ...(name === undefined ? {} : { identity: { name } }) }
    } catch (error) {
      return {
        outcome: 'unknown',
        reason: error instanceof Error ? error.message : String(error),
        checkedAt,
      }
    }
  },

  targetOps: TARGET_OPS,

  /**
   * Run one operation.
   *
   * **Not `async`, because one branch must return its hooks synchronously.**
   * `terraform_apply` declares `background: true`, and the registry needs
   * `cancel` in hand before the work finishes; an `async` function would bury
   * the hooks inside a promise the registry cannot reach. So the background
   * branch starts the work and returns, and every other branch returns its
   * promise.
   */
  run(auth: HuaweiCloudAuth, op: string, args: unknown, context: RunContext): Promise<unknown> | BackgroundHooks {
    // **An operation may be called with no arguments at all.** `args` is absent
    // for one that takes none — `inventory`'s summary is that call — and a type
    // assertion is erased at run time, so `args as Record<string, unknown>` left
    // `undefined` and the first property read threw before any operation ran.
    // Normalising here means every branch below can read `typed` without a guard
    // of its own.
    const typed: Record<string, unknown> = typeof args === 'object' && args !== null
      ? args as Record<string, unknown>
      : {}
    const region = typeof typed.region === 'string' ? typed.region : undefined

    // The one branch that must answer synchronously, so it is decided before
    // anything is awaited.
    if (op === 'terraform_apply' || op === 'terraform_plan' || op === 'terraform_import') {
      // **The state address lives on the target, not in the call.** A caller
      // that supplied it once per operation would be restating it every time,
      // and a value restated is a value that gets mistyped — with a wrong key
      // the deployment reads its state as empty and creates everything again.
      const configured = (context.config as { readonly terraformBackend?: unknown } | undefined)?.terraformBackend
      if (typeof configured !== 'string' || configured === '') {
        throw new ToolRefusal(
          'NO_ENDPOINT',
          `\`${credentialsOf(auth).ak.slice(0, 4)}…\` has no terraform state location, so nothing can be deployed under it. `
          + 'Ask the person to set it with `aishell__targets_config`.',
        )
      }
      const plan = parseTerraformArgs(args, context, configured)
      const credentials = credentialsOf(auth)
      return {
        cancel: () => { /* the signal the registry trips ends the process */ },
        done: (async (): Promise<unknown> => {
          await assertUsableDirectory(plan.dir)
          const binary = await terraformBinary()
          const started = applyInBackground({
            binary,
            dir: plan.dir,
            backend: plan.backend,
            env: terraformEnv(credentials),
            signal: context.signal ?? new AbortController().signal,
            command: op === 'terraform_plan' ? 'plan' : op === 'terraform_import' ? 'import' : 'apply',
            ...(plan.adopt === undefined ? {} : { adopt: plan.adopt }),
            ...(context.job === undefined ? {} : { job: context.job }),
            ...(plan.timeoutMs === undefined ? {} : { timeoutMs: plan.timeoutMs }),
          })
          return await started.done
        })(),
      }
    }

    switch (op) {
      case 'list_cce':
        return listCce(auth, typed)
      case 'list_ecs':
        return listEcs(auth, region)
      case 'list_rds':
        return listRds(auth, region)
      case 'request':
        return oneRequest(auth, typed)
      case 'price':
        return price(auth, typed)
      case 'list_zones':
        return listZones(auth, typed)
      case 'apiexplorer':
        return explore(auth, typed)
      case 'inventory':
        return takeInventory(auth, typed)
      default:
        return Promise.reject(new ToolRefusal('UNKNOWN_OPERATION', `this account does not offer \`${op}\``))
    }
  },

  /**
   * The resource kind this connector opens an edge to.
   *
   * **A cluster the account owns**, and nothing else. The account's machines and
   * databases are reached by a route through a bastion, which an SSH or protocol
   * connector carries; what this key pair alone can reach is the cluster,
   * because the cloud will trade it for a kubeconfig.
   *
   * **A resource kind belongs to one connector, and its name says which.** The
   * pods inside a cluster this account owns are filed as `huaweicloud-cce-pod`,
   * so a lookup resolves them by that name alone — no target needs to be consulted to know
   * whose they are. A Kubernetes target's pods stay `pod`, and its own connector
   * opens them.
   *
   * Naming the kinds is what keeps the two apart: a lookup by the target's kind
   * alone would hand this connector every hop inside the account, including the
   * SSH edges it cannot open.
   */
  connectFor: [CLUSTER_KIND, CLUSTER_POD_KIND],

  /**
   * Open a channel to a resource of the account that is reached through the cloud.
   *
   * ## Two kinds, and what each channel is
   *
   * **A cluster** is entered: the cloud issues a kubeconfig for it, and the
   * channel that comes back answers the operations Kubernetes has — reading
   * pods, reading a log, applying a manifest. Operating the account includes
   * operating what the account owns, so this is the same move as opening a
   * database.
   *
   * **A pod** is forwarded to, once the cluster's channel has named it. The
   * kubeconfig is the one filed for the cluster, and the forward is the
   * Kubernetes package's.
   *
   * ## Where the credential comes from
   *
   * The kubeconfig is the cluster's credential, filed under the cluster's scope
   * by the resource-credential step — the same place a database's password is
   * filed. Absent, the refusal names that step rather than opening something
   * against a credential the caller does not have.
   *
   * @param auth - the resource's stored credential: a kubeconfig for a cluster,
   *   and the cluster's kubeconfig for a pod inside it.
   * @param ref - the cluster or the pod being entered.
   */
  async connect(
    auth: HuaweiCloudAuth,
    ref: ResourceRef,
    _next: ResourceRef | undefined,
    upstream?: Duplex,
  ): Promise<ConnectorChannel<HuaweiCloudAuth>> {
    const kubeconfig = kubeconfigOf(auth, ref)
    if (ref.kind === CLUSTER_KIND) {
      const server = firstServerOf(kubeconfig)
      return await clusterChannel(kubeconfig, server) as ConnectorChannel<HuaweiCloudAuth>
    }
    if (ref.kind === CLUSTER_POD_KIND) {
      return await clusterPortForward(kubeconfig, ref, upstream) as ConnectorChannel<HuaweiCloudAuth>
    }
    throw new ToolRefusal(
      'UNKNOWN_RESOURCE',
      `this account opens channels to a cluster or a pod, and \`${ref.kind}\` is neither.`,
    )
  },
}

/**
 * The kubeconfig a resource's credential holds.
 *
 * A cluster's credential is the document the cloud issued for it, and a pod's is
 * the one filed for the cluster that holds the pod. Both are that cluster's
 * authentication, so both are the same document — a person may also paste one,
 * which is why the shape is checked rather than assumed.
 *
 * @param auth - what was filed for the resource.
 * @param ref - the resource being entered, for the refusal.
 * @returns the document, ready for the Kubernetes client.
 */
function kubeconfigOf(auth: HuaweiCloudAuth, ref: ResourceRef): string {
  const raw = auth as unknown as { kubeconfig?: unknown }
  if (typeof raw?.kubeconfig === 'string' && raw.kubeconfig.trim() !== '') return raw.kubeconfig
  throw new ToolRefusal(
    'NO_CREDENTIAL',
    `\`${ref.kind}/${ref.id}\` has no kubeconfig filed. Call \`aishell__resource_credential\` for it — that `
    + 'asks the cloud for one with this account\'s key pair, then open the channel again.',
  )
}

/**
 * The cluster a kubeconfig names, for a list line.
 *
 * @param kubeconfig - the document's text.
 * @returns the first cluster's name, or a plain word when it names none.
 */
function clusterNameIn(kubeconfig: string): string {
  try {
    const parsed = JSON.parse(kubeconfig) as { clusters?: { name?: unknown }[] }
    const name = parsed.clusters?.[0]?.name
    if (typeof name === 'string' && name !== '') return name
  } catch {
    // A document this cannot read is not a kubeconfig; the plain word says so.
  }
  return 'cluster'
}

/**
 * The address a kubeconfig names.
 *
 * @param kubeconfig - the document's text.
 * @returns the server URL, and `the cluster` when the document carries none, so
 *   a refusal can still name where it was pointing.
 */
function firstServerOf(kubeconfig: string): string {
  try {
    const parsed = JSON.parse(kubeconfig) as { clusters?: { cluster?: { server?: unknown } }[] }
    const server = parsed.clusters?.[0]?.cluster?.server
    if (typeof server === 'string' && server !== '') return server
  } catch {
    // Not JSON: the caller's refusal below says what to do about it.
  }
  return 'the cluster'
}

/** The ECS instances in one region, every page of them. */
async function listEcs(auth: HuaweiCloudAuth, region: string | undefined): Promise<ResourceRecord[]> {
  if (region === undefined) throw new ToolRefusal('UNKNOWN_OPERATION', '`list_ecs` needs a `region`')
  const project = await projectId(auth, region)
  const endpoint = `https://ecs.${region}.myhuaweicloud.com/v1/${project}/cloudservers/detail`
  // **A page is not the list, and the paging is `offset`.** Measured against a
  // live account: `/cloudservers/detail` answers 25 servers when nothing asks for
  // more and returns `{ count, servers }` — there is no `page_info`, no marker and
  // no `servers_links`, so a loop waiting for a marker would read the first page
  // and stop. `count` is the total, and `offset` moves the window.
  //
  // **No row cap.** An account may hold ten thousand instances, and a bound chosen
  // here would be the number that silently cut the list short — the same defect
  // one page at a time. The loop ends when a page does not fill, which is what
  // says the last window was reached; `count` is not used for the bound because a
  // server created between two requests would otherwise be missed.
  const servers: unknown[] = []
  for (let offset = 0; ; offset += ECS_PAGE_SIZE) {
    // **Sequential, because the window moves by the page just read.** There is
    // nothing to overlap: the next request cannot be built until this one says how
    // many arrived.
    // oxlint-disable-next-line no-await-in-loop
    const body = await call(
      auth,
      'GET',
      `${endpoint}?limit=${ECS_PAGE_SIZE}&offset=${offset}`,
    )
    const page = itemsOf(body, 'servers')
    servers.push(...page)
    if (page.length < ECS_PAGE_SIZE) break
  }
  return servers.flatMap((server) => {
    const one = ecsRecord(server)
    return one === undefined ? [] : [one]
  })
}

/** The RDS instances in one region. */
async function listRds(auth: HuaweiCloudAuth, region: string | undefined): Promise<ResourceRecord[]> {
  if (region === undefined) throw new ToolRefusal('UNKNOWN_OPERATION', '`list_rds` needs a `region`')
  const project = await projectId(auth, region)
  const body = await call(auth, 'GET', `https://rds.${region}.myhuaweicloud.com/v3/${project}/instances`)
  return itemsOf(body, 'instances').flatMap(instance => {
    const one = rdsRecord(instance)
    return one === undefined ? [] : [one]
  })
}

/**
 * The CCE clusters this account has.
 *
 * **Clusters are not in the RMS inventory.** That service reports resource
 * instances — nodes, servers, databases — and a CCE node carries the cluster's
 * uid in its properties but not the cluster itself, so "which clusters do I
 * have" cannot be answered from it at all. The cluster is what a caller needs:
 * its endpoint, its version, whether it is running.
 *
 * **A cluster lives in one region, and the account may span ten.** With
 * `region` omitted this asks every project IAM knows about, which is why the
 * answer carries the region beside each cluster: a caller that got an empty list
 * needs to see which regions were asked. A region that refuses the request is
 * recorded rather than thrown — one project the account cannot read is not a
 * reason to hide the clusters in the other nine.
 *
 * @param auth - the account's pair.
 * @param typed - `region`, when the caller knows one.
 * @returns the clusters, and the regions that could not be read.
 */
async function listCce(auth: HuaweiCloudAuth, typed: Record<string, unknown>): Promise<ResourceRecord[]> {
  const region = typeof typed.region === 'string' && typed.region !== '' ? typed.region : undefined
  const projects = await projectsOf(auth)
  const asked = region === undefined
    ? projects
    : projects.filter(one => one.region === region)
  if (asked.length === 0) {
    throw new ToolRefusal(
      'NO_ENDPOINT',
      `this account has no project in \`${region}\`. Its projects are named by region; list them with `
      + '`list_zones` and no arguments.',
    )
  }

  const clusters: ResourceRecord[] = []
  let unreadable = 0
  let firstReason = ''
  // Sequential: the account's request budget is shared, and a fan-out over every
  // region at once is what trips the gateway's rate limit on a slow day.
  for (const project of asked) {
    try {
      // eslint-disable-next-line no-await-in-loop -- see above
      const body = await call(auth, 'GET',
        `https://cce.${project.region}.myhuaweicloud.com/api/v3/projects/${project.projectId}/clusters`)
      for (const cluster of itemsOf(body, 'items')) {
        const one = cceRecord(cluster, project.region)
        if (one !== undefined) clusters.push(one)
      }
    } catch (error) {
      // **A region that refused is not a region with no clusters, and neither is
      // a fact this list can carry.** Measured: a project the account holds no
      // CCE permission for answers 403 in that region, and a project IAM named
      // something other than a region — a real account holds one called `MOS` —
      // resolves to a host that does not exist. Both are facts about the
      // account's shape, not about what exists inside it, so they are not
      // returned; only the count matters, for the one case below.
      unreadable += 1
      if (firstReason === '') firstReason = error instanceof Error ? error.message : String(error)
    }
  }
  // **Unless every region failed**, and then the account is the problem, not a
  // project: an expired credential or an unreachable gateway must not read as
  // "you have no clusters".
  if (clusters.length === 0 && unreadable === asked.length) {
    throw new ToolRefusal('NO_TRANSPORT', `no region could be read: ${firstReason || 'no reason reported'}`)
  }
  return clusters
}

/**
 * The account's projects, each named by the region it belongs to.
 *
 * The same read `list_zones` makes, and the same caveat: IAM names projects after
 * regions but not all of them — a project called `MOS` exists in a real account.
 * Those are asked too, because a CCE host is built from the name and a project
 * named otherwise simply answers 404 rather than being guessed away.
 *
 * @param auth - the account's pair.
 * @returns the projects this account can reach.
 */
async function projectsOf(auth: HuaweiCloudAuth): Promise<{ region: string; projectId: string }[]> {
  const body = await call(auth, 'GET', 'https://iam.myhuaweicloud.com/v3/auth/projects')
  return itemsOf(body, 'projects').flatMap((entry) => {
    const project = entry as { name?: unknown; id?: unknown } | null
    if (typeof project?.name !== 'string' || typeof project.id !== 'string') return []
    return [{ region: project.name, projectId: project.id }]
  })
}

/**
 * One cluster as the roster takes it.
 *
 * **A cluster is a resource of the account, not a target.** The cloud's API lists
 * what the account owns, so this files it beside the ECS instances and databases
 * the other enumerations report — same shape, same merge key, same roster. Making
 * it a target of its own is a person's later decision, taken by filing a
 * kubeconfig, and that is a second record rather than this one renamed.
 *
 * **The address is `status.endpoints`, not `status.endpoint`.** Measured against
 * the catalogue's own `ListClusters` document: the status carries an array of
 * `{ url, type }`, where `type` is `Internal` or `External`. A single-endpoint
 * shape does not exist in that schema, so reading one found nothing.
 *
 * The address is preferred internal: it is the one reachable from inside the
 * account's own network, which is what a route through a bastion is for. An
 * external address is the fallback, for a cluster published to the internet.
 *
 * @param raw - one entry from the cluster list.
 * @returns the cluster, or nothing when the list entry carries no name.
 */
function cceRecord(raw: unknown, region: string): ResourceRecord | undefined {
  const cluster = raw as {
    metadata?: { name?: unknown }
    status?: { endpoints?: unknown }
  } | null
  const name = cluster?.metadata?.name
  if (typeof name !== 'string' || name === '') return undefined
  return {
    kind: CLUSTER_KIND,
    // The name is the id: it is what a route and a credential key say, and the
    // uuid is not kept because nothing addresses a cluster by it.
    id: name,
    // **The region, in `namespace`, because it is what makes the name unique.**
    // Two accounts' clusters may share a name, and one account's may exist in
    // two regions; the certificate endpoint is regional, so an entry that
    // forgot where it was found could not be entered. This is the same key a
    // pod's namespace gives it — the field that makes an id unique.
    namespace: region,
    ...endpointOf(cluster?.status?.endpoints),
  }
}

/** The address a cluster reports, preferring the one inside the account's network. */
function endpointOf(endpoints: unknown): { readonly endpoint?: Endpoint } {
  const entries = (Array.isArray(endpoints) ? endpoints : []).flatMap((raw) => {
    const entry = raw as { url?: unknown; type?: unknown } | null
    if (typeof entry?.url !== 'string') return []
    try {
      const url = new URL(entry.url)
      return [{
        endpoint: { host: url.hostname, port: url.port === '' ? 5443 : Number(url.port) },
        internal: entry.type === 'Internal',
      }]
    } catch {
      // A url this cannot parse is not an address to dial; another entry may be.
      return []
    }
  })
  const chosen = entries.find(entry => entry.internal) ?? entries[0]
  // `exactOptionalPropertyTypes`: absent, not present-and-undefined.
  return chosen === undefined ? {} : { endpoint: chosen.endpoint }
}

/** Quote one product against this account's on-demand rates. */
async function price(auth: HuaweiCloudAuth, typed: Record<string, unknown>): Promise<unknown> {
  const serviceType = typeof typed.serviceType === 'string' ? typed.serviceType : ''
  const resourceType = typeof typed.resourceType === 'string' ? typed.resourceType : ''
  const spec = typeof typed.spec === 'string' ? typed.spec : ''
  const region = typeof typed.region === 'string' ? typed.region : ''
  if (serviceType === '' || resourceType === '' || spec === '' || region === '') {
    throw new ToolRefusal(
      'UNKNOWN_OPERATION',
      '`price` needs `serviceType`, `resourceType`, `spec` and `region`. A product with no spec code cannot be '
      + 'quoted: BSS prices what the catalogue sells, and a value from a variable is not one of those.',
    )
  }
  return await priceOne(credentialsOf(auth), {
    serviceType,
    resourceType,
    spec,
    region,
    ...(typeof typed.availabilityZone === 'string' ? { availabilityZone: typed.availabilityZone } : {}),
    ...(typeof typed.hours === 'number' ? { hours: typed.hours } : {}),
  })
}

/**
 * The regions this account has a project in, or one region's zones.
 *
 * **Availability, not prices.** BSS answers one product at a time, so there is
 * no "list the prices of a region" endpoint to call; what a region holds is a
 * fact the services themselves answer.
 */
async function listZones(auth: HuaweiCloudAuth, typed: Record<string, unknown>): Promise<unknown> {
  const region = typeof typed.region === 'string' ? typed.region : undefined

  const projectsBody = await call(auth, 'GET', 'https://iam.myhuaweicloud.com/v3/auth/projects')
  const projects = itemsOf(projectsBody, 'projects') as { id?: unknown; name?: unknown }[]
  // **IAM calls these projects and names most of them after a region.** Not all:
  // against one account, the list holds `MOS` beside `cn-north-4`,
  // `cn-east-3` and the rest — a project whose name is not a region at all. The
  // framework cannot tell the two apart from the answer, so the list is returned
  // as IAM gave it and the name says so: a caller that wants a region to deploy
  // in asks the availability-zones arm, which refuses a name it cannot reach.
  const regions = projects.flatMap((project) => {
    if (typeof project.name !== 'string' || typeof project.id !== 'string') return []
    return [{ region: project.name, projectId: project.id }]
  })

  if (region === undefined) return { regions }

  const project = regions.find(one => one.region.includes(region))
  if (project === undefined) {
    throw new ToolRefusal(
      'NO_ENDPOINT',
      `this account has no project in \`${region}\`. Its projects are named by region; list them with `
      + '`list_zones` and no arguments.',
    )
  }
  // Every service publishes its own zone list, and ECS is the one every account
  // can query — it is the service an infrastructure plan is built around.
  const zonesBody = await call(
    auth,
    'GET',
    `https://ecs.${region}.myhuaweicloud.com/v1/${project.projectId}/availability-zones`,
  )
  // The API names the zone `availability_zone_id` — against
  // `cn-north-4`, whose answer is `[{ availability_zone_id: 'cn-north-4a', … }]`.
  // A `zoneName` field is what the *metadata* suggests and what the live
  // response does not carry.
  const zones = itemsOf(zonesBody, 'availability_zones') as { availability_zone_id?: unknown }[]
  return {
    regions,
    region,
    zones: zones.flatMap((zone) => {
      if (typeof zone.availability_zone_id !== 'string') return []
      return [{ name: zone.availability_zone_id }]
    }),
  }
}

/** One signed request to any API. */
async function oneRequest(auth: HuaweiCloudAuth, typed: Record<string, unknown>): Promise<unknown> {
  const method = typeof typed.method === 'string' ? typed.method : ''
  const url = typeof typed.url === 'string' ? typed.url : ''
  if (method === '' || url === '') {
    throw new ToolRefusal('UNKNOWN_OPERATION', '`request` needs a `method` and a `url`')
  }
  const response = await signedRequest({
    credentials: credentialsOf(auth),
    method,
    url,
    ...(typeof typed.body === 'string' ? { body: typed.body } : {}),
    ...(typed.headers !== undefined && typeof typed.headers === 'object' && typed.headers !== null
      ? { headers: typed.headers as Record<string, string> }
      : {}),
  })
  if (!response.ok) throw refusalFor(response.status, response.body)

  // **What a caller reads is the response, not a fragment of it.** A `request`
  // that answered the bare body threw away the status that says which of two
  // successes happened, and a 202 and a 200 mean different things.
  const answer: Record<string, unknown> = { status: response.status, headers: response.headers }
  // A cut body is not the response. Saying so is what separates "this is all
  // there was" from "this is all that fit", and the difference decides whether a
  // caller trusts an absence or goes looking for it.
  if (response.truncated) answer['truncated'] = true

  const selectors = Array.isArray(typed.fields) ? typed.fields.filter((f): f is string => typeof f === 'string') : []
  if (selectors.length === 0) {
    answer['body'] = response.body
    return answer
  }

  // **A selector answers instead of the body, not beside it.** The point of
  // asking for three values is not to receive them next to the hundred
  // kilobytes they came from, and a response carrying both would be larger than
  // the one without `fields` — measured, 102% of the plain answer on a
  // listing-sized body.
  //
  // A selector reads JSON, and a body that was cut at the size limit is the
  // prefix of one — never parseable, so it is passed through as text with the
  // reason stated rather than answering a `[]` that looks like "the member is
  // absent".
  if (typeof response.body !== 'object' || response.body === null) {
    answer['body'] = response.body
    answer['hint'] = response.truncated
      ? 'the body was cut at 4 MB, so it is a prefix and cannot be read as JSON. Narrow the request — a page '
        + 'size, a filter, a smaller listing — or read it in pages through the API itself.'
      : 'the body is not JSON, so `fields` cannot read it. Ask again without `fields` to receive it as text.'
    return answer
  }

  const fields = extractFields(response.body, selectors)
  answer['fields'] = fields
  // **A selector that matched nothing gets the keys it could have meant.** A
  // wrong path among several correct ones is the common case, and a hint that
  // fired only when every selector missed would stay silent for it. `missing` is
  // what tells that apart from a matched empty array, which is a correct answer.
  if (fields.some(field => field.missing)) {
    const shape = bodyShape(response.body)
    if (shape !== undefined) answer['hint'] = `a selector matched nothing — ${shape}`
  }
  return answer
}

/**
 * The project id one region answers under.
 *
 * Every regional endpoint is scoped by it, and it comes from IAM rather than
 * from a stored field: it is a property of the region, and the same account
 * has a different one per region.
 */
async function projectId(auth: HuaweiCloudAuth, region: string): Promise<string> {
  const body = await call(auth, 'GET', 'https://iam.myhuaweicloud.com/v3/auth/projects')
  const projects = itemsOf(body, 'projects') as { id?: unknown; name?: unknown }[]
  const match = projects.find(project => typeof project.name === 'string' && project.name.includes(region))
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
 * What the account owns, in the shape `inventory.ts` answers it.
 *
 * **Detail mode is chosen by the caller's intent, and a filter is that intent.**
 * A caller that named a region or a name is asking to see resources, so it gets
 * a page; one that named nothing is asking what exists, and the summary answers
 * that in one request. `detail: true` is the way to ask for the page anyway,
 * which is what a caller paging through everything needs.
 */
export async function takeInventory(auth: HuaweiCloudAuth, typed: Record<string, unknown>): Promise<unknown> {
  const credentials = credentialsOf(auth)
  if (typed.types === true) return { providers: await inventoryTypes(credentials) }
  const region = typeof typed.region === 'string' && typed.region !== '' ? typed.region : undefined
  const name = typeof typed.name === 'string' && typed.name !== '' ? typed.name : undefined
  if (region === undefined && name === undefined && typed.detail !== true) {
    return await inventorySummary(credentials)
  }
  const page = await inventoryResources(credentials, {
    ...(region === undefined ? {} : { region }),
    ...(name === undefined ? {} : { name }),
    ...(typeof typed.limit === 'number' ? { limit: typed.limit } : {}),
    ...(typeof typed.marker === 'string' && typed.marker !== '' ? { marker: typed.marker } : {}),
  })
  return page
}

/** The API catalogue, in the shape `apiexplorer.ts` answers it. */
function explore(auth: HuaweiCloudAuth, typed: Record<string, unknown>): Promise<CatalogueAnswer> {
  return askCatalogue(credentialsOf(auth), {
    ...(typeof typed.productshort === 'string' && typed.productshort !== ''
      ? { productshort: typed.productshort } : {}),
    ...(typeof typed.apiName === 'string' && typed.apiName !== '' ? { apiName: typed.apiName } : {}),
    ...(typed.compact === false ? { compact: false } : {}),
    ...(typed.regions === true ? { regions: true } : {}),
    ...(typed.endpoints === true ? { endpoints: true } : {}),
    ...(typeof typed.limit === 'number' ? { limit: typed.limit } : {}),
    ...(typeof typed.offset === 'number' ? { offset: typed.offset } : {}),
  })
}

export const name = 'aishell-huaweicloud'

/**
 * Required services.
 *
 * `connectors` is the framework this package extends: it registers the connector
 * on mount and removes it on unload, through `registerConnector`'s disposer.
 * Declared as a dependency rather than read through `ctx.get` because a cloud
 * connector with no framework to register into has nothing to do.
 *
 * **`tools` is declared for the guidance, not for a tool of this package.** The
 * prompt's sections are gated on whether the `targets_*` calls are reachable from
 * the agent being rendered, which is a read of the tool registry. Cordis refuses
 * a service read that was not declared — `cannot get property "tools" without
 * inject` — and the refusal surfaced on the first turn rather than at mount,
 * because a section's text is a function the framework calls during assembly.
 */
export const inject = ['connectors', 'tools']

/**
 * Mount the Huawei Cloud connector.
 *
 * One registration, behind `ctx.effect`, so an unload or a reload removes it
 * rather than leaving a second copy claiming `kind: 'huaweicloud'` — which
 * `registerConnector` refuses anyway, and would turn a reload into a failed
 * mount.
 */
export function apply(ctx: Context): void {
  ctx.effect(
    () => ctx.connectors.registerConnector(huaweicloudConnector as Connector<unknown>),
    'aishell-huaweicloud: connector',
  )
  // **What operating this cloud takes, stated once.** The framework's own
  // section says how the `targets_*` calls work; this says which of this
  // account's calls answer which question, and that is knowledge no other
  // provider's connector can supply.
  registerCloudGuidance(ctx)
}