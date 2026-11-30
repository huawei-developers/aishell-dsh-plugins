/**
 * Recording and announcing what the framework did.
 *
 * ## Two readers, one call
 *
 * Every action here has two audiences: the **trail**, which a person reads
 * afterwards, and the **event bus**, which a window listens to so its row
 * repaints. They answer different questions — "what happened" and "something
 * changed, re-read" — and they are kept apart on purpose: the trail carries
 * values, the events carry none.
 *
 * ## Why the events carry no value
 *
 * An event that shipped the new route would be a second writer for one fact.
 * A window replaying an older event would draw a route the index no longer
 * holds, and the two copies would disagree until one was reloaded. So an event
 * says *something changed*, and the window re-reads.
 *
 * ## Why the audit call is wrapped
 *
 * `ctx.audit` is optional: an AI Shell without the trail loses the record, not
 * the operation. A credential's contents never appear in one — so what this
 * module passes is names and outcomes, never material.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/record
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ResourceRef, RouteHop } from './types.ts'
import type { Permission } from './types.ts'

/** A session, as the events spell it. Ambient at the call site. */
export type SessionKey = string

/** A handle, as the events spell it. */
export type HandleId = string

/**
 * The events, as the stream names them.
 *
 * ## Why `target-busy` and not `op-started`
 *
 * A surface needs to know **which environment a tool call is occupying right
 * now**. Naming that `op-started` makes it indistinguishable from "a tool call
 * started" — a different fact, about a different subject, that the host already
 * reports. The subject here is the **target**, so the event is named for it, and
 * the direction is a field (`busy`) rather than a second event name: adding a
 * state is a field value, not a new action name.
 *
 * One event also gives a subscriber one thing to track. Two (started/finished)
 * would make every reader pair them, and a missed pair leaves a row busy
 * forever.
 */
export type StreamKind = 'target-changed' | 'mode-changed' | 'handle-changed' | 'target-busy' | 'op-finished'

/**
 * The two vocabularies, kept apart because they answer different questions.
 *
 * `result` says what the call did. `outcome` is the audit vocabulary the whole
 * plugin set shares, and it says which way authority moved. A refusal sets
 * `denied`.
 */
export type OpResult = 'ran' | 'refused' | 'failed'

/** Why a channel closed. Without it a trail cannot tell an investigation that
 *  ended from one that was cut short. */
export type CloseReason = 'ttl' | 'closed' | 'session-disposed' | 'target-removed' | 'connector-unmounted'

declare module '@deepseek-ai/cordis' {
  interface Events {
    'aishell/target-changed'(patch: {
      readonly target: string
      readonly kind: string
      readonly change: 'added' | 'removed' | 'routed'
    }): void
    'aishell/mode-changed'(patch: {
      readonly session: SessionKey
      readonly target: string
      readonly from: Permission
      readonly to: Permission
    }): void
    'aishell/handle-changed'(patch: {
      readonly session: SessionKey
      readonly target: string
      readonly resource: ResourceRef
      readonly phase: 'opened' | 'closed'
      readonly reason?: CloseReason
      readonly expiresAt?: number
    }): void
    /**
     * Whether one target is occupied by a tool call.
     *
     * Emitted `busy: true` before the connector runs and `busy: false` when the
     * work settles — on success, refusal, failure and cancellation alike. A
     * subscriber that tracks the busy set therefore cannot be left with one
     * that never ends, which is the one invariant this event has to hold.
     */
    'aishell/target-busy'(patch: {
      readonly session: SessionKey
      readonly target: string
      readonly busy: boolean
      readonly handle?: HandleId
      readonly op: string
      readonly readOnly: boolean
    }): void
    'aishell/op-finished'(patch: {
      readonly session: SessionKey
      readonly target: string
      readonly handle?: HandleId
      readonly op: string
      readonly readOnly: boolean
      readonly result: OpResult
      readonly reason?: string
      readonly actor?: string
    }): void
  }
}

/** What the trail is asked to write. Structural, so this package needs no
 *  dependency on the one that owns the sink. */
interface Trail {
  record(event: {
    readonly action: string
    readonly subject?: string
    readonly outcome?: 'granted' | 'revoked' | 'changed' | 'denied' | 'failed'
    readonly actor?: string
    readonly detail?: Readonly<Record<string, string | number | boolean | undefined>>
  }): void
}

/**
 * The recorder: one place that emits the event and writes the trail.
 *
 * Every method takes what it needs and nothing else. A caller that had to
 * decide a destination would be choosing a policy, and two callers choosing
 * differently is how one of them ends up un-recorded.
 */
export class Recorder {
  private readonly ctx: Context
  private readonly session: () => string | undefined
  private readonly actor: () => string | undefined

  /**
   * Where the four events also go when a page is listening.
   *
   * The bus and the stream carry the same four facts to two different places:
   * a window in this process listens on the bus, and a browser listens here.
   * One `emit` per event, so the two cannot disagree about what happened.
   */
  private stream: { emit(event: { kind: StreamKind; data: unknown }): void } | undefined

  constructor(ctx: Context, session: () => string | undefined, actor: () => string | undefined) {
    this.ctx = ctx
    this.session = session
    this.actor = actor
  }

  /** Attach the browser's stream, once the plugin has built one. */
  attachStream(stream: { emit(event: { kind: StreamKind; data: unknown }): void }): void {
    this.stream = stream
  }

  /** Push one event to the page, when one is attached. */
  private announce(kind: StreamKind, data: unknown): void {
    this.stream?.emit({ kind, data })
  }

  /** The attribution, present only when there is one — a fabricated one is
   *  worse than an honest gap. */
  private attribution(): { readonly actor: string } | { readonly actor?: never } {
    const actor = this.actor()
    return actor === undefined ? {} : { actor }
  }

  /**
   * Write one trail record, and never fail the action it describes.
   *
   * The action has already happened by the time this is called; reporting a
   * failure here would describe one that did not occur.
   */
  private trail(event: Parameters<Trail['record']>[0]): void {
    const audit = this.ctx.get('audit') as Trail | undefined
    if (audit === undefined) return
    try {
      audit.record(event)
    } catch {
      // See above: the trail's failure is not the action's.
    }
  }

  /** Announce and record that a target was added, removed, or re-routed. */
  targetChanged(target: string, kind: string, change: 'added' | 'removed' | 'routed'): void {
    this.ctx.emit('aishell/target-changed', { target, kind, change })
    this.announce('target-changed', { target, kind, change })
    this.trail({
      action: 'target.changed',
      subject: target,
      outcome: change === 'removed' ? 'revoked' : change === 'added' ? 'granted' : 'changed',
      ...this.attribution(),
      detail: { target, kind, change },
    })
  }

  /** Announce and record one session's authority over one target changing. */
  modeChanged(session: SessionKey, target: string, from: Permission, to: Permission): void {
    this.ctx.emit('aishell/mode-changed', { session, target, from, to })
    this.announce('mode-changed', { session, target, from, to })
    this.trail({
      action: 'mode.changed',
      subject: target,
      // Two of the three tiers permit writes; the audit line says which one the
      // pair moved to, because "granted" over `confirm` would claim an authority
      // that is asked for again on every write.
      outcome: to === 'readOnly' ? 'revoked' : 'granted',
      ...this.attribution(),
      detail: { session, target, from, to },
    })
  }

  /**
   * Announce a channel opening or closing.
   *
   * A failed open carries the hop that failed, so the trail names the host
   * rather than only the resource that was wanted.
   */
  handleChanged(
    session: SessionKey,
    target: string,
    resource: ResourceRef,
    phase: 'opened' | 'closed',
    extra?: { readonly reason?: CloseReason; readonly expiresAt?: number; readonly hop?: RouteHop; readonly failure?: string },
  ): void {
    const changed = {
      session,
      target,
      resource,
      phase,
      ...(extra?.reason === undefined ? {} : { reason: extra.reason }),
      ...(extra?.expiresAt === undefined ? {} : { expiresAt: extra.expiresAt }),
    }
    this.ctx.emit('aishell/handle-changed', changed)
    this.announce('handle-changed', changed)
    this.trail({
      action: 'connect.changed',
      subject: `${resource.kind}/${resource.id}`,
      outcome: phase === 'opened' ? 'granted' : 'changed',
      ...this.attribution(),
      detail: {
        session,
        target,
        resource: `${resource.kind}/${resource.id}`,
        phase,
        ...(extra?.reason === undefined ? {} : { reason: extra.reason }),
        ...(extra?.hop === undefined ? {} : { hop: `${extra.hop.resource.kind}/${extra.hop.resource.id}` }),
        ...(extra?.failure === undefined ? {} : { failure: extra.failure }),
      },
    })
  }

  /**
   * Announce that one target became busy, or stopped being busy.
   *
   * **The trail is deliberately not written here.** The trail records what a person
   * reads afterwards, and "work began" is not a fact about what happened — a
   * `ran` line belongs on a settlement, and a start that never settles is a
   * crash, not an audit fact. This is the bus and the stream only: the two
   * readers that care about "now".
   *
   * @param input - the target, the operation occupying it, and the direction.
   */
  targetBusy(input: {
    readonly target: string
    readonly op: string
    readonly readOnly: boolean
    readonly busy: boolean
    readonly handle?: HandleId
    readonly session?: SessionKey
  }): void {
    // A background operation settles on the registry's stack, with no call
    // scope: the session was captured at start, and `busy: false` has to use it
    // or the row that went busy could never be told it ended.
    const session = input.session ?? this.session()
    // No session means no event, for the reason `opFinished` gives: the payload
    // is routed by it, and a fabricated name is worse than silence.
    if (session === undefined) return
    const patch = {
      session,
      target: input.target,
      busy: input.busy,
      op: input.op,
      readOnly: input.readOnly,
      ...(input.handle === undefined ? {} : { handle: input.handle }),
    }
    this.ctx.emit('aishell/target-busy', patch)
    this.announce('target-busy', patch)
  }

  /**
   * Announce and record one operation's end.
   *
   * **`op` is the operation, not the tool**, and `handle` is optional: a
   * `targets_run` executes an operation too, and recording it under a name
   * meaning "something happened on a channel" would leave every `targets_run`
   * unrecorded.
   */
  opFinished(input: {
    readonly target: string
    readonly op: string
    readonly readOnly: boolean
    readonly result: OpResult
    readonly handle?: HandleId
    readonly reason?: string
    /**
     * The conversation this belongs to, when the caller knows it better than the
     * call scope does.
     *
     * **A background operation settling has no call scope** — it runs on the
     * registry's stack — and the session is captured when the job
     * starts precisely for that reason. Passing it here is that capture; without
     * it the record would be anonymous, which is a different claim from "this ran
     * in conversation X".
     */
    readonly session?: SessionKey
  }): void {
    const session = input.session ?? this.session()
    // **No session means no event.** The event's payload names the conversation
    // it belongs to, and both of its readers — a window listening on the bus, a
    // page on the stream — route by it; one without a session would be delivered
    // to nobody. Inventing a name would be a claim about a conversation that
    // never asked. The trail is still written: a person reading the file later
    // is the reader that does not need a conversation to find the line.
    const finished = {
      target: input.target,
      op: input.op,
      readOnly: input.readOnly,
      result: input.result,
      ...(input.handle === undefined ? {} : { handle: input.handle }),
      ...(input.reason === undefined ? {} : { reason: input.reason }),
      ...this.attribution(),
    }
    if (session !== undefined) {
      this.ctx.emit('aishell/op-finished', { ...finished, session })
      this.announce('op-finished', { ...finished, session })
    }
    this.trail({
      action: 'op.finished',
      subject: input.op,
      outcome: input.result === 'ran' ? 'changed' : input.result === 'refused' ? 'denied' : 'failed',
      ...this.attribution(),
      detail: {
        ...(session === undefined ? {} : { session }),
        target: input.target,
        op: input.op,
        readOnly: input.readOnly,
        result: input.result,
        ...(input.handle === undefined ? {} : { handle: input.handle }),
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      },
    })
  }
}