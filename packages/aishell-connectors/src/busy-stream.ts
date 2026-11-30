/**
 * The `target-busy` event stream, as a Remote stream on the host's own carrier.
 *
 * ## Why a Remote stream and not a server-sent event
 *
 * A panel needs to know which environments a tool call is occupying right now.
 * The first implementation pushed that over its own `text/event-stream` route,
 * until the browser's per-origin connection pool filled. A stream holds one
 * connection for as long as it lives, and a page with more than one stream, in
 * more than one tab, reaches the limit: every later request queues behind it —
 * the panel's own `list`, the credential form — and closing a tab makes it work,
 * which is the signature of a full pool.
 *
 * The host itself never has this problem because it carries every event on
 * **one** WebSocket (`/api/remote.mux`), multiplexed by channel. A package can
 * join that carrier: `typertGateway.claimsEndpoint` accepts any endpoint a
 * package has registered with `ctx.typert`, and the browser reaches it with
 * `ctx.remote.$stream`. A third-party stream endpoint, called by the browser over
 * the mux, delivers frames with **no new HTTP connection**.
 *
 * So this is the same information on the right carrier: one connection per tab,
 * shared with every other package, and no ceiling on how many tabs are open.
 *
 * ## What it carries
 *
 * `busy: true` when a tool call starts on an environment, `busy: false` when it
 * settles — on success, refusal, failure and cancellation alike, which is the
 * one invariant the event has. A subscriber therefore cannot be left showing a
 * row as busy for work that ended.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/busy-stream
 */

import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'

/**
 * One fact a surface draws.
 *
 * **One stream for every framework event, and the kind is a field.** Adding a
 * state is a field value, not a new event name, so the set of events stays
 * stable as the framework grows. It also fits the browser's connection budget:
 * two streams would be two connections on a carrier that exists to carry many.
 * The payload names the conversation, so a reader filters to what it draws.
 */
export type ClientEvent =
  /** An environment became busy, or stopped being busy. */
  | { readonly kind: 'busy'; readonly target: string; readonly busy: boolean
      readonly op: string; readonly readOnly: boolean; readonly session: string }
  /** A target was added, removed, or re-routed. */
  | { readonly kind: 'target-changed'; readonly target: string; readonly change: 'added' | 'removed' | 'routed' }
  /** One session's authority over one target changed. */
  | { readonly kind: 'mode-changed'; readonly session: string; readonly target: string
      readonly from: boolean; readonly to: boolean }

/** How long a subscriber's queue may grow before it is told to re-read. */
const MAX_QUEUED = 64

/**
 * The busy stream, as a Cordis service the rest of this package writes to.
 *
 * **One process-wide fan-out, not one per subscriber.** The service is what
 * `announceBusy` calls; it holds the subscribers and pushes to each. A frame is
 * small and the set of subscribers is the set of open tabs, so a plain set of
 * queues is the whole mechanism.
 */
export class BusyStream extends Service {
  private readonly subscribers = new Set<{
    push(frame: ClientEvent): void
    end(): void
  }>()

  constructor(ctx: Context) {
    super(ctx, 'busyStream')
  }

  /** Whether any tab is listening, for a caller that wants to skip the work. */
  get attached(): boolean {
    return this.subscribers.size > 0
  }

  /**
   * Publish one frame to every subscriber.
   *
   * A subscriber whose queue overflows is ended rather than buffered without
   * bound: its next mount re-reads the snapshot, which is the step a cold
   * subscriber takes anyway, since the stream is lossy by design. Dropping
   * frames silently would leave it showing stale rows instead.
   *
   * @param frame - the fact to publish.
   */
  emit(frame: ClientEvent): void {
    // A copy: `push` may end a subscriber, which removes it from the set.
    // oxlint-disable-next-line no-useless-spread -- see above
    for (const subscriber of [...this.subscribers]) subscriber.push(frame)
  }

  /**
   * Open one subscription.
   *
   * @param queue - the queue this subscriber reads; the caller owns draining it.
   * @returns the disposer that detaches this subscriber.
   */
  subscribe(subscriber: { push(frame: ClientEvent): void; end(): void }): () => void {
    this.subscribers.add(subscriber)
    return () => { this.subscribers.delete(subscriber) }
  }

  /**
   * The face the recorder writes to.
   *
   * **One adapter, so every framework event takes the same carrier.** The
   * recorder emits `{ kind, data }` and this reshapes the kinds a surface draws
   * into the union below, dropping the rest — so the carrier is chosen in one
   * place and the recorder's call sites stay unaware of it.
   *
   * @returns the `emit` the recorder's `attachStream` takes.
   */
  recorderFace(): { emit(event: { kind: string; data: unknown }): void } {
    return {
      emit: event => {
        if (event.kind === 'target-busy') {
          const d = event.data as { target?: unknown; busy?: unknown; op?: unknown
            readOnly?: unknown; session?: unknown }
          if (typeof d.target !== 'string' || typeof d.busy !== 'boolean' || typeof d.session !== 'string') return
          this.emit({
            kind: 'busy',
            target: d.target,
            busy: d.busy,
            op: typeof d.op === 'string' ? d.op : '',
            readOnly: d.readOnly === true,
            session: d.session,
          })
          return
        }
        if (event.kind === 'target-changed') {
          const d = event.data as { target?: unknown; change?: unknown }
          if (typeof d.target !== 'string') return
          if (d.change !== 'added' && d.change !== 'removed' && d.change !== 'routed') return
          this.emit({ kind: 'target-changed', target: d.target, change: d.change })
          return
        }
        if (event.kind === 'mode-changed') {
          const d = event.data as { session?: unknown; target?: unknown; from?: unknown; to?: unknown }
          if (typeof d.session !== 'string' || typeof d.target !== 'string') return
          this.emit({
            kind: 'mode-changed',
            session: d.session,
            target: d.target,
            from: d.from === true,
            to: d.to === true,
          })
        }
      },
    }
  }

  /** End every subscription; called when the plugin is disposed. */
  closeAll(): void {
    // A copy: `end` may itself unsubscribe; the clear below is the authority.
    // oxlint-disable-next-line no-useless-spread -- see above
    for (const subscriber of [...this.subscribers]) subscriber.end()
    this.subscribers.clear()
  }
}

/**
 * Mark `stream` as this service's Remote method.
 *
 * **The call form, not the `@Remote(…)` decorator syntax**, because the bundle is
 * built with `target: 'es2024'`, where the toolchain passes decorator syntax
 * through verbatim and Node rejects it (`SyntaxError: Invalid or unexpected
 * token` at the `@`). The exported helper takes the same two arguments a
 * decorator would receive, and the Gateway reads the mark it leaves on the
 * prototype.
 *
 * `{ name: 'stream' }` names the endpoint explicitly; the descriptor in
 * `typert.host.ts` declares the same name, and the two have to agree or the
 * Gateway answers `invocation-unavailable`.
 *
 * The cast is confined here: a decorator context is a protocol object the
 * compiler normally synthesizes, and this is the one place a hand-written one is
 * legitimate.
 */
type AnyMethod = (this: object, ...args: any[]) => any

function markRemoteStream(prototype: object): void {
  const method = Reflect.get(prototype, 'stream') as AnyMethod | undefined
  if (typeof method !== 'function') return
  const context = {
    kind: 'method',
    name: 'stream',
    static: false,
    private: false,
    metadata: Object.freeze({}),
    access: { has: () => true, get: () => undefined },
    addInitializer: () => { /* no instance initializer */ },
  } as unknown as ClassMethodDecoratorContext<object, AnyMethod>
  Remote(method, context)
}

/**
 * The Remote face of the busy stream.
 *
 * **A `TypertRemoteService` subclass, because that is what the Gateway's
 * discovery binds.** A plain object registers a descriptor but the call fails
 * `gateway/invocation-unavailable: no active Remote method exports this
 * endpoint`. The base class carries the `typertRemote` binding that
 * tells the Gateway which methods this service exports.
 */
/**
 * The base that carries the Remote method.
 *
 * **The method sits on this class, not on the subclass.** The mark below is
 * applied to `BusyRemoteBase.prototype` at module load, so a method declared on a
 * subclass is on a prototype the mark never reaches: the endpoint stays
 * unexported and every call answers `invocation-unavailable`.
 */
abstract class BusyRemoteBase extends TypertRemoteService {
  protected readonly source: BusyStream

  constructor(ctx: Context, serviceKey: string, source: BusyStream) {
    super(ctx, serviceKey)
    this.source = source
  }

  async *stream(signal: AbortSignal): AsyncIterable<ClientEvent> {
    const queue: ClientEvent[] = []
    let wake: (() => void) | undefined
    let ended = false
    const nudge = (): void => { wake?.(); wake = undefined }

    const unsubscribe = this.source.subscribe({
      push(frame) {
        if (queue.length >= MAX_QUEUED) {
          // Overflow ends the subscription rather than buffering without bound;
          // the caller re-reads its snapshot on the next mount.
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

/** Apply the mark to the prototype that actually has the method. */
markRemoteStream(BusyRemoteBase.prototype)

/** The Remote face: the service key the descriptor names. */
export class BusyRemote extends BusyRemoteBase {
  constructor(ctx: Context, source: BusyStream) {
    super(ctx, 'aishellBusy', source)
  }
}