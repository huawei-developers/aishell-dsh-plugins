/**
 * The credential form's push channel, as a Remote stream on the host's carrier.
 *
 * ## Why the request has to be pushed at all
 *
 * A tool call is **blocked** on the answer. The settings-field channel the old
 * AK/SK card used works because its answer is "done" and a five-second delay
 * costs nothing; a question a tool is waiting on is different, and polling it
 * would put the person's turnaround behind the poll interval for no reason. So
 * the request travels as a push.
 *
 * ## Why the push rides `/api/remote.mux` and not a route of its own
 *
 * A `text/event-stream` route holds a connection from the browser's per-origin
 * pool for as long as it lives, and a page with more than one stream drains that
 * pool: every later request — including the submit route a person needs in order
 * to answer — queues behind it. A refused second subscriber makes it worse,
 * because `EventSource` retries a refusal on its own schedule and the retries
 * consume the pool as well.
 *
 * The host carries every event it has on **one** WebSocket, multiplexed by
 * channel, and a package can join it (`typertGateway.claimsEndpoint` accepts any
 * endpoint a package registers with `ctx.typert`). So this is the same request on
 * the same carrier the rest of the product uses: one connection per tab, shared.
 *
 * ## What crosses it
 *
 * The **schema** a person is about to fill — public by construction, it is a
 * declaration. Never a value: the answer travels back on the submit route, which
 * exists for that one question.
 *
 * ## Why a new subscriber is given the requests already open
 *
 * A request is a **state**, not a one-off event: it is a question the Host is
 * holding until someone answers. A tab that subscribes late — after a reload,
 * say — must therefore learn about it, or the form disappears from a screen
 * while the Host still waits for an answer and the only way to answer is the
 * card that just vanished. The stream replays its live requests on subscribe;
 * see the class comment for the measurement.
 *
 * @module @huaweidevtools/aishell-dsh-client-credentials/form-stream
 */

import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'

/** One request to open a form, as the browser receives it. */
export type FormRequestFrame =
  /** A connector is asking for fields. */
  | {
    readonly kind: 'request'
    /** The id the submit route echoes back. */
    readonly id: string
    readonly sessionId: string
    readonly title: string
    /** The connector's declared fields, as `schema.toJSON()` produced them. */
    readonly schema: unknown
    /** Which fields each picker choice hides. A declaration, like `schema`. */
    readonly hidesWhen?: Readonly<Record<string, readonly string[]>>
    /**
     * Why the last answer was refused, when this frame reopens a card.
     *
     * Absent on a first ask. A reopened card draws it under the fields, which
     * is the only place a person can act on it.
     */
    readonly error?: string
  }
  /**
   * That request has an answer — from any tab.
   *
   * **Closure is broadcast, never inferred by the answering tab.** One request
   * takes exactly one answer, so the moment a tab submits or cancels, every other
   * tab still showing that request holds a card whose submit route answers `409`
   * and whose `Save` fails with no explanation. The host announces the settlement
   * and every tab withdraws the card it drew.
   */
  | {
    readonly kind: 'settled'
    readonly id: string
    readonly sessionId: string
    /** What the person did, so a tab can say why the card went away. */
    readonly outcome: 'submitted' | 'cancelled' | 'unavailable'
  }

/** How many frames a subscriber may fall behind before it is ended. */
const MAX_QUEUED = 32

/**
 * The form-request bus.
 *
 * **One process-wide fan-out.** A request is published once and every open tab
 * receives it; each tab's visibility machine decides whether the request belongs
 * to the conversation it is showing. Two tabs on two conversations are two
 * readers of the same stream, which is why this is a set and not a slot.
 *
 * **It also holds the live requests, and replays them to a new subscriber.**
 *
 * This is not an optimisation, it is what makes the channel correct. A request
 * is a *state* — a question nobody has answered yet — and the thing that owns it
 * is the Host, which keeps it across a page reload. A page that subscribed after
 * the request was published would otherwise never learn about a question the
 * Host is still holding, and the person would see the form vanish on reload with
 * no way to bring it back. reload with a form open, and every later
 * "Update credential" click did nothing — the click took the Host's `collecting`
 * branch, which asks the browser to *focus* a card this page had never drawn.
 *
 * Every other channel has the same problem: a stream is lossy, and a subscriber
 * that arrives late recovers by reading the state. The panel has
 * `list` to read; this stream has no route to read, so the state travels on the
 * stream itself. Replaying it is that recovery step, not a second mechanism.
 */
export class FormStream extends Service {
  private readonly subscribers = new Set<{
    push(frame: FormRequestFrame): void
    end(): void
  }>()

  /**
   * The requests still waiting for an answer, by their id.
   *
   * Written when a request is published and removed the instant it settles, so
   * what a new subscriber receives is exactly the set of questions that are open
   * *now*. A settled request is never replayed: its card would have nothing to
   * submit to.
   */
  private readonly live = new Map<string, Extract<FormRequestFrame, { kind: 'request' }>>()

  constructor(ctx: Context) {
    super(ctx, 'credentialFormStream')
  }

  /** Whether any tab can receive a request. */
  get attached(): boolean {
    return this.subscribers.size > 0
  }

  /**
   * Publish one frame to every subscriber.
   *
   * A `request` becomes live, and a `settled` stops being live — the map is
   * maintained here rather than at the call sites so no ending can be forgotten.
   *
   * @param frame - the frame to publish.
   */
  emit(frame: FormRequestFrame): void {
    if (frame.kind === 'request') this.live.set(frame.id, frame)
    else this.live.delete(frame.id)
    // A copy: `push` may end a subscriber, which removes it from the set.
    // oxlint-disable-next-line no-useless-spread -- see above
    for (const subscriber of [...this.subscribers]) subscriber.push(frame)
  }

  /**
   * Tell every subscriber, again, that these questions are still open.
   *
   * **A repeated open is a person asking to see a form that is already live**, so
   * the answer is the same frame rather than a second kind of message. Every
   * subscriber handles it idempotently — it opens the card if it has none and
   * brings an existing one forward otherwise — which is why a reloaded tab, a
   * tab that never drew it, and a tab already showing it can all be served by
   * one frame.
   *
   * @param sessionId - the conversation whose questions should be repeated.
   */
  replay(sessionId: string): void {
    // A copy: `push` may end a subscriber.
    // oxlint-disable-next-line no-useless-spread -- see above
    for (const subscriber of [...this.subscribers]) {
      for (const frame of this.live.values()) {
        if (frame.sessionId === sessionId) subscriber.push(frame)
      }
    }
  }

  /**
   * Open one subscription, and give it the questions already open.
   *
   * The replay happens before the subscriber is added to the fan-out, so nothing
   * published in between can be delivered twice.
   *
   * @param subscriber - the queue this subscriber reads.
   * @returns the disposer that detaches it.
   */
  subscribe(subscriber: { push(frame: FormRequestFrame): void; end(): void }): () => void {
    for (const frame of this.live.values()) subscriber.push(frame)
    this.subscribers.add(subscriber)
    return () => { this.subscribers.delete(subscriber) }
  }

  /** End every subscription. */
  closeAll(): void {
    // A copy: `end` may itself unsubscribe; the clear below is the authority.
    // oxlint-disable-next-line no-useless-spread -- see above
    for (const subscriber of [...this.subscribers]) subscriber.end()
    this.subscribers.clear()
  }
}

/**
 * The Remote face of the form stream.
 *
 * A `TypertRemoteService` subclass because that is what the Gateway's discovery
 * binds: a plain object registers a descriptor but the call answers
 * `gateway/invocation-unavailable: no active Remote method exports this endpoint`
 *.
 */
/**
 * The base that carries the Remote method.
 *
 * **The method sits on this class, not the subclass**, because the mark below is
 * applied to `FormRemoteBase.prototype` at module load: a `Remote(...)` call on a
 * prototype whose method is declared later, or on a subclass the marker never
 * sees, leaves the endpoint unexported and every call answers
 * `invocation-unavailable`.
 */
export abstract class FormRemoteBase extends TypertRemoteService {
  protected readonly source: FormStream

  constructor(ctx: Context, serviceKey: string, source: FormStream) {
    super(ctx, serviceKey)
    this.source = source
  }

  async *stream(signal: AbortSignal): AsyncIterable<FormRequestFrame> {
    const queue: FormRequestFrame[] = []
    let wake: (() => void) | undefined
    let ended = false
    const nudge = (): void => { wake?.(); wake = undefined }

    const unsubscribe = this.source.subscribe({
      push(frame) {
        if (queue.length >= MAX_QUEUED) {
          // A tab that cannot keep up re-reads on its next mount rather than
          // being buffered without bound.
          ended = true
          nudge()
          return
        }
        queue.push(frame)
        nudge()
      },
      end() { ended = true; nudge() },
    })

    try {
      for (;;) {
        if (signal.aborted) return
        const next = queue.shift()
        if (next !== undefined) { yield next; continue }
        if (ended) return
        // The wait IS the loop: a frame arrives when the service pushes one.
        // oxlint-disable-next-line no-await-in-loop -- see above
        await new Promise<void>((resolve) => {
          // **The listener is removed when the wait ends, not only when it
          // fires.** `{ once: true }` reclaims it only if `abort` happens; every
          // frame resolves this through `nudge` instead, so one listener per
          // frame stayed on the same signal until the tab closed — 500 busy
          // transitions in a day left 500 closures behind, and `abort` then ran
          // all of them synchronously.
          const done = (): void => {
            signal.removeEventListener('abort', done)
            wake = undefined
            resolve()
          }
          wake = done
          signal.addEventListener('abort', done, { once: true })
        })
      }
    } finally {
      unsubscribe()
    }
  }
}

/**
 * Mark `stream` as the Remote method.
 *
 * **The call form, not the `@Remote(…)` syntax**: the bundle targets `es2024`,
 * where the toolchain passes decorator syntax through verbatim and Node rejects
 * it at the `@`. The helper takes the same two arguments a decorator receives,
 * and the mark lands on the prototype the Gateway reads.
 */
type AnyMethod = (this: object, ...args: any[]) => any
const streamMethod = Reflect.get(FormRemoteBase.prototype, 'stream') as AnyMethod | undefined
if (typeof streamMethod === 'function') {
  const context = {
    kind: 'method',
    name: 'stream',
    static: false,
    private: false,
    metadata: Object.freeze({}),
    access: { has: () => true, get: () => undefined },
    addInitializer: () => { /* no instance initializer */ },
  } as unknown as ClassMethodDecoratorContext<object, AnyMethod>
  Remote(streamMethod, context)
}

/** The Remote face: the service key the endpoint's descriptor names. */
export class FormRemote extends FormRemoteBase {
  constructor(ctx: Context, source: FormStream) {
    super(ctx, 'aishellCredentialForm', source)
  }
}