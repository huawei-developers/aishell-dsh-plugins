# @huaweidevtools/aishell-dsh-huaweicloud

Huawei Cloud as an operations target: an account a person configures with an
access key pair, whose APIs the agent reaches by signed HTTPS.

## What it registers

One connector, into `ctx.connectors`. It declares `kind: 'huaweicloud'` and
`targetOps`, and **no `connect`** — an AK/SK pair signs requests and cannot open
a TCP connection. Reaching a database inside the account's VPC is a *route*
through a bastion, which is the framework's business, not this connector's.

It registers no tools of its own. The model reaches it through
`targets_run(target, op, args)`, so no cloud name appears in the tool surface.

## What it puts in the prompt

Four sections, registered through `ctx.inject(['systemPrompt'])` so a deployment
without a system prompt loses them rather than failing to mount:

| Section | Order | What it says |
|---|---|---|
| `aishell:huaweicloud-docs` | 100 | Where Huawei Cloud's product documentation is indexed, and that the documentation outranks memory for capabilities, quotas and billing. Also the account recharge address, which the billing page names but never gives. Registered unconditionally — reading it is as useful in a read-only account as in one being written to. |
| `aishell:huaweicloud-deployment` | 120 | What putting something new into the account takes. Shown when `targets_run` and `target_credential` are reachable. |
| `aishell:huaweicloud-filing` | 121 | The mainland-China filing requirement. Unconditional: it is worth reading before a server exists, which is when a region is still a choice. |
| `aishell:huaweicloud-operations` | 122 | What looking after an account that already runs something takes. Shown when `targets_run` and `targets_connect` are reachable. |

The orders are numbers rather than named slots because the framework's
placement table is closed: `PromptSectionOrderName` is `keyof` a fixed constant,
and no entry names product-domain background. The gap between the persona prefix
(0) and the first policy (500) is where background belongs;
`aishell-handbook` takes 110 between the pointer and this package's own blocks.

## The operations

| Operation | `readOnly` | What it answers |
|---|---|---|
| `list_ecs` | yes | `ResourceRecord[]` for one region, each with the address the account reports. **No `protocol`** — an ECS is a machine, and the account does not know what speaks on it. |
| `list_rds` | yes | `ResourceRecord[]`, each with the protocol its own `datastore.type` declares and its private address. |
| `list_cce` | yes | The CCE clusters this account has, with the version, phase and API endpoint each reports. `region` is optional; omitting it asks every region the account holds a project in, in turn. |
| `list_zones` | yes | The regions this account has a project in, and one region's availability zones. Availability, not prices. |
| `price` | yes | What this account pays on demand for one product, from BSS. One product per call, and only for a spec the catalogue sells. |
| `request` | per call | One signed call to any API. Which calls read is decided by the registry, below. |
| `apiexplorer` | yes | How to call an API: the services, a service's APIs, one API's contract with its body flattened to field paths, the regions it is sold in, the endpoint host per region. |
| `inventory` | yes | What the account already owns: a summary counted per provider, type and region; the provider and resource-type names the inventory knows; or a page of the resources themselves, filtered by region and name. |
| `terraform_plan` | yes (background) | `terraform init` + `plan` in a session-relative directory, with the state at the target's configured location. Answers the plan text; a plan with pending changes is a success. |
| `terraform_import` | yes (background) | `terraform init` + `import ADDRESS ID`, adopting a resource that already exists into the state. The resource block must be in the configuration first. |
| `terraform_apply` | no (background) | `terraform init` + `apply` in a session-relative directory, with the state at the target's configured location. |

**The three split on whether the operation changes a managed resource.** `plan`
and `import` change none — they write the state and a working directory on this
machine, which is not a resource — so both run in a read-only session. That is
what lets a model show a person a plan before asking for the write access that
would apply it.

`region` is an argument of each operation that needs one, never a field of the
credential: an account is account-wide, and the signature carries no region
(measured — the same request signs to a byte-identical `Authorization` header in
every region).

## Why `request` is not simply read-only or writable

One boolean cannot describe an operation that sends an arbitrary method and URL.
So `request` declares `readOnly: false` and implements `isReadOnlyCall(args)`,
which the framework's gate consults **before** asking `writable`:

```
GET and HEAD                        → a read, by HTTP's definition
a POST whose path is in the table   → a read (the cloud spells many queries as POST)
anything else                       → a write
```

The table is `lib/data/permission-registry.json`, generated from the API
catalogue by `scripts/build-permission-registry.ts`. It stores **only the read
set**, because the runtime denies by default: an absent pattern and a stored
"write" pattern have the same effect, so a deny cannot distinguish "known write"
from "not in the table" — and the asymmetry is deliberate, since a false deny
costs one retry while a false permit changes production.

Two rules keep the table honest, and both live in the builder rather than here:

- **A path that is a read in one operation and a write in another is dropped.**
  The two entries are indistinguishable at runtime, so admitting the path would
  admit the mutation too. Several such paths exist, and the `/action`
  endpoints that genuinely do both.
- **A small `SUPPLEMENTS` list records what the catalogue cannot supply.**
  `ListApis` answers zero entries for BSS, so no amount of fetching classifies
  `POST /v2/products/resource-specs-query` — the one supplement, with the
  evidence that it is a query (two identical requests return byte-identical
  bodies; an unknown service returns an empty list). Supplements are applied
  *after* the conflict rule, so one the metadata calls a mutation still loses.

`isReadOnlyCall` is pure and reads `args` only. The framework does not verify a
connector's declaration (§17.1); it asks, and a throw, a non-boolean, or a
missing answer counts as a write.

**The classifier never reaches the model.** The `ops` a model reads are
byte-identical with and without it — the serialization drops functions — so the
read/write decision stays the framework's.

## terraform: the agent writes `.tf`, this connector supplies the backend

Who writes what is not a preference. A resource block written wrongly fails at
`terraform plan` with the cluster's own message; a **backend block** written
wrongly loses the state file, and terraform then believes every resource is gone
and creates it all again. The piece that can destroy a deployment is the piece a
person does not type.

So the agent writes resources with the host's own file tools, and the backend is
**configuration on the target**, set once by the person:

```
aishell__targets_config('hw-prod', { terraformBackend: 'obs://my-tfstate/prod-net?region=cn-north-4' })
```

The operations then read it from the target and take no `backend` argument:

```ts
targets_run('hw-prod', 'terraform_apply', {
  dir: 'prod-net',                                  // relative to the session directory
})
```

**Adopting a resource the account already has.** Infrastructure that exists
before this configuration does — created in the console, or by somebody else —
would be duplicated by an `apply`, because terraform has no record of it. The
order that avoids that is: write the resource block, import the existing
resource, then plan.

```ts
targets_run('hw-prod', 'terraform_import', {
  dir: 'prod-net',
  address: 'huaweicloud_vpc.main',                  // the block already in the configuration
  id: 'a1b2c3d4-…',                                 // the id the VPC's own API uses
})
```

An address the configuration does not declare is refused with terraform's own
message, which says to write the block first; an address already managed is
refused too, which is what keeps a retry from adopting a second copy.

- **The state has one address, written as a URI.** A path or `file://` URI keeps
  it on this machine; `obs://bucket/key?region=…` puts it where another machine
  reads the same deployment. The endpoint is a query parameter rather than a
  field — `?endpoint=<url>` for a bucket that is not on the public cloud —
  because it answers *where the bucket is*, the same question the region
  answers.
- **A local state is a real choice, with a cost.** It is enough when every
  operation on a deployment comes from one machine. A second machine reads that
  deployment as empty and re-creates it, so a state more than one machine acts on
  belongs in the object store.
- **The backend block is written by this connector, not by the agent.** Terraform
  needs a block naming the backend type before any `-backend-config` value
  applies; a directory where the agent wrote its own fails with `Duplicate
  'backend' configuration block`, and the refusal says which file to fix.
- **An object store is reached through the `s3` backend.** There is no `obs`
  backend, even with the Huawei Cloud provider installed. OBS answers the S3 API
  at `obs.<region>.myhuaweicloud.com`, and the connector supplies the endpoint
  and the skip flags that stop the AWS SDK from asking AWS instead.
- **Backend settings are per deployment, never per call.** The location is
  configuration on the target: one account holds `prod-net` and `test-net/…` as
  separate targets with separate keys, because two sets of resources must never
  share one state file. A caller that restated the address on every apply could
  mistype it, and a wrong key reads the deployment as empty and re-creates it.
- **The directory is relative to the session.** Node would anchor at
  `process.cwd()` — where the host was launched — which has nothing to do with
  the conversation a person is working in. The framework resolves the session
  directory and passes it in `RunContext.workingDirectory`.
- **The bucket is the caller's to create.** This connector does not create a
  resource nobody asked for; `request` with a `PUT` to the bucket host does, and
  that call needs write access like any other mutation.
- **No terraform download.** `HW_TERRAFORM_PATH` names a binary, and PATH covers
  the ordinary case. Installing a tool would write outside the operation and
  pick a version nobody reviewed.
- **Cancel ends the process.** The job's `cancel` aborts a signal the run
  watches, so a cancelled apply stops building rather than finishing unwatched.

## What it refuses

Every signed request passes one funnel (`src/http.ts`) that refuses:

- a non-`https` URL — the access key would travel in cleartext;
- a host outside `.myhuaweicloud.com` — the header carries the account's access
  key id, so a URL naming any other host would hand it there.

Both are refusals with a code the model can act on, not bare errors.

## Extension points

The connector implements `Connector` from `@huaweidevtools/aishell-dsh-connectors`
and nothing else. Adding an operation means adding an `OpSpec` to `targetOps`
and a case to `run`; nothing in the framework changes.

To regenerate the read-only table:

```sh
pnpm run build-permission-registry
```

## Not implemented

- `terraform_destroy` / `terraform_state` / `terraform_output`. `apply`, `plan`
  and `import` are the operations here (§9.6); the remaining steps of a terraform
  workflow are not carried over, and the design/cost/plan gates they enforced are
  not part of this connector.
- `serviceAddress`. The API is public, so this target accepts no `serviceRoute`
  and `setRoute` refuses one.