/**
 * The call scope: which session, and which agent, the work in hand belongs to.
 *
 * ## Why not `ctx.sessions.current()`
 *
 * The shipped `SessionStore.prototype` carries
 * `create`, `prepare`, `enter`, `announce`, `flush`, `liveEntryFor`, `get`,
 * `list` and `fork` — **there is no `current()`**. A `sessions.current()` read
 * answers `undefined` in every AIShell instance, so it is not a degraded path:
 * it is a silent one, and the session that came back was the literal `'default'`.
 *
 * ## What the host does provide, and why both
 *
 * A tool call carries `exec.agent`, which is the exact Agent serving the
 * conversation; every tool package in the host reads
 * `exec.agent.session.header.cwd` off it, and `aishell-credentials` reads
 * `exec.agent?.session?.id` off it for the same reason. So a **tool** call
 * supplies the session explicitly, and this module carries it down to the
 * service without threading a parameter through every method.
 *
 * A **browser** call has no agent at all: the page names its session in the
 * payload. That one is adopted for the length of the dispatch, which is what
 * makes the page's answer and the framework's agree.
 *
 * ## Why `AsyncLocalStorage` and not a field
 *
 * The session changes per call and calls interleave — a browser read may land
 * inside a tool call. A field would let one call read the other's session, which
 * is exactly the hole the gate is built to avoid: a layer that reads the wrong
 * session permits what the real one refuses, invisibly. The storage is per
 * async chain, so two calls in flight cannot see each other.
 *
 * ## Why the absence is not an error
 *
 * A record written when a background job settles runs on the registry's stack,
 * with no call scope; so does a sweep. Neither may invent a session, and neither
 * may fail — a background job captures its session at start precisely
 * because settlement has no call context. What reads this resolves the absence
 * itself; see `ConnectorsService`'s `session()`.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/call
 */

import { AsyncLocalStorage } from 'node:async_hooks'

/** What the work in hand belongs to. */
export interface CallScope {
  /** The conversation. */
  readonly session: string
  /**
   * The Agent serving it, when the call came from a tool.
   *
   * Carried because the session's directory is resolved through the host's
   * `workingDirectory.ensure(agent)`, and only that call has an agent to hand.
   * Absent for a browser call: a page's request has no Agent, and its session
   * directory is read from the session's own header instead.
   */
  readonly agent?: unknown
  /**
   * The host's id for the tool call this work runs inside.
   *
   * Carried because the host's question card is keyed by it: a request that
   * names no `callId` still draws a card, but the card cannot be matched to the
   * call that asked — so a second request stacks a second card, and the row
   * cannot close when the call settles. Only a tool call has one; a browser call
   * has no tool behind it.
   */
  readonly callId?: string
  /**
   * The call's cancellation.
   *
   * Carried because the question a refused write raises must end when the turn
   * does: a person who stops the turn should not be left with a card for work
   * nobody is waiting on. Without it the dialog has no lifetime, and the host's
   * answerer keeps the request pending until the session goes away.
   */
  readonly signal?: AbortSignal
}

const storage = new AsyncLocalStorage<CallScope>()

/**
 * The scope of the call this code is running inside, when there is one.
 *
 * @returns the scope, or `undefined` outside any call (a sweep, a job settling).
 */
export function currentScope(): CallScope | undefined {
  return storage.getStore()
}

/**
 * Run one body with a call scope.
 *
 * The exact value or promise the body returns is preserved, so a caller can
 * `return withScope(scope, () => …)` without awaiting first — which is what
 * keeps a tool's `execute` a plain pass-through.
 *
 * @param scope - the session, and the agent when there is one.
 * @param body - the work that runs under it.
 * @returns what the body returned.
 */
export function withScope<T>(scope: CallScope, body: () => T): T {
  return storage.run(scope, body)
}