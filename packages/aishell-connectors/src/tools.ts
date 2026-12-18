/**
 * The tools the model calls.
 *
 * ## Why the table is fixed
 *
 * One tool whose arguments change by kind would change the model's request prefix
 * on every configuration change, and a tool that grows with the number of targets
 * would do the same for every target added. So the surface is stable: every
 * question — what exists, how to reach it, what to run on it — is asked as a
 * named target's own.
 *
 * ## Why a refusal is an error and not a value
 *
 * A tool that answered `{ ok: false }` would put the failure in the model's
 * content, where a caller cannot branch on it and a replay cannot classify it.
 * Throwing `ToolRefusal` (a `HarnessError`) is what carries `{ name, code }`
 * through the host's pipeline.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/tools
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import type { LocalizedText, ResourceRef, RouteHop } from './types.ts'
import { ToolRefusal } from './refusal.ts'
import type { ConnectorsService } from './service.ts'
import { withScope } from './call.ts'
import { TARGET_WRITE_QUESTION } from './question-id.ts'

export { TARGET_WRITE_QUESTION }

/**
 * What the model is told the `purpose` parameter is for.
 *
 * **The model is the only party that knows the intent.** An operation's
 * arguments are bytes: `POST /v1/…/security-group-rules` carrying a rule body is
 * a person opening a port, and no reading of the JSON says that. So the call
 * states it in a few words, the card shows those words above the arguments, and
 * a person checks one against the other.
 *
 * **Required, because a card is otherwise unexplained.** An optional parameter
 * is one a model omits the first time it is in a hurry, and the card would then
 * ask somebody to approve a change with no statement of what it does.
 */
const PURPOSE_PARAMETER =
  'What this call is about to do, in a few words a person reads on the approval card: the outcome, '
  + 'not the operation name and not the arguments. The card shows this sentence beside the exact '
  + 'arguments the call sends, so it has to describe what those arguments really do.'

/**
 * A resource a caller names.
 *
 * `namespace` is present exactly when the name is not unique on its own; the tool
 * accepts it so a caller can name a pod in one namespace rather than whichever
 * one an enumeration happened to file last.
 */
/**
 * The resource one hop enters.
 *
 * **It names a thing inside a target, never the target.** Which environment
 * holds the thing is the hop's own `target`, beside this object rather than
 * inside it — a resource belongs to whoever enumerated it, and a caller writing
 * both here would be stating it twice, once in a place nothing reads.
 */
const resourceParameters = {
  kind: { type: 'string', description: 'Resource kind, as the enumeration reported it (`rds`, `pod`, `ecs`).',
    required: true },
  id: { type: 'string', description: 'The name that resource’s own system uses.', required: true },
  namespace: { type: 'string', description: 'Scope that makes `id` unique, when the system has one (a Kubernetes namespace).' },
  endpoint: {
    type: 'object',
    additionalProperties: false,
    description: 'Where to dial it, when you know an address the roster does not. Omit to use the cached one.',
    properties: {
      host: { type: 'string', description: 'Address to dial.' },
      port: { type: 'number', description: 'Port to dial.', required: true },
    },
  },
} as const

/**
 * One hop, as a route is written.
 *
 * **`target` and `resource` are siblings.** The example is spelled out because a
 * hop is the one place a caller names two environments at once — the one holding
 * the resource, and (in the tool's own `target`) the one the route belongs to —
 * and an object that put the first inside the second is rejected by
 * `additionalProperties`, which says only that the field is unknown.
 */
const hopParameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    target: {
      type: 'string',
      description: 'The environment holding this hop’s resource, when it is not the one the route belongs to. '
        + 'Beside `resource`, not inside it: '
        + '`{ "target": "<environment>", "resource": { "kind": "<kind>", "id": "<id>" }, "protocol": "<protocol>" }`. '
        + 'Omit when the resource is in the route’s own environment.',
    },
    // Requiredness is a per-property annotation here; an object-level `required`
    // array is the raw JSON Schema spelling and is rejected at registration.
    resource: { type: 'object', additionalProperties: false, properties: resourceParameters, required: true },
    protocol: { type: 'string', description: 'What speaks on this hop, when its roster entry does not say. `ssh` for a host.' },
  },
} as const

/**
 * Render a canonical value as text.
 *
 * `render` is mandatory on the host's output definition, and this is the
 * behaviour its absence would have meant: the JSON of the value. Every tool here
 * returns structured data a model reads, and a rendered table would be a second
 * presentation to keep in step with the schema.
 */
const asJson = (_args: unknown, value: unknown) => [{
  type: 'text' as const,
  text: JSON.stringify(value, null, 2),
}]

/** The subset of a `ConnectorsService` the tools use. */
export interface ToolDeps {
  readonly service: ConnectorsService
  /**
   * The Agent that initiated the current tool call, when `exec.agent` is absent.
   *
   * **The host names the caller's conversation in more than one way, and one of
   * them can be empty.** `exec.agent` is whatever the dispatcher passed; dsh's own
   * `dsh-tool-goal` reads `ctx.agents.currentInitiator()` in the same places,
   * because a turn runs inside the initiator boundary (`agent-loop` wraps
   * `kick()` in `withInitiator`) and that lookup survives a dispatcher that
   * dropped the field. A real `targets_list` refuses with "this call arrived
   * without a conversation" while `exec.agent` is `undefined`.
   *
   * Optional, because a host with no agent registry passes none — and then the
   * refusal is the honest answer rather than a guess.
   */
  readonly initiator?: () => { readonly session?: { readonly id?: string } } | undefined
  /**
   * Ask the person to approve one change to AI Shell's own configuration.
   *
   * **This is the only authority the configuration tools consult**, and it is
   * deliberately not `writable`: `writable` answers whether this conversation
   * may change a real system, while registration and routing change AI Shell
   * itself, so no `writable` pair governs it — see `confirmConfiguration`.
   *
   * Present when a dialog is mounted. Absent — a headless AI Shell — means the
   * configuration tools refuse and name the person's page.
   *
   * @returns `true` only for an approval. A decline and an unobtainable
   *   decision both answer `false` or `undefined`, and neither authorises the
   *   change.
   */
  confirm?(request: ConfirmRequest): Promise<ConfirmAnswer>
}

/**
 * What one approval card says.
 *
 * **One shape for every change**, because a person's decision needs the same
 * things whichever door the change came through: a sentence saying what it is
 * about to do, a line saying where it lands, and the values themselves. A
 * target's write and a change to AI Shell's own registry are different in *who*
 * authorises them — the target's tier, or the person every time — and that is a
 * fact about the trigger, not about the card.
 *
 * **The sentence is the model's, and that is why it is required.** An
 * operation's arguments are bytes; no reading of `POST /v1/…/security-group-rules`
 * says a port is being opened. The model knows the intent, so it says it in a few
 * words and the card shows them above the arguments a person checks them against.
 */
export interface ConfirmRequest {
  /**
   * What this change is about to do, in the model's own words.
   *
   * It is the card's heading, so it is also what the card is *titled* — one
   * request, one sentence, and the card follows it rather than a fixed caption.
   */
  readonly purpose: string
  /**
   * Where the change lands.
   *
   * The one fact the heading does not carry: which target, which operation. A
   * person reading "open the office SSH port" still needs to know it is
   * production's security group and not staging's.
   */
  readonly detail: LocalizedText
  /**
   * The values themselves.
   *
   * Absent when the change has none to show: a card with nothing to display says
   * so by omitting the section, where `{}` would claim an empty body was sent.
   */
  readonly args?: unknown
  readonly agent?: object
  readonly callId?: string
  readonly signal?: AbortSignal
}

/**
 * What a person's answer came to.
 *
 * `true` is an approval and `false` a decline. The remaining answers are kept
 * apart because they are different dead ends and the model's next move differs:
 * `undefined` means no dialog was mounted to ask the person, and `refused` means
 * the host turned the request down — carrying the host's own reason, so the
 * model is told what was wrong with the call rather than that a surface was
 * missing.
 */
export type ConfirmAnswer = boolean | undefined | { readonly refused: string }

/**
 * What the host hands a tool's `execute` beyond its arguments.
 *
 * Structural, and narrowed to what this file reads: the Agent serving the
 * conversation, the call's cancellation, and — for a background operation — the
 * job it reports through. Typing it here rather than importing
 * the host's `ToolRunContext` keeps this file's dependency on the host to what
 * it actually uses, the way `run`/`connect` are typed in `types.ts`.
 */
interface ExecuteContext {
  /** The Agent on whose behalf the call runs. A tool call always has one; it is
   *  optional in the host's type because nested dispatchers may omit it. */
  readonly agent?: { readonly session?: { readonly id?: string } }
  readonly signal?: AbortSignal
  /** The host's id for this tool call — what the question card is keyed by. */
  readonly callId?: string
}

/**
 * The Agent a tool call belongs to, preferring the one the dispatcher passed.
 *
 * `exec.agent` is authoritative when present — it is the exact Agent serving
 * this call. The initiator lookup is the host's own fallback for a dispatcher
 * that omitted it, which is the case that fails.
 */
function agentOf(exec: ExecuteContext, deps: ToolDeps): { readonly session?: { readonly id?: string } } | undefined {
  return exec.agent ?? deps.initiator?.()
}

/** The session a tool call belongs to, from the host's own execution context. */
function sessionOf(exec: ExecuteContext, deps: ToolDeps): string {
  const id = agentOf(exec, deps)?.session?.id
  if (id === undefined || id === '') {
    // A tool call outside a conversation cannot be authorized: there is no
    // session to start read-only, and inventing one would run on an authority
    // nobody granted. Say so rather than act.
    throw new ToolRefusal(
      'HANDLE_NOT_FOUND',
      'this call is not attached to a conversation, so there is no session to authorize it in. '
      + 'Ask the person to make the call from a conversation.',
    )
  }
  return id
}

/**
 * Run one tool body inside the scope its execution context establishes.
 *
 * **This is where the session enters this package**, and it is the only place:
 * the service then reads it through `deps.session()` for the length of the
 * call, so no method carries a session parameter and no layer can pass the
 * wrong one. `agent` rides along because the session's directory is resolved
 * through it (`workingDirectory.ensure(agent)`).
 *
 * @param exec - the host's execution context.
 * @param body - the tool's work.
 * @returns what the body returned.
 */
/**
 * Ask the person to approve one change to AI Shell's own configuration.
 *
 * ## Two acts, two questions
 *
 * `writable` answers whether this conversation may change a real system — a
 * cloud resource, a cluster. It says nothing about whether the conversation's
 * agent may register an account, remove one, or point a route somewhere: those
 * change **AI Shell itself**, and a target's permission is not a statement
 * about the registry. A conversation that may write one account is not thereby
 * licensed to delete another account and every credential filed under it.
 *
 * So the configuration tools consult no permission. They ask, on every call,
 * and the answer authorises that one change and leaves no authority behind.
 * **Nothing here widens a `(session, target)` pair** — only the person's switch
 * in the environments panel does that, and a card that both asked and granted
 * would be a conversation granting itself.
 *
 * ## No surface means no change
 *
 * A headless AI Shell has no card to raise. The change then does not happen,
 * and the refusal names the person's configuration page, which is a surface
 * the person reaches even when the model cannot.
 *
 * ## A delegated agent cannot ask
 *
 * A card belongs to a conversation a person is watching, and a child agent's
 * question lands in a session nobody may be looking at. The host's own question
 * surface refuses a delegated caller for that reason, and this matches it: the
 * child reports the change it needs in its final result, and the parent asks.
 *
 * @param exec - the host's execution context, for the Agent and the call id.
 * @param deps - the confirmation channel, when one is mounted.
 * @param request - what the person is being asked to approve.
 */
async function confirmConfiguration(
  exec: ExecuteContext,
  deps: ToolDeps,
  request: Pick<ConfirmRequest, 'purpose' | 'detail' | 'args'>,
): Promise<void> {
  const agent = agentOf(exec, deps) as
    | { readonly session?: { readonly header?: { readonly origin?: string } } }
    | undefined
  // **A delegated caller has no card to answer.** Mirrors `dsh-user-questions`'
  // own guard, so a child agent brings the change back to the parent rather than
  // hanging on a card it cannot get in front of a person.
  if (agent?.session?.header?.origin === 'subagent') {
    throw new ToolRefusal(
      'CANCELLED',
      'this change needs a person to approve it, and a delegated agent has no conversation to ask in. '
      + 'Report the change it needs in your final result so the parent can ask.',
    )
  }
  const answer = await deps.confirm?.({
    // **The model's sentence, as the heading.**
    purpose: request.purpose,
    detail: request.detail,
    // **The values ride with it.** Dropping them here would be a card that names
    // the change and hides the change: the sentence says what the person is about
    // to allow, and these are what they allow.
    ...(request.args === undefined ? {} : { args: request.args }),
    ...(agent === undefined ? {} : { agent }),
    ...(typeof exec.callId === 'string' ? { callId: exec.callId } : {}),
    ...(exec.signal === undefined ? {} : { signal: exec.signal }),
  })
  // Absent channel and a declined card are the same outcome to the caller: no
  // decision was made, so the change did not happen. The message differs only
  // in where the person has to go.
  if (answer === true) return
  // **A refusal names its own cause.** The host rejected the request itself — a
  // malformed shape, an unauthenticated caller — and the model can act on that
  // sentence, where "no dialog is available" would send it to the wrong place.
  if (typeof answer === 'object') {
    throw new ToolRefusal('CANCELLED', `the approval card could not be shown: ${answer.refused}`)
  }
  throw new ToolRefusal(
    'CANCELLED',
    answer === undefined
      ? 'this change needs the person’s approval and no dialog is available here. Ask them to make it from '
        + 'AI Shell’s configuration page.'
      : 'the person declined this change, so it did not happen. Do not retry it; ask what they want instead.',
  )
}

/**
 * Ask the person before a write on a pair set to `confirm`.
 *
 * **Only the middle tier reaches this, and only a write does.** A read needs no
 * confirmation at any tier; a pair at `autonomousWrite` has already been trusted for
 * the session; a pair at `read-only` is refused by the gate rather than asked
 * about, because a card there would be a way for a conversation to obtain the
 * authority it was denied.
 *
 * **The card is per call.** That is the whole point of the tier: the person
 * agreed to this operation, not to the next one.
 *
 * @param exec - the tool call, which holds the agent the card belongs to.
 * @param deps - the confirmation channel.
 * @param service - the authority source.
 * @param target - the target the call runs on.
 * @param op - the operation's name, shown on the card.
 * @param args - the call's arguments, used to tell a read from a write.
 * @param where - whether the call runs on the target or on a channel.
 * @param handle - the channel's id, when `where` is `channel`.
 */
async function confirmEachWrite(
  exec: ExecuteContext,
  deps: ToolDeps,
  service: ConnectorsService,
  target: string,
  op: string,
  args: unknown,
  where: 'target' | 'channel',
  purpose: string,
  handle?: string,
): Promise<void> {
  if (!service.needsConfirmation(target)) return
  const reads = where === 'target'
    ? service.callReadsOnly(target, op, args)
    : handle !== undefined && service.channelCallReadsOnly(handle, op, args)
  if (reads) return
  // **The model's own sentence, and the call's exact arguments.**
  //
  // The sentence is the only place the intent exists: an operation's arguments
  // are bytes, and no reading of them says whether a security-group rule is
  // opening a port or closing one. The arguments are the only place the truth
  // exists: a sentence can describe a gentler change than the call sends. The
  // card shows both so a person checks one against the other, which is why the
  // purpose is a required parameter rather than a nicety.
  await confirmConfiguration(exec, deps, {
    purpose,
    detail: {
      en: `Target: ${target} · ${op}`,
      zh: `目标：${target} · ${op}`,
    },
    args: summarizeArguments(args),
  })
}

/**
 * The arguments a card shows, when the call has any.
 *
 * Absent rather than an empty object: a card with nothing to show says so by
 * not drawing the section, where `{}` would claim the call sends an empty body.
 *
 * @param args - the call's arguments.
 * @returns the value a JSON tree renders, or nothing.
 */
function summarizeArguments(args: unknown): unknown {
  if (args === undefined || args === null) return undefined
  if (typeof args === 'object' && Object.keys(args as object).length === 0) return undefined
  return args
}

/**
 * The identity a target's credential presents, in the best answer known.
 *
 * **A name a probe learned outranks the name `describe` composed**, because a
 * credential may carry its own identity or may not: an access key pair names
 * nothing but itself, and the IAM user behind it is known only by asking IAM.
 * `id` is the floor — it is always there, and it always says which credential
 * this is.
 *
 * @param target - the row being read.
 * @returns the credential's identity, or nothing when no credential is filed.
 */
function describeIdentity(target: {
  readonly identity?: { readonly id: string; readonly name?: string }
  readonly probe?: { readonly outcome: string; readonly identity?: { readonly name: string } }
}): { readonly id: string; readonly name?: string } | undefined {
  if (target.identity === undefined) return undefined
  const learned = target.probe?.outcome === 'verified' ? target.probe.identity?.name : undefined
  const name = learned ?? target.identity.name
  return { id: target.identity.id, ...(name === undefined ? {} : { name }) }
}

/**
 * The `identity` property of one target's row, or nothing.
 *
 * A spread rather than `identity: value`, because `exactOptionalPropertyTypes`
 * separates "absent" from "present and undefined" — and an identity that is
 * absent must be absent, not undefined, or the host's schema validation rejects
 * the row it is on.
 *
 * @param target - the row being read.
 * @returns an object carrying `identity`, or an empty one.
 */
function identityProperty(target: {
  readonly identity?: { readonly id: string; readonly name?: string }
  readonly probe?: { readonly outcome: string; readonly identity?: { readonly name: string } }
}): { readonly identity?: { readonly id: string; readonly name?: string } } {
  const identity = describeIdentity(target)
  return identity === undefined ? {} : { identity }
}

function inScope<T>(exec: ExecuteContext, deps: ToolDeps, body: () => T): T {
  const agent = agentOf(exec, deps)
  const callId = typeof exec.callId === 'string' ? exec.callId : undefined
  return withScope(
    {
      session: sessionOf(exec, deps),
      ...(agent === undefined ? {} : { agent }),
      ...(callId === undefined ? {} : { callId }),
      ...(exec.signal === undefined ? {} : { signal: exec.signal }),
    },
    body,
  )
}

/**
 * Register the target tools.
 *
 * @param ctx - the plugin context; `ctx.tools` is what they register into.
 * @param deps - the service the tools drive.
 * @returns every disposer, so the caller can hand them to `ctx.effect`.
 */
export function registerTargetTools(ctx: Context, deps: ToolDeps): (() => void)[] {
  const { service } = deps
  const disposers: (() => void)[] = []

  disposers.push(ctx.tools.register(defineTool({
    name: 'aishell__targets_list',
    description:
      'Every configured operations target, with this session’s authority over it, the resources it has reached, '
      + 'and how AI Shell reaches it. Call this first: it is how you learn which targets exist and what each '
      + 'one answers.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          connectors: {
            type: 'array',
            required: true,
            description:
              'Every installed connector. `roles` says what each can do: `target` for the `kind` to pass '
              + '`targets_add`, `transport` for one that can open an edge (a route hop), `protocol` for one that '
              + 'speaks on a channel.',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                kind: { type: 'string' },
                protocol: { type: 'string' },
                roles: { type: 'array', required: true, items: { type: 'string' } },
              },
            },
          },
          targets: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                label: { type: 'string', required: true },
                kind: { type: 'string', required: true },
                description: { type: 'string' },
                writable: { type: 'boolean', required: true },
                served: { type: 'boolean', required: true },
                credential: { type: 'string', required: true },
                // **Every property the handler returns has to be declared here.**
                // The host validates the value against this schema with
                // `additionalProperties: false`, so an undeclared field does not
                // reach the model — it fails the whole call.
                identity: {
                  type: 'object',
                  additionalProperties: false,
                  description: 'Which credential is filed, and the account it acts as.',
                  properties: {
                    id: { type: 'string', required: true },
                    name: { type: 'string' },
                  },
                },
                config: { type: 'json', description: 'This kind\'s own settings, when it has any.' },
                // **The names those settings are written under.** `config` is an
                // opaque object whose keys the connector owns, and
                // `targets_config` takes a free object — so without this list
                // the only way to learn a key is to guess one, and a guess used
                // to be accepted and stored as an empty config.
                configFields: {
                  type: 'array',
                  description:
                    'The setting names `targets_config` accepts for this target, with the sentence explaining '
                    + 'each. Absent when this connector declares no settings.',
                  items: { type: 'json' },
                },
                protocols: { type: 'array', required: true, items: { type: 'string' } },
                ops: { type: 'array', required: true, items: { type: 'json' } },
                resources: { type: 'array', required: true, items: { type: 'json' } },
                route: { type: 'array', required: true, items: { type: 'json' } },
                serviceRoute: { type: 'array', required: true, items: { type: 'json' } },
              },
            },
          },
        },
      },
      render: asJson,
    },
    async execute(_args, exec) {
      // **A tool with no arguments still runs in a conversation.** `listTargets`
      // reports this session's `writable` on every row, so it reads the call
      // scope; a body that established none answers the model with "this call
      // arrived without a conversation" instead of the listing it asked for.
      return await inScope(exec, deps, async () => ({
        // Both halves of one question: what is configured, and what could be.
        // `targets_add` needs a `kind`, and a model that cannot see which kinds
        // are installed would have to guess a string.
        // **Every mounted connector, not only the target kinds.** A model asked
        // to route through a bastion picks `kubernetes` as the
        // transport because `ssh` was filtered out — it could not see the one
        // connector that opens an SSH edge. The `roles` field is what tells
        // them apart, and `targets_add` still needs a `kind`, which a pure
        // transport does not have.
        connectors: service.listConnectors()
          .map(c => ({
            id: c.id,
            ...(c.kind === undefined ? {} : { kind: c.kind }),
            ...(c.protocol === undefined ? {} : { protocol: c.protocol }),
            roles: [...c.roles],
          })),
        targets: service.listTargets().map(t => ({
          label: t.label,
          kind: t.kind,
          ...(t.description === undefined ? {} : { description: t.description }),
          writable: t.writable,
          served: t.served,
          credential: t.credential,
          // **What this credential is, and who it acts as.** A model choosing
          // between two targets on one account needs the second: `hw-prod` and
          // `hw-prod-ci` may hold different keys to the same account, and the
          // account is the fact that says whether an operation lands where the
          // person meant.
          ...identityProperty(t),
          protocols: [...t.protocols],
          ops: toJson(t.ops),
          resources: toJson(t.resources),
          route: toJson(t.route),
          serviceRoute: toJson(t.serviceRoute),
          // **Read-only, and opaque.** The model needs to know what a target is
          // configured with — where its deployment's state lives is the fact an
          // apply depends on — and it never supplies this itself: the write goes
          // through a tool that asks the person first.
          ...(t.config === undefined ? {} : { config: asJsonValue(t.config) }),
          ...(t.configFields === undefined ? {} : { configFields: toJson(t.configFields) }),
        })),
      }))
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'aishell__targets_connect',
    description:
      'Open a channel to one resource inside a target. The route AI Shell uses is on the target, so name the '
      + 'resource and nothing else. Returns a handle other tools act on. '
      // **What the empty `ops` means, stated where a caller will read it.** The
      // answer carries `ops: []` for a channel that is a way through rather than
      // a place to act, which is the honest report and not a failure — but a
      // caller with no way to tell it from a broken connector tries to run
      // something, gets `UNKNOWN_OPERATION`, and guesses at the cause.
      + '**`ops: []` means this channel carries bytes and runs nothing.** That is what a resource which is '
      + 'not the target route\'s last hop answers: the route stopped at a machine that forwards onward. To act '
      + 'on that machine, add it as the route\'s last hop and connect again — see `targets_route`.',
    parameters: {
      target: { type: 'string', description: 'Target label, as `targets_list` reported it.', required: true },
      resource: { type: 'object', additionalProperties: false, properties: resourceParameters, required: true },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          handle: { type: 'string', required: true },
          ops: { type: 'array', required: true, items: { type: 'json' } },
          // **What identification did, when the roster named no protocol.** A
          // channel whose `ops` offer only the transport's own operations is the
          // same shape whether the port answered another grammar or was never
          // reached, and the two have opposite remedies. Measured: a `connect` to
          // a pod behind a bastion took two probe deadlines and answered `exec`,
          // and nothing said which probe got what.
          identification: {
            type: 'object',
            additionalProperties: false,
            // **What these attempts are not.** They are probes of the far side's
            // application protocol — is it MySQL, is it Redis — and nothing more.
            // A caller reading `mysql: no after "SSH-2.0-"` on a channel it
            // reached over SSH has learned that the host does not speak MySQL,
            // not that the channel is broken or that the protocol is wrong. The
            // field said neither, and the reading that came back was "this
            // connector cannot run commands", which the output had no way to
            // contradict.
            description:
              'Probes of the far side\'s application protocol, when the roster entry named none. Each entry '
              + 'reports whether that protocol answered and how long it waited. This says nothing about '
              + 'whether the channel can run operations — read `ops` for that, and note that an empty `ops` '
              + 'means the channel forwards rather than acts.',
            properties: {
              protocol: { type: 'string' },
              attempts: {
                type: 'array',
                required: true,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    protocol: { type: 'string', required: true },
                    outcome: { type: 'string', required: true },
                    elapsedMs: { type: 'number', required: true },
                  },
                },
              },
            },
          },
        },
      },
      render: asJson,
    },
    async execute(args, exec) {
      return await inScope(exec, deps, async () => {
        const connection = await service.openChannel(args.target, args.resource as ResourceRef)
        return {
          handle: connection.handle,
          ops: toJson(connection.ops),
          // **The readonly record is copied into a mutable one**, because a tool's output
// is a plain value the schema admits and a `readonly` array does not satisfy it.
          ...(connection.identification === undefined ? {} : {
            identification: {
              ...(connection.identification.protocol === undefined ? {} : { protocol: connection.identification.protocol }),
              attempts: connection.identification.attempts.map(attempt => ({
                protocol: attempt.protocol,
                outcome: attempt.outcome,
                elapsedMs: attempt.elapsedMs,
              })),
            },
          }),
        }
      })
    },
  })))

  // The credential tools exist so a refusal has a move the model can make.
  // `NO_CREDENTIAL` names one of them; a message that pointed at a settings page
  // would name a surface the model does not have, and its only option would be
  // to relay the sentence and wait.
  disposers.push(ctx.tools.register(defineTool({
    name: 'aishell__targets_add',
    description:
      'Add an environment: name it, say which installed connector serves it, and describe what sets it apart. The '
      + 'credential is added separately with `aishell__target_credential`, because one may not exist yet. It is a '
      + 'change to AI Shell rather than to a system, so the person approves it in the conversation first.',
    parameters: {
      target: { type: 'string', description: 'Label that names it in every later call. Cannot be changed later.', required: true },
      kind: { type: 'string', description: 'Target kind, from the `kind` of an installed connector (see `targets_list`\u2019s sibling listing).', required: true },
      description: { type: 'string', description: 'A note for whoever reads the environment list — what this environment is for, and how it differs from the others.' },
      purpose: { type: 'string', description: PURPOSE_PARAMETER, required: true },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          target: { type: 'string', required: true },
          kind: { type: 'string', required: true },
        },
      },
      render: asJson,
    },
    async execute(args, exec) {
      return await inScope(exec, deps, async () => {
        // **What can be checked is checked before the card.** A label another
        // environment already holds and a connector that is not installed are
        // both decidable from the registry, so a person is never asked to
        // approve an add that cannot happen.
        if (service.listTargets().some(row => row.label === args.target)) {
          throw new ToolRefusal('LABEL_TAKEN', `another environment already uses the name \`${args.target}\``)
        }
        const connector = service.listConnectors().find(entry => entry.kind === args.kind)
        if (connector === undefined) {
          throw new ToolRefusal(
            'CONNECTOR_NOT_INSTALLED',
            `no installed connector serves \`${args.kind}\`. Ask the person to install it first.`,
          )
        }
        await confirmConfiguration(exec, deps, {
          purpose: args.purpose,
          detail: { en: `Target: ${args.target}`, zh: `目标：${args.target}` },
          // **What the record will be, as the values themselves.** The connector
          // is named twice — the id this call stores, and the product name a
          // person recognises — because a person who sees only one of them later
          // has been given two names for one thing without being told.
          args: {
            target: args.target,
            kind: args.kind,
            connector: connector.label.en,
            ...(args.description === undefined ? {} : { description: args.description }),
          },
        })
        const result = service.setTarget(
          {
            label: args.target,
            kind: args.kind,
            ...(args.description === undefined ? {} : { description: args.description }),
          },
          { create: true },
        )
        if (!result.ok) throw new ToolRefusal(refusalCodeFor(result.code), result.message)
        return { target: result.value.label, kind: result.value.kind }
      })
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'aishell__targets_remove',
    description:
      'Remove an environment. **This also deletes every credential stored for the resources inside it** — the '
      + 'passwords somebody typed in, which nothing recovers. The card names them before the change happens.',
    parameters: {
      target: { type: 'string', description: 'Target label.', required: true },
      purpose: { type: 'string', description: PURPOSE_PARAMETER, required: true },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          target: { type: 'string', required: true },
          removedResources: { type: 'array', required: true, items: { type: 'json' } },
        },
      },
      render: asJson,
    },
    async execute(args, exec) {
      return await inScope(exec, deps, async () => {
        // **What goes with it is read before the question.** The card names the
        // credentials the removal would delete: a person approving a removal
        // without seeing which passwords go with it has not been asked about
        // the change that actually happens.
        const resources = service.listTargets().find(row => row.label === args.target)?.resources ?? []
        await confirmConfiguration(exec, deps, {
          purpose: args.purpose,
          detail: { en: `Target: ${args.target}`, zh: `目标：${args.target}` },
          // **What goes with it, as the entries themselves.** A person approving
          // a removal has not been asked about the change that happens unless
          // the credentials it deletes are in front of them.
          args: {
            target: args.target,
            removesCredentialsFor: resources.map(resource => resource.id),
          },
        })
        const report = await service.removeTarget(args.target)
        if (report === undefined) {
          throw new ToolRefusal('UNKNOWN_TARGET', `no target is named \`${args.target}\`. List them with \`targets_list\`.`)
        }
        return { target: report.target, removedResources: toJson(report.removedResources) }
      })
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'aishell__target_credential',
    description:
      'Ask the person to enter a target\u2019s access credential. Opens the form its connector declares and stores '
      + 'what they submit. Answers the resulting state — never the credential itself.',
    parameters: {
      target: { type: 'string', description: 'Target label.', required: true },
      method: { type: 'string', description: 'Which enrollment to use, when the connector declares more than one form.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { credential: { type: 'string', required: true } },
      },
      render: asJson,
    },
    async execute(args, exec) {
      return await inScope(exec, deps, async () => {
        const result = await service.askCredential(
          { target: args.target },
          args.method as undefined | 'form' | 'oauth' | 'discover' | 'none',
        )
        if (!result.ok) throw new ToolRefusal(refusalCodeFor(result.code), result.message)
        return { credential: result.value }
      })
    },
  })))

  // The Refresh a person presses beside a stored credential. A probe runs at
  // two moments — once after a write, and on Refresh — and this is the second:
  // without it a credential that was `unknown` when a network was down would
  // stay unknown until somebody replaced it.
  disposers.push(ctx.tools.register(defineTool({
    name: 'aishell__target_probe',
    description:
      'Test a target\u2019s stored credential against the system and record what it says. Answers the state: '
      + '`verified`, `rejected`, or `unverified` when nothing was decided. A connector with no probe reports '
      + '`unverified` with no answer, which is not a failure.',
    parameters: {
      target: { type: 'string', description: 'Target label.', required: true },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          credential: { type: 'string', required: true },
          probe: { type: 'json', description: 'What the probe found, absent when this kind cannot probe.' },
        },
      },
      render: asJson,
    },
    async execute(args, exec) {
      return await inScope(exec, deps, async () => {
        const result = await service.probeTarget(args.target)
        if (!result.ok) throw new ToolRefusal(refusalCodeFor(result.code), result.message)
        // **The state comes from the probe's own read.** Calling `listTargets()`
        // to look it up again walked the whole registry to re-learn a fact the
        // probe had already established, and its `?? 'absent'` fallback would
        // have turned a target removed between the two reads into "has no
        // credential" — the wrong diagnosis for the wrong reason.
        return {
          credential: result.value.credential,
          ...(result.value.probe === undefined ? {} : { probe: toJson([result.value.probe])[0] }),
        }
      })
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'aishell__resource_credential',
    description:
      'Ask the person to enter one resource\u2019s credential — a database password, an SSH key for a bastion. '
      + 'Opens the form its protocol connector declares and stores what they submit.',
    parameters: {
      target: { type: 'string', description: 'Target holding the resource.', required: true },
      resource: { type: 'object', additionalProperties: false, properties: resourceParameters, required: true },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { credential: { type: 'string', required: true } },
      },
      render: asJson,
    },
    async execute(args, exec) {
      return await inScope(exec, deps, async () => {
        const ref = args.resource as ResourceRef
        const result = await service.askCredential({
          target: args.target,
          resource: ref.id,
          ...(ref.namespace === undefined ? {} : { namespace: ref.namespace }),
        })
        if (!result.ok) throw new ToolRefusal(refusalCodeFor(result.code), result.message)
        return { credential: result.value }
      })
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'aishell__targets_run',
    description:
      'Run one operation on a target itself, naming it from the target\u2019s `ops`. Use this for anything that is '
      + 'not on an open channel: listing resources, creating infrastructure, reading the target\u2019s own API. A long '
      + 'operation answers with a job id instead of a result.',
    parameters: {
      target: { type: 'string', description: 'Target label.', required: true },
      op: { type: 'string', description: 'Operation name, from the target\u2019s `ops` in `targets_list`.', required: true },
      args: { type: 'json', description: 'Arguments the operation declares. Omit for one that takes none.' },
      purpose: {
        type: 'string',
        description: PURPOSE_PARAMETER,
        required: true,
      },
    },
    output: {
      schema: { type: 'json' },
      render: asJson,
    },
    async execute(args, exec) {
      return await inScope(exec, deps, async () => {
        await confirmEachWrite(exec, deps, service, args.target, args.op, args.args, 'target', args.purpose)
        return asValue(await service.runTarget(args.target, args.op, args.args, undefined))
      })
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'aishell__targets_exec',
    description:
      'Run one operation on an open channel, naming it from the handle\u2019s `ops`. A protocol-wrapped channel '
      + 'offers the protocol\u2019s operations (`sql`), not the target\u2019s.',
    parameters: {
      handle: { type: 'string', description: 'Handle returned by `targets_connect`.', required: true },
      op: { type: 'string', description: 'Operation name, from the handle\u2019s `ops`.', required: true },
      args: { type: 'json', description: 'Arguments the operation declares. Omit for one that takes none.' },
      purpose: { type: 'string', description: PURPOSE_PARAMETER, required: true },
    },
    output: {
      schema: { type: 'json' },
      render: asJson,
    },
    async execute(args, exec) {
      return await inScope(exec, deps, async () => {
        // **A handle that is gone asks nothing.** `runOnChannel` refuses it with
        // the message the model needs, and a card over a call that is about to
        // be refused is a question about a non-event.
        const target = service.liveHandleTarget(args.handle)
        if (target !== undefined) {
          await confirmEachWrite(exec, deps, service, target, args.op, args.args, 'channel', args.purpose, args.handle)
        }
        return asValue(await service.runOnChannel(args.handle, args.op, args.args, undefined))
      })
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'aishell__targets_close',
    description:
      'Close a channel. Idempotent: closing one that is already gone answers `closed: false` rather than failing.',
    parameters: {
      handle: { type: 'string', description: 'Handle returned by `targets_connect`.', required: true },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          closed: { type: 'boolean', required: true },
          stopped: { type: 'array', required: true, description: 'Background jobs the close ended.', items: { type: 'string' } },
        },
      },
      render: asJson,
    },
    async execute(args, exec) {
      return await inScope(exec, deps, async () => {
        const report = await service.closeChannel(args.handle)
        return { closed: report.closed, stopped: [...report.stopped] }
      })
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'aishell__targets_route',
    description:
      'Say how AI Shell reaches an environment: through hosts, for the resources inside it, or through its own '
      + 'service when that service is private. An environment takes one or the other, never both. It is a change '
      + 'to AI Shell rather than to a system, so the person approves it in the conversation first. '
      // **The rule a caller cannot infer, and the one this tool was failing to state.**
      // A hop is a machine to pass through; the resource named at `targets_connect`
      // is what the channel ends at. Those are different lists, and the difference
      // decides whether the channel can run anything.
      + '**A hop is a machine to pass through, not a path to the resource.** The machine you want to operate '
      + 'on has to be the LAST hop: `targets_connect` on a resource that is not the last hop answers a '
      + 'forwarded channel, which carries bytes for whatever sits behind it and runs nothing on the host it '
      + 'was opened against. So reaching another host through a bastion, and running commands on that host, '
      + 'means `route: [bastion, that host]` — two hops, with the bastion first.',
    parameters: {
      target: { type: 'string', description: 'Target label.', required: true },
      purpose: { type: 'string', description: PURPOSE_PARAMETER, required: true },
      route: {
        type: 'array',
        description:
          'The machines to pass through, in order. Omit or send an empty array to reach the resources '
          + 'directly. The host to operate on belongs at the end of this list — a hop list that stops at a '
          + 'bastion reaches the resources behind it without running anything on the bastion.',
        items: hopParameters,
      },
      serviceRoute: {
        type: 'array',
        description: 'Hops to reach the target’s own service, for a private API. Omit unless that applies.',
        items: hopParameters,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          target: { type: 'string', required: true },
          route: { type: 'array', required: true, items: { type: 'json' } },
          serviceRoute: { type: 'array', required: true, items: { type: 'json' } },
        },
      },
      render: asJson,
    },
    async execute(args, exec) {
      return await inScope(exec, deps, async () => {
        const target = args.target
        const route = (args.route ?? []) as RouteHop[]
        const serviceRoute = (args.serviceRoute ?? []) as RouteHop[]
        // **Ask before writing, and say where the bytes would go.** A route
        // grants no authority, but it decides where a stored credential travels
        // the next time somebody connects, and it outlives the conversation that
        // wrote it. So the card carries the hops themselves, including an
        // `endpoint` override: a person approving a route change without seeing
        // the address has not been asked about the change that actually happens.
        //
        // **An invalid route is refused before the card.** `setRoute` checks the
        // hops — the roster holds each resource, each has a protocol, there is
        // no cycle — and a card raised first would ask a person to approve a
        // change that is about to be rejected anyway. `dryRun` runs every check
        // and writes nothing.
        const checked = await service.setRoute(target, route, serviceRoute, { dryRun: true })
        if (!checked.ok) throw new ToolRefusal(refusalCodeFor(checked.code), checked.message)
        await confirmConfiguration(exec, deps, {
          purpose: args.purpose,
          detail: { en: `Target: ${target}`, zh: `目标：${target}` },
          // **The hops themselves.** A route decides where a stored credential
          // travels on the next connect, so an `endpoint` override is part of
          // the change; the entries carry it without a sentence paraphrasing it.
          args: {
            target,
            ...(route.length === 0 ? {} : { route }),
            ...(serviceRoute.length === 0 ? {} : { serviceRoute }),
          },
        })
        const result = await service.setRoute(target, route, serviceRoute)
        if (!result.ok) throw new ToolRefusal(refusalCodeFor(result.code), result.message)
        return {
          target: result.value.label,
          route: toJson(result.value.route ?? []),
          serviceRoute: toJson(result.value.serviceRoute ?? []),
        }
      })
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'aishell__targets_config',
    description:
      'Write one environment\u2019s own configuration \u2014 whatever the connector behind its kind needs to remember '
      + 'beyond a credential, such as where a deployment keeps its state. '
      + '**The keys are the ones in that target\u2019s `configFields` from `targets_list`**; a key the connector does '
      + 'not declare is refused rather than dropped, so an empty config never stands in for the setting that was '
      + 'meant — read the list instead of guessing a name. '
      + 'A partial object replaces the whole config rather than merging into it. '
      + 'The person approves the change in the conversation before it happens.',
    parameters: {
      target: { type: 'string', description: 'Target label.', required: true },
      purpose: { type: 'string', description: PURPOSE_PARAMETER, required: true },
      config: {
        type: 'json',
        description: 'The fields the connector declares, by the keys in `targets_list`\u2019s `configFields`. '
          + 'A partial object is a full replacement, not a merge.',
        required: true,
      },
    },
    output: {
      schema: { type: 'json' },
      render: asJson,
    },
    async execute(args, exec) {
      return await inScope(exec, deps, async () => {
        const current = service.target(args.target)
        if (current === undefined) {
          throw new ToolRefusal('UNKNOWN_TARGET', `no target is named \`${args.target}\`. List them with \`targets_list\`.`)
        }
        // **What is being replaced is named before it is replaced.** A
        // `config` is a whole value, so a caller that sent one field would erase
        // the others without saying so — and one of those others may be where a
        // deployment's state lives.
        await confirmConfiguration(exec, deps, {
          purpose: args.purpose,
          detail: { en: `Target: ${args.target}`, zh: `目标：${args.target}` },
          // **The whole value, before and after.** A write replaces the config
          // wholesale, so a card that showed only what was sent would describe a
          // change smaller than the one that happens.
          args: { before: current.config ?? null, after: args.config },
        })
        const result = service.setConfig(args.target, args.config)
        if (!result.ok) throw new ToolRefusal(refusalCodeFor(result.code), result.message)
        return asJsonValue(result.value.config ?? null)
      })
    },
  })))

  return disposers
}

/**
 * A readonly array as the canonical value the host accepts.
 *
 * The host's `JsonValue` is a mutable tree; every collection this framework
 * produces is `readonly` by construction, so the widening happens once at the
 * boundary rather than by making the contract mutable.
 */
/**
 * A connector's result as the canonical value the host accepts.
 *
 * `run` and `runOnChannel` answer `unknown` by contract: the value the operation
 * declared, not a shape this framework knows. The host validates it against the
 * operation's own `output` schema, so the widening here is the boundary between
 * "a connector promised this" and "the host will check it".
 */
function asValue(value: unknown): import('@deepseek-ai/dsh-util-values').JsonValue {
  return JSON.parse(JSON.stringify(value ?? null)) as import('@deepseek-ai/dsh-util-values').JsonValue
}

function toJson(value: unknown): import('@deepseek-ai/dsh-util-values').JsonValue[] {
  return JSON.parse(JSON.stringify(value)) as import('@deepseek-ai/dsh-util-values').JsonValue[]
}

/**
 * One arbitrary value as the host's JSON.
 *
 * A connector's configuration is whatever that connector stored, and this file
 * does not know its shape. The round trip through JSON is what makes it the
 * host's value rather than a reference to something a plugin still owns.
 *
 * @param value - a value a connector put in a target's `config`.
 * @returns the same value, as the host's JSON.
 */
function asJsonValue(value: unknown): import('@deepseek-ai/dsh-util-values').JsonValue {
  return JSON.parse(JSON.stringify(value)) as import('@deepseek-ai/dsh-util-values').JsonValue
}

/**
 * The refusal code a service failure becomes on the tool surface.
 *
 * The two vocabularies exist because the service answers through the host's RPC
 * envelope and the tools answer through `HarnessError`. They name the same
 * failures; the tool surface re-spells them so the model sees one convention.
 */
function refusalCodeFor(code: import('./service.ts').ServiceFailureCode): import('./refusal.ts').ToolRefusalCode {
  switch (code) {
    case 'unknown-target': return 'UNKNOWN_TARGET'
    case 'label-taken': return 'LABEL_TAKEN'
    case 'write-failed': return 'CREDENTIAL_WRITE_FAILED'
    case 'enrollment-failed': return 'NO_ENROLLMENT'
    // **A cancel is the person's decision, not a broken credential.** Mapping it
    // to NO_CREDENTIAL told the model "there is no credential" about a form
    // somebody closed on purpose, and the model's next move — fetch one — is the
    // same call the person just declined.
    case 'cancelled': return 'CANCELLED'
    case 'route-hop': return 'ROUTE_HOP'
    case 'route-resource': return 'ROUTE_RESOURCE'
    case 'route-protocol': return 'ROUTE_PROTOCOL'
    case 'route-cycle': return 'ROUTE_CYCLE'
    case 'service-route': return 'SERVICE_ROUTE'
  }
}