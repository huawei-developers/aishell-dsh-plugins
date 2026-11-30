/**
 * Two locks the framework owes its connectors: one per channel, one per target.
 *
 * ## The channel lock
 *
 * `OpSpec.concurrent === false` is a declaration that two calls of an operation
 * cannot overlap — a cursor walked over several calls holds state on one
 * connection. Measured before this: the field was declared by `types.ts`, set by
 * the MySQL connector for `query`, and **read by nothing**. Two concurrent calls
 * interleaved on one connection and the second reset the first's cursor.
 *
 * ## The lifecycle lock
 *
 * `openChannel` yields for the length of a dial and `removeTarget` closes every
 * handle that exists when it begins. A dial that started first and finished
 * second produced a handle pointing at a target that was gone: its channels open
 * until the TTL, its credentials already deleted.
 */

import { describe, it, expect } from 'vitest'
import { HandleBusy, withHandleLock, withLifecycleLock } from '../src/locks.ts'

describe('the channel lock serializes a non-reentrant operation', () => {
  it('runs one at a time', async () => {
    // Two bodies entered at once: the second must not start until the first
    // finishes, which is the whole meaning of `concurrent: false`.
    const order: string[] = []
    const first = withHandleLock('h1', async () => {
      order.push('first:in')
      await new Promise(resolve => setTimeout(resolve, 20))
      order.push('first:out')
    })
    const second = withHandleLock('h1', async () => {
      order.push('second:in')
    })
    await Promise.all([first, second])
    expect(order).toEqual(['first:in', 'first:out', 'second:in'])
  })

  it('does not serialize different channels', async () => {
    // A lock per handle, not a global one: two channels have no state in common.
    const order: string[] = []
    await Promise.all([
      withHandleLock('a', async () => {
        order.push('a:in')
        await new Promise(resolve => setTimeout(resolve, 20))
        order.push('a:out')
      }),
      withHandleLock('b', async () => {
        order.push('b:in')
      }),
    ])
    // `b` entered before `a` finished — they did not wait on each other.
    expect(order.indexOf('b:in')).toBeLessThan(order.indexOf('a:out'))
  })

  it('releases the chain when a body throws', async () => {
    // A failed operation must not deadlock the next one — the same rule the
    // credential chain states, and the reason `settle` never rejects.
    await expect(withHandleLock('h2', async () => { throw new Error('boom') })).rejects.toThrow('boom')
    await expect(withHandleLock('h2', async () => 'after')).resolves.toBe('after')
  })

  it('refuses rather than queueing without bound', async () => {
    // The queue has a ceiling so a stuck holder cannot accumulate waiters. The
    // holder here releases when the test is done rather than never, so the eight
    // waiters that were queued are not left rejecting after the suite ends.
    let release: () => void = () => { /* replaced below */ }
    const held = new Promise<void>(resolve => { release = resolve })
    const holder = withHandleLock('h3', async () => { await held })
    // Enough waiters to fill the queue, each awaited so none is an unhandled
    // rejection.
    const waiting = Array.from({ length: 8 }, () =>
      withHandleLock('h3', async () => 'queued').catch(() => 'refused'))
    // The ninth is refused outright — it never joins the chain at all.
    await expect(withHandleLock('h3', async () => 'over')).rejects.toBeInstanceOf(HandleBusy)
    release()
    await Promise.all([holder, ...waiting])
  })
})

describe('the lifecycle lock makes open-and-remove atomic', () => {
  it('does not let an open finish inside a removal', async () => {
    const order: string[] = []
    const removal = withLifecycleLock('t1', async () => {
      order.push('remove:in')
      await new Promise(resolve => setTimeout(resolve, 20))
      order.push('remove:out')
    })
    const open = withLifecycleLock('t1', async () => {
      order.push('open:in')
    })
    await Promise.all([removal, open])
    // The open cannot interleave: it starts only after the removal is done, so a
    // handle it registers is not one the removal already inventoried.
    expect(order).toEqual(['remove:in', 'remove:out', 'open:in'])
  })

  it('does not serialize different targets', async () => {
    const order: string[] = []
    await Promise.all([
      withLifecycleLock('x', async () => {
        order.push('x:in')
        await new Promise(resolve => setTimeout(resolve, 20))
        order.push('x:out')
      }),
      withLifecycleLock('y', async () => { order.push('y:in') }),
    ])
    expect(order.indexOf('y:in')).toBeLessThan(order.indexOf('x:out'))
  })
})

/** A channel whose `run` records how many calls overlapped. */
function channelFor(concurrent: boolean) {
  const calls: string[] = []
  let running = 0
  let maxConcurrent = 0
  const channel = {
    credential: 'none' as const,
    ops: [{ name: 'q', description: 'run', readOnly: true, concurrent, args: {}, output: {}, runsOn: 'channel' as const }],
    async run() {
      running += 1
      maxConcurrent = Math.max(maxConcurrent, running)
      calls.push('in')
      await new Promise(resolve => setTimeout(resolve, 15))
      running -= 1
      calls.push('out')
      return {}
    },
    close: async () => {},
  }
  return { channel, calls, peak: () => maxConcurrent }
}

describe('runOnChannel applies the channel lock from the declaration', () => {
  /** Mount a target, open a handle straight into the registry, and return both. */
  async function mount(concurrent: boolean) {
    const { ConnectorsService } = await import('../src/service.ts')
    const { HandleRegistry } = await import('../src/registry.ts')
    const { withScope } = await import('../src/call.ts')
    const connector = {
      kind: 'k',
      label: { en: 'K' },
      enrollment: [{ method: 'none' as const }],
      connect: async () => ({ stream: { end() {} } as never, exec: async () => ({}), close: async () => {} }),
    }
    const built = channelFor(concurrent)
    const registry = new HandleRegistry()
    const service = new ConnectorsService({
      readCredential: () => undefined,
      writeCredential: () => true,
      deleteCredential: () => {},
      store: {
        get: (label: string) => (label === 't' ? ({ label: 't', kind: 'k', resources: [], route: [], serviceRoute: [] } as never) : undefined),
        all: () => [],
        roster: () => [],
        put: () => {}, file: () => {}, remove: () => {},
      } as never,
      hasSession: () => true,
    }, registry, 'autonomousWrite')
    service.registerConnector(connector as never)
    const handle = registry.add({
      session: 's', target: 't', resource: { kind: 'r', id: 'i' },
      credential: { target: 't' },
      channel: built.channel as never,
      opened: [],
    })
    return { service, built, withScope, id: handle.id }
  }

  it('runs a non-concurrent operation one at a time', async () => {
    // **The assertion the unit test above cannot make.** It proved the lock
    // works; this proves `runOnChannel` reaches for it, which is the wiring the
    // defect was in — the field was declared and never read.
    const { service, built, withScope, id } = await mount(false)
    await withScope({ session: 's' }, async () => {
      await Promise.all([
        service.runOnChannel(id, 'q', {}),
        service.runOnChannel(id, 'q', {}),
      ])
    })
    expect(built.peak()).toBe(1)
  })

  it('lets a concurrent operation overlap', async () => {
    const { service, built, withScope, id } = await mount(true)
    await withScope({ session: 's' }, async () => {
      await Promise.all([
        service.runOnChannel(id, 'q', {}),
        service.runOnChannel(id, 'q', {}),
      ])
    })
    // The declaration is honoured in both directions, so the lock is not applied
    // unconditionally.
    expect(built.peak()).toBe(2)
  })
})
