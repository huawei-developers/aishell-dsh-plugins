/**
 * The service: connector registration, targets, channels, and the gate.
 *
 * ## What it owns and what it delegates
 *
 * It owns identity (which handle, which target), authority (may this session do
 * this), and lifetime (when a channel closes). It delegates everything else: what
 * a target *is* belongs to a connector, and how to reach a resource belongs to a
 * route that a person configured.
 *
 * ## The one decision it makes about reachability
 *
 * `openChannel` walks `serviceRoute` before `route`, and **exactly one of them is
 * non-empty** — a target's resources are reachable either through this host and
 * `route`, or through its service and `serviceRoute`. A target that needed both
 * would be saying its resources sit behind something other than its service,
 * which no connector here can carry.
 *
 * ## Configuration is not session-scoped; execution is
 *
 * Adding a target, filing a credential and writing a route act on AI Shell.
 * Running an operation reads the session. **`writable` answers the second
 * question and nothing else**: it says whether this conversation may change a
 * real system, and it has no bearing on whether the conversation's agent may
 * reshape the registry or point a route somewhere. Those are decisions the
 * person makes, one at a time, and the tool surface is where they are asked.
 * The service methods stay ungated so a *person* acting from the configuration
 * page is never refused by a permission that describes a different act.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/service
 */

import type { Duplex } from 'node:stream'
import type {
  ConfigField,
  Connector,
  ConnectorChannel,
  ConnectorSummary,
  CredentialState,
  DiscoveredAuth,
  Enrollment,
  Endpoint,
  JobWriter,
  RunContext,
  OpSpec,
  Permission,
  ProbeResult,
  ResourceRecord,
  ResourceRef,
  RouteHop,
  TargetRecord,
} from './types.ts'
import { permitsWrite } from './types.ts'
import { isToolRefusal, ToolRefusal } from './refusal.ts'
import type { MountedConnector } from './resolve.ts'
import type { BackgroundWork } from './jobs.ts'
import type { BackgroundHooks } from './types.ts'
import { configFieldsOf, summarize } from './resolve.ts'
import { HandleRegistry, type Handle } from './registry.ts'
import { HandleBusy, HANDLE_LOCK_WAIT_MS, withHandleLock, withLifecycleLock, withTargetLock } from './locks.ts'
import type { Recorder } from './record.ts'
import { closeWalked, connectorNeedsCredential, walkRoute, type WalkDeps } from './walk.ts'
import { identifyStream } from './identify.ts'
import { currentScope } from './call.ts'

/** One resource's credential scope, as the store spells it. */
export interface CredentialScope {
  readonly target: string
  readonly resource?: string
  readonly namespace?: string
}

/**
 * What the service needs from its surroundings.
 *
 * Injected rather than reached for, so the service can be driven by a test with a
 * map where production passes a keyring.
 */
export interface ServiceDeps {
  /** The credential stored for a scope, or undefined when there is none. */
  readCredential(scope: CredentialScope): unknown
  /** Write one, reporting whether the store accepted it. */
  writeCredential(scope: CredentialScope, value: unknown): boolean
  /** Remove one. */
  deleteCredential(scope: CredentialScope): void
  /** Persist and read AI Shell's targets. */
  store: TargetStore
  /** Run one OAuth enrollment, or undefined when no login implementation is
   *  mounted. The flow belongs to the login, not here: this framework names which
   *  declaration to carry out and has no opinion about the provider. */
  oauth?(enrollment: Extract<import('./types.ts').Enrollment, { method: 'oauth' }>): Promise<unknown>
  /**
   * Ask a person to fill a connector-declared form.
   *
   * Present when a credential UI is mounted. Absent means no form can appear —
   * a headless AI Shell — which the caller reports rather than hides: the
   * alternative is a tool waiting for a person who has no surface to answer on.
   */
  askCredentialForm?: {
    /**
     * Put the form on screen, and return once it is there.
     *
     * **The promise settles when the person answers, and nothing awaits it** —
     * a click that waited holds an HTTP connection until they finish typing, and
     * repeated clicks exhaust the browser's per-origin pool.
     */
    open(request: {
      readonly sessionId: string
      readonly title: string
      readonly schema: unknown
      /**
       * Which fields each choice hides, when the form asks one of two ways in.
       *
       * The connector's declaration rather than the form's: a schema describes
       * one node at a time, so the link between a picker's value and the fields
       * it makes unnecessary has nowhere else to live.
       */
      readonly hidesWhen?: Readonly<Record<string, readonly string[]>>
      /**
       * Why the last answer to this form was refused, when it was.
       *
       * **A reopened form carries the reason it is open again.** The connector's
       * `parse` is what decides whether an answer is a credential, and it can
       * refuse one; the refusal is only useful against the fields that produced
       * it, so it travels back with the form rather than to a transcript nobody
       * is reading while a card is on screen.
       */
      readonly error?: string
      readonly signal?: AbortSignal
    }): Promise<CredentialFormAnswer>
    /**
     * Bring the open form back to the front.
     *
     * **A repeated request is a person asking to see the card again**, not a
     * request for a second one — so this focuses what is already on screen
     * instead of starting another collection. Without it a second click did
     * nothing at all, which is the behaviour a modern UI must not have.
     */
    reveal(sessionId: string): void
  }
  /**
   * Start one background operation on the host's job registry.
   *
   * Absent when AI Shell has no registry — a plugin that declared
   * `background: true` then answers a refusal rather than running synchronously,
   * because a call that returns its result after minutes is a different contract
   * than the one it promised.
   */
  jobs?(work: BackgroundWork): string
  /**
   * Whether the host holds a session with this id, live or persisted.
   *
   * Read by the browser's fence so a page cannot act for a conversation
   * that does not exist. **Live alone is not enough**: the shipped
   * `SessionStore` holds only sessions this process has opened, so a restored
   * conversation would be refused until it is resumed — which happens *after*
   * the page has already drawn its panel. The host's durable corpus
   * (`ctx.sessionQuery`) is the lookup that answers for both.
   *
   * Absent when the host offers neither, in which case the named session is
   * taken as given: refusing every name would make the panel unusable wherever
   * no session service is mounted.
   */
  hasSession?(id: string): Promise<boolean> | boolean
  /**
   * The session's effective directory, absolute, when the host can resolve one.
   *
   * Present so an operation whose argument is a relative path has something to
   * anchor it at, which is the session — the same anchor every filesystem tool
   * in the host uses. Absent in an AI Shell with no working-directory service;
   * a connector that needs one then refuses rather than guessing `cwd`.
   */
  workingDirectory?(): Promise<string | undefined>
}

/** What a person did with a form. */
export type CredentialFormAnswer =
  | { readonly kind: 'submitted'; readonly value: Record<string, unknown> }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'unavailable' }

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Ask composed answerers for one filled credential form. Emitted by this
     * package, answered by whichever credential UI AI Shell mounted.
     *
     * Declared here rather than imported from `aishell-credentials`: the two
     * packages do not import each other, and this declaration is the whole
     * interface between them. An AI Shell with no answerer reaches the end of
     * the chain and answers `unavailable`, which the caller reports.
     *
     * **Waterfall**, so an answerer that declines can delegate.
     *
     * @mode waterfall
     */
    'aishell/credential-request'(
      request: {
        readonly sessionId: string
        readonly title: string
        readonly schema: unknown
        readonly signal?: AbortSignal
      },
      next: () => Promise<CredentialFormAnswer>,
    ): Promise<CredentialFormAnswer>
    /**
     * Bring the credential form back to the front.
     *
     * **A repeated request is a person asking to see the card again.** The
     * answerer holds the card, so it is the only party that can focus it; the
     * framework emits this instead of opening a second collection.
     *
     * An AI Shell with no answerer simply has nobody to tell, and that is not an
     * error — the same absence the request itself handles.
     *
     * @mode emit
     */
    'aishell/credential-reveal'(request: { readonly sessionId: string }): void
  }
}

/** What removing one target took with it. */
export interface RemovalReport {
  readonly target: string
  /** The resources whose credentials went with it — the passwords nobody can
   *  recover afterwards. */
  readonly removedResources: readonly {
    readonly kind: string
    readonly id: string
    readonly namespace?: string
  }[]
}

/** AI Shell's configured targets, persisted by the host's own storage. */
export interface TargetStore {
  all(): readonly TargetRecord[]
  get(label: string): TargetRecord | undefined
  put(record: TargetRecord): void
  remove(label: string): void
  /** The resources a target has reached, keyed by `(kind, namespace, id)`. */
  roster(label: string): readonly ResourceRecord[]
  /** Merge one record, on `(kind, namespace, id)`. */
  file(label: string, record: ResourceRecord): void
  removeResource(label: string, kind: string, id: string, namespace?: string): void
}

/** What a caller gets back from one channel. */
export interface Connection {
  readonly handle: string
  readonly ops: readonly OpSpec[]
  /**
   * What identification did, when the roster entry named no protocol.
   *
   * **Absent means nothing was asked**, because the roster already said what
   * speaks there. Present means the framework opened a channel per candidate and
   * listened, and this is what each one answered.
   *
   * **A caller has to be able to tell "the port answered nobody" from "the
   * channel never opened".** The two have opposite remedies — install a
   * connector, or fix the route — and a channel that offers only the transport's
   * own operations looks identical either way. Measured on a real cluster: four
   * rounds of guessing went by because every failure looked the same.
   */
  readonly identification?: {
    /** The protocol that was settled on, when one was. */
    readonly protocol?: string
    /** Each probe, in the order asked: what it answered and how long it took. */
    readonly attempts: readonly { readonly protocol: string; readonly outcome: string; readonly elapsedMs: number }[]
  }
}

/** One hop a removal took out of a route. */
export interface RemovedHop {
  /** The target whose route lost the hop. */
  readonly target: string
  /** Which of its two faces the hop was written on. */
  readonly field: 'route' | 'serviceRoute'
  /** The resource that had been named, as `kind/id`, for a caller to report. */
  readonly resource: string
}

/**
 * What removing one roster entry took with it.
 *
 * **The hops are reported, not counted**, because the person confirming the
 * removal is told which routes stop working and has to be able to check that
 * list. A bare `2` is a number they cannot act on.
 */
export interface ResourceRemoval {
  readonly removed: boolean
  readonly hops: readonly RemovedHop[]
  /** Whether a credential was filed under the scope and is now deleted. */
  readonly credential: boolean
}

/** A target as a surface reads it. */
export interface TargetSummary extends TargetRecord {
  /**
   * What this conversation may do to it.
   *
   * **The tier, not a boolean**, because two of the three tiers permit writes and
   * differ only in whether each one is confirmed first. A boolean would render
   * the middle tier as the right-hand one and lose the distinction that made it
   * worth having.
   */
  readonly permission: Permission
  /** `permission !== 'readOnly'`, kept because most readers ask only this. */
  readonly writable: boolean
  /** Whether a mounted connector serves `kind`. */
  readonly served: boolean
  readonly credential: CredentialState
  readonly resources: readonly ResourceRecord[]
  /**
   * Which of `resources` have a credential filed, keyed by `kind/namespace/id`.
   *
   * **Computed here, once, rather than by the reader per row.** A resource's
   * state is "is there a value under its scope", and every one of those is a
   * credential-store read — a keyring round trip on macOS, and an
   * `existsSync` + decrypt of the whole file on the fallback backend. A surface
   * that asked per row would pay that on every redraw, and every redraw follows
   * an event.
   *
   * A resource a connector issued a credential for has one, so it reads
   * `unverified`; one a person filled in reads the same. **A protocol connector
   * declares no `probe`**, so nothing more can honestly be said about either:
   * whether the value works is decided when a channel opens, not by a field.
   */
  readonly resourceCredential: Readonly<Record<string, CredentialState>>
  readonly route: readonly RouteHop[]
  readonly serviceRoute: readonly RouteHop[]
  /** Protocol kinds an installed connector could wrap a channel with. */
  readonly protocols: readonly string[]
  /** The whole catalog for this kind, not the subset this session may run. */
  readonly ops: readonly OpSpec[]
  /**
   * The settings this target's connector accepts, when it declares any.
   *
   * **The field names, not the serialized schema.** `configSchema` is a
   * `{ uid, refs }` envelope a surface rehydrates; it is the right shape for a
   * form and the wrong one for a caller reading JSON. A model told to set a
   * setting has to know what to call it, and `targets_config` takes a free
   * object — without this list the only way to learn a key is to guess, and a
   * guess that is accepted is stored as an empty config.
   *
   * Absent when the connector declares no configuration, which is what makes
   * `targets_config` refusable for such a target.
   */
  readonly configFields?: readonly ConfigField[]
}

/** A refusal a caller of the service can render, rather than a thrown error. */
export type ServiceFailureCode =
  | 'unknown-target'
  | 'label-taken'
  | 'write-failed'
  | 'enrollment-failed'
  /**
   * The person closed the form without answering.
   *
   * **Not a failure**, and it must not be reported as one: nothing was wrong,
   * the request was declined. A surface that renders it as an error tells a
   * person their own action went wrong, which is what this code exists to stop —
   * and a caller that wants to retry has to tell "declined" from "broke".
   */
  | 'cancelled'
  | 'route-hop'
  | 'route-resource'
  | 'route-protocol'
  | 'route-cycle'
  | 'service-route'

export type ServiceOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: ServiceFailureCode; readonly message: string }

const ok = <T>(value: T): ServiceOutcome<T> => ({ ok: true, value })
const fail = <T>(code: ServiceFailureCode, message: string): ServiceOutcome<T> => ({ ok: false, code, message })

/** Whether a value an operation returned describes one resource. */
function isResourceRecord(value: unknown): value is ResourceRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const raw = value as { kind?: unknown; id?: unknown }
  // `protocol` and `endpoint` are optional, so the identity fields are the test:
  // anything carrying both is something this framework can file.
  return typeof raw.kind === 'string' && typeof raw.id === 'string'
}

/** Whether a background operation returned hooks instead of a result. */
function isBackgroundHooks(value: unknown): value is BackgroundHooks {
  if (typeof value !== 'object' || value === null) return false
  const raw = value as { cancel?: unknown; done?: unknown }
  return typeof raw.cancel === 'function' && raw.done instanceof Promise
}

/** The scope a resource's credential is filed under. */
function scopeOf(target: string, resource: ResourceRef): CredentialScope {
  return {
    target,
    resource: resource.id,
    ...(resource.namespace === undefined ? {} : { namespace: resource.namespace }),
  }
}

/** The key a roster entry merges on: a pod name alone is not unique. */
function rosterKey(record: { kind: string; namespace?: string; id: string }): string {
  return `${record.kind}/${record.namespace ?? ''}/${record.id}`
}

export class ConnectorsService {
  private readonly mounted: MountedConnector[] = []
  private readonly registry: HandleRegistry
  private readonly deps: ServiceDeps
  private counter = 0
  /**
   * Per-session authority: what each conversation may do to each target.
   *
   * ## The model
   *
   * **Authority is held over the pair `(session, target)`.** A session begins at
   * the **posture** the AIShell instance declares (`Config.startupPosture`), so an AI
   * Shell configured `autonomousWrite` does not make a person set every target by
   * hand; the default is read-only, which is the safe direction to fail.
   *
   * A pair that leaves the posture gets an entry here, and the entry is the whole
   * answer — there is no "granted except" arithmetic to get wrong. Removing the
   * entry is how a pair returns to the posture, which is what `setWritable` does
   * when it is handed the posture's own value.
   *
   * The map is sparse on purpose: most pairs sit at the posture and are absent.
   */
  private readonly permissions = new Map<string, Map<string, Permission>>()
  /** The posture a session starts at, from the AIShell instance's configuration. */
  private readonly startupPosture: Permission
  /** The trail and the event bus, once the plugin has supplied one. */
  private recorder: Recorder | undefined
  /**
   * Credentials whose form is open and whose answer is not in yet.
   *
   * Keyed by scope so a repeated open joins the collection already running: N
   * clicks one form, one parse, one write.
   *
   * **The value is the session that started it**, not a flag. A credential is
   * environment-wide, so any conversation may ask for the same scope — and the
   * second asker has no card of its own. Bringing the card forward without
   * naming whose it is would raise a form in the wrong conversation: measured,
   * two tabs on one target each pressed "Add credential" and the second one's
   * `reveal` addressed a conversation holding nothing.
   */
  private readonly collecting = new Map<string, string>()
  /**
   * The busy stream a Remote subscriber reads, once the plugin has supplied one.
   *
   * A setter for the same reason `recorder` is one: the service is built before
   * the plugin has a context to register services on, and a test builds it with
   * no stream at all.
   */
  /**
   * Background operations still running, by job id, and how to stop one.
   *
   * **A target removal has to stop the work filed under it before it deletes
   * anything.** Deleting first would leave a `terraform apply` building
   * a network under a credential that no longer exists: the run then fails with
   * an authentication error, and the trail says the key was bad when the truth
   * is that somebody removed the target.
   *
   * The registry exposes `kill`, but this framework does not hold the ids — the
   * model does, through `job_output` — so the map is kept here, written when a
   * job starts and dropped when it settles.
   *
   * **`done` is the job's own settlement, not the registry's `wait`.** A teardown
   * wait takes no deadline — a number would be a guess — and the registry's `wait`
   * requires one; the promise the work already returns is a definite event and
   * needs no bound. `done` never rejects, so awaiting it in a
   * removal cannot fail that removal.
   */
  /**
   * Targets currently occupied by a tool call, and the conversation that asked.
   *
   * Keyed by `(session, target)` because two conversations may work on one
   * target at once, and a set of labels alone would let one conversation's busy
   * state vanish when the other's operation ended.
   * Entries are added on `busy: true` and removed on `busy: false`, which the
   * framework emits on every path.
   */
  private readonly busy = new Map<string, { readonly session: string; readonly target: string }>()
  private readonly jobsByTarget = new Map<string, {
    readonly target: string
    readonly session: string
    readonly kill: () => void
    readonly done: Promise<void>
  }>()

  constructor(
    deps: ServiceDeps,
    registry: HandleRegistry = new HandleRegistry(),
    startupPosture: Permission = 'readOnly',
  ) {
    this.deps = deps
    this.registry = registry
    this.startupPosture = startupPosture
  }

  /**
   * Attach the recorder once the plugin has a context to emit on.
   *
   * A setter rather than a constructor argument because the service is built
   * before the plugin has finished reading the context, and because a test
   * builds the service with no context at all — in which case nothing is
   * recorded, which is what a headless AIShell instance is.
   */
  attachRecorder(recorder: Recorder): void {
    this.recorder = recorder
  }

  /**
   * The session the call in hand belongs to, as this service's own answer.
   *
   * **One read, one place.** Every method that needs a session goes through
   * here, so the rule "this call runs under the session its caller established"
   * is stated once rather than repeated at ten call sites.
   *
   * A call-bearing method that runs with no scope is a bug in *this* package —
   * not a caller's request — so it refuses rather than inventing a session.
   * Inventing one would let a call run on an authority nobody granted, and the
   * failure would be invisible — the call succeeds, on the wrong authority.
   * The two callers that legitimately have no scope are a sweep and a job
   * settling, and neither asks this.
   */
  private session(): string {
    const session = currentScope()?.session
    if (session === undefined) {
      throw new ToolRefusal(
        'HANDLE_NOT_FOUND',
        'this call arrived without a conversation. A tool call carries one from its agent, and a browser call '
        + 'names one; a call that has neither cannot be authorized.',
      )
    }
    return session
  }

  /**
   * Whether the host holds a session with this id.
   *
   * **A named session is checked, not trusted.** A browser call carries a
   * session in its payload and nothing else identifies one, so a page could name
   * a conversation that does not exist. Acting for it would read
   * `writable: false` and draw a working-looking refusal over a broken request.
   *
   * Absent when the host offers no session store — a test harness, or an
   * AIShell instance whose sessions are not enumerable — in which case the named
   * session is taken as given. That is the weaker check, and it is the only one
   * available: refusing every named session would make the panel unusable
   * wherever the store is not mounted.
   */
  async hasSession(id: string): Promise<boolean> {
    if (this.deps.hasSession === undefined) return true
    return await this.deps.hasSession(id)
  }

  // ── Registration ─────────────────────────────────────────────────────────

  /**
   * Mount one connector.
   *
   * The returned disposer unmounts it, and unmounting runs the teardown rule:
   * its jobs are stopped and awaited before every handle whose target has that
   * kind is closed. A target whose connector is gone cannot be operated, so
   * leaving its channels open would only delay the failure.
   */
  /**
   * Mount one connector.
   *
   * **One connector per kind, and one per protocol.** Two connectors serving the
   * same kind would make the target's operations depend on mount order — the first
   * wins, silently, and the second appears in the list while serving nothing. A
   * duplicate is a misconfiguration, and it fails here rather than at a call whose
   * message could not name the cause.
   *
   * A connector may hold both a `kind` and a `protocol` (a cluster is a target type
   * and a transport), so the two claims are checked separately.
   */
  registerConnector(connector: Connector<unknown>): () => void {
    this.assertUnique(connector)
    this.counter += 1
    const id = `${connector.kind ?? connector.protocol ?? 'connector'}#${this.counter}`
    const mounted: MountedConnector = { id, connector }
    this.mounted.push(mounted)
    // **Unmounting is one of the five teardown paths, so it is awaited like the
    // others.** The disposer returned here is a Cordis effect: returning a
    // promise is what makes the framework wait for the closes before the next
    // generation of this connector mounts. `void`-ing it let a reload leave every
    // handle of that kind alive until its TTL.
    //
    // **A protocol-only connector closes its channels too.** The old early return
    // on `kind === undefined` meant unloading `aishell-mysql` or `aishell-ssh`
    // closed nothing at all: those handles hold a session on a socket that the
    // unloaded connector is the only code able to speak to.
    return async () => {
      const at = this.mounted.indexOf(mounted)
      if (at >= 0) this.mounted.splice(at, 1)
      const kind = connector.kind
      const protocol = connector.protocol
      if (kind === undefined && protocol === undefined) return
      // A handle's protocol is the roster entry's, not a field on the handle: the
      // resource ref carries `kind`/`id`/`namespace`, and the protocol was
      // resolved when the channel opened. Looking it up here is what lets a
      // protocol-only connector's unmount reach the sessions it spoke for.
      const protocolOf = (handle: Handle): string | undefined =>
        this.deps.store.roster(handle.target)
          .find(r => r.kind === handle.resource.kind && r.id === handle.resource.id
            && r.namespace === handle.resource.namespace)?.protocol
      await this.registry.closeWhere(handle =>
        (kind !== undefined && this.kindOf(handle.target) === kind)
        || (protocol !== undefined && protocolOf(handle) === protocol),
      'connector-unmounted')
    }
  }

  /** Refuse a connector whose kind or protocol another one already claims. */
  private assertUnique(connector: Connector<unknown>): void {
    if (connector.kind !== undefined) {
      const taken = this.mounted.find(m => m.connector.kind === connector.kind)
      if (taken !== undefined) {
        throw new ToolRefusal(
          'CONNECTOR_NOT_INSTALLED',
          `kind \`${connector.kind}\` is already served by \`${taken.id}\`. Only one connector may serve a kind, `
          + 'because a target has to have one answer for what it can do.',
        )
      }
    }
    if (connector.protocol !== undefined) {
      const taken = this.mounted.find(m => m.connector.protocol === connector.protocol)
      if (taken !== undefined) {
        throw new ToolRefusal(
          'CONNECTOR_NOT_INSTALLED',
          `protocol \`${connector.protocol}\` is already served by \`${taken.id}\`; a hop can only be spoken to one way.`,
        )
      }
    }
  }

  listConnectors(): ConnectorSummary[] {
    return this.mounted.map(summarize)
  }

  /** The connector serving a target kind, when one is mounted. */
  private connectorOf(kind: string): Connector<unknown> | undefined {
    return this.mounted.find(m => m.connector.kind === kind)?.connector
  }

  /** The kind of a target, or undefined when it does not exist. */
  private kindOf(label: string): string | undefined {
    return this.deps.store.get(label)?.kind
  }

  // ── Targets ──────────────────────────────────────────────────────────────

  listTargets(): TargetSummary[] {
    return this.deps.store.all().map(record => this.summarizeTarget(record))
  }

  /**
   * One target's record, without the derived fields a surface draws.
   *
   * The tool surface needs this for a question it must ask *before* acting:
   * `targets_remove` shows the person which resource credentials go with the
   * removal, and that list has to be the roster as it stands when the card
   * appears — reading it after the change would describe something that no
   * longer exists.
   *
   * @param label - the target's label.
   * @returns the stored record, or `undefined` when no target holds the label.
   */
  target(label: string): TargetRecord | undefined {
    return this.deps.store.get(label)
  }

  /**
   * One target as a surface reads it.
   *
   * **`writable` is answered only when there is a conversation to answer for.**
   * The configuration page draws the registry without one — the `main` slot is
   * `scope: 'root'` — and the honest value there is `false`, not a refusal: a
   * page that is not acting for any conversation has no authority to report, and
   * inventing one would be a row claiming something about a conversation it
   * cannot see. Authority is held over the pair `(session, target)`, and with no
   * session there is no pair to report.
   */
  private summarizeTarget(record: TargetRecord): TargetSummary {
    const connector = this.connectorOf(record.kind)
    const resources = this.deps.store.roster(record.label)
    // **One pass over the roster, one store read per entry, here.** The reader
    // draws a state per row and re-reads after every event; asking it to work
    // each one out would repeat the whole file decryption (or keyring round
    // trip) once per resource on every redraw.
    const resourceCredential: Record<string, CredentialState> = {}
    for (const resource of resources) {
      resourceCredential[rosterKey(resource)] = this.deps.readCredential({
        target: record.label,
        resource: resource.id,
        ...(resource.namespace === undefined ? {} : { namespace: resource.namespace }),
      }) === undefined
        ? 'absent'
        : 'unverified'
    }
    return {
      ...record,
      // With no conversation there is no pair to report, so the safe tier is the
      // honest one — the same reason `writable` was false there.
      permission: currentScope()?.session === undefined ? 'readOnly' : this.permission(record.label),
      writable: currentScope()?.session === undefined ? false : this.writable(record.label),
      served: connector !== undefined,
      // Derived on every read rather than stored: what the store holds plus what
      // the last probe found. `probe` rides on the record, so it arrives already.
      credential: this.credentialStateOf(record.label),
      resources,
      resourceCredential,
      route: record.route ?? [],
      serviceRoute: record.serviceRoute ?? [],
      protocols: this.mounted
        .filter(m => m.connector.connectStream !== undefined && m.connector.protocol !== undefined)
        .map(m => m.connector.protocol as string),
      ops: connector?.targetOps ?? [],
      // **The settings this connector accepts, named.** `targets_config` takes a
      // free object, so without this list a caller has to guess a key — and a
      // guess the connector does not recognize is stored as an empty config,
      // which reads as "saved" and changes nothing.
      ...(connector?.config === undefined ? {} : { configFields: configFieldsOf(connector.config.schema) }),
    }
  }

  /**
   * Write a target's record.
   *
   * Metadata only: the credential travels through `setCredential`, so a caller
   * editing a description cannot erase the authentication by omitting it.
   *
   * **Everything a credential wrote is preserved.** The credential is written
   * first and its identity second, and a later metadata edit undoes neither: the
   * `identity` and the `probe` are carried over, so a verified target stays
   * verified and its row keeps the line that names the key.
   *
   * An existing label is replaced unless `create` asks otherwise, in which case a
   * label another target already holds answers `label-taken`. A caller that could
   * not tell the two behaviours apart would have to read first and race every writer.
   *
   * **Not gated by `writable`, deliberately:** this acts on AI Shell, and
   * adding an account is the person's act. The model's route to it —
   * `aishell__targets_add` — is gated at the tool instead, which is where the
   * agent's authority is the question being asked.
   *
   * **No `await` anywhere in this method, and that is load-bearing.** The read
   * below, the merge, and the `put` are one read-modify-write over a whole-file
   * index. Node's single thread cannot interleave them, which is what keeps a
   * description edit from overwriting a credential's `identity` written by a
   * call that started a moment earlier. An `await` inserted between `get` and
   * `put` would silently reintroduce that loss, so this note exists to make the
   * next edit notice it.
   */
  setTarget(record: TargetRecord, options?: { readonly create?: boolean }): ServiceOutcome<TargetRecord> {
    const existing = this.deps.store.get(record.label)
    if (options?.create === true && existing !== undefined) {
      return fail('label-taken', `another target already uses the label \`${record.label}\``)
    }

    // **A route is not this method's to write.** It is written through `setRoute`
    // because that is where it is checked — hop shape, cycles, the "at most one
    // route" rule. Spreading `record` let a caller hand a route to `setTarget`
    // and skip every one of those checks, which is exactly what this comment has
    // always said must not happen; the spread was doing it anyway.
    //
    // `identity` and `probe` are the credential's, not the record's: carrying them
    // over is what keeps a metadata edit from reporting a stored key as absent.
    const { route: _route, serviceRoute: _serviceRoute, ...metadata } = record
    this.deps.store.put({
      ...metadata,
      ...(existing?.route === undefined ? {} : { route: existing.route }),
      ...(existing?.serviceRoute === undefined ? {} : { serviceRoute: existing.serviceRoute }),
      ...(existing?.identity === undefined ? {} : { identity: existing.identity }),
      ...(existing?.probe === undefined ? {} : { probe: existing.probe }),
      // **An edit that says nothing keeps what the target had.** `config` is
      // opaque here, so a caller updating a description has no way to restate
      // it — and dropping it would erase a deployment's state location because
      // somebody fixed a typo in the label's description.
      ...(record.config === undefined && existing?.config !== undefined
        ? { config: existing.config }
        : {}),
    })
    // **Only a new target is announced.** A change is `added`, `removed` or
    // `routed` and nothing else, so editing a description is not one; inventing
    // a fourth would grow the vocabulary every time the row gains a field. A
    // window that needs the new text re-reads `targets_list`.
    if (existing === undefined) this.recorder?.targetChanged(record.label, record.kind, 'added')
    return ok(record)
  }

  /**
   * Record that one target became busy, and announce it.
   *
   * **One writer for both readers.** The set a poll answers from and the event a
   * stream carries describe the same fact, so they are written here together —
   * a caller that updated one and forgot the other would make the two disagree,
   * and the panel would show a row as idle while a stream said otherwise.
   *
   * @param input - the target, the operation, and the direction.
   */
  private announceBusy(input: {
    readonly target: string
    readonly op: string
    readonly readOnly: boolean
    readonly busy: boolean
    readonly handle?: string
    readonly session?: string
  }): void {
    const session = input.session ?? currentScope()?.session
    if (session !== undefined) {
      const key = `${session}\u0000${input.target}`
      if (input.busy) this.busy.set(key, { session, target: input.target })
      else this.busy.delete(key)
    }
    // **One write, two readers.** The poll set answers `busyTargets` and the
    // recorder answers the stream — and the recorder's stream *is* the
    // `BusyStream`, through `recorderFace()`. Emitting here as well sent every
    // transition down the same channel twice: the Set made the panel's answer
    // right, but the 64-frame queue was consumed at double rate, which is the
    // overflow that ends a subscriber.
    this.recorder?.targetBusy(input)
  }

  /**
   * The targets a tool call is occupying right now.
   *
   * **The answer is the `target-busy` facts, kept here because a surface cannot
   * hold a stream for them.** A browser's per-origin connection pool is finite, and a
   * stream takes one for its whole life; the panel needs this answer once every
   * couple of seconds, not a push, and a poll costs a 20 ms request.
   *
   * @param session - the conversation to answer for, when there is one. Absent
   *                  answers across every conversation, which is what a
   *                  configuration surface with no conversation wants.
   * @returns the labels that are busy, in no particular order.
   */
  busyTargets(session?: string): ReadonlySet<string> {
    const labels: string[] = []
    // `.values()`: iterating the map yields [key, value] pairs, and the key is a
    // composite the reader has no use for.
    for (const entry of this.busy.values()) {
      if (session !== undefined && entry.session !== session) continue
      labels.push(entry.target)
    }
    return new Set(labels)
  }

  /**
   * Remember a background job, and forget it when it settles.
   *
   * The map is the only thing a target removal can reach the work through: the
   * registry takes a job id and this framework never keeps one on the model's
   * behalf. `done` is attached rather than created, so the removal awaits the
   * same promise the registry does — one settlement, observed by whoever needs it.
   *
   * The entry is dropped on a settlement **and** on a rejection, because a job
   * that failed is no longer anything to stop.
   */
  private recordJob(
    id: string,
    target: string,
    session: string,
    kill: () => void,
    done: Promise<unknown>,
  ): void {
    this.jobsByTarget.set(id, {
      target,
      session,
      kill,
      done: done.then(
        () => { this.jobsByTarget.delete(id) },
        () => { this.jobsByTarget.delete(id) },
      ),
    })
  }

  /**
   * Remove a target, everything filed under it, and every handle pointing at it.
   *
   * **Work in flight finishes first.** A channel torn out from under a running
   * operation fails it with an error about the pipe rather than about its work;
   * deleting the credential first is worse still, because the operation's next
   * step re-reads the store and fails authentically. Either way the trail would
   * say the credential was bad when the truth is that somebody removed the target.
   *
   * Then credentials, then the index. A failure between the two leaves a target
   * with no credential — visible and repairable — rather than a credential nothing
   * points at, which is not.
   */
  async removeTarget(label: string): Promise<RemovalReport | undefined> {
    // **The removal holds the lifecycle lock for its whole length**, which is what
    // makes "delete a target" atomic against "open a channel to it": a dial that
    // started before this call cannot insert a handle after `closeWhere` has
    // taken its inventory. The wait is the job's own settlement, and a job that
    // will not stop was going to block this call anyway.
    return await withLifecycleLock(label, async () => await this.removeTargetLocked(label))
  }

  /** The body of `removeTarget`, already holding the target's lifecycle lock. */
  private async removeTargetLocked(label: string): Promise<RemovalReport | undefined> {
    const record = this.deps.store.get(label)
    if (record === undefined) return undefined

    // **Its background work is stopped first, and awaited.** A `terraform apply`
    // still running here would otherwise keep building under a key this call is
    // about to delete, fail with the API's authentication error, and write a
    // trail entry blaming the credential.
    //
    // Stopping means asking, not waiting out a clock: the cancel hook
    // aborts the signal the work watches, and the wait below is for the job to
    // settle. A job whose connector has no cancel path is awaited the same way —
    // it cannot outlive the target it was started for.
    // **Loop until nothing is left, not over one snapshot.** A copy taken before
    // the waits misses a job started *during* them — the operation still holds the
    // target, and the credentials this call deletes next are what it is about to
    // authenticate with. A job stopped and awaited leaves the window open for the
    // one queued behind it, which then runs on a target whose key no longer
    // exists.
    for (;;) {
      const running = [...this.jobsByTarget.values()].filter(job => job.target === label)
      if (running.length === 0) break
      for (const job of running) {
        job.kill()
        // Awaited on the work's own settlement — a definite event, no clock.
        // One job at a time, for the same reason every other teardown path is
        // sequential.
        // oxlint-disable-next-line no-await-in-loop -- see above
        await job.done
      }
    }

    await this.registry.closeWhere(handle => handle.target === label, 'target-removed')

    // What goes with the target, named before it goes: these are passwords
    // somebody typed in, and no listing can find them once the target is gone.
    // A caller that only reported "removed" would let a person delete five
    // credentials believing they had deleted one account.
    const resources = this.deps.store.roster(label).map(r => ({
      kind: r.kind,
      id: r.id,
      ...(r.namespace === undefined ? {} : { namespace: r.namespace }),
    }))

    for (const resource of this.deps.store.roster(label)) {
      this.deps.deleteCredential({
        target: label,
        resource: resource.id,
        ...(resource.namespace === undefined ? {} : { namespace: resource.namespace }),
      })
    }
    this.deps.deleteCredential({ target: label })
    this.deps.store.remove(label)
    // **Every session's entry for it goes too.** An entry is about a target that
    // exists; leaving one behind would make a later target that took the same
    // label arrive already writable, which nobody set.
    for (const [session, byTarget] of this.permissions) {
      if (byTarget.delete(label) && byTarget.size === 0) this.permissions.delete(session)
    }
    this.recorder?.targetChanged(label, record.kind, 'removed')
    return { target: label, removedResources: resources }
  }

  // ── Configuration ────────────────────────────────────────────────────────

  /**
   * Write one target's own configuration.
   *
   * **The connector validates; this method stores.** What the fields mean is the
   * connector's business, so the shape check runs there and a refusal comes back
   * as the sentence a person reads against the field. A framework that validated
   * one would have to know every kind's settings.
   *
   * **Not gated by `writable`**, for the same reason `setTarget` is not: this is
   * a change to AI Shell. A model reaches it through a tool, and that tool asks
   * the person first.
   *
   * @param target - the target whose configuration is being written.
   * @param value - the submitted fields, as the connector's schema declared them.
   * @returns the record as stored.
   */
  setConfig(target: string, value: unknown): ServiceOutcome<TargetRecord> {
    const record = this.deps.store.get(target)
    if (record === undefined) return fail('unknown-target', `no target is named \`${target}\``)

    const connector = this.connectorOf(record.kind)
    if (connector?.config === undefined) {
      return fail(
        'enrollment-failed',
        `\`${record.kind}\` has no configuration to set — its connector declares none.`,
      )
    }
    // A connector that declared a schema but no validator accepts what it was
    // given: it declared the fields, so it is the one that knows whether they
    // are usable, and saying nothing is the same as saying yes.
    const checked = connector.config.validate?.(value) ?? { ok: true as const, config: value }
    if (!checked.ok) return fail('enrollment-failed', checked.error)

    this.deps.store.put({ ...record, config: checked.config })
    return ok({ ...record, config: checked.config })
  }

  // ── Routes ───────────────────────────────────────────────────────────────

  /**
   * Write the routes this target's channels and operations pass through.
   *
   * Checked here rather than at `openChannel`, because every failure a route can
   * have is decidable from the registry the moment it is written: a hop whose
   * target does not exist, a hop whose resource is not in that target's roster, a
   * hop with no protocol anywhere, and a chain that comes back to where it
   * started. Learning any of those at connect time means a person configured
   * something that cannot work and finds out later, on a call that names no hop.
   *
   * **Not gated by `writable`.** A route grants nothing: it says where the
   * bytes go, and the operation that sends them is authorized on its own line
   * every time it runs. `writable` answers a different question — whether this
   * conversation may change a real system — and a read-only session may still
   * connect, so a route it writes is a route it will walk.
   *
   * What a route does change is where a stored credential travels, and that is
   * a decision the person makes: the tool surface asks before it calls this, so
   * the service stays a writer rather than a gate.
   *
   * **`dryRun` runs every check and writes nothing**, so a caller that has to
   * raise a dialog first can raise it only for a change that would be accepted.
   * The answer is the record the call *would* have written, which is what the
   * card reads its hops from.
   *
   * @param target - the target whose route is being written.
   * @param route - the hops to the resources inside it; empty means direct.
   * @param serviceRoute - the hops to the target's own service; empty means it
   *   is reachable the ordinary way. A target holds at most one non-empty.
   * @param options - `dryRun` checks without writing.
   */
  async setRoute(
    target: string,
    route: readonly RouteHop[],
    serviceRoute: readonly RouteHop[] = [],
    options?: { readonly dryRun?: boolean },
  ): Promise<ServiceOutcome<TargetRecord>> {
    const record = this.deps.store.get(target)
    if (record === undefined) return fail('unknown-target', `no target is named \`${target}\``)

    if (route.length > 0 && serviceRoute.length > 0) {
      return fail(
        'service-route',
        `\`${target}\` cannot have both a route and a service route: its resources are reachable through one or the `
        + 'other, never through both.',
      )
    }

    const connector = this.connectorOf(record.kind)
    if (serviceRoute.length > 0) {
      if (connector?.serviceAddress === undefined || connector.run === undefined) {
        return fail(
          'service-route',
          `\`${target}\` cannot have a service route: its connector does not answer \`serviceAddress\` or cannot run `
          + 'over a stream.',
        )
      }
    }

    for (const list of [route, serviceRoute]) {
      const checked = this.checkHops(target, list)
      if (checked !== undefined) return checked
    }

    // **An empty list clears the field; it is not "leave what was there".**
    // `targets_route` documents an empty array as "direct", and it is the only
    // way back from a route somebody wrote wrongly — omitting an empty array
    // would silently keep the old one and leave the target unreachable with no
    // call that can fix it.
    const { route: _previousRoute, serviceRoute: _previousServiceRoute, ...rest } = record
    const written: TargetRecord = {
      ...rest,
      ...(route.length === 0 ? {} : { route }),
      ...(serviceRoute.length === 0 ? {} : { serviceRoute }),
    }

    // **Every check has passed, and nothing has been written.** A caller that
    // must ask a person first calls this to learn whether the change would be
    // accepted, and to read the record the card describes — a card raised over a
    // change that is about to be refused asks somebody to approve a non-event.
    if (options?.dryRun === true) return ok(written)

    // A hop's protocol is filed onto its roster entry, so the two become one
    // value: the credential form finds its fields by that protocol, and a hop
    // that omits it later inherits the roster's answer rather than emptying it.
    //
    // **The address an enumeration learned is preserved.** A hop's `endpoint`
    // is an override, and the roster's cached one is the default a
    // caller does not have to repeat — so an entry that has one keeps it unless
    // this hop explicitly says otherwise. A hop carrying only `kind/id/protocol`
    // would otherwise erase the address the edge dials, and the route and the
    // roster would disagree about where the edge goes.
    for (const hop of [...route, ...serviceRoute]) {
      const holder = hop.target ?? target
      const existing = this.deps.store.roster(holder).find(
        r => rosterKey(r) === rosterKey({ kind: hop.resource.kind, id: hop.resource.id,
          ...(hop.resource.namespace === undefined ? {} : { namespace: hop.resource.namespace }) }),
      )
      // A hop with no protocol still names a resource a route now depends on, so
      // it is filed too: without an entry, step 3 of `openChannel` would refuse
      // the hop as `UNKNOWN_RESOURCE`.
      const endpoint = hop.resource.endpoint ?? existing?.endpoint
      // The protocol is a single resolved value: the hop's own when it names one,
      // the roster's otherwise. Assigning it once keeps `exactOptionalPropertyTypes`
      // from seeing a `string | undefined` where a `string` is required.
      const protocol = hop.protocol ?? existing?.protocol
      this.deps.store.file(holder, {
        kind: hop.resource.kind,
        id: hop.resource.id,
        ...(hop.resource.namespace === undefined ? {} : { namespace: hop.resource.namespace }),
        ...(protocol === undefined ? {} : { protocol }),
        ...(endpoint === undefined ? {} : { endpoint }),
      })
    }

    this.deps.store.put(written)
    // **`routed` carries no route.** An event that shipped the new value would
    // be a second writer for one fact, and a window replaying an older event
    // would draw a route the index no longer holds.
    this.recorder?.targetChanged(target, record.kind, 'routed')
    return ok(written)
  }

  /** Check one hop list, returning the first failure it finds. */
  private checkHops(target: string, hops: readonly RouteHop[]): ServiceOutcome<TargetRecord> | undefined {
    // **Two different repeats, and only one of them is a cycle.**
    //
    // A hop that names another environment (`hop.target`) and comes back to one
    // already crossed is the case this set was written for: the resolved route
    // would leave one environment and re-enter it, and the two walks would see
    // different credentials for the same machine.
    //
    // A hop with no `target` is a resource inside this environment, and repeating
    // one there is the same mistake in a shape the target set cannot see — two
    // resources are tracked per machine, not per environment, so `bastion`,
    // `bastion` twice passes every check above and opens the same host twice for
    // no reason. That is what the second set is for.
    const visitedTargets = new Set<string>([target])
    const visitedResources = new Set<string>()
    for (const hop of hops) {
      const holder = hop.target ?? target
      if (hop.target !== undefined && this.deps.store.get(holder) === undefined) {
        return fail('route-hop', `the route names \`${holder}\`, which is not a target`)
      }
      if (visitedTargets.has(holder) && hop.target !== undefined) {
        return fail('route-cycle', `the route comes back to \`${holder}\`, the target it was written for`)
      }
      visitedTargets.add(holder)

      // **The same machine twice is one hop too many.** Entering a host to leave
      // it for the host itself is what a repeat produces, and the second hop
      // changes nothing a caller asked for.
      const key = `${holder}/${hop.resource.kind}/${hop.resource.namespace ?? ''}/${hop.resource.id}`
      if (visitedResources.has(key)) {
        return fail(
          'route-cycle',
          `the route names \`${hop.resource.kind}/${hop.resource.id}\` twice. Each hop is one machine to pass `
          + 'through, so remove the repeat — or, if that machine is the one to operate on, name it as the '
          + 'resource to connect to instead of a hop.',
        )
      }
      visitedResources.add(key)

      const entry = this.deps.store.roster(holder).find(
        r => r.kind === hop.resource.kind && r.id === hop.resource.id && r.namespace === hop.resource.namespace,
      )
      if (entry === undefined) {
        // **A resource another environment enumerated is a different repair from
        // one nothing has listed.** A hop names who holds it: without a `target`
        // it is looked for in the route's own roster, which is right — and a
        // resource that lives elsewhere is then not "not yet enumerated" but
        // "named in the wrong roster". The remedy the message gives has to follow
        // the cause, because the two lead a caller in opposite directions.
        const elsewhere = hop.target === undefined && this.deps.store.all().some(other =>
          other.label !== target
          && this.deps.store.roster(other.label).some(
            r => r.kind === hop.resource.kind && r.id === hop.resource.id && r.namespace === hop.resource.namespace,
          ))
        return fail(
          'route-resource',
          `\`${holder}\` has no roster entry for \`${hop.resource.kind}/${hop.resource.id}\`. `
          + (elsewhere
            ? `If that resource was enumerated under another environment, name it on the hop: `
              + `\`{ "target": "<that environment>", "resource": { … } }\`. Otherwise run the enumeration `
              + `that covers it — \`targets_run\` with the op that lists this kind — then set the route again.`
            : 'Run the enumeration that covers it — `targets_run` with the op that lists this kind — then set '
              + 'the route again.'),
        )
      }
      if ((hop.protocol ?? entry.protocol) === undefined) {
        return fail(
          'route-protocol',
          `\`${hop.resource.kind}/${hop.resource.id}\` has no protocol anywhere: say what speaks on it — \`ssh\` for `
          + 'a host — when you write the route.',
        )
      }
    }
    return undefined
  }

  // ── Channels ─────────────────────────────────────────────────────────────

  /**
   * Open a channel to one resource.
   *
   * The checks run in the order the gate gives: the target exists, the roster
   * holds the resource, every hop is resolvable, every credential is stored, a
   * protocol connector serves what the roster says — and only then does anything
   * acquire a pipe. A `connect` that validated the protocol *after* opening would
   * have to decide who closes on failure.
   *
   * `writable` is not consulted: a handle is a road already built, and a
   * read-only session uses one to investigate. What the handle may *do* is
   * decided when an operation runs.
   */
  async openChannel(target: string, resource: ResourceRef): Promise<Connection> {
    // **The dial and the removal are exclusive.** `walkRoute` yields for the
    // length of an SSH handshake, and `removeTarget` closes every handle that
    // exists when it starts — a dial that began before the removal and finished
    // after it produced a handle pointing at a target that was gone, its channels
    // open until the TTL and its credentials already deleted.
    return await withLifecycleLock(target, async () => await this.openChannelLocked(target, resource))
  }

  /** The body of `openChannel`, already holding the target's lifecycle lock. */
  private async openChannelLocked(target: string, resource: ResourceRef): Promise<Connection> {
    const record = this.deps.store.get(target)
    if (record === undefined) {
      throw new ToolRefusal('UNKNOWN_TARGET', `no target is named \`${target}\`. List them with \`targets_list\`.`)
    }

    const entry = this.deps.store.roster(target).find(
      r => r.kind === resource.kind && r.id === resource.id && r.namespace === resource.namespace,
    )
    if (entry === undefined) {
      // **The refusal names the one path that files a resource.** An enumeration
      // is what writes a roster entry: the connector that read the system knows
      // which field is a name and which is an address, and this framework does
      // not. A message that offered "ask the person to add it" pointed at no
      // surface and invited a second entry point that would have to guess the
      // same thing — so it names the enumeration, and the region it needs.
      throw new ToolRefusal(
        'UNKNOWN_RESOURCE',
        `\`${target}\` has no roster entry for \`${resource.kind}/${resource.id}\`. An enumeration files a `
        + 'resource, so run the one that covers it — `targets_run` with the op that lists this kind, such as '
        + '`list_ecs` with the server\'s region. A resource an enumeration did not return is one no later call '
        + 'can name.',
      )
    }

    // A protocol is wrapped only when a protocol connector declares it. `tcp` is
    // how a transport describes itself, not a protocol anyone speaks *at*: a
    // resource whose roster entry says `tcp` is reached by an edge and read
    // through the stream, and demanding a `tcp` connector would refuse the
    // commonest case in AI Shell.
    //
    // **A roster entry with no protocol is asked, not assumed.** A pod's port is
    // the measured case: `containerPort` declares a number and not an application
    // protocol, so nothing has filed one and the channel would otherwise offer
    // only the transport's own operations — an `exec` where a database handle
    // would be. The protocol is learned by opening the far side once per
    // candidate and listening; see `identifyStream`. What it settles on is filed
    // onto the roster so the next call does not have to ask again, which is the
    // same merge rule a route hop's `protocol` follows.
    const identification = entry.protocol === undefined
      ? await this.identifyResource(target, resource, record, entry)
      : undefined
    const protocol = entry.protocol ?? identification?.protocol
    const wrapper = protocol === undefined
      ? undefined
      : this.mounted.find(m => m.connector.protocol === protocol && m.connector.connectStream !== undefined)
    const speaksATransportProtocol = protocol !== undefined
      && this.mounted.some(m => m.connector.protocol === protocol && m.connector.connect !== undefined)
    if (protocol !== undefined && wrapper === undefined && !speaksATransportProtocol) {
      throw new ToolRefusal(
        'NO_PROTOCOL',
        `\`${target}\` reaches \`${resource.id}\`, whose roster entry says \`${protocol}\`, but no connector for it `
        + 'is installed. Ask the person to install it.',
      )
    }

    // **A target's own service is walked first, or its route is.** See
    // `walkToResource`: the two halves of a private cluster's chain belong in
    // that method, and so does the unwind a half-finished walk needs.
    //
    // **The walk is where the dial happens**, so the annotation has to wrap it
    // and not only the step after it: an unreachable address fails inside
    // `walkToResource`, before there is an `opened` to release.
    let walked: {
      readonly opened: readonly ConnectorChannel<unknown>[]
      readonly upstream: Duplex | undefined
      readonly destination: ResourceRef
    }
    try {
      walked = await this.walkToResource(target, record, resource, entry)
    } catch (error) {
      throw this.annotateUnreachable(error, entry)
    }
    const { opened, upstream, destination } = walked

    // **Everything below this line either produces a handle or releases what the
    // walk opened.** The walk's own unwind covers failures *inside* the walk; a
    // refusal here happens after it returned, with `opened` already holding live
    // edges and no handle id for anyone to close them. Without this guard a wrong
    // password on a resource behind a private cluster leaks the SSH connection and
    // its port-forward on every retry, because the `NO_CREDENTIAL` /
    // `CREDENTIAL_REJECTED` refusal sits between the walk and the handle.
    try {
      return await this.finishChannel(target, resource, opened, upstream, destination, wrapper, identification)
    } catch (error) {
      await closeWalked(opened)
      throw error
    }
  }

  /**
   * Say why an address was unreachable, when the roster knows a fact the dial
   * cannot.
   *
   * ## Why the address is the test, not the code
   *
   * `NO_TRANSPORT` is raised from eight places: a route with no hop, a protocol
   * with no connector, a service route that produced no stream, and the dial
   * itself. Only the last one is about an address, and the other seven are
   * unrelated failures that must keep their own message — telling a caller
   * "this server is private" when the real fault is a missing SSH connector
   * sends it looking in the wrong place.
   *
   * So the discriminator is whether the message names the address this resource's
   * entry reports. A dial that failed through this resource's own endpoint says
   * `cannot reach <host>:<port>`; nothing else does.
   *
   * ## The two situations
   *
   * `NO_TRANSPORT` from a dial means the address is right and the path is not.
   * That is true of both of these, and they have opposite repairs:
   *
   *   - **The address is private and nothing else is known.** A server dialled at
   *     its VPC address from outside the VPC will never answer; the answer is a
   *     route through something inside it, and retrying the dial changes nothing.
   *   - **The host says nothing about it.** Then the network is the question, and
   *     the plain refusal is the honest answer.
   *
   * @param error - the failure to explain, left untouched when it is not a dial.
   * @param entry - the roster entry, whose `facts` may name the addresses.
   * @returns the refusal to throw: the same one, or the same one with the reason
   *   its message was missing.
   */
  private annotateUnreachable(error: unknown, entry: ResourceRecord): unknown {
    if (!(error instanceof ToolRefusal) || error.code !== 'NO_TRANSPORT') return error
    const facts = entry.facts
    if (facts === undefined) return error
    const publicHost = facts['publicHost']
    const privateHost = facts['privateHost']
    if (typeof privateHost !== 'string') return error
    // **Only a dial of this resource's private address.** A public address would
    // have been the one dialled, and any other message is a different failure
    // that happens to share the code.
    if (typeof publicHost === 'string') return error
    if (!error.message.includes(privateHost)) return error
    return new ToolRefusal(
      error.code,
      `${error.message}. The roster entry for \`${entry.kind}/${entry.id}\` reports only the private address `
      + `${privateHost}, which is reachable from inside the account's network and not from here — so the `
      + 'answer is a route into it, not another dial. Set one with `targets_route`, or reach this resource '
      + 'from a target that is already inside.',
    )
  }

  /**
   * Walk a target's service route again, for one operation that needs a stream
   * of its own.
   *
   * **The second stream of a WebSocket-speaking operation.** A Kubernetes `exec`
   * upgrades its connection, and a WebSocket owns the socket it upgraded: a
   * second one written onto the same TLS socket is parsed as garbage — measured
   * on a real cluster as `Parse Error: Expected HTTP/`. So the operation asks for
   * a stream of its own, and this is the framework carrying out the request.
   *
   * **What it hands back is the service's stream, not the resource's.** Exec
   * speaks to the cluster's API server through the same tunnel the port-forward
   * uses; handing it the port-forward's stream would make it speak TLS to the
   * pod's application port. Measured: the pod's port received a TLS ClientHello
   * and the exec failed before its request line was written. The route that
   * reaches the API server is `serviceRoute`, and `openServiceStream` is the one
   * walk that produces it.
   *
   * **The caller closes it and every channel behind it.** The walk's channels are
   * released in reverse with `closeWalked`, because one close of the last edge
   * would leave the bastion that carries it open — measured: a second exec leaked
   * one SSH connection per call.
   *
   * @param target - the target the handle belongs to.
   */
  private async openServiceAgain(target: string): Promise<{ readonly stream: Duplex; readonly close: () => Promise<void> } | undefined> {
    const record = this.deps.store.get(target)
    const serviceRoute = record?.serviceRoute ?? []
    if (record === undefined) {
      throw new ToolRefusal('UNKNOWN_TARGET', `no target is named \`${target}\`, so a channel of its own cannot be opened.`)
    }
    // **A direct cluster has no route to re-walk**, and its operations dial the
    // API server themselves. Saying so is what lets the connector tell "open a
    // socket of your own" from "this framework cannot give you one".
    if (serviceRoute.length === 0) return undefined
    const connector = this.connectorOf(record.kind)
    if (connector === undefined) {
      throw new ToolRefusal('CONNECTOR_NOT_INSTALLED', `\`${target}\` uses the \`${record.kind}\` connector, which is not installed.`)
    }
    const walked = await this.openServiceStream(target, record.kind, connector, serviceRoute)
    if (walked.stream === undefined) {
      await closeWalked(walked.opened)
      throw new ToolRefusal('NO_TRANSPORT', `\`${target}\`'s service route produced no stream to speak to its API server on.`)
    }
    return { stream: walked.stream, close: () => closeWalked(walked.opened) }
  }

  /**
   * Walk the route to one resource, and hand back the stream at its end.
   *
   * **Extracted because identification walks the same path a connection does.**
   * A probe that reached the far side by any other road would be asking about a
   * connection the caller will not make: the bastion, the port-forward and the
   * service stream are all part of where the bytes go, and a protocol is a fact
   * about the connection rather than about the address.
   *
   * **The channels come back opened and are the caller's to close**, in reverse,
   * with `closeWalked`. A caller that identified on them releases them before it
   * opens the connection it settled on, which is why they are not closed here.
   *
   * @param target - the target whose route is being walked.
   * @param record - its stored record, which holds both route faces.
   * @param resource - the resource being reached.
   * @param entry - its roster entry, for the endpoint a hop omits.
   */
  private async walkToResource(
    target: string,
    record: TargetRecord,
    resource: ResourceRef,
    entry: ResourceRecord,
  ): Promise<{
    readonly opened: readonly ConnectorChannel<unknown>[]
    readonly upstream: Duplex | undefined
    readonly destination: ResourceRef
  }> {
    const serviceRoute = record.serviceRoute ?? []
    const route = record.route ?? []
    const destination: ResourceRef = {
      ...resource,
      ...(resource.endpoint === undefined && entry.endpoint !== undefined ? { endpoint: entry.endpoint } : {}),
      // **The container travels with the reference**, the same way the cached
      // address does: an enumeration read the pod object for its ports, and the
      // container name was in that same read. A transport that needs it must not
      // open a second connection to learn it.
      ...(resource.container === undefined && entry.container !== undefined ? { container: entry.container } : {}),
    }

    // **A `serviceRoute` is two walks, and the seam is the product.**
    //
    // The first enters the target's network and ends at its service — the
    // cluster's API server, reached through a bastion. The second opens the
    // resource *inside* that stream: the cluster's own connector port-forwards
    // from there, because a port-forward has nowhere to forward on and so is an
    // edge with no hop. Handing the service's stream straight to a protocol
    // connector would leave it speaking MySQL at an API server.
    //
    // A target with no `serviceRoute` is one walk: its `route` reaches the
    // resource directly, and a route of zero is the resource's own edge.
    if (serviceRoute.length > 0) {
      const toService = await walkRoute(this.walkDeps(), target, serviceRoute, { kind: record.kind, id: target }, true)
      try {
        const fromService = await walkRoute(
          this.walkDeps(), target, [], destination, false, toService.stream,
        )
        return {
          opened: [...toService.opened, ...fromService.opened],
          upstream: fromService.stream,
          destination,
        }
      } catch (error) {
        // The second walk's own channels are unwound by it; the first's are
        // this call's to release, and the failure must not leave them open.
        await closeWalked(toService.opened)
        throw error
      }
    }
    const walked = await walkRoute(this.walkDeps(), target, route, destination, false)
    return { opened: [...walked.opened], upstream: walked.stream, destination }
  }

  /**
   * Learn what one unnamed resource speaks, and file the answer.
   *
   * ## Why this opens a connection to find out
   *
   * Nothing else can. `containerPort` declares a number and not an application
   * protocol, so a cluster's enumeration files the port and no protocol; a person
   * has not typed one; and the risk of a wrong guess is what made trying a
   * connector unsafe — measured, a Redis client writes `AUTH <password>` before
   * it hears a byte. So the framework asks by opening the far side once per
   * candidate, on channels that carry **no credential**, and closes each before
   * asking the next. `identifyStream` holds that loop and the deadline.
   *
   * ## What is filed
   *
   * The protocol that claimed the stream, into the roster entry it belongs to —
   * the same merge rule `setRoute` follows for a hop's `protocol`, so the next
   * `openChannel` reads it instead of asking again. **The credential is not
   * involved**, so a person has to add the password afterwards: a protocol name
   * is a fact about the port, and which secret opens it is a separate one.
   *
   * ## Why the channels are closed before this returns
   *
   * A probe leaves bytes on the stream it read — a `+PONG` for the command it
   * sent, a greeting it consumed. Either would be taken by the connector that
   * goes on to speak the protocol, so the probe's channel is not the connection's
   * channel: `openChannel` opens a fresh walk after this returns. A verifier that
   * reused one would be handing the protocol its own leftovers.
   *
   * ## Why it answers `undefined` rather than refusing
   *
   * A port that answers nothing is the ordinary state of an unknown pod, and the
   * transport's own operations still work over it. Refusing here would turn
   * "there is a pod I could `exec` into" into an error, which is a worse answer
   * than the one available. A `NO_PROTOCOL` follows only when a *named* protocol
   * has no connector, which is a fact about the install rather than about the
   * port.
   *
   * @param target - the target whose route reaches it.
   * @param resource - the resource being reached.
   * @param record - the target's stored record, for the route it walks.
   * @returns the protocol, or `undefined` when nothing claimed the stream.
   */
  private async identifyResource(
    target: string,
    resource: ResourceRef,
    record: TargetRecord,
    entry: ResourceRecord,
  ): Promise<Connection['identification'] | undefined> {
    const candidates = this.mounted
      .filter(m => m.connector.protocol !== undefined && m.connector.identify !== undefined)
      .map(m => ({ id: m.id, connector: m.connector }))
    if (candidates.length === 0) return undefined

    // **Each probe is one walk, opened and released.** The walk is the same one
    // `openChannel` makes, because a protocol is a fact about the connection the
    // caller will make rather than about the address it names. A walk that fails
    // answers "not this one" for the credential it needed and nothing about the
    // protocol, so the search continues — a probe that cannot reach the far side
    // has not learned that the far side is not Redis.
    const found = await identifyStream(candidates, async () => {
      const walked = await this.walkToResource(target, record, resource, entry)
      const stream = walked.upstream
      if (stream === undefined) {
        await closeWalked(walked.opened)
        throw new ToolRefusal('NO_TRANSPORT', `nothing could open a stream to \`${resource.id}\``)
      }
      // **The closer is the walk's own unwind**, because the channels the walk
      // opened are what has to be released — the probe holds a stream, not a
      // channel to close.
      return { stream, close: () => closeWalked(walked.opened) }
    })
    if (!('protocol' in found)) {
      // **A probe that never reached the far side is not a fact about the port.**
      // Folding it into `undefined` makes a route that no longer walks look
      // exactly like a port no connector recognised, and the caller has no way to
      // tell — the channel silently comes up with the transport's own operations
      // instead. The two failures have opposite remedies: fix the route, or
      // install a connector.
      if (found.unreached !== undefined) {
        throw new ToolRefusal(
          'NO_TRANSPORT',
          `\`${target}\` could not reach \`${resource.kind}/${resource.id}\` to ask what it speaks: `
          + `${found.unreached}. The port may be fine — the connection to it is what failed.`,
        )
      }
      // **The probes are reported even when none claimed it.** A caller told only
      // "nothing recognised it" has no next step; the attempts say whether the
      // port was silent, answered another grammar, or was never reached.
      return { attempts: found.attempts }
    }
    this.deps.store.file(target, { ...resource, protocol: found.protocol })
    this.recorder?.targetChanged(target, record.kind, 'routed')
    return {
      protocol: found.protocol,
      // **The probes that led to the answer.** The search stops at the claimant,
      // so `attempts` names every question actually put to the port and nothing
      // past it.
      attempts: found.attempts,
    }
  }

  /** The tail of `openChannel`: wrap, register, announce — or release. */
  private async finishChannel(
    target: string,
    resource: ResourceRef,
    opened: readonly ConnectorChannel<unknown>[],
    upstream: Duplex | undefined,
    destination: ResourceRef,
    wrapper: { readonly connector: Connector<unknown> } | undefined,
    identification: Connection['identification'] | undefined,
  ): Promise<Connection> {
    // **A channel need not produce a stream.** `ConnectorChannel.stream` is
    // optional because some channels *are* the connection: an authenticated SSH
    // session runs commands on itself and forwards nothing, so it reports no
    // stream and there is none to wrap. Requiring one refused every such
    // channel as "nothing could open a channel", which is the wrong diagnosis —
    // the channel was open, it simply had nothing to hand on.
    //
    // What a wrap needs is a stream from the last edge; what this method needs
    // is a channel to run on. The two are checked separately below.
    if (opened.length === 0) {
      throw new ToolRefusal('NO_TRANSPORT', `nothing could open a channel to \`${resource.id}\``)
    }

    // The protocol connector wraps the stream the last transport produced, and
    // becomes the channel `exec` runs against. When no connector speaks the
    // resource's protocol, the transport's own channel is what a handle runs on.
    let channel: ConnectorChannel<unknown> = opened[opened.length - 1] as ConnectorChannel<unknown>
    let allOpened: readonly ConnectorChannel<unknown>[] = opened
    if (wrapper !== undefined && wrapper.connector.connectStream !== undefined) {
      // A protocol connector speaks over a stream; with none produced, there is
      // nothing for it to speak over, and saying so beats wrapping `undefined`.
      if (upstream === undefined) {
        throw new ToolRefusal(
          'NO_TRANSPORT',
          `\`${target}\` reached \`${resource.id}\` without a stream for \`${wrapper.connector.protocol}\` to speak over`,
        )
      }
      // The protocol connector speaks to the resource, so it gets the resource's
      // credential — and **only** the resource's: the protocol gets the credential
      // of the resource being spoken to. Falling back to the
      // target's record handed a MySQL session the account's AK/SK, which is a
      // different system's secret entirely.
      //
      // A connector whose only enrollment is `{ method: 'none' }` collects
      // nothing, so it is handed an empty value rather than a refusal — the same
      // rule `walkRoute` applies to an unauthenticated edge.
      const resourceAuth = this.deps.readCredential(scopeOf(target, resource))
      if (resourceAuth === undefined && connectorNeedsCredential(wrapper.connector)) {
        throw new ToolRefusal(
          'NO_CREDENTIAL',
          `\`${target}\` reaches \`${resource.id}\`, but no credential is stored for the resource itself. `
          + 'Call `aishell__resource_credential` so the person can add one, then retry.',
        )
      }
      const wrapped = await wrapper.connector.connectStream(
        resourceAuth ?? ({} as unknown),
        upstream,
        destination,
      )
      allOpened = [...allOpened, wrapped]
      channel = wrapped
    }

    const handle = this.registry.add({
      session: this.session(),
      target,
      resource,
      // The scope a credential is filed under, computed once here so `exec` does
      // not recompute it: one algorithm, used by the open and by every operation
      // after it.
      credential: scopeOf(target, resource),
      channel,
      opened: allOpened,
    })
    // Announced after the handle exists, so the event can carry its deadline:
    // a window draws "expires in 14 minutes" from this one fact.
    this.recorder?.handleChanged(this.session(), target, resource, 'opened', { expiresAt: handle.expiresAt })
    return {
      handle: handle.id,
      ops: handle.ops,
      ...(identification === undefined ? {} : { identification }),
    }
  }

  /**
   * A live handle this session may use, or the refusal that says which kind of
   * gone it is.
   */
  handle(id: string): Handle {
    return this.registry.get(id, this.session())
  }

  /**
   * Close one handle and report what it stopped.
   *
   * **Idempotent, and outside the session fence's refusals.** A close is the one
   * handle call documented to answer `closed: false` for a handle that is gone,
   * so a caller releasing what it holds does not have to distinguish
   * "already closed" from "never opened". A handle that *is* live and belongs to
   * another conversation is still refused, because closing it would tear down
   * work that conversation is using.
   *
   * **It waits for a foreground operation to settle.** A foreground call
   * has no cancel path, so cutting it off would fail work somebody is waiting on.
   * `stopped` names the background jobs a close ended; empty today, because a
   * background operation's channels belong to its job, which releases them when
   * that job settles.
   */
  async closeChannel(id: string): Promise<{ closed: boolean; stopped: readonly string[] }> {
    if (this.registry.ids().includes(id)) this.registry.get(id, this.session())
    const report = await this.registry.close(id, 'closed')
    return { closed: report.closed, stopped: [] }
  }

  /** Where the walk reads from, assembled from this service's own views. */
  private walkDeps(): WalkDeps {
    return {
      mounted: this.mounted,
      readCredential: scope => this.deps.readCredential(scope),
      kindOf: label => this.kindOf(label),
      rosterEntry: (label, ref) => this.deps.store.roster(label).find(
        r => r.kind === ref.kind && r.id === ref.id && r.namespace === ref.namespace,
      ),
      serviceAddress: async label => await this.serviceAddress(label),
    }
  }

  /**
   * Where a target's own service listens.
   *
   * Answered by the connector serving **that target's kind**: a `serviceRoute`
   * ends at the target itself, and only its own connector knows where that
   * service is. Reading it from the transport that opens the last edge would be
   * asking an SSH hop where a cluster's API server is.
   *
   * **It is given the target's own credential, never a hop's.** A hop's record
   * holds the bastion's key, and the API server does not accept one — the
   * address lives in the kubeconfig, which is the target's own record.
   */
  private async serviceAddress(label: string): Promise<Endpoint> {
    const kind = this.kindOf(label)
    const connector = kind === undefined ? undefined : this.connectorOf(kind)
    if (connector?.serviceAddress === undefined) {
      throw new ToolRefusal(
        'NO_ENDPOINT',
        `\`${label}\`'s connector does not say where its service listens, so a service route has nowhere to point.`,
      )
    }
    const auth = this.deps.readCredential({ target: label })
    if (auth === undefined) {
      throw new ToolRefusal(
        'NO_CREDENTIAL',
        `\`${label}\` has no credential, so there is no address to point its service route at. `
        + 'Call `aishell__target_credential` so the person can add one, then retry.',
      )
    }
    return await connector.serviceAddress(auth)
  }

  /**
   * The credential for a resource, or the target's when the resource has none.
   *
   * Reads the scope the channel recorded when it opened: the resource's record is
   * fixed then, and recomputing it here would be a second place that decides what
   * a resource's credential is filed under.
   *
   * **The refresh runs under the target's lock, and the read is inside it.**
   * Without it, two callers each read the old token, each renew, and the provider
   * rotates out the token the first one now needs.
   */
  private async authFor(handle: Handle): Promise<unknown> {
    return await withTargetLock(handle.target, async () => await this.readFresh(handle.target, handle.credential))
  }

  /**
   * Read one scope's credential, renewing it first when the connector says so.
   *
   * **The connector decides whether anything is needed**, never the framework:
   * expiry is a property of the credential, and the credential's shape belongs
   * to the connector. A long-lived key answers `undefined` at once.
   *
   * Runs under the caller's lock — this helper does not take one, because the
   * read, the renew and the write have to be one interval.
   *
   * @param target - the target the credential belongs to.
   * @param scope - the record the channel was opened with.
   */
  private async readFresh(target: string, scope: CredentialScope): Promise<unknown> {
    // **A resource's credential does not fall back to the target's.** The two are
    // different systems' secrets, and `openChannel` states the rule plainly: the
    // protocol connector "gets the resource's credential — and **only** the
    // resource's". Falling back here meant a `credential: 'read'` channel whose
    // resource credential had been deleted authenticated with the account's
    // AK/SK — a missing resource secret silently becoming a present one of the
    // wrong kind, with no refusal anywhere.
    //
    // A target scope is its own scope, so the second read is the same read.
    const current = this.deps.readCredential(scope)
    if (current === undefined) return undefined

    // **The renewal goes through the connector that owns the credential**, which
    // is the same rule the form follows: a target's credential belongs to its
    // kind, a resource's to its protocol. Asking a cloud connector to renew a
    // database password is a call it cannot answer, and asking it to renew one
    // with the account's AK/SK would have written the wrong secret into the
    // resource's slot.
    const targetKind = this.kindOf(target)
    const owner = targetKind === undefined ? undefined : this.credentialOwner(scope, targetKind)
    const connector = owner?.ok === true ? owner.connector : undefined
    if (connector?.refresh === undefined) return current

    const renewed = await connector.refresh(current)
    // `undefined` is "nothing needed", which is the ordinary answer.
    if (renewed === undefined) return current
    // A renewal that cannot be written keeps the old value: an operation under a
    // credential the store does not hold is worse than one under a stale
    // credential the system may still accept.
    if (!this.deps.writeCredential(scope, renewed)) return current
    return renewed
  }

  /**
   * Run one connector's discovery enrollment and report what it found.
   *
   * The outcome, not a bare array: "no candidates here" and "the scan could not
   * run" are different facts, and a bare `[]` renders both as an empty picker — a
   * person whose kubeconfig is unreadable would be told they have none. An empty
   * `ok` list means the scan ran and found nothing, which is a real answer.
   */
  async discover(kind: string): Promise<ServiceOutcome<readonly DiscoveredAuth[]>> {
    const connector = this.connectorOf(kind)
    if (connector === undefined) {
      return fail('enrollment-failed', `no connector serves \`${kind}\`, so there is nothing to scan`)
    }
    const scans = connector.enrollment.filter(
      (e): e is Extract<typeof e, { method: 'discover' }> => e.method === 'discover',
    )
    if (scans.length === 0) {
      return fail('enrollment-failed', `\`${kind}\` declares no discovery enrollment, so there is nothing to scan`)
    }
    const found: DiscoveredAuth[] = []
    for (const scan of scans) {
      try {
        // Sequential: a scan reads the environment, and two in flight would fight
        // over the same files and the same picker.
        // eslint-disable-next-line no-await-in-loop
        found.push(...await scan.scan())
      } catch (error) {
        return fail('enrollment-failed', `the scan could not run: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return ok(found)
  }

  /**
   * Carry out a connector's OAuth enrollment: hand the person to the provider and
   * return what it produced.
   *
   * The connector's `parse` validates the answer; this method has no opinion
   * about what the provider returned.
   */
  async authorizeEnrollment(kind: string): Promise<ServiceOutcome<{ readonly value: unknown }>> {
    const connector = this.connectorOf(kind)
    if (connector === undefined) {
      return fail('enrollment-failed', `no connector serves \`${kind}\``)
    }
    const oauth = connector.enrollment.find(
      (e): e is Extract<typeof e, { method: 'oauth' }> => e.method === 'oauth',
    )
    if (oauth === undefined) {
      return fail('enrollment-failed', `\`${kind}\` declares no oauth enrollment`)
    }
    // The flow itself lives outside this package: it is the login's business, and
    // this method only names which declaration to carry out.
    const flow = this.deps.oauth?.(oauth)
    if (flow === undefined) {
      return fail('enrollment-failed', 'no OAuth implementation is mounted, so this enrollment cannot run')
    }
    return ok({ value: await flow })
  }

  /**
   * Collect one credential from the person, through the form its connector
   * declares.
   *
   * The value is returned to this method and stored here, not by the form: this
   * framework knows which scope a credential belongs to, and the credential UI
   * knows none of that. The split is the reason the form's own package never
   * writes a store.
   *
   * A connector may declare more than one way to collect a value. `method`
   * names which; absent means the first `form` enrollment, because a person
   * asking for "the password" is not choosing a mechanism, and a modal choice
   * between two forms would be a question with no information behind it.
   */
  /**
   * Collect one credential from the person, and wait for it.
   *
   * **A tool call is blocked on this**, which is why it waits: the model asked
   * for a value and cannot proceed without it. That is the opposite of a button,
   * whose person is standing in front of the form — `openCredentialForm` is that
   * one, and it returns at once.
   *
   * The value is returned to this method and stored here, not by the form: this
   * framework knows which scope a credential belongs to, and the credential UI
   * knows none of that. The split is the reason the form's own package never
   * writes a store.
   */
  async askCredential(scope: CredentialScope, method?: Enrollment['method']): Promise<ServiceOutcome<CredentialState>> {
    const target = this.deps.store.get(scope.target)
    if (target === undefined) {
      return fail('unknown-target', `no target is named \`${scope.target}\``)
    }

    const owner = this.credentialOwner(scope, target.kind)
    if (!owner.ok) return fail(owner.code, owner.message)

    // **A credential the system issues is obtained, not typed.** A cluster's
    // kubeconfig comes from the cloud on request, so there is no form and
    // nothing for a person to answer; the connector asks the system with the
    // target's own credential and the answer is filed like any other.
    //
    // **Only for a resource's credential.** An issued enrollment exists because
    // the system holds a way into one of its resources, and it asks for that
    // resource by the roster entry the scope names — a target's own credential
    // names no resource, so the issuer has nothing to ask for and would refuse.
    // Measured: taking that branch for `target_credential` on a cloud target
    // failed with "has no credential of its own", which is the reason the issuer
    // is called at all.
    const issuer = scope.resource === undefined
      ? undefined
      : owner.connector.enrollment.find(
        (e): e is Extract<Enrollment, { method: 'issued' }> =>
          e.method === 'issued' && (method === undefined || method === 'issued'),
      )
    if (issuer !== undefined && method !== 'form') {
      return await this.issueCredential(owner.connector, issuer, scope)
    }

    const form = owner.connector.enrollment.find(
      (e): e is Extract<Enrollment, { method: 'form' }> => e.method === 'form' && (method === undefined || method === 'form'),
    )
    if (form === undefined) {
      return fail('enrollment-failed', `${owner.name} declares no form enrollment, so there is nothing to fill`)
    }
    if (this.deps.askCredentialForm === undefined) {
      return fail('enrollment-failed', 'no credential form is available in this AI Shell')
    }

    // **A tool blocks here on purpose**: the model asked for a value and cannot
    // proceed without it. The same form opened from a button returns at once —
    // see `openCredentialForm` — because the person is already in front of it.
    const answer = await this.deps.askCredentialForm.open({
      sessionId: this.session(),
      title: scope.resource === undefined
        ? target.label
        : `${scope.resource}${scope.namespace === undefined ? '' : ` (${scope.namespace})`}`,
      schema: form.schema,
      ...(form.hidesWhen === undefined ? {} : { hidesWhen: form.hidesWhen }),
    })

    if (answer.kind === 'unavailable') {
      return fail('enrollment-failed', 'no credential form could be shown, so nothing was collected')
    }
    if (answer.kind === 'cancelled') {
      // Declined, not broken. The message is for the model, so it names the move.
      return fail(
        'cancelled',
        'the person closed the credential form without answering. Do not retry on your own — ask them whether '
        + 'to try again, or continue without this credential.',
      )
    }

    return await this.fileCredential(owner.connector, scope, answer.value, 'form')
  }

  /**
   * Parse one submitted value, store it, and answer the resulting state.
   *
   * One place decides this, because a tool's blocking answer and a button's
   * collected answer both end here — the store write, the identity, and the
   * probe-on-write rule are the same facts whichever door opened the form.
   *
   * @param connector - the connector whose credential this is.
   * @param scope - the scope it is filed under.
   * @param value - the fields the person submitted, or the document the system
   *   issued.
   * @param via - which enrollment the value answers, because a connector that
   *   declares more than one parses by the same discriminant: an access key pair
   *   and a kubeconfig are checked against the door each came in by, and a value
   *   handed to the wrong arm is a credential nothing can use.
   * @returns the state after the write.
   */
  private async fileCredential(
    connector: Connector<unknown>,
    scope: CredentialScope,
    value: Record<string, unknown>,
    via: Enrollment['method'],
  ): Promise<ServiceOutcome<CredentialState>> {
    const parsed = connector.parse(value, via)
    if (!parsed.ok) return fail('enrollment-failed', parsed.error)
    if (!this.deps.writeCredential(scope, parsed.auth)) {
      return fail('write-failed', 'the credential store could not be written')
    }
    this.fileIdentity(connector, scope, parsed.auth)

    // **A resource's credential is reported as itself, and it is not probed.**
    // A protocol connector declares no `probe`: whether its credential works is
    // decided when a channel opens. Probing the *target* here would
    // report the account's key as the answer to a database password.
    if (scope.resource !== undefined) return ok(this.resourceCredentialStateOf(scope))

    await this.probeTarget(scope.target)
    return ok(this.credentialStateOf(scope.target))
  }

  /**
   * Obtain a credential from the system, and file it like any other.
   *
   * **The connector asks; this framework files.** A connector never writes to
   * the store — that rule is what keeps a provider's code from deciding where a
   * secret lives — so the document it obtains comes back here, is parsed by the
   * same `parse` a form's answer goes through, and lands under the same scope.
   * Downstream nothing distinguishes the two: an edge reads the resource's
   * credential and neither knows nor asks which door it came in by.
   *
   * The target's own credential is handed to the issuer because the system being
   * asked is reached with it: a cluster's kubeconfig comes from the cloud, and
   * the cloud is the account whose key pair this is.
   *
   * @param connector - the connector that declared the enrollment.
   * @param issuer - the enrollment, with the function that obtains the value.
   * @param scope - which resource the value belongs to.
   */
  private async issueCredential(
    connector: Connector<unknown>,
    issuer: Extract<Enrollment, { method: 'issued' }>,
    scope: CredentialScope,
  ): Promise<ServiceOutcome<CredentialState>> {
    const targetAuth = this.deps.readCredential({ target: scope.target })
    if (targetAuth === undefined) {
      return fail(
        'enrollment-failed',
        `\`${scope.target}\` has no credential of its own, and this resource's credential is issued by the system `
        + 'that credential reaches. Add it first, then retry.',
      )
    }
    let value: unknown
    try {
      // The scope names the resource by id; its kind is what the roster filed
      // it under, which is how the issuer knows what it is being asked for.
      const entry = this.deps.store.roster(scope.target).find(
        r => r.id === scope.resource && r.namespace === scope.namespace,
      )
      if (entry === undefined) {
        return fail(
          'unknown-target',
          `\`${scope.target}\` has no roster entry for \`${scope.resource}\`, and the entry is what tells the `
          + 'issuer which resource it is being asked about. Run the enumeration that files it first — '
          + '`targets_run` with the op that lists this kind.',
        )
      }
      value = await issuer.issue(targetAuth, {
        target: scope.target,
        resource: {
          kind: entry.kind,
          id: entry.id,
          ...(entry.namespace === undefined ? {} : { namespace: entry.namespace }),
        },
      })
    } catch (error) {
      // A refusal keeps its code: an expired key is a different remedy from a
      // cluster that is not there, and folding both into one failure loses the
      // move the model has to make.
      if (isToolRefusal(error)) return fail('enrollment-failed', error.message)
      return fail('enrollment-failed', error instanceof Error ? error.message : String(error))
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return fail('enrollment-failed', 'the system issued nothing that could be filed as a credential')
    }
    return await this.fileCredential(connector, scope, value as Record<string, unknown>, 'issued')
  }

  /**
   * Open one credential form, and collect its answer in the background.
   *
   * ## Why this is separate from `askCredential`
   *
   * `askCredential` **waits** — it posts from the browser and resolves only when
   * the person answers. That is right for a **tool**, whose call is blocked on
   * the value. It is wrong for a **button**: every click would hold an HTTP
   * connection open until the form is answered, and repeated clicks exhaust the
   * browser's per-origin pool, so the whole page waits.
   *
   * A person-facing control only has to **show the form**. The answer still has
   * to be parsed and stored, so this starts that work and returns at once — the
   * collection continues on its own, and the store is written when the person
   * submits. Nothing on the page's side waits.
   *
   * **Repeated opens share one collection.** The credentials package joins a
   * second request in the same conversation, and this map does the same one layer
   * up, so N clicks produce one form and one write rather than N of each.
   *
   * @param scope - the credential being edited.
   * @returns `ok` once the form is on screen; the answer is collected later.
   */
  async openCredentialForm(scope: CredentialScope): Promise<ServiceOutcome<{ readonly collecting: boolean }>> {
    const target = this.deps.store.get(scope.target)
    if (target === undefined) return fail('unknown-target', `no target is named \`${scope.target}\``)

    const owner = this.credentialOwner(scope, target.kind)
    if (!owner.ok) return fail(owner.code, owner.message)

    // **A credential the system issues has no form to open.** The connector that
    // can obtain it is asked instead, and the answer reaches the person the same
    // way a submitted form does: filed, then announced on the stream the panel
    // listens to. Opening the owner's *form* here would show an account's access
    // key fields over a cluster's kubeconfig slot — the wrong secret in the
    // right row.
    //
    // A resource's credential only: an issued enrollment asks for a roster entry,
    // and a target's own credential names none.
    const issues = scope.resource !== undefined
      && owner.connector.enrollment.some(e => e.method === 'issued')
    if (issues) {
      return await this.issueInBackground(owner.connector, scope)
    }

    const form = owner.connector.enrollment.find(
      (e): e is Extract<Enrollment, { method: 'form' }> => e.method === 'form',
    )
    if (form === undefined) {
      return fail('enrollment-failed', `${owner.name} declares no form enrollment, so there is nothing to fill`)
    }
    if (this.deps.askCredentialForm === undefined) {
      return fail('enrollment-failed', 'no credential form is available in this AI Shell')
    }

    const key = this.collectionKey(scope)
    // **A repeat open reveals the card; it does not start a second collection.**
    // The person is asking to see the form, and it is already on screen — so the
    // honest response is to bring it back to the front. Returning without doing
    // anything is what made a second click look broken.
    //
    // **The reveal names the session that opened it**, not the one pressing now.
    // Both are legitimate askers of one environment-wide credential, but only the
    // first has a card; addressing the second would raise a form in a
    // conversation that holds none.
    const openedBy = this.collecting.get(key)
    if (openedBy !== undefined) {
      this.deps.askCredentialForm.reveal(openedBy)
      return ok({ collecting: true })
    }
    this.collecting.set(key, this.session())

    // **Not awaited.** The promise settles when the person submits or cancels;
    // this call has already returned, which is the whole point.
    void this.deps.askCredentialForm.open({
      sessionId: this.session(),
      title: scope.resource === undefined
        ? target.label
        : `${scope.resource}${scope.namespace === undefined ? '' : ` (${scope.namespace})`}`,
      schema: form.schema,
      ...(form.hidesWhen === undefined ? {} : { hidesWhen: form.hidesWhen }),
    }).then(
      async (answer) => {
        this.collecting.delete(key)
        if (answer.kind !== 'submitted') return
        // The same write path a tool's blocking answer takes, so the two doors
        // cannot disagree about what storing a credential means.
        const filed = await this.fileCredential(owner.connector, scope, answer.value, 'form')
        // **A refusal is what the card has to show, and the card has closed.**
        // The form's fields are the connector's, so a value the connector's
        // `parse` refuses is ordinary — a private key that is not one, a host
        // whose picker says password and whose field is empty. Returning here
        // left the person looking at a card that vanished and a row that still
        // says no credential, with nothing saying why.
        //
        // So the form is put back on screen with the refusal written against
        // it, which is where the person can act on it.
        if (!filed.ok) {
          void this.deps.askCredentialForm?.open({
            sessionId: this.session(),
            // **The same title the first ask used**, so the card comes back as
            // the one the person was filling rather than one that looks new.
            title: scope.resource === undefined
              ? target.label
              : `${scope.resource}${scope.namespace === undefined ? '' : ` (${scope.namespace})`}`,
            schema: form.schema,
            ...(form.hidesWhen === undefined ? {} : { hidesWhen: form.hidesWhen }),
            error: filed.message,
          }).then(
            () => { this.collecting.delete(key) },
            () => { this.collecting.delete(key) },
          )
          return
        }
        // The rows read the store on their next `list`; this announces so the
        // panel re-reads without the person pressing Refresh.
        this.recorder?.targetChanged(scope.target, target.kind, 'routed')
      },
      () => { this.collecting.delete(key) },
    )
    return ok({ collecting: true })
  }

  /**
   * Obtain one resource's credential from the system that issues it.
   *
   * **The configuration page's door to `issued`.** A cluster's kubeconfig is
   * minted by the cloud on request, so a person cannot type it — the page needs a
   * way to ask for it that does not go through the conversation's form, and this
   * is that call. The tool's arm (`askCredential`) fixes the same value for a
   * model; both end in `fileCredential`, so neither can disagree about what
   * storing it means.
   *
   * @param scope - which resource's credential.
   * @returns the state after the write, or why nothing was written.
   */
  async issueResourceCredential(scope: CredentialScope): Promise<ServiceOutcome<CredentialState>> {
    const record = this.deps.store.get(scope.target)
    if (record === undefined) return fail('unknown-target', `no target is named \`${scope.target}\``)
    if (scope.resource === undefined) {
      return fail('enrollment-failed', 'an issued credential belongs to one resource, and no resource was named')
    }
    const owner = this.credentialOwner(scope, record.kind)
    if (!owner.ok) return fail(owner.code, owner.message)
    const issuer = owner.connector.enrollment.find(
      (e): e is Extract<Enrollment, { method: 'issued' }> => e.method === 'issued',
    )
    if (issuer === undefined) {
      return fail(
        'enrollment-failed',
        `${owner.name} issues no credential for this resource, so there is nothing to obtain — it needs one a person supplies.`,
      )
    }
    return await this.issueCredential(owner.connector, issuer, scope)
  }

  /**
   * Obtain an issued credential on a button's behalf, and return at once.
   *
   * ## Why the panel needs this
   *
   * A person clicking the credential control on a cluster's row is asking for
   * the same thing the model's `resource_credential` tool asks for. That tool
   * blocks — its call cannot continue without the value — and a browser control
   * must not, for the reason {@link openCredentialForm} states.
   *
   * ## Why the ask is shared with a form that is already open
   *
   * Both doors write the same scope, so two collections would race on one
   * credential store entry. The key is the same one `openCredentialForm` uses,
   * which means a click while a form for that scope is already open reports that
   * collection rather than starting a second.
   *
   * @param connector - the connector that declared the issued enrollment.
   * @param scope - which resource's credential is being obtained.
   * @returns `ok` once the request is in flight; the answer is announced later.
   */
  private async issueInBackground(
    connector: Connector<unknown>,
    scope: CredentialScope,
  ): Promise<ServiceOutcome<{ readonly collecting: boolean }>> {
    const issuer = connector.enrollment.find(
      (e): e is Extract<Enrollment, { method: 'issued' }> => e.method === 'issued',
    )
    if (issuer === undefined) {
      return fail('enrollment-failed', 'this connector declares no issued enrollment, so nothing can be obtained')
    }
    const target = this.deps.store.get(scope.target)
    if (target === undefined) return fail('unknown-target', `no target is named \`${scope.target}\``)
    const key = this.collectionKey(scope)
    // **A click while a collection for this scope is already in flight joins
    // it.** The form path's rule, for the same reason: two collectors would race
    // on one credential store entry.
    if (this.collecting.has(key)) return ok({ collecting: true })
    this.collecting.set(key, this.session())

    // **Not awaited.** A cluster's certificate is a round trip to the cloud, and
    // a button press must not hold a connection for it — the same reason the
    // form's answer is collected in the background rather than waited on.
    //
    // A failure announces nothing: nothing changed, and the row the person is
    // looking at still shows the credential absent. They can press again, which
    // is the repair, and a state they can see beats a message they cannot.
    void this.issueCredential(connector, issuer, scope).then(
      (outcome) => {
        this.collecting.delete(key)
        if (!outcome.ok) return
        // The rows read the store on their next `list`; this announces so the
        // panel re-reads without the person pressing Refresh.
        this.recorder?.targetChanged(scope.target, target.kind, 'routed')
      },
      () => { this.collecting.delete(key) },
    )
    return ok({ collecting: true })
  }

  /** The key one scope's in-flight credential collection is tracked under. */
  private collectionKey(scope: CredentialScope): string {
    return `${scope.target}\u0000${scope.resource ?? ''}\u0000${scope.namespace ?? ''}`
  }

  /**
   * The four-way state of one **resource's** credential.
   *
   * Derived on every read, like the target's, but from what the store
   * holds for that resource: a resource has no probe of its own, so a stored
   * value is `unverified` and nothing more can honestly be claimed.
   */
  private resourceCredentialStateOf(scope: CredentialScope): CredentialState {
    return this.deps.readCredential(scope) === undefined ? 'absent' : 'unverified'
  }

  /**
   * Probe one target's credential and record what the system said.
   *
   * **`rejected` is kept, not discarded.** A credential the system refused is
   * still the credential somebody typed; throwing it away would delete a value
   * that may be a typo away from working, and the row would go back to
   * `absent`, which reads as "never supplied". The state is what changes.
   *
   * @param label - the target whose credential is tested.
   * @returns the probe's answer, or `undefined` when this kind cannot probe.
   */
  async probeTarget(label: string): Promise<ServiceOutcome<{ readonly probe: ProbeResult | undefined; readonly credential: CredentialState }>> {
    const record = this.deps.store.get(label)
    if (record === undefined) return fail('unknown-target', `no target is named \`${label}\``)
    const connector = this.connectorOf(record.kind)
    if (connector === undefined) {
      return fail('unknown-target', `\`${label}\` uses the \`${record.kind}\` connector, which is not installed`)
    }
    const auth = this.deps.readCredential({ target: label })
    if (auth === undefined) {
      // Not a probe failure: there is nothing to test, and the model's move is
      // the credential tool.
      return fail('enrollment-failed', `\`${label}\` has no credential to probe`)
    }
    if (connector.probe === undefined) {
      // The method ran and there is nothing to test with, which is not a
      // failure — it is the absence of a probe, not a refusal.
      this.recordProbe(label, undefined)
      return ok({ probe: undefined, credential: this.credentialStateOf(label) })
    }
    let result: ProbeResult
    // **The probe reaches the target's service the way every other call does.**
    // A private cluster's API server answers only from inside its network, and
    // the route that gets there is the target's `serviceRoute` — the walk
    // `runTarget` makes, and the only road a connector knows nothing about. A
    // probe that dialled the address from here would never get an answer, and
    // the row would stay in "checking" for as long as the person watched it.
    const serviceRoute = record.serviceRoute ?? []
    let walked: Awaited<ReturnType<ConnectorsService['openServiceStream']>> | undefined
    try {
      walked = serviceRoute.length === 0
        ? undefined
        : await this.openServiceStream(label, record.kind, connector, serviceRoute)
      result = await connector.probe(auth, walked?.stream)
    } catch (error) {
      // **A probe that throws is `unknown`, never `rejected`.** A network that
      // is down, a 500, a TLS failure — each leaves the credential untested,
      // and recording any of them as `rejected` sends somebody to a console to
      // replace a key that was never the problem.
      result = {
        outcome: 'unknown',
        reason: error instanceof Error ? error.message : String(error),
        checkedAt: Date.now(),
      }
    } finally {
      // The channels the walk opened are released on the way out, success or
      // refusal — a probe is one question, not a handle.
      if (walked !== undefined) await closeWalked(walked.opened)
    }
    // **The learned name rides on the probe's own answer.** `recordProbe` writes
    // the whole result, so a name a probe learned is replaced by the next probe's
    // answer — including by an answer that has none, which is what makes a
    // refused credential forget the account it used to name. A separate field
    // would be a second fact to keep in step, and this one cannot go stale.
    this.recordProbe(label, result)
    return ok({ probe: result, credential: this.credentialStateOf(label) })
  }

  /**
   * Store one probe answer beside the target, or clear it.
   *
   * The answer is index state, not credential state: it says what a probe
   * found, and `credentialStateOf` derives the four-way state from it. Keeping
   * one rather than the other is what keeps the two from disagreeing: the
   * state is derived in one place, from this record.
   */
  private recordProbe(label: string, result: ProbeResult | undefined): void {
    const record = this.deps.store.get(label)
    if (record === undefined) return
    const { probe: _previous, ...rest } = record
    this.deps.store.put(result === undefined ? rest : { ...rest, probe: result })
  }

  /**
   * The four-way state, derived on every read.
   *
   * The map is the identity: `verified` → `verified`, `rejected` → `rejected`,
   * `unknown` → `unverified`. A stored credential with no probe on record is
   * `unverified` — "nothing conclusive is known", which is what it means.
   */
  private credentialStateOf(label: string): CredentialState {
    if (this.deps.readCredential({ target: label }) === undefined) return 'absent'
    const probe = this.deps.store.get(label)?.probe
    if (probe === undefined) return 'unverified'
    return probe.outcome === 'verified' ? 'verified' : probe.outcome === 'rejected' ? 'rejected' : 'unverified'
  }

  /**
   * Put the identity `describe` composed onto the entry that names this credential.
   *
   * **Two writes, in this order, and the second is what the list shows.** The
   * credential goes to the store first, then its identity to the index. A
   * failure between them leaves a stored credential with a stale identity —
   * visible, and repaired by the next write — rather than an index claiming an
   * identity for a credential nothing holds.
   *
   * **Only a target's identity is stored.** A resource's credential has one too,
   * but the roster holds what an enumeration learned, and the sentence `describe`
   * composes from a protocol credential is the protocol's own — an SSH key's
   * fingerprint, a database user's name. The rows draw the credential's *state*
   * only ("filed, not checked"), and whether that value works is decided when a
   * channel opens rather than by a stored field.
   *
   * **The consequence is deliberate and visible**: a row cannot say which proof a
   * host accepts, because nothing durable records it. Adding that would mean a
   * second index field kept in step with the credential — and the fact it carries
   * is one the person chose a moment ago in the card they just filled.
   *
   * Never throws: the credential is already stored, and an identity is a display
   * line. Failing the call after the write would tell the person their credential
   * was not saved when it was.
   */
  private fileIdentity(connector: Connector<unknown>, scope: CredentialScope, auth: unknown): void {
    if (scope.resource !== undefined) return
    try {
      const identity = connector.describe(auth).identity
      const record = this.deps.store.get(scope.target)
      if (record !== undefined) this.deps.store.put({ ...record, identity })
    } catch {
      // See above: the credential is stored, and an identity is not worth
      // turning a successful write into a failed call.
    }
  }

  /** Which connector's form collects one scope's credential, and whose name to say. */
  private credentialOwner(
    scope: CredentialScope,
    targetKind: string,
  ): { ok: true; connector: Connector<unknown>; name: string } | { ok: false; code: ServiceFailureCode; message: string } {
    if (scope.resource === undefined) {
      const connector = this.connectorOf(targetKind)
      return connector === undefined
        ? { ok: false, code: 'unknown-target', message: `\`${scope.target}\` uses the \`${targetKind}\` connector, which is not installed` }
        : { ok: true, connector, name: `\`${targetKind}\`` }
    }

    // **A resource's form belongs to its protocol, not to the target's kind.**
    // A pod's password is MySQL's to describe: the cluster connector declares a
    // kubeconfig, and a person asked for "the database password" would be shown
    // the wrong fields. The protocol comes from the roster entry, where it is
    // recorded, so a caller never repeats it.
    const entry = this.deps.store.roster(scope.target).find(
      r => r.id === scope.resource && r.namespace === scope.namespace,
    )
    if (entry === undefined) {
      return {
        ok: false,
        code: 'unknown-target',
        // **Which fields to ask for is the roster's answer.** The entry records
        // the protocol, and the protocol is what decides whether this is a
        // password form or an issued document. So the way out is the same one the
        // connection refusal names: enumerate, and the entry appears.
        message: `\`${scope.target}\` has no roster entry for \`${scope.resource}\`, and that entry is what says `
          + 'which fields this credential needs. Run the enumeration that files it first — `targets_run` with '
          + 'the op that lists this kind.',
      }
    }
    // **A resource the cloud issues a credential for has no protocol.**
    // A database is spoken to over MySQL or PostgreSQL, so the form that asks
    // for its password is the protocol's. A cluster is not spoken to at all —
    // it is entered with a document the cloud issues — so the connector that
    // can open an edge to it is the one that knows how to obtain that document.
    //
    // **A protocol names a connector whether it speaks the protocol or opens an
    // edge in it.** `mysql` is spoken: the connector declares `connectStream`
    // and wraps the stream a transport handed it. `ssh` is opened: the connector
    // declares `connect` and is the edge itself. Both read the credential filed
    // under the resource, so both are the connector whose form collects it —
    // matching only the speaking half left an SSH hop with no form at all, which
    // the route could still be written for and then never authenticated.
    //
    // The speaking connector comes first: when both exist for one protocol, the
    // wrapper is the one `finishChannel` hands the resource's credential to,
    // so its fields are the ones that describe this resource.
    const collects = (m: MountedConnector): boolean =>
      m.connector.enrollment.some(e => e.method === 'form' || e.method === 'issued')
    const byProtocol = entry.protocol === undefined
      ? undefined
      : this.mounted.find(
        m => m.connector.protocol === entry.protocol && m.connector.connectStream !== undefined && collects(m),
      ) ?? this.mounted.find(
        m => m.connector.protocol === entry.protocol && m.connector.connect !== undefined && collects(m),
      )
    if (byProtocol !== undefined) {
      return { ok: true, connector: byProtocol.connector, name: `\`${entry.protocol}\`` }
    }
    // The protocol is served, and the connector that serves it collects nothing:
    // a `tcp` edge is reached by network position alone, so asking for its
    // credential has no answer to give. Said here rather than falling through,
    // because the message below would claim no connector for `tcp` is installed
    // while one is.
    if (entry.protocol !== undefined && this.mounted.some(m => m.connector.protocol === entry.protocol)) {
      return {
        ok: false,
        code: 'enrollment-failed',
        message: `\`${entry.protocol}\` is reached without a credential, so there is nothing to collect for ${scope.resource}`,
      }
    }
    const byKind = this.mounted.find(
      m => m.connector.connectFor?.includes(entry.kind) === true
        && m.connector.enrollment.some(e => e.method === 'form' || e.method === 'issued'),
    )
    if (byKind !== undefined) return { ok: true, connector: byKind.connector, name: byKind.id }
    // **A resource with no protocol is one a route has not made a way in yet.**
    // An ECS is enumerated with no protocol — the cloud knows it is a machine
    // and not what speaks on it — and a hop in a route is what supplies one.
    // Until then nothing says which form to draw, and the remedy is the route,
    // not an install: the message names that step rather than the connector,
    // because an agent reading "no connector collects this" goes looking for a
    // package when what it needs to write is the hop.
    if (entry.protocol === undefined) {
      return {
        ok: false,
        code: 'route-protocol',
        message: `\`${entry.kind}/${entry.id}\` has no protocol yet, so nothing says what its credential would `
          + 'authenticate. Write it into a route — `targets_route`, with `protocol: \'ssh\'` for a host — and the '
          + 'hop files it, then ask again.',
      }
    }
    return {
      ok: false,
      code: 'unknown-target',
      message: `no connector for \`${entry.protocol}\` is installed, so ${scope.resource}'s credential cannot be collected`,
    }
  }

  /**
   * File a credential a caller already holds.
   *
   * The general arm of the credential write: the tool asks a person through a
   * form, and a page that already collected the fields — a discovered
   * candidate, a prefill — writes them here. `parse` validates, then `describe`
   * composes the identity, in that order.
   */
  async setCredential(
    scope: CredentialScope,
    via: Enrollment['method'],
    value: unknown,
  ): Promise<ServiceOutcome<{ readonly target: TargetRecord; readonly probe?: ProbeResult }>> {
    const record = this.deps.store.get(scope.target)
    if (record === undefined) return fail('unknown-target', `no target is named \`${scope.target}\``)

    const owner = this.credentialOwner(scope, record.kind)
    if (!owner.ok) return fail(owner.code, owner.message)

    const parsed = owner.connector.parse(value, via)
    if (!parsed.ok) return fail('enrollment-failed', parsed.error)
    if (!this.deps.writeCredential(scope, parsed.auth)) {
      return fail('write-failed', 'the credential store could not be written')
    }
    this.fileIdentity(owner.connector, scope, parsed.auth)
    // Same rule as `askCredential`: probing the target for a resource's write
    // would report the account's credential as the answer to the resource's, and
    // the account is not what changed.
    if (scope.resource !== undefined) {
      return ok({ target: this.deps.store.get(scope.target) ?? record })
    }
    const probed = await this.probeTarget(scope.target)
    const updated = this.deps.store.get(scope.target) ?? record
    return ok({
      target: updated,
      ...(probed.ok && probed.value.probe !== undefined ? { probe: probed.value.probe } : {}),
    })
  }

  /**
   * Add a roster entry without anything having connected to it.
   *
   * A person who types in a database they already own knows its kind, id and
   * protocol, and nothing else can supply them. The `protocol` may be
   * omitted when the resource is only ever reached as a hop that names one —
   * the same machine may speak SSH to one route and nothing to another.
   */
  /**
   * Add one roster entry, or say why it was not added.
   *
   * **The answer is an outcome, not a record.** The store files onto an existing
   * target and silently drops an entry whose target it does not hold, so a
   * method that returned the record it was handed claimed a write that never
   * happened: `resource/add` on a misspelled target answered
   * `{ kind, id }` while the roster stayed empty.
   */
  addResource(target: string, resource: ResourceRecord): ServiceOutcome<ResourceRecord> {
    if (this.deps.store.get(target) === undefined) {
      return fail('unknown-target', `no target is named \`${target}\``)
    }
    this.deps.store.file(target, resource)
    return ok(resource)
  }

  /**
   * Remove one resource from a target's roster.
   *
   * **The key is `(kind, namespace, id)`, not `id`.** A pod name is not unique
   * across namespaces, so filing merges on the triple; a lookup on `id` alone
   * found the first entry and then deleted every entry with that id:
   * `mysql-0` in `prod` and in `default` both disappeared when one was removed.
   *
   * The omitted parts are filled from the first entry the id names, so a caller
   * that knows only a name still has one match to act on rather than deleting a
   * set it did not name.
   *
   * ## What else goes, and why it has to
   *
   * A roster entry is what a **route** names its hops by, and a route may name a
   * hop in another target's roster (`RouteHop.target`). Deleting the entry alone
   * leaves every such route pointing at something that no longer exists: the
   * next connect refuses `route-resource`, and — the part that makes it
   * unrepairable — `setRoute` refuses to write the route back, because it checks
   * that every hop's resource is in a roster. So the hops are removed here, in
   * the same call that makes them dangling.
   *
   * The credential goes too. It is filed under this resource's scope and names
   * nothing else, so leaving it behind keeps a secret in the store with no
   * record that points at it — which is not caution, it is an entry nobody can
   * read and nobody can find.
   *
   * @returns the entry removed, the hops taken out of routes, and whether a
   *   credential was deleted.
   */
  removeResource(
    target: string,
    id: string,
    namespace?: string,
    kind?: string,
  ): ResourceRemoval {
    const roster = this.deps.store.roster(target)
    const entry = roster.find(r => r.id === id
      && (namespace === undefined || r.namespace === namespace)
      && (kind === undefined || r.kind === kind))
    if (entry === undefined) return { removed: false, hops: [], credential: false }

    const scope: CredentialScope = {
      target,
      resource: entry.id,
      ...(entry.namespace === undefined ? {} : { namespace: entry.namespace }),
    }

    // **Every target's routes, both faces.** A hop with no `target` names the
    // roster of the target whose route it is written in, so the holder is
    // resolved the same way `walkRoute` resolves it — one rule, not two.
    // **Collected first, written once per target.** A record has two faces and
    // both can name this resource; rewriting each face as it was found wrote the
    // record twice and left `rest` holding whichever copy the second read
    // happened to return. One rewrite per target, from the snapshot this call
    // started with, is both cheaper and impossible to get half-right.
    const hops: RemovedHop[] = []
    const edits: {
      readonly record: TargetRecord
      readonly route: readonly RouteHop[]
      readonly serviceRoute: readonly RouteHop[]
    }[] = []
    for (const other of this.deps.store.all()) {
      const withoutIt = (field: 'route' | 'serviceRoute'): readonly RouteHop[] =>
        (other[field] ?? []).filter((hop) => {
          // A hop with no `target` names the roster of the target whose route it
          // is written in, which is the rule `walkRoute` applies.
          const holder = hop.target ?? other.label
          const matches = holder === target
            && hop.resource.kind === entry.kind
            && hop.resource.id === entry.id
            && hop.resource.namespace === entry.namespace
          if (!matches) return true
          hops.push({ target: other.label, field, resource: `${entry.kind}/${entry.id}` })
          return false
        })
      const route = withoutIt('route')
      const serviceRoute = withoutIt('serviceRoute')
      const unchanged = route.length === (other.route ?? []).length
        && serviceRoute.length === (other.serviceRoute ?? []).length
      if (unchanged) continue
      edits.push({ record: other, route, serviceRoute })
    }
    for (const edit of edits) {
      const { route: _route, serviceRoute: _serviceRoute, ...rest } = edit.record
      this.deps.store.put({
        ...rest,
        ...(edit.route.length === 0 ? {} : { route: edit.route }),
        ...(edit.serviceRoute.length === 0 ? {} : { serviceRoute: edit.serviceRoute }),
      })
    }

    this.deps.store.removeResource(target, entry.kind, entry.id, entry.namespace)
    // **Reported from the store, not assumed.** `deleteCredential` is a
    // best-effort write whose failure is swallowed by the plugin — so answering
    // `true` unconditionally would tell a person their secret is gone when it is
    // still in the store, which is the one claim this call must not guess at.
    const hadCredential = this.deps.readCredential(scope) !== undefined
    this.deps.deleteCredential(scope)
    return { removed: true, hops, credential: hadCredential }
  }

  /**
   * File what an operation returned, when it returned resources.
   *
   * **Whether an operation is a listing is not a flag the framework understands**
   * — a connector declares operations and each decides what it returns. So this
   * recognises a `ResourceRecord` by its shape and files those, and passes
   * anything else through untouched.
   *
   * That is what makes the second call possible: `list_pods` returns pods, they
   * enter the roster, and `targets_connect` can then name one. Without it the
   * model would learn a name it could never use.
   */
  private fileIfEnumeration(target: string, value: unknown): unknown {
    if (Array.isArray(value)) {
      const records = value.filter(isResourceRecord)
      for (const record of records) this.deps.store.file(target, record)
      return value
    }
    // A single object an operation returned, such as one `get` result.
    if (isResourceRecord(value)) this.deps.store.file(target, value)
    return value
  }

  // ── Running operations ───────────────────────────────────────────────────

  /**
   * Run one operation on a target's own service.
   *
   * The checks are the gate's: the operation is one the connector declares, this
   * session may run it, the credential is there, and — only if `serviceRoute` is
   * not empty — a stream is opened to the service first and handed to `run`.
   *
   * **The channels a `serviceRoute` opened live exactly as long as this call.**
   * `run` is an operation, not a handle: nothing is kept for the next call, and
   * the channels are released on the way out — including the way out that
   * throws, because a `terraform_apply` that failed must not leave an SSH
   * connection open behind it.
   */
  async runTarget(
    target: string,
    op: string,
    args: unknown,
    job?: JobWriter,
  ): Promise<unknown> {
    const record = this.deps.store.get(target)
    if (record === undefined) {
      throw new ToolRefusal('UNKNOWN_TARGET', `no target is named \`${target}\`. List them with \`targets_list\`.`)
    }
    const connector = this.connectorOf(record.kind)
    if (connector === undefined) {
      throw new ToolRefusal(
        'CONNECTOR_NOT_INSTALLED',
        `\`${target}\` uses the \`${record.kind}\` connector, which is not installed. Ask the person to install it.`,
      )
    }
    const spec = connector.targetOps?.find(o => o.name === op)
    if (spec === undefined) {
      throw new ToolRefusal(
        'UNKNOWN_OPERATION',
        `\`${target}\` does not offer \`${op}\`. Its operations are on the target's row in \`targets_list\`.`,
      )
    }
    await this.authorize(spec, record.label, args)
    if (connector.run === undefined) {
      throw new ToolRefusal('UNKNOWN_OPERATION', `\`${target}\` declares \`${op}\` but has no runner for it`)
    }

    // The same lock and the same refresh every other path uses: one rule
    // for every operation, so a renewal cannot race a read here either.
    const auth = await withTargetLock(target, async () => await this.readFresh(target, { target }))
    if (auth === undefined) {
      throw new ToolRefusal(
        'NO_CREDENTIAL',
        `\`${target}\` has no credential. Call \`aishell__target_credential\` so the person can add one, then retry.`,
      )
    }

    // A background operation hands the registry a spec and returns its id: the
    // call does not wait for the work, and the answer to the model is the job.
    // The stream that reaches the target's own service, when its API is private.
    // Opened **before** the background decision, because a background operation
    // on a private cluster needs it exactly as much as a foreground one: without
    // it the connector would dial an address AI Shell cannot reach.
    const serviceRoute = record.serviceRoute ?? []
    const walked = serviceRoute.length === 0
      ? undefined
      : await this.openServiceStream(target, record.kind, connector, serviceRoute)

    /** Close what the walk opened, on whichever path settled the operation. */
    const release = async (): Promise<void> => {
      if (walked !== undefined) await closeWalked(walked.opened)
    }

    // **The session's directory, resolved once and handed to the connector.**
    // An operation whose argument is a relative path needs this anchor, and
    // only this layer holds the agent the host's service takes. A failure to
    // resolve is not an error here: it is an absence, and a connector that
    // needs one says so when it looks.
    const workingDirectory = this.deps.workingDirectory === undefined
      ? undefined
      : await this.deps.workingDirectory().catch(() => undefined)

    /** What the connector learns about where it is running. */
    const contextFor = (jobWriter: JobWriter | undefined): RunContext => ({
      session: this.session(),
      ...(workingDirectory === undefined ? {} : { workingDirectory }),
      ...(jobWriter === undefined ? {} : { job: jobWriter }),
      ...(record.config === undefined ? {} : { config: record.config }),
    })

    if (spec.background === true) {
      if (this.deps.jobs === undefined) {
        await release()
        throw new ToolRefusal(
          'UNKNOWN_OPERATION',
          `\`${target}\` declares \`${op}\` as background, but this AI Shell has no job registry.`,
        )
      }
      // **Captured now, because settlement has no call scope**: the
      // registry runs `done` on its own stack, where nothing points at the
      // conversation that asked for the work.
      const owner = this.session()
      // **Registering the job is the last step that can fail before the work is
      // handed off, and the walk is already open.** `jobs.start` refuses
      // synchronously when the registry is full or the owner is not live, and a
      // throw here left the `serviceRoute` channels `walked` opened with no job
      // to release them — one leak per refused call.
      let id: string
      try {
        id = this.deps.jobs({
        label: `${target} ${op}`,
        owner,
        start: (jobHandle, signal) => {
          // **Emitted where the work actually begins, not where the call
          // returns.** `op.finished` is written at settlement for the same
          // reason: between the two instants a background operation does not
          // exist yet, and a row that said "操作中" there would be showing work
          // nobody started.
          this.announceBusy({ target, op, readOnly: spec.readOnly, busy: true })
          // The registry's own writer, which is what a background operation
          // reports through — not the `job` this call was handed, which is
          // absent when the caller is a tool rather than a job. The signal is
          // the registry's abort, and it is the only path a `cancel` has to the
          // work: the hook itself cannot await, but it can abort this.
          const context: RunContext = {
            ...contextFor(job),
            job: {
              append: (text, options) => { jobHandle.append(text, options) },
              updateProgress: line => { jobHandle.updateProgress(line) },
            },
            signal,
          }
          // **A `run` that throws before returning its hooks still emits a
          // start**, because the start is announced before the call. Without
          // this catch the row that began would never be told the work ended —
          // a synchronous throw otherwise leaves the start with no finish, and the
          // panel showed "操作中" forever for an operation that never ran.
          let started: ReturnType<NonNullable<typeof connector.run>>
          try {
            started = connector.run!(auth, op, args, context, walked?.stream)
          } catch (error) {
            this.announceBusy({
              target, op, readOnly: spec.readOnly, busy: false, session: owner,
            })
            this.recorder?.opFinished({
              target,
              op,
              readOnly: spec.readOnly,
              session: owner,
              result: isToolRefusal(error) ? 'refused' : 'failed',
              reason: error instanceof Error ? error.message : String(error),
            })
            void release()
            return {
              cancel: () => { /* nothing started */ },
              done: Promise.reject(error),
            }
          }
          // **The record is written when the work settles, not when the call
          // returns.** For a foreground operation those are one instant; here
          // they are minutes apart, and a trail recording `ran` when the call
          // returned would say an `apply` succeeded before terraform had read
          // its plan. The settle path is also where the channels a
          // `serviceRoute` opened are released.
          //
          // **It also runs on the way out that rejects**: a failed apply is the
          // record somebody reads later, and leaving it out is the one case a
          // trail must not miss.
          const settle = (settled: Promise<unknown>): Promise<unknown> =>
            settled.then(
              async (value: unknown) => {
                await release()
                this.announceBusy({
                  target, op, readOnly: spec.readOnly, busy: false, session: owner,
                })
                this.recorder?.opFinished({
                  target, op, readOnly: spec.readOnly, result: 'ran', reason: 'background', session: owner,
                })
                return value
              },
              async (error: unknown): Promise<never> => {
                await release()
                this.announceBusy({
                  target, op, readOnly: spec.readOnly, busy: false, session: owner,
                })
                this.recorder?.opFinished({
                  target,
                  op,
                  readOnly: spec.readOnly,
                  session: owner,
                  result: isToolRefusal(error) ? 'refused' : 'failed',
                  // A cancellation reads as what ended it, and only otherwise as
                  // the work's own failure — `killed` is distinct from a `reason`
                  // naming an error.
                  reason: signal.aborted
                    ? 'killed'
                    : error instanceof Error ? error.message : String(error),
                })
                throw error
              },
            )
          if (isBackgroundHooks(started)) {
            // A job the model can stop: `started.cancel` is what the registry's
            // synchronous `cancel` reaches, and the signal aborts the work.
            const done = settle(started.done)
            // Keyed on the handle's own id, not the `jobs(…)` return value: the
            // registry calls `start` synchronously and **before** it returns the
            // id, so a closure over the return value reads a variable that is not
            // assigned yet (`Cannot access 'id' before initialization`).
            this.recordJob(jobHandle.id, target, owner, () => { started.cancel() }, done)
            return { cancel: (reason?: string) => { started.cancel(reason) }, done }
          }
          // A connector that declared `background: true` but answered with a
          // promise has no cancel path: the work runs to completion and the job
          // can be observed but not stopped. `cancel` is present so the registry's
          // synchronous call has something to call.
          const done = settle(started)
          // Nothing to stop here: the connector offered no cancel hook.
          this.recordJob(jobHandle.id, target, owner, () => { /* nothing to stop */ }, done)
          return { cancel: () => { /* nothing to stop: no cancel path was offered */ }, done }
        },
        })
      } catch (error) {
        // The walk is open and no job owns it now, so this call releases it.
        await release()
        throw error
      }
      // **The answer is the job, and nothing is recorded yet.** The record is
      // written at settlement; recording here would claim the operation ran
      // before the work had started.
      return { kind: 'background', jobId: id }
    }

    // **`result` is what the call did; `outcome` is the audit vocabulary.** A
    // refusal is recorded before it propagates, so a trail shows the operation
    // that was denied rather than only the ones that ran.
    try {
      this.announceBusy({ target, op, readOnly: spec.readOnly, busy: true })
      const value = await this.fileIfEnumeration(
        target,
        await connector.run!(auth, op, args, contextFor(job), walked?.stream),
      )
      this.announceBusy({ target, op, readOnly: spec.readOnly, busy: false })
      this.recorder?.opFinished({ target, op, readOnly: spec.readOnly, result: 'ran' })
      return value
    } catch (error) {
      const refused = error instanceof ToolRefusal
      this.announceBusy({ target, op, readOnly: spec.readOnly, busy: false })
      this.recorder?.opFinished({
        target,
        op,
        readOnly: spec.readOnly,
        result: refused ? 'refused' : 'failed',
        reason: error instanceof Error ? error.message : String(error),
      })
      throw error
    } finally {
      // On the way out, including the way out that throws.
      await release()
    }
  }

  /**
   * Open the stream that reaches a target's own service.
   *
   * A private cluster's API server answers only from inside its network, so every
   * operation on it — a `list_pods` as much as a `terraform apply` — travels over
   * this stream instead of dialling the address from here. The last hop's
   * destination is the target's own service, which only its connector can name.
   */
  private async openServiceStream(
    target: string,
    kind: string,
    connector: Connector<unknown>,
    serviceRoute: readonly RouteHop[],
  ): Promise<{ readonly opened: readonly ConnectorChannel<unknown>[]; readonly stream: Duplex | undefined }> {
    if (connector.serviceAddress === undefined) {
      throw new ToolRefusal(
        'NO_TRANSPORT',
        `\`${target}\` has a service route, but its connector does not say where its service listens.`,
      )
    }
    return await walkRoute(this.walkDeps(), target, serviceRoute, { kind, id: target }, true)
  }

  /**
   * Run one operation on an open channel.
   *
   * The operation is one the channel offers, not one the target does: `sql` is
   * offered by a protocol-wrapped channel and nothing else, so a target-keyed
   * lookup would always answer "unknown operation".
   *
   * **The credential is read again, and a missing one is a refusal here** — a
   * channel's operations may sign each request, and a credential deleted since the
   * channel opened must not keep working through it.
   */
  async runOnChannel(
    handleId: string,
    op: string,
    args: unknown,
    job?: JobWriter,
  ): Promise<unknown> {
    const handle = this.registry.get(handleId, this.session())
    const spec = handle.ops.find(o => o.name === op)
    if (spec === undefined) {
      throw new ToolRefusal(
        'UNKNOWN_OPERATION',
        `this handle does not offer \`${op}\`. Open one that does, or read its operations from \`targets_connect\`.`,
      )
    }
    const record = this.deps.store.get(handle.target)
    if (record === undefined || this.connectorOf(record.kind) === undefined) {
      throw new ToolRefusal(
        'CONNECTOR_NOT_INSTALLED',
        `the connector for \`${handle.target}\` is gone, so this channel cannot be used.`,
      )
    }
    // **The in-flight marker is taken before anything this call waits on.**
    // `authFor` can reach a `refresh` that refreshes a token over the network,
    // and a sweep only asks whether the handle has work in flight — so marking
    // after it meant a TTL expiring during the refresh closed the channel, and
    // the operation then ran on a dead socket and recorded `failed`.
    const settled = this.registry.begin(handle)
    try {
      await this.authorize(spec, handle.target, args, handleId)

      // A channel says what its operations need of a credential. `'none'` was
      // authenticated when its socket opened — a MySQL session does not need the
      // password again for each statement — and a missing credential is not a
      // refusal for it. `'read'` signs each operation and does need one.
      const auth = handle.channel.credential === 'none'
        ? undefined
        : await this.authFor(handle)
      if (handle.channel.credential === 'read' && auth === undefined) {
        throw new ToolRefusal(
          'NO_CREDENTIAL',
          `\`${handle.resource.kind}/${handle.resource.id}\` has no credential any more. `
          + 'Call `aishell__resource_credential` so the person can add one, then open the channel again.',
        )
      }

      // The same context a target operation gets: the session, its directory,
      // and — for a channel — the job writer when the caller started one.
      const sessionDirectory = this.deps.workingDirectory === undefined
        ? undefined
        : await this.deps.workingDirectory().catch(() => undefined)
      const recorded = { target: handle.target, op, readOnly: spec.readOnly, handle: handleId }
      const channelContext: RunContext = {
        session: this.session(),
        ...(sessionDirectory === undefined ? {} : { workingDirectory: sessionDirectory }),
        ...(job === undefined ? {} : { job }),
        // **The second stream a WebSocket-speaking operation needs.** A
        // Kubernetes `exec` upgrades its connection and a WebSocket owns the
        // socket it upgraded, so it cannot share the one the handle was opened
        // on — and it must speak TLS to the API server, not to the pod's own
        // port. The framework walks the service route again and hands back the
        // stream it produces; a direct cluster has none to walk, and the
        // connector then dials its own.
        openServiceStream: async () => await this.openServiceAgain(handle.target),
      }
      try {
        this.announceBusy({ ...recorded, busy: true })
        // **The declaration decides, and only the operation itself is guarded.**
        // `authorize` above may sit on a write dialog for as long as the person
        // takes; holding the channel through that would make every queued call
        // wait for somebody else's confirmation and expire. What
        // `concurrent: false` protects is the state the operation holds — a
        // cursor, an open transaction — so the lock covers `run` and nothing else.
        const runIt = async (): Promise<unknown> =>
          await handle.channel.run(auth, op, args, channelContext)
        const value = spec.concurrent === false
          ? await withHandleLock(handleId, runIt)
          : await runIt()
        this.announceBusy({ ...recorded, busy: false })
        this.recorder?.opFinished({ ...recorded, result: 'ran' })
        return value
      } catch (error) {
        this.announceBusy({ ...recorded, busy: false })
        // **A busy channel is a refusal with a remedy, not a failure.** The
        // operation did not run and nothing is wrong with it; the model's next
        // step is to close the channel or wait, and a `failed` would send it
        // looking for a defect.
        const refusal = error instanceof HandleBusy
          ? new ToolRefusal(
            'HANDLE_BUSY',
            `\`${handle.resource.kind}/${handle.resource.id}\` is running another operation that cannot overlap `
            + `with this one, and it did not finish within ${String(HANDLE_LOCK_WAIT_MS / 1000)}s. `
            + 'Close the channel with `aishell__targets_close` and open a new one, or retry when it is free.',
          )
          : error
        this.recorder?.opFinished({
          ...recorded,
          result: refusal instanceof ToolRefusal ? 'refused' : 'failed',
          reason: refusal instanceof Error ? refusal.message : String(refusal),
        })
        throw refusal
      }
    } finally {
      settled()
    }
  }

  /**
   * The gate: may this session run this operation on this target.
   *
   * Authority is `(session, target)` and it starts read-only for every pair. A
   * write reaches a real system, so it needs the person to have granted the
   * pair — which only the panel's switch does.
   *
   * **A refused write has no dialog.** The person is the only party that can
   * widen a pair, and a session that could obtain a widening from its own
   * conversation would be one that grants itself authority. So this answers
   * `READ_ONLY` and names the surface, rather than raising a card the model
   * asked for.
   *
   * **The operation's own answer decides first, and it is asked with the call's
   * arguments.** An operation whose nature depends on the call — a generic
   * signed request — narrows itself through `isReadOnlyCall`; everything else
   * answers from its declaration. A refused narrowing is not a hole: it fails
   * toward `writable`, which is the stricter answer.
   *
   * @param spec - the operation, as the connector declared it.
   * @param target - the target it runs on.
   * @param args - the call's arguments, given to `isReadOnlyCall`.
   */
  private async authorize(
    spec: OpSpec,
    target: string,
    args: unknown,
    handle?: string,
  ): Promise<void> {
    if (this.readsOnly(spec, args)) return
    if (!this.writable(target)) this.refuseReadOnly(target, spec.name, spec.readOnly, handle)
    // **The middle tier asks, and it is the caller that can ask.** This method
    // runs on the service's stack, where there is no agent and therefore no
    // card; the tool call that dispatched the write still holds its agent and
    // asks there, before running. So this only records which tier the pair is on.
  }

  /**
   * Whether a write on this target has to be confirmed before it runs.
   *
   * **Read between `authorize` and the operation, never inside one.** The middle
   * tier permits the write; what it withholds is permission for the *next* one,
   * and each call asks again. A pair at `confirm` that was not asked would be a
   * pair at `autonomousWrite` with a different label.
   */
  needsConfirmation(target: string): boolean {
    return this.permission(target) === 'approvedWrite'
  }

  /**
   * Refuse one write, after recording it.
   *
   * Split out of `authorize` because a second caller needs the same three
   * steps: record, refuse, name the remedy. A duplicated refusal would be a
   * second place for the trail to be forgotten.
   *
   * **The remedy is the person's switch, and that is the only one.** No tool
   * call can obtain authority: a grant obtained from the conversation that
   * asked is a grant that conversation gave itself, so the widening belongs to
   * a surface the model does not have.
   */
  private refuseReadOnly(target: string, op: string, readOnly: boolean, handle?: string): never {
    // **The refusal is recorded here, before it is thrown.** The trail's job is
    // to say what was attempted, and a denied operation is exactly the fact a
    // person reads a trail for. Recording it at the call site instead would
    // mean two places to forget: one field would say `refused` and the other
    // `denied`, and a reader would have to know both.
    this.recorder?.opFinished({
      target,
      op,
      readOnly,
      result: 'refused',
      reason: 'READ_ONLY',
      ...(handle === undefined ? {} : { handle }),
    })
    throw new ToolRefusal(
      'READ_ONLY',
      `\`${target}\` is read-only in this session, so \`${op}\` did not run. Ask the person to change the tier on `
      + `that environment's row in the Environments panel, then call again.`,
    )
  }

  /**
   * Whether this call reads.
   *
   * The declared answer wins when it says so; otherwise the connector is asked
   * about this one call. Everything other than an explicit `true` — absent
   * member, a throw, a non-boolean, a `false` — counts as a write, because a
   * gate whose default is "allow" is one an unexpected value opens.
   */
  private readsOnly(spec: OpSpec, args: unknown): boolean {
    if (spec.readOnly) return true
    try {
      return spec.isReadOnlyCall?.(args) === true
    } catch {
      return false
    }
  }

  /**
   * Whether a call the tool is about to make is a read.
   *
   * **One rule, asked by two parties.** The gate decides whether the write is
   * permitted at all; the tool decides whether to raise the confirmation card
   * first. A tool that re-derived this from `spec.readOnly` would miss the
   * operations whose nature depends on the call — a generic signed request — and
   * ask a person to approve a `GET`.
   *
   * @param target - the target the call runs on.
   * @param op - the operation's name, as the connector declared it.
   * @param args - the call's arguments, given to `isReadOnlyCall`.
   * @returns whether the call leaves the system as it found it. An unknown
   *   operation answers `false`: it is about to be refused anyway, and the
   *   stricter answer is the one that costs nothing here.
   */
  callReadsOnly(target: string, op: string, args: unknown): boolean {
    const record = this.deps.store.get(target)
    const connector = record === undefined ? undefined : this.connectorOf(record.kind)
    const spec = connector?.targetOps?.find(o => o.name === op)
    return spec === undefined ? false : this.readsOnly(spec, args)
  }

  /**
   * The target a live handle belongs to, or nothing.
   *
   * **A separate read rather than a public field on the handle**, because the
   * tool needs the label before it can ask the authority question, and a
   * handle that is gone answers nothing — the call it is about to make will
   * refuse with the message the model needs, and no card should precede that.
   */
  liveHandleTarget(handle: string): string | undefined {
    return this.registry.peek(handle)?.target
  }

  /** Whether a call on an open channel is a read, by the same rule. */
  channelCallReadsOnly(handle: string, op: string, args: unknown): boolean {
    const live = this.registry.peek(handle)
    const spec = live?.ops.find(o => o.name === op)
    return spec === undefined ? false : this.readsOnly(spec, args)
  }

  /**
   * Release everything one session left behind.
   *
   * The host announces `session/disposed`, and this is the framework's side of it.
   * The teardown follows the same rule every other path uses: what that session
   * opened is closed in reverse, and its authority is dropped. Nothing is kept —
   * no tombstone, no record of which session had held a handle — because a caller
   * does the same thing either way.
   *
   * @returns the handles that were closed.
   */
  async forgetSession(session: string): Promise<readonly string[]> {
    // The session's own background work is stopped and awaited first, on the
    // same rule a target removal follows: tearing a channel out
    // from under a running operation fails it with an error about the pipe
    // rather than about its work.
    // oxlint-disable-next-line no-useless-spread -- see `removeTarget`
    for (const job of [...this.jobsByTarget.values()]) {
      if (job.session !== session) continue
      job.kill()
      // oxlint-disable-next-line no-await-in-loop -- see `removeTarget`
      await job.done
    }
    const closed = await this.registry.closeWhere(handle => handle.session === session, 'session-disposed')
    this.permissions.delete(session)
    return closed
  }

  /**
   * Whether this session may change things on this target.
   *
   * Authority lives here and not behind the dependency: one source, and every
   * teardown path that drops it drops the same map.
   */
  permission(target: string): Permission {
    return this.permissions.get(this.session())?.get(target) ?? this.startupPosture
  }

  /** Whether this session may change things on this target at all. */
  writable(target: string): boolean {
    return permitsWrite(this.permission(target))
  }

  /**
   * Set one session's authority over one target.
   *
   * A label no target holds is refused: an entry for one would sit in the map for
   * the life of the session, never shown and never reachable, and the person would
   * believe they had set something.
   *
   * **Setting the posture's own value removes the entry**, which is what keeps
   * the map a record of differences rather than of values. The two spellings
   * would answer the same question, and two spellings of one answer is how a
   * reader ends up believing a pair is pinned when it is merely defaulting.
   */
  setWritable(target: string, permission: Permission): boolean {
    if (this.deps.store.get(target) === undefined) return false
    const session = this.session()
    const from = this.permission(target)

    const byTarget = this.permissions.get(session)
    if (permission === this.startupPosture) {
      byTarget?.delete(target)
      if (byTarget !== undefined && byTarget.size === 0) this.permissions.delete(session)
    } else {
      const next = byTarget ?? new Map<string, Permission>()
      next.set(target, permission)
      this.permissions.set(session, next)
    }

    // **The row renders from the event, not from this reply.** Two writers for
    // one fact is how a row shows a mode the gate is not enforcing.
    if (from !== permission) this.recorder?.modeChanged(session, target, from, permission)
    return true
  }

}