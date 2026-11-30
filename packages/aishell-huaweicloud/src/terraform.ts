/**
 * Running terraform against a directory the agent wrote.
 *
 * ## The split: the agent writes `.tf`, this module supplies the backend
 *
 * Who writes what is not a preference, it is a consequence of what losing each
 * piece costs. A resource block written wrongly fails at `terraform plan` with
 * the cluster's own message. A **backend block** written wrongly loses the
 * state file — and terraform then believes every resource is gone and creates
 * it all again on the next apply. That is unrecoverable, so the piece that can
 * destroy a deployment is the piece a person does not type.
 *
 * So the agent writes resources with the host's own file tools, and the backend
 * arrives here as arguments. Two consequences follow, both deliberate:
 *
 *   - **The `.tf` a person can read contains no account information.** It can be
 *     committed, shared and reviewed, and the state's location is not in it.
 *   - **The backend is configuration on the target, never an argument.** A
 *     bucket and the region it lives in are where a deployment keeps its
 *     record, and a key is per deployment because two sets of resources must
 *     never share one state file. The agent writes resources; the record of
 *     what exists is the person's to place.
 *
 * `terraform init -backend-config=…` is how that is expressed — the standard
 * mechanism for supplying a backend without editing configuration. The
 * generated file lands outside the working directory so nothing this module
 * writes is ever picked up as a resource.
 *
 * ## Why the state location is required
 *
 * **This connector requires a configured state location.** Local state lives in
 * one machine's directory, which a second session — or the same person on
 * another machine — cannot see; it would read the deployment as empty and
 * re-create it. So a target with none is refused rather than defaulted.
 *
 * @module @huaweidevtools/aishell-dsh-huaweicloud/terraform
 */

import { spawn } from 'node:child_process'
import { access, constants, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ToolRefusal } from '@huaweidevtools/aishell-dsh-connectors'
import type { BackgroundHooks, JobWriter, RunContext } from '@huaweidevtools/aishell-dsh-connectors'

/**
 * Where one deployment's state lives.
 *
 * **Two places it can be, and the difference is whether another machine can see
 * it.** A file on this machine is the simpler arrangement and is enough when
 * every operation on a deployment comes from one machine; an object store is
 * what lets a second machine — or a second AI Shell — read the same deployment
 * instead of reading it as empty.
 *
 * The two are distinct shapes rather than one shape with optional members,
 * because their backend arguments have nothing in common: a path on one side, a
 * bucket, key, region and endpoint on the other.
 */
export type StateLocation =
  | {
    readonly kind: 'local'
    /** Where the state file lives on this machine. A `file://` URI or a path;
     *  the path itself must be absolute, because a relative one resolves against
     *  a working directory two conversations do not share. */
    readonly uri: string
  }
  | {
    readonly kind: 'remote'
    /** **One object-store URI: `obs://bucket/key`, and the endpoint when it is
     *  not the public one.** The endpoint answers where the bucket is, so it is
     *  part of the address rather than a separate setting: a bucket reached at
     *  `obs.cn-north-4.myhuaweicloud.com` and one reached at a private
     *  `obs.<internal>` are the same protocol at different places, and neither
     *  region nor endpoint means anything without the other.
     *
     * The accepted forms are `obs://bucket/key`,
     * `obs://bucket/key?region=<r>`, and `obs://bucket/key?endpoint=<url>`.
     * A query parameter is a legitimate part of a URI's identity, which is why
     *  the endpoint lives here and not in a field beside it. */
    readonly uri: string
  }

/** What one terraform call takes. */
export interface TerraformArgs {
  /** Directory holding the `.tf`, relative to the session directory. */
  readonly dir: string
  readonly backend: StateLocation
  /** Kill the run after this many milliseconds. Absent means no deadline: a
   *  real network build takes as long as it takes, and a guess is worse than
   *  no limit. */
  readonly timeoutMs?: number
}

/** How much of one stream is kept before the process is stopped. */
const MAX_OUTPUT_BYTES = 1024 * 1024

/** Whether a path is an executable file. */
async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Find a binary on PATH. */
async function findInPath(name: string): Promise<string | undefined> {
  const path = process.env['PATH']
  if (path === undefined) return undefined
  // Sequential: a PATH search returns the FIRST match, so the order is the
  // answer — a parallel probe would return whichever finished first.
  for (const dir of path.split(':')) {
    if (dir === '') continue
    const candidate = join(dir, name)
    // eslint-disable-next-line no-await-in-loop -- see above
    if (await isExecutable(candidate)) return candidate
  }
  return undefined
}

/**
 * The terraform binary.
 *
 * **No download.** A connector that fetched and installed a tool would be
 * writing outside the operation it was asked to do, and a version it picked is
 * a version nobody reviewed. `HW_TERRAFORM_PATH` is the escape hatch for a
 * deployment whose binary is somewhere unusual, and PATH covers the ordinary
 * case.
 *
 * @returns the absolute path, or a refusal naming both remedies.
 */
export async function terraformBinary(): Promise<string> {
  const configured = process.env['HW_TERRAFORM_PATH']
  if (configured !== undefined && configured !== '' && await isExecutable(configured)) return configured

  const found = await findInPath('terraform')
  if (found !== undefined) return found

  throw new ToolRefusal(
    'NO_TRANSPORT',
    'no `terraform` binary was found. Install it on this host, or set `HW_TERRAFORM_PATH` to its path.',
  )
}

/**
 * The generated configuration file that declares the backend type.
 *
 * **A backend block must exist, and it must name a type terraform knows.**
 * `-backend-config` supplies values to a block that is already in the
 * configuration; without that block terraform warns "Missing backend
 * configuration" and initialises nothing, so the state is never created. The
 * two built-in backends are `local` and `remote`, and an object store is
 * reached through `s3` — there is no `obs` backend even when the Huawei Cloud
 * provider is installed.
 *
 * **This file is written by the connector, never by the agent.** A backend
 * block naming the wrong place loses the state, and a deployment that loses its
 * state is one terraform re-creates from nothing. So the block comes from here
 * and the agent's `.tf` declares resources only; a directory where both wrote
 * one fails initialisation with `Duplicate 'backend' configuration block`, which
 * `assertNoAgentBackend` reports as an actionable refusal before that happens.
 *
 * **The name does not start with a dot.** Terraform reads `*.tf` and skips
 * dotfiles — measured: a `.aishell_backend.tf` produces `Warning: Missing
 * backend configuration` and initialises nothing, while the same text under
 * `aishell_backend.tf` configures the backend. A dotfile would have looked
 * tidier in the agent's directory and silently done nothing.
 */
export const BACKEND_FILE = 'aishell_backend.tf'

/**
 * The contents of {@link BACKEND_FILE} for one kind of state location.
 *
 * `local` writes a file on this machine; `remote` uses the S3-compatible API an
 * object store publishes, which is what OBS speaks.
 *
 * @param kind - which backend type the state location names.
 * @returns the file's text.
 */
export function backendFileText(kind: StateLocation['kind']): string {
  return `terraform {\n  backend "${kind === 'local' ? 'local' : 's3'}" {}\n}\n`
}

/**
 * The `-backend-config` arguments for one state location.
 *
 * **The argument names depend on the backend type**, and terraform rejects a
 * pair its block does not declare: `bucket` against a `local` block is
 * `Invalid backend configuration argument`. So the pairs are built from the
 * parsed URI's own kind.
 *
 * **An object store needs more than a bucket and a key.** The `s3` backend
 * defaults to AWS: it validates the region against AWS's list, asks AWS for an
 * account id, probes the EC2 metadata service, and builds virtual-hosted URLs.
 * OBS answers none of that, so the endpoint and the skip flags are what make the
 * same protocol usable against it — measured against OBS, which reached the
 * service and answered `InvalidAccessKeyId` for a deliberately fake key, i.e.
 * the request was formed correctly and the credentials were simply not real.
 *
 * @param location - where the state lives.
 * @returns the argument list, ready to append to `init`.
 */
export function backendConfigArgs(location: StateLocation): string[] {
  if (location.kind === 'local') {
    return [`-backend-config=path=${filePathOf(location.uri)}`]
  }
  const parsed = remoteOf(location.uri)
  // **`region` is omitted when the URI named an endpoint instead.** Passing an
  // empty string is not the same as omitting it: the backend reads a present
  // key and answers `Missing region value`, which is a different failure from
  // "no region configured".
  const pairs = [
    `bucket=${parsed.bucket}`,
    // **A key with no bucket is the whole state in one object**, which is
    // legitimate for a deployment whose bucket holds nothing else.
    `key=${parsed.key}`,
    ...(parsed.region === undefined ? [] : [`region=${parsed.region}`]),
    `endpoints={s3="${parsed.endpoint ?? obsEndpoint(parsed.region)}"}`,
    // Each flag suppresses a check that asks AWS rather than the configured
    // endpoint. Leaving one on fails initialisation before the store is touched.
    'skip_credentials_validation=true',
    'skip_region_validation=true',
    'skip_requesting_account_id=true',
    'skip_metadata_api_check=true',
    // **OBS requires virtual-host addressing** — the bucket as the leftmost
    // label of the host, not the first path segment. Measured against a real
    // bucket in `cn-north-4`: `https://obs.<region>.myhuaweicloud.com/<bucket>/`
    // answers `403 VirtualHostDomainRequired`, while
    // `https://<bucket>.obs.<region>.myhuaweicloud.com/` answers `200`. The
    // error body lists the virtual-host names the service accepts, which is
    // how the style is decided rather than guessed.
    //
    // A bucket whose name is not DNS-compatible cannot be addressed that way,
    // so it falls back to the path form: nothing else can reach it, and a
    // deployment that owns such a bucket would otherwise have no state store
    // at all.
    `use_path_style=${isDnsName(parsed.bucket) ? 'false' : 'true'}`,
  ]
  return pairs.map(pair => `-backend-config=${pair}`)
}

/**
 * One state address, parsed, for a caller that needs to reject a bad one early.
 *
 * The same rules `backendOf` applies: an `obs://` URI names a bucket and where
 * that bucket answers; anything else is a path, and it has to be absolute
 * because a relative one resolves against a working directory two conversations
 * do not share.
 *
 * @param uri - the address a person typed.
 * @returns the location it names.
 * @throws a refusal naming what is wrong with it.
 */
export function parseStateUri(uri: string): StateLocation {
  if (uri.startsWith('obs://')) {
    remoteOf(uri)
    return { kind: 'remote', uri }
  }
  if (!uri.startsWith('file://') && !isAbsolute(uri)) {
    throw new ToolRefusal(
      'NO_ENDPOINT',
      `\`${uri}\` is relative, and a state file has to be found from any conversation. Give an absolute path, `
      + 'or `obs://bucket/key?region=…` for a shared store.',
    )
  }
  filePathOf(uri)
  return { kind: 'local', uri }
}

/**
 * The absolute path behind a local state URI.
 *
 * @param uri - a `file://` URI or a path.
 * @returns the path terraform's `local` backend takes.
 */
function filePathOf(uri: string): string {
  if (!uri.startsWith('file://')) return uri
  try {
    return fileURLToPath(uri)
  } catch {
    throw new ToolRefusal('NO_ENDPOINT', `\`${uri}\` is not a usable file path.`)
  }
}

/** One object-store state URI, parsed. */
interface RemoteState {
  readonly bucket: string
  readonly key: string
  readonly region?: string
  readonly endpoint?: string
}

/**
 * Parse an object-store state URI.
 *
 * `obs://bucket/key`, optionally followed by `?region=…` or `?endpoint=…`.
 * **The scheme is `obs` rather than `s3` on purpose**: it is what a person reads
 * and writes, and the `s3` backend above is the mechanism, not the vocabulary.
 *
 * @param uri - the state's URI.
 * @returns the bucket, key, and whichever locator the URI carries.
 */
function remoteOf(uri: string): RemoteState {
  const match = /^obs:\/\/([^/?#]+)\/([^?#]+)(?:\?(.*))?$/.exec(uri)
  if (match === null) {
    throw new ToolRefusal(
      'NO_ENDPOINT',
      `\`${uri}\` is not an object-store state URI. Use \`obs://bucket/key\`, with \`?region=\` or `
      + '`?endpoint=` when the bucket is not on the public cloud.',
    )
  }
  const [, bucket, key, query] = match as unknown as [string, string, string, string | undefined]
  const params = new URLSearchParams(query ?? '')
  const region = params.get('region') ?? undefined
  const endpoint = params.get('endpoint') ?? undefined
  if (region === undefined && endpoint === undefined) {
    throw new ToolRefusal(
      'NO_ENDPOINT',
      `\`${uri}\` does not say where the bucket is. Add \`?region=cn-north-4\` for a public bucket, or `
      + '`?endpoint=` for one that answers at a private address.',
    )
  }
  if (endpoint !== undefined && endpoint.includes(bucket)) {
    // **The endpoint is the service's address, not the bucket's.** Terraform
    // builds `<bucket>.<endpoint>/<key>` for virtual-host addressing and
    // `<endpoint>/<bucket>/<key>` for the path form, so an endpoint that already
    // contains the bucket name produces it twice — which reaches the service as
    // a request for a bucket whose name is the concatenation, and answers
    // `NoSuchKey` rather than anything that names the mistake.
    throw new ToolRefusal(
      'NO_ENDPOINT',
      `\`${uri}\` names \`${bucket}\` in its endpoint as well as its bucket. Give the service's address — `
      + `\`https://obs.cn-north-4.myhuaweicloud.com\` — and the connector prefixes the bucket itself.`,
    )
  }
  return { bucket, key, ...(region === undefined ? {} : { region }), ...(endpoint === undefined ? {} : { endpoint }) }
}

/**
 * Whether a bucket name can be a host label.
 *
 * **Virtual-host addressing puts the bucket in the hostname**, so a name that
 * no DNS label accepts cannot be reached that way at all. The rule is the one a
 * hostname follows: letters, digits, hyphens, not starting or ending with a
 * hyphen, no dots — an OBS bucket name with a dot reads as several labels and
 * the certificate for the bucket's own name no longer matches.
 *
 * @param bucket - the bucket's name, as the state URI spelled it.
 * @returns whether the name may be used as a host label.
 */
function isDnsName(bucket: string): boolean {
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(bucket)
}

/**
 * The OBS endpoint for one region, when the caller named none.
 *
 * A bucket on the public cloud answers at `obs.<region>.myhuaweicloud.com`, and
 * a private one needs its own endpoint supplied explicitly.
 *
 * @param region - the bucket's region.
 * @returns the endpoint URL.
 */
function obsEndpoint(region: string | undefined): string {
  if (region === undefined) {
    throw new ToolRefusal('NO_ENDPOINT', 'a public OBS bucket needs a `region`; a private one needs its `endpoint`.')
  }
  return `https://obs.${region}.myhuaweicloud.com`
}

/** One run's outcome. */
export interface TerraformOutcome {
  readonly ok: boolean
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  /** Why this module ended the process, when it did. */
  readonly killedBy?: string
}

/**
 * Run one terraform command in a directory.
 *
 * @param binary - the resolved binary path.
 * @param args - the arguments to it.
 * @param cwd - the directory holding the configuration.
 * @param env - the process environment, including the cloud credentials.
 * @param timeoutMs - when to end the run, when a deadline was given.
 * @param onOutput - receives each chunk as it arrives, for a job's ring.
 * @param signal - aborts the process when the job is cancelled.
 */
function runTerraform(
  binary: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number | undefined,
  onOutput: ((chunk: string) => void) | undefined,
  signal: AbortSignal,
): Promise<TerraformOutcome> {
  return new Promise<TerraformOutcome>(resolveOutcome => {
    const child = spawn(binary, [...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let truncated = false
    let killedBy: string | undefined

    const collect = (chunk: Buffer, into: 'stdout' | 'stderr'): void => {
      const text = chunk.toString()
      onOutput?.(text)
      if (truncated) return
      if (stdout.length + stderr.length + text.length > MAX_OUTPUT_BYTES) {
        truncated = true
        killedBy = `output reached ${String(MAX_OUTPUT_BYTES)} bytes`
        child.kill('SIGTERM')
        return
      }
      if (into === 'stdout') stdout += text
      else stderr += text
    }

    child.stdout.on('data', (chunk: Buffer) => { collect(chunk, 'stdout') })
    child.stderr.on('data', (chunk: Buffer) => { collect(chunk, 'stderr') })

    const timer = timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
        killedBy = `the ${String(timeoutMs)} ms deadline elapsed`
        child.kill('SIGTERM')
        // A terraform that ignores SIGTERM is holding a lock; SIGKILL releases
        // it, and the alternative is a hung operation nobody can cancel.
        setTimeout(() => { child.kill('SIGKILL') }, 5000).unref()
      }, timeoutMs)
    timer?.unref()

    // **The job's cancel reaches the process through here.** Without this the
    // cancel path would only write a line, and a `terraform apply` started by a
    // cancelled job would keep building a network nobody is waiting for.
    const onAbort = (): void => {
      killedBy = 'the job was cancelled'
      child.kill('SIGTERM')
      setTimeout(() => { child.kill('SIGKILL') }, 5000).unref()
    }
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })

    child.on('close', (code, signalCode) => {
      if (timer !== undefined) clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      // A process killed by a signal has no exit code, and reporting that as
      // success would tell the person a deployment is up when it was stopped.
      // `code` is null and `signal` is set for exactly these.
      const bySignal = signalCode !== null
      resolveOutcome({
        ok: !bySignal && code === 0,
        exitCode: code,
        stdout,
        stderr,
        ...(killedBy === undefined
          ? (bySignal ? { killedBy: `the process was killed by ${String(signalCode)}` } : {})
          : { killedBy }),
      })
    })
  })
}

/**
 * Apply a directory's configuration, in the background.
 *
 * **Background because a real apply takes minutes.** The call answers with a job
 * id, and the work reports through the job's ring as it goes. `cancel` aborts the `AbortSignal` the runs watch, so the process ends
 * and `done` resolves with what actually happened rather than what was asked
 * for.
 *
 * @param input - the resolved binary, directory, environment, deadline and the
 *                signal the job's cancel trips.
 * @returns the hooks the job registry needs, **synchronously**: a promise here
 *          would bury `cancel` where the registry cannot reach it.
 */
export function applyInBackground(input: {
  readonly binary: string
  readonly dir: string
  readonly backend: StateLocation
  readonly env: NodeJS.ProcessEnv
  readonly signal: AbortSignal
  readonly command: 'plan' | 'apply' | 'import'
  /**
   * What `import` should adopt into the state, when that is the command.
   *
   * A resource address already written in the configuration and the id its own
   * system uses. Both come from the caller because neither is derivable: the
   * address is a name the agent chose in a `.tf` file, and the id is whatever
   * the provider's import syntax takes.
   */
  readonly adopt?: { readonly address: string; readonly id: string }
  readonly job?: JobWriter
  readonly timeoutMs?: number
}): BackgroundHooks {
  const run = async (args: readonly string[]): Promise<TerraformOutcome> =>
    await runTerraform(input.binary, args, input.dir, input.env, input.timeoutMs,
      text => { input.job?.append(text) }, input.signal)

  const done = (async (): Promise<string> => {
    // **The backend block is written here, and checked against the agent's
    // files first.** `-backend-config` supplies values to a block that must
    // already exist, and a directory where the agent wrote one of its own fails
    // initialisation with `Duplicate 'backend' configuration block`. Writing
    // first and reporting that error would be a technical message about a
    // conflict the caller cannot act on, so the conflict is found before
    // anything is written.
    await assertNoAgentBackend(input.dir)
    await writeFile(join(input.dir, BACKEND_FILE), backendFileText(input.backend.kind), 'utf8')

    const init = await run(['init', '-input=false', '-no-color', ...backendConfigArgs(input.backend)])
    if (!init.ok) {
      throw new ToolRefusal(
        'NO_TRANSPORT',
        `terraform could not initialise ${input.dir}`
        + `${init.killedBy === undefined ? '' : ` (${init.killedBy})`}: ${init.stderr.slice(0, 800)}`,
      )
    }
    if (input.signal.aborted) throw new ToolRefusal('UNKNOWN_OPERATION', `the job was cancelled before ${input.command}`)

    if (input.command === 'plan') {
      const planned = await run(['plan', '-input=false', '-no-color', '-detailed-exitcode'])
      // **`-detailed-exitcode` makes "changes pending" a success.** terraform
      // answers 0 for no changes, 2 for a plan with changes, and 1 for an error.
      // Treating 2 as a failure would report a working configuration as broken —
      // so 2 is carried in the result rather than thrown.
      const code = planned.exitCode
      if (code !== 0 && code !== 2) {
        throw new ToolRefusal(
          'NO_TRANSPORT',
          `terraform plan failed in ${input.dir}`
          + `${planned.killedBy === undefined ? '' : ` (${planned.killedBy})`}: `
          + `${planned.stderr.slice(0, 800)}`,
        )
      }
      input.job?.append(code === 2 ? 'plan: changes pending\n' : 'plan: no changes\n')
      return planned.stdout.slice(-8000)
    }

    // **`import` writes the state, and the state is what `apply` acts on.** A
    // wrong address leaves the deployment's record disagreeing with what
    // exists, and the next apply then creates or destroys on that basis — so
    // the two arguments are checked here rather than trusted to the model.
    if (input.command === 'import') {
      const adopt = input.adopt
      if (adopt === undefined) {
        throw new ToolRefusal('UNKNOWN_OPERATION', '`terraform_import` needs an `address` and an `id`')
      }
      const imported = await run(['import', '-input=false', '-no-color', adopt.address, adopt.id])
      if (!imported.ok) {
        throw new ToolRefusal(
          'NO_TRANSPORT',
          `terraform could not import ${adopt.address}`
          + `${imported.killedBy === undefined ? '' : ` (${imported.killedBy})`}: `
          + `${imported.stderr.slice(0, 800)}`,
        )
      }
      input.job?.append(`imported ${adopt.address}\n`)
      return imported.stdout.slice(-4000)
    }

    const applied = await run(['apply', '-input=false', '-auto-approve', '-no-color'])
    if (!applied.ok) {
      throw new ToolRefusal(
        'NO_TRANSPORT',
        `terraform apply failed in ${input.dir}`
        + `${applied.killedBy === undefined ? '' : ` (${applied.killedBy})`}: `
        + `${applied.stderr.slice(0, 800)}`,
      )
    }
    input.job?.append('apply complete\n')
    return applied.stdout.slice(-4000)
  })()

  return {
    cancel: (reason?: string) => {
      input.job?.append(`cancelled${reason === undefined ? '' : `: ${reason}`}\n`)
    },
    done,
  }
}

/**
 * Resolve one `terraform_apply` call's arguments, anchored at the session.
 *
 * **The directory is relative to the session, and that is not a convenience.**
 * Node would anchor at `process.cwd()` — the directory the host was launched
 * from, which has nothing to do with the session a person is working in — so a
 * relative path resolved here is the only reading that matches what the agent's
 * own file tools mean by it.
 *
 * A directory that does not exist is refused before anything runs: terraform
 * would `init` a new empty configuration there and report success, which reads
 * as a deployment that found nothing to do.
 *
 * @param args - the call's arguments, as the model gave them.
 * @param context - the run context, whose `workingDirectory` is the anchor.
 * @returns the absolute directory, the backend and the deadline.
 */
export function parseTerraformArgs(
  args: unknown,
  context: RunContext,
  stateUri: string,
): {
  readonly dir: string
  readonly backend: StateLocation
  readonly timeoutMs?: number
  readonly adopt?: { readonly address: string; readonly id: string }
} {
  // **A call may arrive with no arguments at all.** The assertion is erased, so
  // it left `undefined` and the first field read threw a property error instead of
  // the refusal that names what the operation needs.
  const typed: { dir?: unknown; timeoutMs?: unknown; address?: unknown; id?: unknown } =
    typeof args === 'object' && args !== null ? args : {}
  // **The address comes from the target, never from the call.** It is one of the
  // two facts a deployment has — where it runs, and where its state is — and the
  // second is a person's decision recorded once, not a value a caller repeats.
  const backend = parseStateUri(stateUri)

  if (typeof typed.dir !== 'string' || typed.dir === '') {
    throw new ToolRefusal('UNKNOWN_OPERATION', '`terraform_apply` needs a `dir` holding the configuration')
  }
  // **An absolute path needs no anchor.** Refusing one because the session's
  // directory could not be resolved is a dead end rather than a diagnosis: the
  // refusal says "give an absolute path instead" and then refuses the absolute
  // path it was just given. Only a relative path has nothing to mean without the
  // session.
  if (isAbsolute(typed.dir)) {
    return {
      dir: typed.dir,
      backend,
      ...(typeof typed.timeoutMs === 'number' && typed.timeoutMs > 0 ? { timeoutMs: typed.timeoutMs } : {}),
      ...adoptOf(typed),
    }
  }
  if (context.workingDirectory === undefined) {
    throw new ToolRefusal(
      'NO_ENDPOINT',
      'this AI Shell could not resolve the session’s directory, so a relative `dir` has nothing to anchor at. '
      + 'Give an absolute path instead.',
    )
  }
  const dir = resolve(context.workingDirectory, typed.dir)

  return {
    dir,
    backend,
    ...(typeof typed.timeoutMs === 'number' && typed.timeoutMs > 0 ? { timeoutMs: typed.timeoutMs } : {}),
    ...adoptOf(typed),
  }
}

/**
 * The address and id an import adopts, when the caller supplied them.
 *
 * **Both or neither.** An address with no id names something terraform cannot
 * look up, and an id with no address has nowhere to put it — so a call that
 * carries one and not the other is a malformed request, not a default.
 */
function adoptOf(typed: { readonly address?: unknown; readonly id?: unknown }):
{ readonly adopt?: { readonly address: string; readonly id: string } } {
  const hasAddress = typeof typed.address === 'string' && typed.address !== ''
  const hasId = typeof typed.id === 'string' && typed.id !== ''
  if (!hasAddress && !hasId) return {}
  if (!hasAddress || !hasId) {
    throw new ToolRefusal(
      'UNKNOWN_OPERATION',
      '`terraform_import` needs both an `address` — the resource block already written in the configuration — '
      + 'and the `id` its own system uses.',
    )
  }
  return { adopt: { address: typed.address as string, id: typed.id as string } }
}

/**
 * Refuse a directory where the agent declared a backend of its own.
 *
 * **A module may hold one backend block.** The connector supplies it, because a
 * block naming the wrong place loses the state — so a second one is a conflict,
 * not an override, and terraform stops initialisation. Reporting it here says
 * what to do instead of surfacing terraform's duplicate-block error against a
 * file the caller did not write.
 *
 * @param dir - the directory about to be initialised.
 * @throws a refusal naming the file that has to lose its backend block.
 */
async function assertNoAgentBackend(dir: string): Promise<void> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    // A directory that cannot be read is `assertUsableDirectory`'s refusal, and
    // it has already run by the time this is called.
    return
  }
  for (const name of names) {
    // The generated file is replaced on every call, so it never conflicts.
    if (name === BACKEND_FILE || !name.endsWith('.tf')) continue
    let text: string
    try {
      // Sequential: the loop's job is to name the first offending file, and a
      // parallel read would report whichever finished first.
      // oxlint-disable-next-line no-await-in-loop -- see above
      text = await readFile(join(dir, name), 'utf8')
    } catch {
      continue
    }
    // A `backend` block is the token followed by a quoted type, inside a
    // `terraform` block. Reading the text rather than parsing it matches what
    // terraform itself does with a duplicate: it stops.
    if (/\bbackend\s+"/.test(text)) {
      throw new ToolRefusal(
        'NO_ENDPOINT',
        `\`${name}\` declares a backend block, and this connector supplies the backend itself. Remove that `
        + 'block — the state location is what decides where the deployment is recorded, and two blocks cannot '
        + 'both name it.',
      )
    }
  }
}

/** Why a path is unusable, or `undefined` when it is a directory. */
export async function assertUsableDirectory(dir: string): Promise<void> {
  let isDir = false
  try {
    isDir = (await stat(dir)).isDirectory()
  } catch {
    isDir = false
  }
  if (!isDir) {
    throw new ToolRefusal(
      'NO_ENDPOINT',
      `\`${dir}\` is not a directory. Write the configuration there first — this operation runs what is on disk, `
      + 'and an empty directory would initialise and report success having built nothing.',
    )
  }
}

/** The environment a terraform run is given. */
export function terraformEnv(credentials: { ak: string; sk: string; securityToken?: string }): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // **The provider reads `HW_*`; the state backend reads `AWS_*`.** They are
    // two clients in one process: the Huawei Cloud provider takes the
    // documented `HW_ACCESS_KEY`/`HW_SECRET_KEY`, while the `s3` backend an
    // object store uses is the AWS SDK and looks for the AWS names. Supplying
    // only one pair authenticates the resources and fails the state, or the
    // other way round — measured: an `s3` backend with no `AWS_*` answers "No
    // valid credential sources found" before it touches the store.
    HW_ACCESS_KEY: credentials.ak,
    HW_SECRET_KEY: credentials.sk,
    AWS_ACCESS_KEY_ID: credentials.ak,
    AWS_SECRET_ACCESS_KEY: credentials.sk,
  }
  if (credentials.securityToken !== undefined) {
    env['HW_SECURITY_TOKEN'] = credentials.securityToken
    // The AWS SDK names a session token differently again.
    env['AWS_SESSION_TOKEN'] = credentials.securityToken
  }
  return env
}

export { terraformBinary as terraformBinaryForTest, runTerraform as runTerraformForTest }