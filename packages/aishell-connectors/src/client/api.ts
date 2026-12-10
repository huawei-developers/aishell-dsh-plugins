/**
 * The panel's data: what it reads, and what it writes back.
 *
 * ## Why `fetch` and not a typert method
 *
 * **The request-and-response shape, not a module-table limitation.** The shell's
 * browser module table (`dsh-client-web/src/platform.ts`) carries `react`,
 * `react-dom`, `@deepseek-ai/cordis`, `zod`, `@tanstack/react-virtual`, the
 * client store, the slot registry and `ui-primitives` — so a typert manifest could
 * load. What it could not do is what this surface needs: every one of these
 * endpoints is **request → answer**, and a fetch route states that with the
 * browser's own `fetch` and no wiring at either end.
 *
 * Streams are the other shape and take the other mechanism: the busy stream is a
 * typert Remote on `/api/remote.mux`, because a one-way push has no
 * request to answer.
 *
 * ## Why every call returns the envelope
 *
 * The Host answers `{ ok: true, value }` or `{ ok: false, error }` — a refusal is
 * a value, so a form can show the code it matched on rather than a generic
 * failure. This module keeps that shape and never throws: a network
 * failure becomes the same `ok: false` with a code of its own.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/client/api
 */

/**
 * The route the panel posts to, document-relative for the same reason every
 * other route in this repository is: the served index carries `<base href="./">`,
 * so a leading slash would leave the page's origin.
 */
const API_PATH = 'api/aishell/connectors'

/**
 * The busy stream, as a Remote stream on the host's shared WebSocket.
 *
 * ## Why not a `text/event-stream` route
 *
 * An open stream holds a connection from the browser's per-origin pool for as
 * long as it lives, and a page with more than one stream drains that pool: every
 * later request — `list`, the form — queues behind it. The host carries all its
 * own events on one WebSocket (`/api/remote.mux`), and a package can join that
 * carrier; so this is the same information with no new connection and no ceiling
 * on tabs.
 *
 * ## What a caller gets
 *
 * Only the busy transitions. The panel reads its snapshot with `list` on mount,
 * so a frame that arrived while it was unmounted is not missed — it is in the
 * snapshot — the stream is lossy by design, and that is what makes it safe.
 */
export type ClientEvent =
  | { readonly kind: 'busy'; readonly target: string; readonly busy: boolean
      readonly op: string; readonly readOnly: boolean; readonly session: string }
  | { readonly kind: 'target-changed'; readonly target: string; readonly change: 'added' | 'removed' | 'routed' }
  | { readonly kind: 'mode-changed'; readonly session: string; readonly target: string
      readonly from: boolean; readonly to: boolean }



/** One answer, as the panel reads it. */
export type Answer<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }

/** One hop, as a route reaches something. */
export interface HopRow {
  readonly target?: string
  readonly resource: { readonly kind: string; readonly id: string; readonly namespace?: string }
  readonly protocol?: string
}

/**
 * The three tiers, re-exported under the name this half reads them by.
 *
 * **The declaration lives in `../types.ts`, not here.** A browser bundle cannot
 * import a host module at run time, but a `type` is erased at compile time — so
 * one declaration is visible to both halves without either dragging the other
 * in. Defining the literals twice is the failure this avoids: the two copies
 * would drift on the first rename and nothing would fail until a user saw a
 * control that could not be set.
 */
import type { Permission as PermissionTier } from '../types.ts'

export type { PermissionTier }

/**
 * One target as `list` answers it.
 */
export interface TargetRow {
  readonly label: string
  readonly kind: string
  readonly description?: string
  /**
   * The tier this conversation is on.
   *
   * **Three values, because two of them permit writes.** The middle one allows a
   * write and confirms it first, so a boolean would draw it as the tier on its
   * right and lose the distinction.
   */
  readonly permission?: PermissionTier
  /** `permission !== 'readOnly'`. Kept because most readers ask only this. */
  readonly writable: boolean
  readonly served: boolean
  readonly credential: string
  /**
   * What the credential filed for this target is, composed by `describe`.
   *
   * `id` is which credential — a masked access key, a cluster name — and `name`
   * is who it acts as, when the credential carries that itself.
   */
  readonly identity?: { readonly id: string; readonly name?: string }
  /**
   * The last probe's answer, which carries a name only the system knows.
   *
   * **This is where an account name comes from for a credential that has none**:
   * an access key pair names no account, and IAM is the only party that knows
   * one.
   */
  readonly probe?: {
    readonly outcome: 'verified' | 'rejected' | 'unknown'
    readonly checkedAt: number
    readonly reason?: string
    readonly identity?: { readonly name: string }
  }
  /**
   * **The roster, not a count.** The Host's `TargetSummary.resources` is the
   * array of resource records the target has reached; declaring it `number` here
   * made every consumer's arithmetic silently wrong: `resources > 0` on an array
   * is `false` (an array converts to `NaN`), so a target with three resources
   * rendered no count at all, and `String(resources)` printed
   * `[object Object],…`. The count a surface wants is `.length`.
   */
  readonly resources: readonly {
    readonly kind: string
    readonly id: string
    readonly namespace?: string
    /** What speaks on it, when anything does; a hop may supply it instead. */
    readonly protocol?: string
    /** Where it was dialled, when an enumeration reported one. */
    readonly endpoint?: { readonly host: string; readonly port: number }
  }[]
  /**
   * Which of `resources` have a credential filed, keyed by the same
   * `kind/namespace/id` the roster merges on.
   *
   * **Worked out by the Host, once per read.** Each entry is a credential-store
   * lookup — a keyring round trip, or a decrypt of the whole file — so a page
   * that computed this per row would repeat that on every event.
   *
   * Only two states are possible: a resource's credential is `absent` or
   * `unverified`. A protocol connector declares no `probe`, so whether the value
   * works is decided when a channel opens, never by a field.
   */
  readonly resourceCredential?: Readonly<Record<string, string>>
  /** Hops to reach what is inside it, and to reach its own service. */
  readonly route?: readonly HopRow[]
  readonly serviceRoute?: readonly HopRow[]
  /**
   * What this target's connector stored for it.
   *
   * **Opaque, and that is the contract.** The framework holds this value and
   * returns it unchanged; what the fields mean is the connector's business, and
   * a surface renders them through the `configSchema` that connector declared.
   */
  readonly config?: unknown
  /**
   * The settings this target's connector accepts, when it declares any.
   *
   * The field names a caller needs in order to write one, carried beside the
   * value so a surface can say what may be set without opening the connector
   * list. Absent when the connector declares no configuration.
   */
  readonly configFields?: readonly {
    readonly key: string
    readonly description?: string | Readonly<Record<string, string>>
    readonly required: boolean
  }[]
}

/** How a value is collected. The form enrollment carries the fields. */
export type EnrollmentRow =
  | { readonly method: 'form'; readonly schema: unknown
      /** Which fields each picker choice hides. A declaration, like `schema`. */
      readonly hidesWhen?: Readonly<Record<string, readonly string[]>> }
  | { readonly method: 'none' }
  | { readonly method: 'discover' }
  /**
   * A value the resource's own system produces, rather than one a person types.
   *
   * Carried so this list matches what the Host sends (`EnrollmentSummary`). No
   * surface draws a form for it: there is nothing to fill in, and the Host obtains
   * the value when the credential is asked for.
   *
   * **`kind` is what a row reads**, and it is the whole reason this variant is not
   * empty: it says which resource kind the connector mints a credential for, so a
   * row can offer the control only where it would be answered. Without it the
   * question became "does the install declare `issued` somewhere", and a Kubernetes
   * pod offered a control that could only fail.
   */
  | { readonly method: 'issued'; readonly kind: string }
  | { readonly method: 'oauth'; readonly issuer: string; readonly clientId: string
      readonly scopes: readonly string[]; readonly flow: 'loopback' | 'device' }

/** One connector as `list` answers it. */
export interface ConnectorRow {
  readonly id: string
  readonly kind?: string
  readonly protocol?: string
  /**
   * **The connector's own name, in the reader's language.** `id` is the package
   * (`huaweicloud#2`) and is the connector's identity — a pure transport has no
   * kind to be named by — but it is not something to show a person. The
   * connector ships a `LocalizedText` precisely so a surface can say "Huawei
   * Cloud" instead.
   */
  readonly label?: { readonly en: string; readonly zh?: string }
  /**
   * The mark a target row draws in place of this connector's name.
   *
   * **Path data rather than a component**, because it crossed the wire from the
   * host half. The row renders it in one `currentColor`, and the tone it picks —
   * `label-primary` when the target's credential is usable, `state-warn-primary`
   * when it is missing or refused — is the row's own fact, not the connector's.
   */
  readonly icon?: {
    readonly paths: readonly string[]
    readonly description: { readonly en: string; readonly zh?: string }
  }
  /**
   * **What this connector can be used for**, derived by the Host from the methods
   * it implements: `target` when it has a `kind`, `transport` when it can
   * open an edge, `protocol` when it can serve a resource.
   *
   * Carried because a UI has to tell those apart and `kind` alone does not say
   * it: a connector can declare a `protocol` and no `kind`, and offering that as
   * a target's kind would create a row that can never open an edge.
   */
  readonly roles?: readonly ('target' | 'transport' | 'protocol')[]
  /**
   * **The fields this connector's credential form draws.**
   *
   * Carried because opening a form must not cost a round trip: a person clicking
   * "Update credential" waits on nothing, and the schema is a declaration — the
   * Host hands it out with the list a moment earlier.
   */
  readonly enrollment?: readonly EnrollmentRow[]
  /**
   * The fields this connector's own configuration form draws.
   *
   * Present only when the connector declares any; a kind whose targets need no
   * configuration beyond a credential has none, and its rows offer no way to
   * edit one.
   */
  readonly configSchema?: unknown
}

/** What `list` answers. */
export interface ListResult {
  readonly targets: readonly TargetRow[]
  readonly connectors: readonly ConnectorRow[]
}

/**
 * Call one endpoint.
 *
 * A transport failure is still an answer, with a code — the panel cannot branch
 * on a thrown value it did not expect.
 */
/**
 * Whether a parsed body is the envelope the Host promises.
 *
 * **A 200 from something that is not the Host is still a 200.** A reverse proxy's
 * JSON error page, an auth interstitial, a route that moved: each answers valid
 * JSON that is not `{ ok, value | error }`, and casting it to `Answer<T>` made
 * `answer.ok` falsy with `answer.error` undefined — which every caller then
 * dereferenced. The panel's `reload` throws inside an async callback whose result
 * is discarded, so `setLoaded(true)` never runs and the skeleton stays up with no
 * message at all.
 *
 * @param body - what `response.json()` returned.
 * @returns whether it has the envelope's shape.
 */
function isAnswer(body: unknown): body is Answer<unknown> {
  if (body === null || typeof body !== 'object') return false
  const candidate = body as { ok?: unknown; error?: unknown }
  if (typeof candidate.ok !== 'boolean') return false
  if (candidate.ok) return true
  const error = candidate.error as { code?: unknown; message?: unknown } | undefined
  return error !== undefined && error !== null
    && typeof error.code === 'string' && typeof error.message === 'string'
}

async function call<T>(endpoint: string, request: unknown): Promise<Answer<T>> {
  try {
    const response = await fetch(API_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint, payload: request }),
    })
    const body: unknown = await response.json()
    if (!isAnswer(body)) {
      // The status is carried into the sentence because it is the one fact that
      // tells a person which layer answered: a 404 means the route is not
      // mounted, a 502 means something in front of it is.
      return {
        ok: false,
        error: {
          code: 'NO_TRANSPORT',
          message: `${API_PATH} answered ${String(response.status)} with a body this page does not understand`,
        },
      }
    }
    return body as Answer<T>
  } catch {
    // **The browser's own text is for a console, not for a person.** `fetch` throws
    // `TypeError: Failed to fetch` when the host is gone, which says nothing about
    // what to do and was what a person saw on the page. The message is left empty
    // on purpose: the renderer fills it with the phrase this product uses for "the
    // host is not answering", which is the same sentence a 5xx gets.
    return { ok: false, error: { code: 'NO_TRANSPORT', message: '' } }
  }
}

/**
 * Ask the person for a credential, through the form its connector declares.
 *
 * The same call the model's credential tool makes: the request goes to
 * `aishell/credential-request`, the credentials package draws the form at the
 * bottom of the conversation, and the submitted value is stored under the scope
 * that asked. A panel row and a tool differ in who asked, not in what is kept.
 *
 * **It answers at once.** The form's answer is collected by the Host and
 * announced on the event stream; nothing on this side waits, because a click
 * that waited would hold a connection until the person finished typing.
 *
 * @param session - the conversation the form belongs to.
 * @param scope - the target, and the resource when it is one resource's secret.
 * @returns once the form is open.
 */
export async function askCredential(
  session: string,
  scope: { readonly target: string; readonly resource?: string; readonly namespace?: string },
): Promise<Answer<{ readonly collecting: boolean }>> {
  return await call<{ readonly collecting: boolean }>('credential/ask', { session, scope })
}

/**
 * Read every target and connector.
 *
 * **The session is optional, and its absence is meaningful.** A panel inside a
 * conversation passes one so each row carries that conversation's `writable`;
 * the configuration page passes none, because it draws AI Shell's registry and
 * the `main` slot gives it no conversation to name. A name that *is* passed is
 * still checked by the Host.
 *
 * @param session - the conversation to report authority for, or none.
 * @returns the registry, and every connector that could serve it.
 */
export async function list(session?: string): Promise<Answer<ListResult>> {
  return await call<ListResult>('list', session === undefined ? {} : { session })
}

/**
 * Test one target's credential now, and record the answer.
 *
 * **Session-scoped**, because the probe runs against the target a conversation
 * is looking at and the Host resolves the target's connector through the same
 * registry the listing read. The answer carries the new state and, when the
 * system names who the credential acts as, that name.
 *
 * @param session - the conversation asking.
 * @param label - the target to test.
 * @returns the recorded probe and the resulting state.
 */
export async function probeTarget(
  session: string,
  label: string,
): Promise<Answer<{ readonly credential: string; readonly probe?: TargetRow['probe'] }>> {
  return await call('probe', { session, label })
}

/**
 * Set what this conversation may do to one target.
 *
 * The three tiers are an escalation, and the control draws them in that order.
 * Sending the tier rather than a boolean is what lets the middle one exist on
 * the wire: a boolean would force every caller to pick which of the two
 * write-permitting tiers it meant.
 */
export async function setPermission(
  session: string,
  target: string,
  permission: PermissionTier,
): Promise<Answer<boolean>> {
  return await call<boolean>('writable/set', { session, target, permission })
}

/**
 * Write one target's own configuration.
 *
 * **No session**, for the same reason `createTarget` takes none: the value
 * belongs to the environment, and the page that edits it acts for the person who
 * owns the registry.
 */
export async function setConfig(target: string, config: unknown): Promise<Answer<unknown>> {
  return await call<unknown>('config/set', { target, config })
}

/**
 * File one credential.
 *
 * **No session, because a credential has none.** Its key is `target/<label>`,
 * so the configuration page can file one without a conversation — which is
 * what makes the page able to do this at all: `main` is `scope: 'root'`.
 *
 * `via` names the enrollment the value answers. A connector may declare several;
 * the one whose schema a person was shown is the one whose `parse` interprets
 * what they typed.
 *
 * @param scope - the target, and the resource when it is one resource's secret.
 * @param via - which enrollment declared the fields.
 * @param value - the fields the person submitted.
 * @returns the target after the write, with its probe when one ran.
 */
/**
 * Obtain one resource's credential from the system that issues it.
 *
 * **For a credential nobody types.** A cluster's kubeconfig is minted by the
 * cloud, so the form that collects an access key pair is the wrong surface for
 * it — showing it would put one credential's fields over another's slot. The
 * connector that declared the `issued` enrollment is asked instead and the
 * document it returns is filed under the resource's scope.
 *
 * **It waits**, unlike the panel's button. One button on one row makes one
 * round trip, and the row has to redraw from the answer: a failure here has no
 * event to arrive on, so a call that returned early would leave the person
 * looking at an unchanged row with no explanation.
 *
 * @param target - the target whose roster holds the resource.
 * @param id - the resource's own name.
 * @param namespace - the scope that makes `id` unique, when the system has one.
 * @returns the credential's state after the write.
 */
export async function issueResourceCredential(
  target: string,
  id: string,
  namespace?: string,
): Promise<Answer<{ readonly credential: string }>> {
  return await call<{ readonly credential: string }>('resource/issue', {
    target,
    id,
    ...(namespace === undefined ? {} : { namespace }),
  })
}

export async function setCredential(
  scope: { readonly target: string; readonly resource?: string; readonly namespace?: string },
  via: 'form' | 'discover' | 'oauth' | 'none',
  value: unknown,
): Promise<Answer<unknown>> {
  return await call('credential/set', { scope, via, value })
}

/** One hop a removal took out of a route, as the Host reports it. */
export interface RemovedHopRow {
  /** The target whose route lost the hop. */
  readonly target: string
  /** Which of its two faces the hop was written on. */
  readonly field: 'route' | 'serviceRoute'
  /** The resource that had been named, as `kind/id`. */
  readonly resource: string
}

/** What removing one roster entry took with it. */
export interface RemovalReport {
  readonly hops: readonly RemovedHopRow[]
  readonly credential: boolean
}

/**
 * Forget one resource AI Shell has visited.
 *
 * **`resource` is a record of one thing, not of a route.** Removing it also
 * takes out every hop that named it — in this target's routes and in any other
 * target's — and deletes its credential. The Host does all of that in one call,
 * because the alternatives are a route pointing at nothing (which `setRoute`
 * then refuses to let anybody repair) and a secret left in the store with no
 * entry that recognises it.
 *
 * **No session.** The roster belongs to the environment, like its credential, so
 * the configuration page can act on it without a conversation to name.
 *
 * @param target - the target holding the roster entry.
 * @param id - the resource's own name.
 * @param namespace - the scope that makes `id` unique, when the system has one.
 * @param kind - disambiguates an id that several kinds share.
 * @returns the hops removed and whether a credential went with them.
 */
export async function removeResource(
  target: string,
  id: string,
  namespace?: string,
  kind?: string,
): Promise<Answer<RemovalReport>> {
  return await call<RemovalReport>('resource/remove', {
    target,
    id,
    ...(namespace === undefined ? {} : { namespace }),
    ...(kind === undefined ? {} : { kind }),
  })
}

/**
 * Create one environment from the configuration page.
 *
 * **`create: true` is what makes a taken label a refusal instead of a silent
 * overwrite.** The configuration page is a list of things that exist; a form
 * that overwrote `hw-prod` because a person retyped its name would delete the
 * routes and credential filed under it without a word. `LABEL_TAKEN` is the
 * answer a form can show against the field.
 *
 * **No session, and the endpoint accepts that.** Writing this record is a change
 * to AI Shell's registry, not to a conversation's authority: the page is
 * root-scoped and has no conversation to name. `writable` answers whether an
 * *agent* may change a real system; it has no bearing on a person editing their
 * own registry, and the model-facing tool asks the person rather than consulting
 * that pair.
 *
 * @param record - the label, the kind, and an optional description.
 * @returns the record the Host stored, or a refusal.
 */
export async function createTarget(record: {
  readonly label: string
  readonly kind: string
  readonly description?: string
}): Promise<Answer<unknown>> {
  return await call('target/set', {
    record: {
      label: record.label,
      kind: record.kind,
      ...(record.description === undefined ? {} : { description: record.description }),
    },
    create: true,
  })
}

/**
 * Rewrite one environment's description, and nothing else.
 *
 * **`create` is absent, so this is an edit rather than a create.** The Host's
 * `setTarget` keeps the route, the configuration, the credential's identity and
 * the last probe answer when they are not restated — so sending just the two
 * identifying fields plus the new text changes the text and nothing else.
 *
 * An empty string is sent as an absence: a description cleared in the form is
 * how a person says the environment needs none, and `''` would be a sentence of
 * zero words rather than the absence of one.
 *
 * @param label - which environment.
 * @param kind - its kind, which identifies the record alongside the label.
 * @param description - the new text, or nothing to clear it.
 * @returns the record the Host stored.
 */
export async function setDescription(
  label: string,
  kind: string,
  description: string | undefined,
): Promise<Answer<unknown>> {
  return await call('target/set', {
    record: {
      label,
      kind,
      ...(description === undefined || description === '' ? {} : { description }),
    },
  })
}

/**
 * The busy frames this page has received, and the listeners drawing them.
 *
 * **Module-level, because there is one Gateway mount per page and any number of
 * panels.** The client plugin mounts the manifest once (`./index.ts`) and pushes
 * every frame here; a panel subscribes to this registry rather than opening its
 * own stream, which is what keeps the connection count at one per tab however
 * many surfaces are on screen.
 */
type BusyListener = (event: ClientEvent) => void
const busyListeners = new Set<BusyListener>()
/** Surfaces drawing from the stream that ended and was reopened. */
const reconnectedListeners = new Set<() => void>()

/** Hand one frame to every surface drawing it. The plugin calls this. */
export function publishEvent(event: ClientEvent): void {
  // A copy: a listener may unsubscribe while this iterates.
  // oxlint-disable-next-line no-useless-spread -- see above
  for (const listener of [...busyListeners]) listener(event)
}

/**
 * Subscribe one surface to the framework events.
 *
 * **Every event reaches every surface; the surface filters.** The busy union
 * carries the conversation each event belongs to, so a panel drops another
 * conversation's frames itself — a filter here would have to know which kinds
 * are session-scoped, and that is a rule the payload already states.
 *
 * @param onEvent - called once per event.
 * @returns the disposer.
 */
export function subscribeEvents(onEvent: (event: ClientEvent) => void): () => void {
  busyListeners.add(onEvent)
  return () => { busyListeners.delete(onEvent) }
}

/**
 * Tell every surface that the stream was reopened and it may have missed frames.
 *
 * **A reconnect is a gap, not a resume.** The stream carries transitions, and one
 * that ended while a tool call finished never delivers that call's `busy:false`;
 * nothing replays it. So every surface that draws from the stream re-reads its
 * snapshot — the same recovery a cold subscriber takes, which is what
 * makes a lossy stream safe.
 *
 * Declared here rather than as a frame because it is not a fact from the Host: it
 * is this tab's own knowledge that a gap happened.
 */
export function publishReconnected(): void {
  // A copy: a listener may unsubscribe while this iterates.
  // oxlint-disable-next-line no-useless-spread -- see above
  for (const listener of [...reconnectedListeners]) listener()
}

/** Subscribe one surface to reconnects. */
export function subscribeReconnected(onReconnect: () => void): () => void {
  reconnectedListeners.add(onReconnect)
  return () => { reconnectedListeners.delete(onReconnect) }
}

/**
 * Kinds this form may offer.
 *
 * **`roles` is the test, not `kind`.** The Host derives `roles` from the methods
 * a connector implements, and `target` is present exactly when the
 * connector declared a `kind`. Testing `kind !== undefined` would happen to
 * agree today, but it would silently stop agreeing the moment a connector
 * declared a protocol and a kind for different purposes — the wire type says
 * both are optional, and only `roles` says what they mean together.
 *
 * A connector without `target` cannot be an environment's kind: a
 * `protocol`-only connector (mysql, ssh, tcp) opens a resource, and a target of
 * that kind would have no operations and no `connect`. Offering it creates a row
 * that reads `served: false` forever, from a typo the person could not see.
 *
 * @param connectors - the installed connectors, as `list` answered.
 * @returns the distinct kinds, sorted for a stable order across reloads.
 */
export function targetKinds(connectors: readonly ConnectorRow[]): readonly string[] {
  const kinds = connectors.flatMap(connector =>
    connector.roles?.includes('target') === true && connector.kind !== undefined
      ? [connector.kind]
      : [])
  return [...new Set(kinds)].sort()
}

/**
 * The tiers in escalation order, which every surface draws left to right.
 *
 * **One list, because the order is as much a part of the model as the values.**
 * A surface that restated it would draw a different control the day a tier is
 * added, and the declaration would compile either way.
 */
export const TIER_ORDER: readonly PermissionTier[] = ['readOnly', 'approvedWrite', 'autonomousWrite']

/**
 * Whether one tier is a widening of another.
 *
 * **Every move asks, so this is not a gate — it is the direction**, and the
 * direction is what the confirmation's sentence is written for. A drag can
 * reach a tier by accident in either direction: the handle travels under the
 * pointer, and a gesture that overshoots a stop lands somewhere the person did
 * not name. Asking in both directions is what makes the landing a decision.
 *
 * The distinction still matters, because the consequences are not symmetric.
 * Widening hands the agent authority it did not have — a write that lands is
 * usually not undoable — while narrowing only takes authority back, and a card
 * that said the same thing for both would be describing the wrong risk half the
 * time.
 *
 * @param from - the tier the control is on.
 * @param to - the tier it was moved to.
 * @returns whether the move grants authority.
 */
export function widensAuthority(from: PermissionTier, to: PermissionTier): boolean {
  return TIER_ORDER.indexOf(to) > TIER_ORDER.indexOf(from)
}


/**
 * Whether an open gate still asks an open question.
 *
 * **A gate is not a fact; it is a question about a fact.** It is valid only while
 * the target is still there and still read-only — which is exactly what it asks.
 * The defects when only the event path checks this:
 *
 *   - a target widened while the dialog was open left the card asking "switch to
 *     read-write?" about a target that already was;
 *   - a target removed from the registry left the card naming something no
 *     longer in the list.
 *
 * `mode-changed` covers the first only when the write came from somewhere this
 * tab can hear, and covers neither when the truth changed by another route — a
 * `list` that returns newer rows, a `target-changed` for a removal. So the gate is
 * re-checked against every snapshot the panel receives, not just against events.
 *
 * **The row is the authority, not a remembered value.** A gate that compared
 * against the `writable` it captured when it opened would stay open through
 * exactly the changes it needs to notice.
 *
 * @param pending - the target this tab's gate is holding, if any.
 * @param rows - the snapshot the panel last read.
 * @returns whether the gate may stay open.
 */
export function gateStillAsks(pending: string | undefined, rows: readonly TargetRow[]): boolean {
  if (pending === undefined) return false
  const row = rows.find(candidate => candidate.label === pending)
  // A target that is gone, or one this session has already left read-only, is a
  // question whose answer is settled. Neither can be confirmed by this dialog.
  return row !== undefined && (row.permission ?? 'readOnly') === 'readOnly'
}
