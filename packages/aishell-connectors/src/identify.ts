/**
 * Asking what a stream speaks, by opening it and listening.
 *
 * ## Why this is a framework pass and not a connector's own
 *
 * The question — "what is on this port?" — is about the connection, not about
 * any one protocol. A connector knows how to recognise itself and nothing about
 * the others, so an answer has to be assembled by whoever holds the roster of
 * connectors. That is this module, and what it assembles is the only thing a
 * caller can act on: one name, and the connector that will speak it.
 *
 * ## Why every probe gets its own channel
 *
 * **A probe leaves bytes behind.** A Redis `PING` is answered with `+PONG`,
 * which the next connector to read the same stream would take for its own reply
 * — measured, and the failure is a parse error in a connector that was never
 * looking at that protocol. A MySQL greeting is the opening of its handshake, so
 * a probe that consumed it would leave the MySQL connector waiting for a
 * greeting that already went by. Neither is repairable from here, because
 * whether the bytes are meaningful depends on which protocol claims them.
 *
 * So the framework opens one channel per candidate, asks a single connector, and
 * closes it. The channel that is finally wrapped is a fresh one, opened by the
 * caller once the protocol is known — a probe never leaves a stream for a
 * protocol to reuse.
 *
 * ## Why a probe may write, and must not carry a credential
 *
 * Some protocols answer only when spoken to, and Redis is the measured one:
 * nothing is said until a client asks. So identifying it means sending a
 * command, and the only command that is both harmless and answerable without a
 * password is `PING` — a server with authentication on answers `-NOAUTH` without
 * revealing anything, and one without answers `+PONG`. Both names start with
 * `+` or `-` in the RESP grammar, which no other protocol here produces.
 *
 * **What the probe must never carry is a password.** Measured: a Redis client
 * sends `AUTH <password>` before it hears a byte, so a connector opened with a
 * stored credential would hand that credential to whatever is listening — and
 * the whole point of asking is not knowing what is listening.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/identify
 */

import type { Duplex } from 'node:stream'
import type { Connector, Identification } from './types.ts'

/** One mounted connector, and the id it registered under. */
export interface IdentifyCandidate {
  readonly id: string
  readonly connector: Connector<unknown>
}

/**
 * How long one probe may take before it counts as "not this one".
 *
 * **A silent port is the common answer, and it must not hold the call.** A TCP
 * port that accepted a connection and then says nothing — a proxy, a service
 * waiting for a client to speak a protocol we do not know — would otherwise sit
 * until the transport's own deadline. This bound is longer than a loopback round
 * trip and shorter than a person's patience; a connector that needs longer is one
 * whose server does not answer promptly, and that is not a protocol anybody wants
 * identified by a timeout.
 *
 * The bound is **per probe**, not shared: each candidate gets its own channel and
 * its own clock, so one silent port cannot spend another's budget.
 */
export const IDENTIFY_TIMEOUT_MS = 4_000

/**
 * Open one channel, ask one connector, and close it.
 *
 * **The channel comes back from `open` and is closed in `close`**, so the two
 * halves of a probe are the caller's: this module does not know how a channel is
 * obtained, because a probe has to be made on the same kind of channel the
 * caller would speak the protocol on — a route walked, a port-forward opened —
 * and only the caller holds that.
 *
 * @param candidate - the connector being asked.
 * @param stream - a channel that reaches the far side, used by this probe alone.
 * @returns whether the connector claimed it.
 */
async function ask(candidate: IdentifyCandidate, stream: Duplex): Promise<{ claimed: boolean; outcome: string }> {
  const identify = candidate.connector.identify
  if (identify === undefined) return { claimed: false, outcome: 'no identify' }
  let timer: ReturnType<typeof setTimeout> | undefined
  // **What the far side actually said, kept for the outcome.** A probe's `false`
  // is one bit, and the reasons behind it are not interchangeable: "read a byte
  // that is not this grammar" is a fact about the port, "read nothing before the
  // deadline" is a fact about the stream, and only the second points at the
  // transport. Measured: two probes on one pod reported `no` and `deadline` at
  // 1068 ms and 2958 ms, and which was which could not be read from `false`.
  //
  // **A listener that observes and never consumes.** Every `data` listener is
  // handed the same chunk, so attaching one here changes nothing the connector's
  // own probe sees; it only records the first byte.
  let firstByte: Buffer | undefined
  const observe = (chunk: Buffer): void => {
    if (firstByte === undefined && chunk.length > 0) firstByte = chunk.subarray(0, 8)
  }
  stream.on('data', observe)
  const said = (): string => firstByte === undefined
    ? ''
    : ` after ${JSON.stringify(firstByte.toString('latin1'))} (${firstByte.toString('hex')})`
  // **An `error` on the probe stream has to be heard, and heard here.** A probe
  // is made on a channel the framework opened, and a channel a transport handed
  // over often carries no `error` listener of its own — `direct` removes the one
  // that settled its dial the moment the dial answers. Measured: a port that
  // resets the connection made the probe's own `ECONNRESET` an unhandled `error`
  // event, which ends the host process rather than the probe.
  //
  // **The listener stays attached for the probe's whole life and is never
  // removed.** The channel is opened for this one question and destroyed
  // afterwards, so there is no second reader to hand it to; leaving a listener
  // that answers nothing is what keeps a late failure — a reset after the answer
  // — from being an unhandled event. Resolving the promise twice is a no-op, so
  // the late case costs nothing.
  let failed: (outcome: string) => void = () => {}
  const failure = new Promise<string>(resolve => { failed = resolve })
  stream.on('error', (cause: Error) => { failed(`threw: ${cause.message}`) })
  try {
    // **A deadline is what separates "not this one" from "not answering".** The
    // contract folds both into `false`, and this is where the fold happens: a
    // server that never replies must not stop the search for one that would.
    // The two are told apart in the outcome so a failure can be read.
    const verdict = await Promise.race([
      // **Called through `Promise.resolve().then`, so a probe that throws before
      // it awaits is the same answer as one that rejects.** A synchronous throw
      // would otherwise leave this `Promise.race` and be read by the caller as a
      // channel that never opened, which names the connection for a refusal that
      // is about the protocol.
      Promise.resolve()
        .then(async () => await identify.call(candidate.connector, stream))
        .then((answer: boolean) => ({ kind: 'answer' as const, answer }))
        // A probe that threw read something it did not expect, which is the same
        // answer as a wrong banner: this is not the protocol. An error would end
        // a search that still has candidates, so it is folded here rather than
        // thrown — but the reason is kept, because a probe that threw and a probe
        // that read a wrong banner are different failures and only one of them is
        // about the protocol.
        .catch((cause: unknown) => ({ kind: 'threw' as const, cause })),
      failure.then(outcome => ({ kind: 'failed' as const, outcome })),
      new Promise<{ kind: 'deadline' }>(resolve => {
        timer = setTimeout(() => { resolve({ kind: 'deadline' }) }, IDENTIFY_TIMEOUT_MS)
      }),
    ])
    if (verdict.kind === 'deadline') return { claimed: false, outcome: `deadline${said()}` }
    if (verdict.kind === 'failed') return { claimed: false, outcome: verdict.outcome }
    if (verdict.kind === 'threw') {
      return { claimed: false, outcome: `threw: ${verdict.cause instanceof Error ? verdict.cause.message : String(verdict.cause)}` }
    }
    return { claimed: verdict.answer, outcome: verdict.answer ? 'claimed' : `no${said()}` }
  } finally {
    // The winning side may have been the connector, and a timer left running
    // would keep the process alive past the answer it already gave.
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * One probe's channel: the stream to ask over, and the release for what opened it.
 *
 * **The two arrive together because only the opener knows what there is to
 * release.** A patch says which channels it opened; a refusal inside it says the
 * same; so the closer and the stream are one value, and the probe loop has
 * nothing left to reconstruct.
 */
export interface ProbeChannel {
  /** The stream that reaches the far side. Used by this probe alone. */
  readonly stream: Duplex
  /** Releases every channel the opener holds. Never throws. */
  readonly close: () => Promise<void>
}

/**
 * Why a probe that did not claim a stream failed to.
 *
 * **"No connector claimed it" and "the channel never opened" are different facts
 * with different remedies, and the caller has to be able to tell them apart.** A
 * port that answers and is not a known protocol is a fact about the port; a route
 * that no longer walks, a credential that is missing, a transport that refused is
 * a fact about the connection — and the second one is silent unless it is
 * reported. Measured: with every failure folded into `false`, a probe that could
 * not reach the far side looked exactly like a port nothing recognised, and the
 * caller was left with no next step.
 */
export interface Unclaimed {
  /** Every protocol name that was tried, in order. */
  readonly tried: readonly string[]
  /**
   * The first channel that could not be opened, when every candidate failed that
   * way. Absent means at least one channel opened and no probe claimed it — the
   * port answers something none of the installed connectors recognises.
   */
  readonly unreached?: string
  /**
   * What each probe did, in order — for a caller that has to explain a failure.
   *
   * **A probe that says only `false` cannot be diagnosed.** Every way of failing
   * looks the same from outside: a wrong banner, a stream that closed, a deadline.
   * Measured on a real cluster, a connection whose channel opened and whose probe
   * did not claim it produced nothing a reader could act on.
   */
  readonly attempts: readonly ProbeAttempt[]
}

/** What one probe did, as a caller reading a failure needs it. */
export interface ProbeAttempt {
  /** The protocol that was asked. */
  readonly protocol: string
  /** What it answered, and why — `claimed`, `no`, `deadline`, or `threw: …`. */
  readonly outcome: string
  /** How long the probe took, in milliseconds. */
  readonly elapsedMs: number
}

/**
 * What `stream` speaks, by asking every connector that can recognise itself.
 *
 * **Order is the roster's order**, which is mount order. That is a fact the
 * caller can inspect and the only one available: no connector is more likely
 * than another to own a port nobody named, and a fixed order at least makes the
 * same port answer the same way twice.
 *
 * **Every candidate gets a fresh channel**, and each is closed before the next —
 * see the module comment for what a probe leaves behind. The `open` callback is
 * called once per candidate, so a probe that cannot reach the far side at all
 * (the route no longer walks, the transport refused) surfaces as a `false` for
 * that candidate rather than ending the search.
 *
 * @param candidates - every mounted connector, in the order to try them.
 * @param open - opens one channel that reaches the far side, or throws.
 * @returns the one that claimed it, or `undefined`.
 */
export async function identifyStream(
  candidates: readonly IdentifyCandidate[],
  open: () => Promise<ProbeChannel>,
): Promise<Identification | Unclaimed> {
  const tried: string[] = []
  const askable = candidates.filter((candidate): candidate is IdentifyCandidate & { connector: Connector<unknown> & { protocol: string } } =>
    candidate.connector.identify !== undefined && candidate.connector.protocol !== undefined)
  if (askable.length === 0) return { tried, attempts: [] }
  // **The first reason a channel could not be opened**, kept rather than thrown:
  // a search that never reached the far side has not learned what is on it, and
  // the caller's remedy is the connection rather than the protocol.
  //
  // **Only a search that never opened a channel reports it.** An earlier
  // candidate whose channel failed says nothing about a later one that opened and
  // answered "not this one": the far side was reached, and the fact is about the
  // port. Measured: reporting the first failure regardless made a reached,
  // unrecognised port read as an unreachable one, which names the wrong remedy.
  let unreached: string | undefined
  let reached = false
  const attempts: ProbeAttempt[] = []
  for (const candidate of askable) {
    tried.push(candidate.connector.protocol)
    let verdict: { claimed: boolean; outcome: string } = { claimed: false, outcome: 'not asked' }
    let channel: ProbeChannel | undefined
    const startedAt = Date.now()
    try {
      // Sequential by construction: candidate *n+1* is asked on a channel opened
      // after *n*'s is closed, because two open channels to one port are two
      // connections the far side counts. Parallelising these would defeat the
      // property the function exists to keep.
      // eslint-disable-next-line no-await-in-loop -- see above
      channel = await open()
      reached = true
      // eslint-disable-next-line no-await-in-loop -- see above
      verdict = await ask(candidate, channel.stream)
    } catch (cause: unknown) {
      // A channel that could not be opened says nothing about the protocol, and
      // the search continues — but the reason is kept for a caller that has to
      // say why nothing was recognised.
      verdict = { claimed: false, outcome: `unreached: ${cause instanceof Error ? cause.message : String(cause)}` }
      if (unreached === undefined) {
        unreached = cause instanceof Error ? cause.message : String(cause)
      }
    } finally {
      attempts.push({ protocol: candidate.connector.protocol, outcome: verdict.outcome, elapsedMs: Date.now() - startedAt })
      // **Closed before the next probe opens**, because two channels to one port
      // are two connections the far side may count, and a probe must not be
      // visible for longer than the answer it was after.
      // eslint-disable-next-line no-await-in-loop -- see the first call in this loop
      await channel?.close()
    }
    if (verdict.claimed) {
      // **`tried` is what was actually asked**, and the answer stops the search —
      // so the candidates behind it are not in the list. `attempts` carries the
      // same names plus what each answered.
      return {
        protocol: candidate.connector.protocol,
        connector: candidate.connector,
        tried: [...tried],
        attempts: [...attempts],
      }
    }
  }
  // `unreached` is a fact about the connection, so it is reported only when no
  // channel opened at all — every candidate failed before it could be asked.
  return { tried, attempts, ...(reached || unreached === undefined ? {} : { unreached }) }
}