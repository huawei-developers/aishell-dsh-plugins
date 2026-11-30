/**
 * Background operations, on the host's job registry.
 *
 * ## Why the registry and not a private one
 *
 * A job the model collects with `job_output` and the person sees in the
 * session panel's Background jobs section is the host's `bash`, `terminal_send`
 * and `workflow` jobs, with their retention, owner fencing and settlement
 * notices. A framework-private registry would duplicate all three and need a
 * display surface of its own, and the two would disagree the first time one of
 * them changed.
 *
 * ## What this module is
 *
 * The adapter: it turns one connector operation into the `JobSpec` the registry
 * takes. It owns nothing — no identity, no lifecycle, no ring — so it cannot
 * drift from the registry's rules.
 *
 * ## The contract `run` has to satisfy
 *
 * `JobSpec.run` is called once and must **return its hooks synchronously**,
 * after starting the work. It cannot itself be `async`: the registry needs
 * `cancel` and `done` in hand before the work finishes, and a promise would hand
 * them over too late to cancel anything.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/jobs
 */

import type { JobHandle, JobOutcome, JobSpec } from '@deepseek-ai/dsh-jobs'

declare module '@deepseek-ai/dsh-jobs' {
  interface JobKindMap {
    /** One operations-target operation that declares `background: true`. */
    'aishell-target': 'aishell-target'
  }
}

/** What one background operation needs to run. */
export interface BackgroundWork {
  /** The connector operation's own label, shown in the job list. */
  readonly label: string
  /** The owning session; its disposal cancels and awaits the job. */
  readonly owner?: string
  /** The tool invocation that started it, for the durable lifecycle records. */
  readonly toolCall?: { readonly callId: string; readonly rootCallId?: string }
  /**
   * Start the work.
   *
   * Receives the job's writer face and the abort signal the hook's `cancel`
   * trips. The connector's own `run` is what this calls.
   */
  readonly start: (
    job: JobHandle,
    signal: AbortSignal,
  ) => {
    readonly cancel?: (reason?: string) => void
    /** The operation's own settlement: a value for a foreground-shaped
     *  connector, or nothing when it already wrote its answer to the ring. */
    readonly done: Promise<unknown>
  }
}

/**
 * Build the spec one registry start takes.
 *
 * @param work - the operation and how to start it.
 * @returns a spec the host registry accepts.
 */
export function backgroundSpec(work: BackgroundWork): JobSpec {
  // Spread rather than assign the optionals: `exactOptionalPropertyTypes` is on,
  // so "absent" and "present as undefined" are different types, and only the
  // former is what an omitted owner means.
  const optional: Pick<JobSpec, 'owner' | 'toolCall'> & object = {
    ...(work.owner === undefined ? {} : { owner: work.owner as NonNullable<JobSpec['owner']> }),
    ...(work.toolCall === undefined ? {} : { toolCall: work.toolCall as NonNullable<JobSpec['toolCall']> }),
  }
  return {
    kind: 'aishell-target',
    label: work.label,
    ...optional,
    run(job: JobHandle) {
      // Synchronous by contract: the abort controller and the started promise
      // are established before anything can ask to cancel.
      const abort = new AbortController()
      const running = work.start(job, abort.signal)

      return {
        cancel: (reason?: string) => {
          abort.abort(reason)
          running.cancel?.(reason)
        },
        done: running.done.then((outcome): JobOutcome => {
          // A connector answers with its operation's value; the registry's
          // `result` is a string, so the value goes through the ring as text and
          // the caller reads it from there. What this resolves is the outcome.
          if (typeof outcome === 'string') return { status: 'completed', result: outcome }
          if (outcome === undefined) return { status: 'completed' }
          return { status: 'completed', result: JSON.stringify(outcome) }
        }, (error: unknown): JobOutcome => ({
          status: 'failed',
          detail: error instanceof Error ? error.message : String(error),
        })),
      }
    },
  }
}