/**
 * The connector contract — what a provider implements, and nothing else.
 *
 * ## Why this file is types only
 *
 * A provider imports this as `import type`, which disappears at compile time, so
 * a provider has no runtime dependency on this framework. That is the direction
 * the dependency graph has to point: the framework never names a provider, and a
 * provider never resolves this package at run time — it reaches the service
 * through Cordis's runtime merge instead.
 *
 * ## The two questions
 *
 * Every type here answers one of two: **what exists** (a target, and the
 * resources inside it) or **how to reach it** (a route, an edge, a transport).
 * The trouble begins when one is answered by the other, and the field comments
 * below are where that separation is enforced.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/types
 */

import type { Duplex } from 'node:stream'

/**
 * What one conversation may do to one target.
 *
 * ## Why it lives here and not beside the service
 *
 * **Three packages name this type and only one may define it**: the host service
 * that enforces it, the recorder that announces a change to it, and the browser
 * half that draws it. The client is a separate bundle — it cannot import the
 * host module at run time — so the declaration lives in this file, which is
 * types-only and therefore erased at compile time by everyone who imports it.
 * A `type` is the one thing a browser bundle can share with a host module
 * without dragging the module with it.
 *
 * ## What the three values mean
 *
 * They name **who decides a write goes through**, which is what actually
 * separates them — `readOnly` (nobody may), `approvedWrite` (the person, each
 * time), `autonomousWrite` (the agent itself). The order is the escalation order
 * and every surface draws them left to right.
 */
export type Permission = 'readOnly' | 'approvedWrite' | 'autonomousWrite'

/** Whether a tier lets a write through at all, ignoring whether it is approved. */
export function permitsWrite(permission: Permission): boolean {
  return permission !== 'readOnly'
}

/**
 * Whether a value is one of the three tiers.
 *
 * **A guard, so a wire boundary does not restate the union.** The rpc endpoint
 * receives `unknown`; without this it would compare against three literals of
 * its own, which is the second copy of the declaration that this file exists to
 * prevent.
 */
export function isPermission(value: unknown): value is Permission {
  return value === 'readOnly' || value === 'approvedWrite' || value === 'autonomousWrite'
}

/** Text in more than one language, for a surface that shows the reader's. */
export interface LocalizedText {
  readonly en: string
  readonly zh?: string
}

/**
 * Where an edge sends its bytes.
 *
 * `host` is absent when the resource's own system resolves the name — a pod
 * reached through a port-forward carries a port and no address, because the
 * cluster API resolves the name and there is no address in the picture.
 */
export interface Endpoint {
  readonly host?: string
  readonly port: number
}

/**
 * What a caller names when it wants a resource.
 *
 * ## `id` and not `name`
 *
 * The same value a `ResourceRecord` stores as `id`, and the same value an
 * enumeration returns. One word for one value: a reference and a record name the
 * same thing, so an enumeration's output goes into a reference without a rename
 * and a roster lookup needs no mapping between two spellings.
 *
 * ## `namespace`
 *
 * Present exactly when the name is not unique on its own. A pod name is unique
 * inside one namespace and nowhere else, so `mysql-0` in `prod` and `mysql-0` in
 * `default` are two resources with one name.
 *
 * ## `endpoint`
 *
 * On the *reference* and not on the roster, because it belongs to a route hop:
 * the same database is dialled at one address from one route and reached by name
 * from another. A caller that knows the address supplies one, and it overrides
 * whatever the roster cached.
 */
export interface ResourceRef {
  readonly kind: string
  readonly id: string
  readonly namespace?: string
  readonly endpoint?: Endpoint
  /**
   * The container an operation on this resource runs in.
   *
   * **Carried on the reference so the transport that opens the edge does not have
   * to ask again.** The roster records what an enumeration learned, and this is
   * one of those facts: a pod object names its container, and a connection that
   * re-read the pod would need a second connection to the API server. `endpoint`
   * travels for the same reason.
   */
  readonly container?: string
}

/**
 * One hop of a route: an edge, and what it enters.
 *
 * ## `target`
 *
 * The target this hop's resource lives in. Absent means the target the channel is
 * being opened on — the ordinary case. Present is what lets one bastion serve
 * several accounts: the machine was deployed inside one of them, and the others
 * reach it by naming that one rather than keeping their own record of it.
 *
 * ## `resource`
 *
 * What this edge enters. Its `endpoint` is where to dial, and it overrides the
 * roster's cached one: the first hop is entered from outside and wants a public
 * address, the ones after it from inside and want a private one.
 *
 * ## `protocol`
 *
 * What speaks on `resource`, when the roster entry does not say. An ECS is
 * enumerated with no protocol — the cloud knows it is a machine and not what
 * speaks on it — so the person writing the route supplies it, and that is also
 * the decision that this resource is a way in.
 *
 * Once a route is written, this is filed onto the roster entry, so the two become
 * one value: a later hop that omits the field inherits the roster's answer rather
 * than emptying it.
 */
export interface RouteHop {
  readonly target?: string
  readonly resource: ResourceRef
  readonly protocol?: string
}

/** What an enumeration learned about a resource. */
export interface ResourceRecord {
  readonly kind: string
  /**
   * The name a caller reaches it by — `bastion-1`, `mysql-0`, `rds-prod`.
   *
   * **This is the system's own name for the thing, not its primary key.** Every
   * caller-facing surface takes it: `targets_connect` and `targets_route` name a
   * resource by `(kind, id)`, the credential key is built from it, and an audit
   * line a person reads is written with it. A UUID would be equally unique and
   * unreadable.
   */
  readonly id: string
  /** The scope that makes `id` unique, when the system has one. Merging and the
   *  credential key both use `(kind, namespace, id)` for that reason. */
  readonly namespace?: string
  /** Absent when nothing declared one: an `ecs` enumeration says what machine
   *  exists and not what speaks on it, so a route hop supplies it. */
  readonly protocol?: string
  /** What an enumeration learned about dialling it, when the system reports one
   *  and it does not change. A route hop's `endpoint` overrides it. */
  readonly endpoint?: Endpoint
  /**
   * The container a pod's operation runs in, when the system names one.
   *
   * **A pod's name is not its container's**, and Kubernetes' `exec` takes the
   * container. The pod object carries both — `metadata.name` is
   * `redis-cbd644d46-6msjv`, `spec.containers[0].name` is `redis` — and an
   * enumeration that reads the object for its ports has the container name at the
   * same moment. Measured: an `exec` that passed the pod name as the container
   * was refused with `container redis-cbd644d46-6msjv is not valid for pod …`.
   *
   * **Recorded rather than looked up later.** A `serviceRoute` cluster reaches
   * the API server through one forwarded TCP stream, and a fresh read to learn
   * the container would put a second TLS layer on that stream — the fault
   * `TunnelAgent` is built to avoid. The enumeration already paid for the read, so
   * the answer travels with the reference the same way `endpoint` does.
   */
  readonly container?: string
  /**
   * What the enumeration saw about this resource, beyond what dialling it takes.
   *
   * **The listing is the call everybody makes**, and asking it for the address
   * alone means every follow-up question — is it running, what size is it, what
   * else does it answer on — costs a second request for a fact the first one
   * already carried. A record keeps what the system reported, so an answer the
   * caller already paid for is not paid for twice.
   *
   * **Free-form on purpose.** This framework does not know what a given system
   * considers worth reporting; the connector that read the object does. The map
   * travels as-is to a caller and is not interpreted here, which is what lets a
   * cloud report its own vocabulary without the roster learning it. Nothing
   * branches on a key, so a new one is a change to the connector alone.
   */
  readonly facts?: Readonly<Record<string, unknown>>
}

/** What a person configured for one target. */
export interface TargetRecord {
  readonly label: string
  readonly kind: string
  readonly description?: string
  /** How to reach this target's own resources, in order. Empty or absent means
   *  AI Shell is already inside its network. */
  readonly route?: readonly RouteHop[]
  /**
   * How to reach this target's own service — its API — when that service is not
   * on a network AI Shell can dial.
   *
   * Absent or empty for most targets: a cloud account's API is public. Present
   * for a private cluster, whose API server answers only from inside the VPC.
   *
   * **`route` and `serviceRoute` are alternatives, not a stack.** A target's
   * resources are reachable either through this host and `route`, or through its
   * service and `serviceRoute` — never both, which is why `setRoute` refuses a
   * target that needs both.
   */
  readonly serviceRoute?: readonly RouteHop[]
  /**
   * What the credential filed for this target is, composed by `describe`.
   *
   * Written by `setCredential`, never by `setTarget`: it describes the credential
   * that is stored, so it appears when one is written. Absent when no
   * credential is stored.
   *
   * **A name a probe learned is not here.** It rides on `probe`'s own answer,
   * which is replaced whole on every probe — so a credential that is refused
   * forgets the account it used to name, without a second field to keep in step.
   */
  readonly identity?: CredentialIdentity
  /**
   * What the last probe found, when one has run.
   *
   * **The answer is stored; the state is derived from it**, in one place.
   * Keeping the four-way state instead would put a second copy of the
   * same fact in the index, and the two would disagree the first time a probe
   * ran without a write.
   *
   * Absent means no probe has ever run — different from `unknown`, which means
   * one ran and decided nothing.
   */
  readonly probe?: ProbeResult
  /**
   * This target's own configuration, shaped by its connector.
   *
   * **The framework stores this and reads no key from it.** What belongs here is
   * whatever the connector behind the target's kind needs to remember beyond a
   * credential: where a deployment's state lives, which namespace a cluster
   * defaults to, which database a connection opens. A Kubernetes target has no
   * terraform state, and a slot that named one would hand it one anyway — so the
   * slot is opaque, and only the connector that declared the shape knows it.
   *
   * **It is not a credential.** A credential is a secret, kept where the agent
   * cannot read it; this is configuration a person set, and a model reads it from
   * `targets_list` to know what it is working with.
   *
   * Written through `setTarget` under the same confirmation a route gets, and
   * validated by the connector that declared it, never by this framework.
   */
  readonly config?: unknown
}

/**
 * An operation one target or channel offers.
 *
 * `readOnly` belongs to the declaration, not the call: a model passing
 * `(handle, op, args)` never says whether it is doing something that changes
 * state, and a connector cannot be tricked into a write by a model asserting its
 * operation is safe.
 *
 * `concurrent` is not implied by `readOnly`. A read that walks a cursor or holds a
 * transaction open is stateful even though it changes nothing.
 */
export interface OpSpec {
  readonly name: string
  readonly description: string
  /**
   * Whether this operation leaves every managed system exactly as it found it.
   *
   * **The only question `readOnly` answers is "does this change a resource".**
   * A cloud object, a Kubernetes object, a row in a database: anything whose
   * state another party can observe. Writing a file on this machine is not a
   * change to a managed system — a plan writes its working directory and
   * changes no resource, so it is a read.
   *
   * The distinction is what the gate acts on: a read runs in a read-only
   * session, because investigating is what a read-only session is for, and a
   * change needs the person to have granted it.
   *
   * Model-visible, and the only read/write answer a model is given.
   */
  readonly readOnly: boolean
  readonly args: unknown
  readonly output: unknown
  readonly runsOn: 'target' | 'channel'
  readonly background?: boolean
  readonly concurrent?: boolean
  /**
   * Narrow one call of an operation whose read/write nature depends on it.
   *
   * A generic signed request has no single answer: `GET /v1/servers` reads and
   * `DELETE /v1/servers/x` does not, and one boolean cannot say both. This is
   * where that operation answers per call, in the same shape the host's own
   * `isConcurrencySafe(args)` gives a tool.
   *
   * **It is asked of the connector, never checked by the framework** — the
   * connector stays the only authority on what it speaks, as it is for
   * `readOnly`. The framework `trusts and records` the answer; it does not
   * verify one.
   *
   * **Never visible to the model.** `toJson` drops it, so the `ops` catalogue a
   * model reads is byte-identical whether or not this member exists; the answer
   * is used by the gate alone.
   *
   * **Pure and synchronous, reading `args` and nothing else** — no network, no
   * credential store. A function that probed would let a call earn its own
   * permission. A throw, a non-boolean, or an absent member counts as a write:
   * the gate's default is never "allow".
   */
  readonly isReadOnlyCall?: (args: unknown) => boolean
}

/**
 * A channel a connector opened, and the operations it offers.
 *
 * This is the shape the host itself uses for a resource a caller must not
 * inspect: an `AgentHandle` carries the agent and its own `dispose()`, and the
 * provider reaches the teardown internally. The same division applies — the
 * framework owns *when* a channel closes, the connector owns *what closing it
 * means*. That is what lets a Kubernetes connector close the WebSocket underneath
 * a port-forward, and an SSH connector close one forwarded channel without
 * tearing down the connection it shares with others.
 *
 * ## What the framework reads
 *
 * Two members, each once. `stream` is taken when the channel is created and
 * handed to the next hop of a route or to the protocol connector — never stored
 * on a handle, never returned by a tool. `credential` is read when the channel is
 * created, to decide whether `exec` supplies an `auth` at all.
 *
 * Everything else stays closed to the framework, which is the point of the
 * `AgentHandle` comparison: what is exposed is what the framework must do.
 */
export interface ConnectorChannel<Auth> {
  readonly ops: readonly OpSpec[]
  readonly stream?: Duplex
  /**
   * What `run`'s `auth` is for on this channel.
   *
   * `'none'`   — the socket was authenticated when it opened, and its operations
   *              need no credential: a MySQL session, a Redis connection.
   * `'read'`   — each operation authenticates itself and needs the current
   *              credential: a signed HTTP request, a Kubernetes `exec` that
   *              opens a new WebSocket per call.
   *
   * The framework reads this once at creation, so `exec` knows whether to read
   * the credential and whether a missing one is a refusal.
   */
  readonly credential: 'none' | 'read'
  /** `auth` is absent for a channel whose `credential` is `'none'`: its socket
   *  was authenticated when it opened and its operations need no credential. */
  run(auth: Auth | undefined, op: string, args: unknown, context: RunContext): Promise<unknown>
  close(): Promise<void>
}

/**
 * The job a `background: true` operation writes through.
 *
 * The host's `JobHandle`, narrowed to what a connector may do with it. Identity
 * and lifecycle belong to the registry: a connector cannot end the job, cannot
 * read it, and never sees another caller's cursor. It writes, and the model and
 * the Session panel read — different readers, different cursors, one ring.
 */
/**
 * What a background operation hands back instead of a result.
 *
 * `cancel` is synchronous and idempotent: the registry calls it from a control
 * path that cannot wait, and a second call must not fail. `done` resolves when
 * the work has finished **and released its resources**, not merely when the last
 * answer arrived.
 */
export interface BackgroundHooks {
  cancel(reason?: string): void
  done: Promise<unknown>
}

export interface JobWriter {
  append(text: string, options?: { readonly channel?: 'stdout' | 'stderr' | 'log' }): void
  updateProgress(line: string): void
}

/** How a value was collected. An enrollment is not stored; what `parse`
 *  normalized is. */
export type Enrollment =
  | { readonly method: 'oauth'; readonly issuer: string; readonly clientId: string
      readonly scopes: readonly string[]; readonly flow: 'loopback' | 'device' }
  /** The form's fields, as a schemastery schema. `toJSON()` is what crosses the
   *  host boundary: the settings surface rehydrates it, so the shape has to be
   *  the serialized one rather than the callable schema object. */
  | { readonly method: 'form'
      readonly schema: SchemasterySchema
      /**
       * Which fields each choice in a picker hides, when the form asks one of
       * two ways in.
       *
       * **A serialized schema describes one node at a time, so it cannot say
       * that choosing `password` makes `privateKey` unnecessary.** That link is
       * between a field's value and other fields' keys, and it belongs here:
       * the connector is what knows which of its fields are alternative proofs
       * of the same thing.
       *
       * A choice with no entry hides nothing, so a picker nobody declared this
       * for leaves every field on screen. Absent means the same.
       */
      readonly hidesWhen?: Readonly<Record<string, readonly string[]>> }
  | { readonly method: 'discover'; readonly scan: () => Promise<readonly DiscoveredAuth[]> }
  /**
   * The connector obtains the credential from the system itself.
   *
   * **Not every resource's secret is a person's to type.** A database password
   * exists because somebody set it, so it arrives through a form. A cluster's
   * kubeconfig is issued by the cloud on request, and asking a person to paste
   * one would make them fetch it from a console first — the step this exists to
   * remove.
   *
   * `issue` is handed the resource it is for, because the system is asked *for
   * that resource*: one call per cluster, and the answer is that cluster's own
   * document.
   */
  | { readonly method: 'issued'
      /**
       * The resource kind this enrollment mints a credential for.
       *
       * **A declaration, because a surface has to know it without asking.** The
       * form cannot be drawn until the asker knows whether this connector speaks
       * for that resource, and `issue` is a function that only runs on demand — so
       * a row that could not see the kind had to fall back to "this resource has no
       * protocol, so somebody might issue it", which is how a Kubernetes pod came
       * to offer a control that could only answer `this account issues a credential
       * for a cluster, and a pod is not one of those`.
       */
      readonly kind: string
      readonly issue: (auth: unknown, request: IssueRequest) => Promise<unknown> }
  | { readonly method: 'none' }

/**
 * Which resource a credential is being issued for.
 *
 * The target is named as well as the resource: a connector holds no target of
 * its own, and a cluster's location — its region and project — is a fact about
 * the account the resource was listed under.
 *
 * `issue` also receives the **target's own credential**, because issuing is the
 * system being asked: a cluster's kubeconfig comes from the cloud, and the cloud
 * is reached with the account's key pair. A form needs no such argument — the
 * person supplies what the form asks for — which is why it appears here and
 * nowhere else in this union.
 */
export interface IssueRequest {
  /** The target the resource belongs to. */
  readonly target: string
  /** The resource, as the roster filed it. */
  readonly resource: ResourceRef
}

/**
 * A schemastery schema, serialized.
 *
 * `Schema.toJSON()` produces a plain, JSON-safe tree that the settings surface
 * rebuilds a callable schema from — the same round trip `aishell-dsh-credentials`
 * already relies on. It is a real type and not `unknown` because two packages
 * have to agree on it: the connector writes the form's fields, and the settings
 * surface reads them. `unknown` would defer that agreement to the first form a
 * person opens.
 */
export type SchemasterySchema = ReturnType<typeof import('@deepseek-ai/schemastery').default.prototype.toJSON>

/** One setting a connector accepts, as a caller needs to name it. */
export interface ConfigField {
  /** The key `targets_config` takes. */
  readonly key: string
  /**
   * What the setting is for, in the reader's language.
   *
   * The connector's own sentence, carried through rather than summarized:
   * only the connector knows what its field means, and a rephrasing here would
   * be a second description to keep in step.
   */
  readonly description?: LocalizedText
  /** Whether a value is required for the connector to work at all. */
  readonly required: boolean
}

/**
 * An enrollment as it crosses the wire.
 *
 * The same four ways, minus anything a caller cannot serialize: a `discover`
 * enrollment keeps its identity and loses its scanner. Running the scan is a
 * separate call (`discover(kind)`), which is what lets a surface draw "there are
 * three ways to add this" without holding a function that reads the filesystem.
 */
export type EnrollmentSummary =
  | { readonly method: 'oauth'; readonly issuer: string; readonly clientId: string
      readonly scopes: readonly string[]; readonly flow: 'loopback' | 'device' }
  /** `hidesWhen` crosses too: a surface that draws the form is what needs it,
   *  and it is a declaration about the fields rather than a function over the
   *  environment. */
  | { readonly method: 'form'
      readonly schema: SchemasterySchema
      readonly hidesWhen?: Readonly<Record<string, readonly string[]>> }
  | { readonly method: 'discover' }
  /** The resource kind it mints for, so a row can decide whether to offer it. */
  | { readonly method: 'issued'; readonly kind: string }
  | { readonly method: 'none' }

/** One candidate a connector found in the environment, before the person picks. */
export interface DiscoveredAuth {
  readonly label: string
  readonly raw: unknown
}

/** The result of validating what an enrollment produced. */
export type ParseResult<Auth> =
  | { readonly ok: true; readonly auth: Auth }
  | { readonly ok: false; readonly error: string }

/**
 * A connector's mark, drawn in the two tones a row can need.
 *
 * **SVG path data, not a component.** The host half is where a connector is
 * declared, and a React element there would drag the browser's runtime into a
 * Node package. Path data is data: the browser half renders it, and a connector
 * needs to know nothing about how a surface draws.
 */
export interface ConnectorIcon {
  /**
   * The drawing, in the `0 0 16 16` box.
   *
   * Either one `d` for a single path, or several for a mark built from more than
   * one stroke. Everything is stroked with the surface's own `currentColor`, so
   * a theme change moves the icon with it.
   */
  readonly paths: readonly string[]
  /**
   * What the mark means, for a screen reader.
   *
   * **The icon is the connector's name on screen**, so this is not decoration:
   * a person who cannot see it hears `label` through this. It is separate from
   * `label` because a surface may draw the icon where the label is not, and one
   * name for the drawing is what keeps the two from contradicting.
   */
  readonly description: LocalizedText
}

/** How one stored credential authenticates, computed by `describe` and never
 *  stored. */
export interface AuthDescription {
  /** Stable identifier: `ak_sk`, `sts`, `token`, `client-certificate`, … */
  readonly method: string
  readonly label: LocalizedText
  /** What this credential is, in the two facts a person distinguishes it by.
   *
   *  Composed here because only the connector knows which fields identify the
   *  credential. **No member may carry a value that would let somebody use the
   *  credential**, because both are stored in plaintext in the index. */
  readonly identity: CredentialIdentity
}

/**
 * What one credential's identity is, when the connector can learn it.
 *
 * **Separate from `describe`, because one of them is pure and the other is a
 * network call.** `describe` composes the line from the credential alone, so a
 * surface can draw it without waiting on anything; the account a key belongs to
 * is not in the key, and a connector that fetched it inside `describe` would
 * make every list render depend on a round trip.
 *
 * So the identity is learned where a round trip already happens. A probe reaches
 * the system to answer whether the credential works; the body of that answer
 * commonly names who it belongs to, and the probe reports it alongside the
 * outcome. It is stored on the target's row, which is what the list reads.
 *
 * Absent for a credential that has no identity of its own to name, and for a
 * probe that could not reach the system at all.
 */
export interface CredentialIdentity {
  /**
   * The credential itself, as a person recognises it: a masked access key, a
   * cluster name, a key fingerprint. Required, because `describe` composes it
   * from the credential alone and can always answer.
   *
   * **Never a value that would let somebody authenticate**, since it is stored in
   * plaintext in the index.
   */
  readonly id: string
  /**
   * Who or what this credential acts as: the IAM user, the database user, the
   * cluster in its context.
   *
   * Optional, and that is the whole reason a probe exists: a credential may
   * carry its own name (a kubeconfig names its context, a database URL names its
   * user), or it may not — an access key pair names nothing but itself, and the
   * account behind it is known only by asking IAM.
   */
  readonly name?: string
}

/**
 * What a probe found.
 *
 * The third answer is the one a boolean loses: "the system refused it" and
 * "nothing came back" are different facts. The first says replace the credential,
 * the second says wait.
 */
export type ProbeResult =
  | {
    readonly outcome: 'verified'
    readonly checkedAt: number
    /**
     * Who the system said this credential acts as, when the answer carries it.
     *
     * **Only `name`.** The `id` belongs to `describe`, which composes it from the
     * credential itself; a probe that also returned an id would give one
     * credential two of them, and whichever was written last would win.
     */
    readonly identity?: { readonly name: string }
  }
  | { readonly outcome: 'rejected'; readonly reason: string; readonly checkedAt: number }
  | { readonly outcome: 'unknown'; readonly reason: string; readonly checkedAt: number }

/** A target's credential has one of four states, derived on every read. */
export type CredentialState =
  /** none stored; a call fails with `NO_CREDENTIAL` */
  | 'absent'
  /** stored, and nothing conclusive is known */
  | 'unverified'
  /** stored, and the last probe reached the system */
  | 'verified'
  /** stored, and the last probe was refused by it */
  | 'rejected'

/**
 * The roles a connector holds, derived from the methods it implements.
 *
 * `target` — it declares a `kind` and `targetOps`/`run`, so a person may
 *            configure one.
 * `transport` — it declares `connect`, so it can open an edge.
 * `protocol` — it declares `connectStream`, so it can speak on a channel.
 * `identify` — it declares `identify`, so it can recognise itself on a stream
 *            nobody has named. A protocol connector without it is asked nothing,
 *            which is the honest state for a protocol whose client speaks first
 *            and whose probe would therefore have to send a credential.
 *
 * Derived rather than declared beside the methods, because a connector that
 * declared "protocol" and then implemented `connect` would be two answers to one
 * question.
 */
export type ConnectorRole = 'target' | 'transport' | 'protocol' | 'identify'

/** What one mounted connector can serve as. */
export interface ConnectorSummary {
  /** The package that registered it — the connector's identity, since a pure
   *  transport or protocol connector has no `kind` to be named by. */
  readonly id: string
  /** The target kind it serves, when it can be configured as one. Absent for a
   *  pure transport, a pure protocol connector and the fallback. */
  readonly kind?: string
  readonly protocol?: string
  readonly label: LocalizedText
  /**
   * The mark a target row draws in place of the connector's name.
   *
   * **Path data crosses the wire as data**, which is why the contract holds it as
   * strings: a host module cannot export a React element to a browser bundle, and
   * the browser half needs nothing but the drawing.
   */
  readonly icon: ConnectorIcon
  /** Serialized: a `discover` entry carries no scanner, and running it is a
   *  separate call. */
  readonly enrollment: readonly EnrollmentSummary[]
  /**
   * The fields this connector's own configuration form draws, when it has one.
   *
   * **The schema, not the validator.** A surface needs it to render the form,
   * and nothing a caller serializes can carry the function that checks the
   * answer — that runs in the connector, at the write.
   */
  readonly configSchema?: SchemasterySchema
  readonly roles: readonly ConnectorRole[]
}

/**
 * What one `run` or `connectStream` call needs from its surroundings, beyond
 * the call's own arguments.
 *
 * ## Why this is a parameter and not a field on the channel
 *
 * The three values answer "where am I running", and that changes per call: a
 * session may move directory, and a job exists only for a background
 * operation. A channel that captured them would hold the directory of the call
 * that opened it, which is not the directory of the call using it.
 *
 * ## Why `workingDirectory` is here at all
 *
 * An operation whose argument is a *relative path* — `terraform_apply`'s `dir` —
 * needs something to anchor it. Node would anchor at `process.cwd()`, the
 * directory the host was launched from, which has nothing to do with the
 * session a person is working in. Every filesystem tool in the host anchors at
 * the session, so a relative path here must mean the same thing it means there.
 *
 * The framework resolves it, because only the framework holds the agent that
 * `workingDirectory.ensure(agent)` takes. A connector never resolves a path
 * itself: it either receives an absolute one or receives none and says so.
 */
export interface RunContext {
  /** The session this call runs in. */
  readonly session: string
  /**
   * The target's own configuration, as its connector wrote it.
   *
   * **Handed over unchanged.** The framework does not read a key from it; it
   * carries it from the target's record to the operation that needs it, which is
   * the one fact a connector cannot look up for itself — it never sees a target,
   * only the arguments it is given.
   */
  readonly config?: unknown
  /** The session's effective directory, absolute. Absent when the host offers
   *  no working-directory service, or could not resolve one. */
  readonly workingDirectory?: string
  /** The job's writer, present for a background operation only. */
  readonly job?: JobWriter
  /**
   * Trips when the job is cancelled, present for a background operation only.
   *
   * **A background operation's `cancel` hook has nowhere else to reach.** The
   * registry calls `cancel` from a control path that cannot wait, so the hook
   * cannot itself await anything; what it can do is abort this signal, and the
   * work watches it. Without it a cancelled `terraform apply` would keep
   * building a network nobody is waiting for.
   */
  readonly signal?: AbortSignal
  /**
   * Open one more stream to the target's own service, for an operation that
   * cannot share the one its channel was opened on.
   *
   * ## Why an operation needs this at all
   *
   * **Some operations cannot share the stream their channel was opened on.** A
   * Kubernetes `exec` upgrades its connection to a WebSocket, and a WebSocket
   * owns the TCP connection it upgraded: a second one written onto the same TLS
   * socket is parsed as garbage. Measured on a real cluster, a port-forward and
   * an `exec` on one channel produced `Parse Error: Expected HTTP/` — the second
   * upgrade's request line landed in a byte stream already owned by the first.
   *
   * ## What it hands back
   *
   * **The stream to the service, and the way to release it.** A second `exec`
   * speaks to the same API server the port-forward does, through the same
   * `serviceRoute`; what it must not do is speak that TLS to the pod's own port.
   * Measured: handing `exec` the port-forward's stream sent a TLS ClientHello to
   * the pod's application port, and the exec failed before its request line.
   *
   * The close releases every channel the walk opened, in reverse. Releasing only
   * the last edge leaves the bastion that carries the stream open, and one exec
   * then costs one leaked SSH connection.
   *
   * **Absent when there is no route to re-walk.** A direct cluster's operations
   * dial the API server themselves, and a caller that needs a second socket opens
   * it by address. A connector that sees this absent and needs a stream says so,
   * instead of speaking over one it was handed.
   */
  readonly openServiceStream?: () => Promise<{ readonly stream: Duplex; readonly close: () => Promise<void> } | undefined>
}

/**
 * Everything a provider implements, and nothing else.
 *
 * ## Required and optional
 *
 * Required: `label`, `enrollment`, `parse`, `describe`. `kind` is required for a
 * connector a person may configure as a target, and absent otherwise.
 *
 * Optional, and what each absence means:
 *
 * - `kind` absent — not a target type; nothing offers it in the add-target dialog.
 * - `serviceAddress` absent — the service is a fixed public endpoint, so the
 *   target accepts no `serviceRoute`.
 * - `probe` absent — this kind cannot be tested out of band.
 * - `refresh` absent — this credential never needs renewing.
 * - `targetOps` / `run` absent — the target has no operations of its own.
 * - `run` without `upstream` — a `serviceRoute` on this target cannot be honoured.
 * - `connect` absent — this connector opens no edge.
 * - `connectStream` absent — this connector speaks no protocol.
 *
 * ## What a connector must not do
 *
 * Read the credential store, register its own tools, know about another
 * connector, or hand the framework something it could speak through.
 */
export interface Connector<Auth = unknown> {
  readonly kind?: string
  /**
   * The protocol this connector carries or speaks, when it does either.
   *
   * **One field, two uses, because it is one question**: what does this thing say
   * on the wire? A protocol connector says `mysql` and implements
   * `connectStream`; a transport says `ssh` and implements `connect`. Which one a
   * caller wants is decided by what it is looking for — a protocol connector when
   * a stream must be wrapped, a transport when an edge must be opened — and never
   * by a second field.
   */
  readonly protocol?: string
  readonly label: LocalizedText
  /**
   * The connector's mark, as two colours of the same drawing.
   *
   * **Required, and that is the point.** A row that named its connector in words
   * put a capsule on every environment, and a capsule is a chip — it competed
   * with the control beside it and told a person the name of a package rather
   * than what they are looking at. An icon says it in the space the name needs to
   * breathe, and two tones let the row carry the one fact a capsule could not: a
   * target whose credential is missing or refused draws in `unverified`, so the
   * mark itself is the state.
   *
   * A connector declares the paths once and gets both tones from `currentColor`,
   * which is what makes the two states one drawing rather than two assets to keep
   * in step. `viewBox` is fixed at `0 0 16 16` so every mark sits in the same box
   * and the row's icons line up without per-connector sizing.
   */
  readonly icon: ConnectorIcon
  readonly enrollment: readonly Enrollment[]
  /**
   * This connector's own configuration form, when a target of its kind has
   * settings beyond a credential.
   *
   * **The framework renders this and stores what comes back; it interprets
   * neither.** The schema is the connector's, in the same serialized
   * schemastery form an `enrollment` uses, so the same surface draws it and this
   * framework needs to know nothing about the fields inside.
   *
   * Absent for a connector whose targets need no configuration — which is most
   * of them.
   */
  readonly config?: {
    readonly schema: SchemasterySchema
    /**
     * Whether what a person submitted can be stored.
     *
     * Runs in the connector, because only it knows what its fields mean. A
     * refusal reaches the person as a message against the field, the way a
     * credential's `parse` failure does.
     *
     * @param value - the submitted fields.
     * @returns the value to store, or why it was refused.
     */
    validate?(value: unknown): { readonly ok: true; readonly config: unknown } | { readonly ok: false; readonly error: string }
  }

  parse(value: unknown, via: Enrollment['method']): ParseResult<Auth>
  describe(auth: Auth): AuthDescription
  /**
   * Whether this credential works, tested against the target's own service.
   *
   * **`upstream` is the stream a `serviceRoute` walked to reach that service.**
   * A private cluster's API server answers only from inside its network, and the
   * framework holds the route that gets there — the same walk `run` receives for
   * the same reason. A probe that dialled the address itself would work on a
   * public endpoint and hang on a private one, which is the state a permanent
   * "not verified" badge told nobody about. Mounted the way `run` is: absent
   * when the target has no `serviceRoute`, and the connector then dials.
   *
   * @param auth - the stored credential.
   * @param upstream - the stream that reaches this target's service, when a
   *   `serviceRoute` provided one.
   * @returns the answer, with the name the system reports for it when it has one.
   */
  probe?(auth: Auth, upstream?: Duplex): Promise<ProbeResult>
  refresh?(auth: Auth): Promise<Auth | undefined>
  /**
   * Where this target's own service listens — the destination a `serviceRoute`'s
   * last hop needs.
   *
   * Present only on a connector whose service is reached at an address that
   * depends on the credential: a Kubernetes API server, whose address the
   * kubeconfig holds. Absent on a connector whose service is a fixed public
   * endpoint it signs against, and that absence is what makes a `serviceRoute` on
   * such a target refusable when it is written.
   *
   * **It must throw `NO_ENDPOINT` rather than a bare error when the credential
   * carries no address** — the code says exactly what happened, and it runs
   * before any edge is opened so there is no live pipe to unwind.
   */
  serviceAddress?(auth: Auth): Promise<Endpoint>

  readonly targetOps?: readonly OpSpec[]


/**
 * An operation on the target's own service.
 *
 * `upstream` is present when `serviceRoute` is not empty: it is the stream that
 * reaches the service, and the connector speaks its protocol over it. Absent
 * means dial the service yourself.
 *
 * **A connector that receives an `upstream` must not dial the service's own
 * address.** That address is what the stream already leads to.
 *
 * ## A background operation returns its cancel path
 *
 * When the operation declares `background: true`, the return **is not the
 * result** — it is the hooks the job registry needs, returned synchronously
 * after the work has started. A `Promise` would be too late to cancel
 * anything: the registry asks for `cancel` before the work finishes.
 *
 * **So a background `run` must not be `async`.** An `async` function always
 * returns a promise, which buries the hooks one level down where the framework
 * cannot reach them — the job would run with no cancel path and the mistake
 * would show up only when somebody tries to stop it. Declare the function
 * plain and return the hooks; do the awaiting inside `done`.
 *
 * The operation's eventual value travels through `job.append`, because the
 * registry hands a settled result out once as text.
 *
 * @param auth - the target's credential.
 * @param op - the operation's name.
 * @param args - the operation's arguments, as the model gave them.
 * @param context - the session, its directory, and the job's writer.
 * @returns the value for a foreground operation; `{ cancel, done }` for a
 *          background one, returned synchronously.
 */
  run?(
    auth: Auth,
    op: string,
    args: unknown,
    context: RunContext,
    upstream?: Duplex,
  ): Promise<unknown> | BackgroundHooks
  /**
   * Reach a resource, from this host or from inside the previous hop's stream.
   *
   * `ref` is what this edge enters; `next` is where the bytes go — the resource
   * behind this hop, whether that is the next hop or the one being reached.
   * **`next` is absent when this edge has no hop behind it**, which is the
   * route-of-zero case: open a channel to `ref` itself and forward nothing.
   *
   * `upstream` absent means dial from here; present means open a channel inside
   * it. A transport that cannot accept an upstream stream caps every route to one
   * hop.
   *
   * **It must throw `ToolRefusal`, not a bare `Error`, when it cannot reach its
   * destination** — a `ECONNREFUSED` left alone tells a model what the operating
   * system said and not what this design can do about it.
   */
  connect?(auth: Auth, ref: ResourceRef, next: ResourceRef | undefined, upstream?: Duplex): Promise<ConnectorChannel<Auth>>
  /**
   * The resource kinds `connect` can open an edge to, when they are not the
   * kind of the target that holds them.
   *
   * **A target's kind describes how to reach its API, not what listens behind
   * it.** A cloud account is reached by signing an HTTPS request; the machines,
   * databases and clusters inside it are reached some other way entirely, and
   * which way depends on the resource rather than on the account. A connector
   * that can open an edge for one of those resolves it by naming the kind here.
   *
   * ```
   * huaweicloud:  kind: 'huaweicloud',  connectFor: ['huaweicloud-cce-pod']
   * ```
   *
   * Without this, a lookup by the holder's kind would hand a cloud connector
   * every hop inside the account — an SSH edge to a machine, a MySQL edge to a
   * database — and fail on all of them, because signing a request cannot open a
   * socket. Absent means this connector opens edges only for its own kind:
   * a Kubernetes cluster port-forwards to the pods it lists.
   */
  connectFor?: readonly string[]
  /** Wrap a stream in a protocol. Present on protocol connectors only. */
  connectStream?(auth: Auth, stream: Duplex, ref: ResourceRef): Promise<ConnectorChannel<Auth>>
  /**
   * Whether the far side of a stream is this protocol.
   *
   * ## What this answers, and what nothing else can
   *
   * A roster entry says what a resource speaks only when something already knew
   * — an enumeration that filed a protocol, a route hop that named one, a person
   * who typed it. A port nobody has named is the ordinary case for a pod:
   * `containerPort` declares a number and not an application protocol, so a
   * cluster cannot answer it, and the channel offers only the transport's own
   * operations. Until now the only way to find out was to open a connector and
   * read its failure, which is not the same thing — measured, a Redis client
   * writes `AUTH <password>` and `INFO` before it has heard a byte back, so
   * "trying" a connector would hand a person's password to whatever is listening.
   *
   * ## The contract
   *
   * **A probe carries no credential and changes nothing.** It may write — some
   * protocols answer only when spoken to — but what it writes is a benign,
   * read-only exchange: Redis `PING`, an HTTP `HEAD`-shaped request, a banner
   * read for the protocols whose server speaks first. A probe that needed a
   * password would be the guess this exists to replace.
   *
   * **The stream is a dedicated one, and the framework closes it afterward.**
   * That is what frees the probe from restoring what it consumed — a `PING`
   * leaves a `+PONG` in the buffer that the next connector would mistake for its
   * own reply. The framework opens a channel, asks every connector that declared
   * this, closes the channel, and opens a fresh one for the protocol it settled
   * on. So an implementation reads and writes as a client would, and returns
   * `true` or `false` about what it heard.
   *
   * **`false` means "not this one", never "I could not tell".** A stream that
   * closed, a deadline that passed, a banner that is not the protocol's — all are
   * `false`. Identification asks every connector and continues when none claims
   * the stream, so an error would end a search that has candidates left.
   *
   * **A protocol that can fail a wrong guess loudly should.** `false` from a
   * connector that merely timed out is indistinguishable from `false` from one
   * that read a wrong banner, and the framework moves on either way — so a
   * connector that can tell a wrong banner from a silent port reports `false` for
   * both and is right to.
   *
   * @param stream - a channel a transport opened for this probe alone.
   * @returns whether the far side answers as this protocol.
   */
  identify?(stream: Duplex): Promise<boolean>
}

/**
 * What identification settled on, for one stream.
 *
 * Present only when a connector claimed it. `protocols` is every name that was
 * tried, in the order tried, so a refusal can say what the far side is not — a
 * bare "nothing recognised it" leaves a caller with no next step.
 */
export interface Identification {
  /** The protocol whose connector claimed the stream. */
  readonly protocol: string
  /** The connector that claimed it. */
  readonly connector: Connector<unknown>
  /** Every name tried before the answer, in order. */
  readonly tried: readonly string[]
  /** What each probe did, in the order asked — so a caller can say what was not. */
  readonly attempts: readonly {
    readonly protocol: string
    readonly outcome: string
    readonly elapsedMs: number
  }[]
}