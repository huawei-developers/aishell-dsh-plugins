/**
 * The registry of live channels, and the rules that keep it small.
 *
 * ## One map, keyed by id, and a closed handle leaves it
 *
 * Nothing is kept after a close: no tombstone, no record of which session had
 * held it. That is what makes `HANDLE_NOT_FOUND` a single answer — the map cannot
 * tell "closed a minute ago" from "never minted", and a caller does the same
 * thing either way. A distinction the caller cannot act on is one the contract
 * has no way to express: `dsh-agent`'s `AgentHandle` is not a findable object
 * either, and the host's only error for a named thing that is gone is one code,
 * `session/not-found`, produced by every layer that resolves one.
 *
 * ## Every teardown waits for work in flight
 *
 * A handle can end by its TTL, an explicit close, its session being disposed, its
 * target being removed, or its connector unmounting — and each of those tears
 * down something an operation may be running on. The rule is stated once:
 * **no teardown path begins closing channels while an operation is still running
 * on them.** What differs between the paths is only *which* work must settle.
 *
 * Tearing a channel out from under a running operation fails it with an error
 * about the pipe rather than about its work, and writes a failure into the trail
 * that nobody caused.
 *
 * ## Why no deadline
 *
 * The parties on the other side are a person and a network; a number would be a
 * guess, and cutting a `terraform apply` off at thirty seconds is worse than
 * making a teardown wait. The wait ends on a definite event — the operation
 * settles, or the connector's `cancel` returns — never on a clock.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/registry
 */

import type { ConnectorChannel, OpSpec, ResourceRef } from './types.ts'
import { ToolRefusal } from './refusal.ts'
import type { CloseReason } from './record.ts'

/** A channel a caller holds by id. */
export interface Handle {
  readonly id: string
  /** The session that opened it. A handle belongs to one conversation, and its
   *  disposal is what ends it. */
  readonly session: string
  readonly target: string
  readonly resource: ResourceRef
  /**
   * The scope this handle's credential is filed under.
   *
   * The resource's when it has one of its own, the target's otherwise. Recorded
   * when the channel opens because that is when it is decided; every `exec` reads
   * the same scope rather than recomputing one.
   */
  readonly credential: { readonly target: string; readonly resource?: string; readonly namespace?: string }
  readonly expiresAt: number
  readonly ops: readonly OpSpec[]
  /** The last connector on the chain: the one `exec` runs against, and the one
   *  whose `close()` a handle close calls last. The channels underneath it are
   *  the framework's own, held in the order they were opened and released in
   *  reverse. */
  readonly channel: ConnectorChannel<unknown>
  /** Every channel this handle's open acquired, in opening order, including the
   *  last one. Released in reverse by {@link HandleRegistry.close}. */
  readonly opened: readonly ConnectorChannel<unknown>[]
  /**
   * Operations running on this handle right now.
   *
   * **The TTL does not expire while this is above zero.** A `terraform apply` of a
   * real network takes tens of minutes, and a deadline that starts at the last
   * *settled* operation would kill the tunnel underneath one still running. The
   * idle clock starts when this returns to zero.
   */
  readonly inFlight: number
}

/** What a handle close reports. */
export interface CloseReport {
  readonly closed: boolean
}

/** Idle deadline: a person investigating reads, thinks, and reads again. */
export const HANDLE_TTL_MS = 15 * 60 * 1000

/** How often the sweep looks for expired handles. */
export const SWEEP_INTERVAL_MS = 60 * 1000

/**
 * Live channels, keyed by id.
 *
 * Deliberately a plain map and not a store: the identity here is process-local by
 * definition — a handle is a live socket, and a restart cannot bring one back.
 */
export class HandleRegistry {
  private readonly byId = new Map<string, Handle>()
  private counter = 0
  private readonly ttlMs: number
  /**
   * Resolvers waiting for one handle's work to drain.
   *
   * **A notification, not a poll.** A teardown wait ends on a definite event,
   * never on a clock — so waiting on a timer would be the very thing that rule
   * exists to stop, and would answer "settled" for work still running. Each
   * `settle` resolves what is waiting, which is the definite event.
   */
  private readonly drained = new Map<string, { promise: Promise<void>; resolve: () => void }>()
  /**
   * Operations running per handle id.
   *
   * Kept beside the entry rather than only on it: a close removes the entry
   * before it waits, and the count is what it waits for.
   */
  private readonly counts = new Map<string, number>()
  /**
   * Told when a close finishes, with the reason it happened.
   *
   * A callback rather than the registry recording anything itself: the registry
   * owns identity and lifetime, and a trail entry is neither. The service that
   * mounted it supplies the callback, so the vocabulary of reasons stays with
   * the layer that knows who asked for the close.
   */
  private onClosed: ((handle: Handle, reason: CloseReason) => void) | undefined

  /** Attach the close observer. */
  observeClosed(callback: (handle: Handle, reason: CloseReason) => void): void {
    this.onClosed = callback
  }

  constructor(ttlMs: number = HANDLE_TTL_MS) {
    this.ttlMs = ttlMs
  }

  /** Mint an id. Monotonic and process-local, like the form-request token: the
   *  only property needed is uniqueness, and a counter does not depend on a clock
   *  that can repeat under an adjusted system time. */
  private mint(): string {
    this.counter += 1
    return `h-${this.counter.toString(36)}`
  }

  /**
   * Register a channel a walk produced.
   *
   * The last channel is what `exec` runs against; the whole stack is kept so a
   * close can unwind it in reverse.
   */
  add(input: {
    session: string
    target: string
    resource: ResourceRef
    credential: { readonly target: string; readonly resource?: string; readonly namespace?: string }
    channel: ConnectorChannel<unknown>
    opened: readonly ConnectorChannel<unknown>[]
  }): Handle {
    const { session, target, resource, credential, channel, opened } = input
    const handle: Handle = {
      id: this.mint(),
      session,
      target,
      resource,
      credential,
      expiresAt: Date.now() + this.ttlMs,
      ops: channel.ops,
      channel,
      opened,
      inFlight: 0,
    }
    this.byId.set(handle.id, handle)
    return handle
  }

  /**
   * Find a live handle this session may use, or refuse.
   *
   * **Both checks are one lookup, and the two answers differ.** A handle that
   * belongs to another conversation is not something this caller can reopen, so
   * telling it "it may have been closed" would send it to retry a call that will
   * never succeed — which is what `HANDLE_FOREIGN` is for.
   *
   * @param id - the handle the caller named.
   * @param session - the session making the call.
   */
  get(id: string, session: string): Handle {
    const handle = this.byId.get(id)
    if (handle === undefined) {
      throw new ToolRefusal(
        'HANDLE_NOT_FOUND',
        `${id} is not a live handle. It may have been closed — handles end after `
        + `${Math.round(this.ttlMs / 60_000)} minutes idle — or its session ended. `
        + 'Open another with `targets_connect`.',
      )
    }
    if (handle.session !== session) {
      throw new ToolRefusal(
        'HANDLE_FOREIGN',
        `${id} belongs to another conversation. Open your own with \`targets_connect\`.`,
      )
    }
    return handle
  }

  /**
   * Mark one operation as running on this handle.
   *
   * The count is kept beside the entry rather than only on it: `close` removes
   * the entry first (so a second close answers `false`), and it still has to
   * know whether an operation is running and when that operation settles. One
   * map would make the removal lose the very fact the wait is about.
   *
   * **A drain promise is created with the first operation, not when a close
   * asks for one.** Creating it later would race a settle that already
   * happened, and a close that waited on a promise nobody would resolve would
   * hang forever.
   */
  begin(handle: Handle): () => void {
    if (!this.byId.has(handle.id)) return () => { /* the handle is gone; nothing to settle */ }
    const left = (this.counts.get(handle.id) ?? 0) + 1
    this.counts.set(handle.id, left)
    if (left === 1) {
      let resolve: (() => void) | undefined
      const promise = new Promise<void>(done => { resolve = done })
      this.drained.set(handle.id, { promise, resolve: () => { resolve?.() } })
    }
    this.byId.set(handle.id, { ...this.byId.get(handle.id)!, inFlight: left })
    let ended = false
    return () => {
      if (ended) return
      ended = true
      const now = Math.max(0, (this.counts.get(handle.id) ?? 1) - 1)
      this.counts.set(handle.id, now)
      const latest = this.byId.get(handle.id)
      if (latest !== undefined) {
        this.byId.set(handle.id, {
          ...latest,
          inFlight: now,
          // The idle clock restarts when the last operation settles.
          expiresAt: Date.now() + this.ttlMs,
        })
      }
      if (now === 0) {
        this.counts.delete(handle.id)
        const waiting = this.drained.get(handle.id)
        this.drained.delete(handle.id)
        waiting?.resolve()
      }
    }
  }

  /** Extend a handle's idle deadline. Called on every operation that settles. */
  touch(handle: Handle): void {
    // A frozen-looking assignment on a `readonly` field would be a type error, so
    // the map entry is replaced rather than the object mutated: one writer, one
    // value, and a reader never sees a half-updated handle.
    if (!this.byId.has(handle.id)) return
    this.byId.set(handle.id, { ...handle, expiresAt: Date.now() + this.ttlMs })
  }

  /**
   * Close one handle, newest channel first, **after its work in flight settles**.
   *
   * `closed: false` covers every way an id can be gone and does not distinguish
   * them: the id was never live, it has already been closed, or it belongs to
   * another session. A close is idempotent and safe to call blindly, which is why
   * it answers rather than refusing — the one caller that needs the distinction
   * is `exec`, and it has the two codes for it.
   *
   * **The wait is the rule, and the same wait every teardown path uses:**
   * tearing a channel out from under a running operation fails that
   * operation with an error about the pipe rather than about its work. A
   * foreground call has no cancel path, so this waits; it never cuts one off.
   * There is deliberately no deadline — the parties are a person and a network,
   * and a number would be a guess.
   */
  async close(id: string, reason: CloseReason = 'closed'): Promise<CloseReport> {
    const handle = this.byId.get(id)
    if (handle === undefined) return { closed: false }
    // Removed first so a concurrent close of the same id answers `false` instead
    // of running the teardown twice. A second close arriving while this one waits
    // therefore finds nothing and returns immediately, which is what idempotent
    // means here.
    this.byId.delete(id)
    // The count is what decides the wait, and it outlives the entry for exactly
    // that reason.
    const draining = this.drained.get(id)
    if (draining !== undefined) await draining.promise
    await closeStack(handle.opened)
    this.onClosed?.(handle, reason)
    return { closed: true }
  }

  /**
   * Close every handle whose deadline has passed.
   *
   * One sweep, not one timer per handle: a timer per handle is one live object
   * per connection for a number that is usually zero, and a handle created and
   * closed in a loop would leak a timer every time cleanup went wrong.
   */
  async sweep(now: number = Date.now()): Promise<readonly string[]> {
    // A handle with an operation in flight is never expired: its deadline is
    // stale by construction, because the clock only restarts when the operation
    // settles.
    const expired = [...this.byId.values()]
      .filter(h => h.inFlight === 0 && h.expiresAt <= now)
      .map(h => h.id)
    // Sequential on purpose: each close unwinds a channel stack, and a sweep that
    // fanned out could close a pooled transport while another handle's close was
    // still using a channel inside it.
    // eslint-disable-next-line no-await-in-loop
    for (const id of expired) await this.close(id, 'ttl')
    return expired
  }

  /** Every live id, for a surface that has to draw them. */
  ids(): readonly string[] {
    return [...this.byId.keys()]
  }

  /**
   * One live handle, or nothing when it is gone.
   *
   * **The session check is the caller's.** This answers "does this handle exist
   * in this process", not "may this conversation use it" — a caller that needs
   * the second asks {@link get}, which refuses a foreign handle. A predicate that
   * only reads a declaration has no business tearing down somebody's channel for
   * asking.
   */
  peek(id: string): Handle | undefined {
    return this.byId.get(id)
  }

  /**
   * Close every handle a predicate selects, newest channel first within each.
   *
   * Used by the teardown paths that are not a single close: a session disposed, a
   * target removed, a connector unmounted. They differ only in the predicate.
   */
  async closeWhere(
    predicate: (handle: Handle) => boolean,
    reason: CloseReason = 'closed',
  ): Promise<readonly string[]> {
    const selected = [...this.byId.values()].filter(predicate).map(h => h.id)
    // Sequential for the same reason as `sweep`: pooled transports.
    // eslint-disable-next-line no-await-in-loop
    for (const id of selected) await this.close(id, reason)
    return selected
  }
}

/**
 * Release a stack of channels, newest first.
 *
 * Reverse order is the only order that works: the stream of edge *n* is the
 * transport edge *n+1* is running inside, so closing *n* first would take the
 * socket out from under a channel still live on top of it. And where a connector
 * pools — one SSH connection shared between several forwarded channels — closing
 * out of order would take down a connection something else is still using.
 *
 * It never throws: a cleanup failure must not turn a completed operation into a
 * failed one.
 */
export async function closeStack(stack: readonly ConnectorChannel<unknown>[]): Promise<void> {
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    const channel = stack[i]
    if (channel === undefined) continue
    try {
      // eslint-disable-next-line no-await-in-loop
      await channel.close()
    } catch {
      // See above: cleanup noise is not the caller's failure.
    }
  }
}