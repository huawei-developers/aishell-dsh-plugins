/**
 * One promise chain per target, so a credential is renewed once.
 *
 * ## Why a lock, and why it covers the read
 *
 * `refresh` decides whether a credential needs renewing by looking at it, so the
 * decision and the write must not be interleaved. Without the lock, two
 * concurrent callers each read the old token, each renews,
 * and the provider rotates out the token the first caller now needs —
 * `refreshCount: 2`, and one of them holds a dead token.
 *
 * **The read is inside the lock for that reason.** A version that locked only
 * the renew-and-write would still hand the second caller the value the first had
 * already replaced, because the second read happened before the lock.
 *
 * ## Why a promise chain and not a mutex library
 *
 * The whole thing is a map of a tail promise per label. A library would add a
 * dependency for the same five lines, and — the part that matters — it would not
 * know to drop the entry when the chain drains, so the map would grow with every
 * target ever seen. That cleanup is the reason this is written here.
 *
 * ## Why the lock is per target and not per session
 *
 * The credential is one record. Two sessions on one target share it, so they
 * must share the lock; two sessions on different targets share nothing, so
 * holding one against the other would serialize work that has no conflict.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/locks
 */

/** The tail of each label's chain, while anything is waiting on it. */
const chains = new Map<string, Promise<unknown>>()

/**
 * Run one function with exclusive access to a label.
 *
 * A failed body releases the chain like any other: the next waiter must still be
 * able to try, or one connector error would deadlock every later operation on
 * that target.
 *
 * @param label - the target whose credential is being read and renewed.
 * @param body - the work to run under the lock.
 * @returns the body's value.
 */
export async function withTargetLock<T>(label: string, body: () => Promise<T>): Promise<T> {
  const previous = chains.get(label) ?? Promise.resolve()

  // The chain the next waiter appends to. `settle` never rejects, so a failure
  // in this body does not turn the next waiter's `previous` into a rejection it
  // would have to catch.
  let settle: () => void = () => { /* replaced below */ }
  const mine = new Promise<void>(resolve => { settle = resolve })
  const tail = previous.then(() => mine)
  chains.set(label, tail)

  await previous
  try {
    return await body()
  } finally {
    settle()
    // Drop the entry once nothing is waiting behind it: a map that kept every
    // label ever seen is the leak this avoids.
    if (chains.get(label) === tail) chains.delete(label)
  }
}

/** How many chains are live, for a test or a diagnostic. */
export function liveLocks(): number {
  return chains.size
}
/**
 * One promise chain per handle, so a non-reentrant operation runs alone.
 *
 * ## Why this is separate from the credential chain
 *
 * `withTargetLock` serializes a credential's read-and-renew because two renewals
 * would rotate out the token one of them needs. This chain serializes **an
 * operation on one channel**, because a connector can declare that two of them
 * cannot overlap: `OpSpec.concurrent === false` exists for exactly that, and
 * the MySQL connector declares it for `sql` — a cursor walked over
 * several calls holds state on one connection, and a second statement resets it.
 *
 * **The two chains never nest**, so they cannot deadlock: the lifecycle lock is
 * taken by `openChannel` and `removeTarget`, the credential lock by `authFor` and
 * `runTarget`, and `runOnChannel` takes this one while holding neither.
 *
 * ## Why a deadline
 *
 * A queue with no ceiling turns a slow operation into an unbounded wait, and the
 * person sees a spinner with no explanation. One minute is the shape the
 * request-and-answer surfaces already use for "this is not coming"; past it the
 * caller is told the channel is busy, which is the truth and is actionable —
 * `targets_close` releases it.
 *
 * The deadline is on **acquiring**, not on the work: once the lock is held, the
 * operation runs to its own conclusion, because cutting a query off mid-cursor is
 * the corruption this lock exists to prevent.
 */
const handleChains = new Map<string, Promise<unknown>>()

/** How long a caller waits for a busy channel before being told it is busy. */
export const HANDLE_LOCK_WAIT_MS = 60_000

/** How many operations may be waiting on one handle before new ones are refused. */
const HANDLE_QUEUE_LIMIT = 8

/** Waiting callers per handle, so the queue itself has a ceiling. */
const handleQueueDepth = new Map<string, number>()

/** Raised when an operation could not get its channel within the deadline. */
export class HandleBusy extends Error {
  override readonly name = 'HandleBusy'

  /**
   * @param handle - the channel that was busy.
   * @param reason - `timeout` when the deadline passed, `queue` when the wait
   *   would have made the queue longer than the declared ceiling.
   */
  constructor(readonly handle: string, readonly reason: 'timeout' | 'queue') {
    super(reason === 'timeout'
      ? `another operation held this channel for more than ${String(HANDLE_LOCK_WAIT_MS / 1000)}s`
      : 'too many operations are already waiting on this channel')
  }
}

/**
 * Run one function with exclusive access to a channel.
 *
 * @param handle - the channel's id.
 * @param body - the operation to run alone.
 * @returns the body's value.
 * @throws HandleBusy when the channel stayed busy past the deadline, or when the
 *   wait would make the queue longer than its ceiling.
 */
export async function withHandleLock<T>(handle: string, body: () => Promise<T>): Promise<T> {
  const waiting = handleQueueDepth.get(handle) ?? 0
  if (waiting >= HANDLE_QUEUE_LIMIT) throw new HandleBusy(handle, 'queue')

  const previous = handleChains.get(handle) ?? Promise.resolve()
  let settle: () => void = () => { /* replaced below */ }
  const mine = new Promise<void>(resolve => { settle = resolve })
  const tail = previous.then(() => mine)
  handleChains.set(handle, tail)
  handleQueueDepth.set(handle, waiting + 1)

  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { reject(new HandleBusy(handle, 'timeout')) }, HANDLE_LOCK_WAIT_MS)
  })

  try {
    // Raced with the deadline: `previous` may never settle if the holder is
    // stuck, and a caller that waits forever cannot report anything.
    await Promise.race([previous, deadline])
  } catch (error) {
    // The queue entry is abandoned here, so the chain behind it is not held by a
    // waiter that gave up. `settle` is what the next waiter is chained to.
    settle()
    if (handleChains.get(handle) === tail) handleChains.delete(handle)
    throw error
  } finally {
    clearTimeout(timer)
    const now = (handleQueueDepth.get(handle) ?? 1) - 1
    if (now <= 0) handleQueueDepth.delete(handle)
    else handleQueueDepth.set(handle, now)
  }

  try {
    return await body()
  } finally {
    settle()
    if (handleChains.get(handle) === tail) handleChains.delete(handle)
  }
}

/**
 * One promise chain per target for its lifecycle: opening a channel, removing it.
 *
 * **Not the credential chain.** `withTargetLock` exists so a credential is
 * renewed once; a slow dial has no business blocking a renewal, and a renewal has
 * no business blocking a dial. Two chains, two conflicts, no nesting.
 *
 * ## What it closes
 *
 * `openChannel` yields for the length of a dial — an SSH handshake is seconds —
 * and `removeTarget` closes every handle that exists when it starts. A dial that
 * began before the removal and finished after it produced a handle pointing at a
 * target that was gone, with its channels open until the TTL and its credentials
 * already deleted. A second `store.get` before `registry.add` would narrow the
 * window and not close it: the check and the insert are still two steps.
 *
 * @param label - the target being opened or removed.
 * @param body - the work to run alone.
 * @returns the body's value.
 */
const lifecycleChains = new Map<string, Promise<unknown>>()

export async function withLifecycleLock<T>(label: string, body: () => Promise<T>): Promise<T> {
  const previous = lifecycleChains.get(label) ?? Promise.resolve()
  let settle: () => void = () => { /* replaced below */ }
  const mine = new Promise<void>(resolve => { settle = resolve })
  const tail = previous.then(() => mine)
  lifecycleChains.set(label, tail)

  await previous
  try {
    return await body()
  } finally {
    settle()
    if (lifecycleChains.get(label) === tail) lifecycleChains.delete(label)
  }
}
