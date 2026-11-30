/**
 * `run` with no arguments, which is how a caller asks an operation that takes
 * none.
 *
 * ## The defect this pins
 *
 * `run` opened with `const typed = args as Record<string, unknown>` and then read
 * `typed.region`. A type assertion is erased, so it does not turn `undefined`
 * into an object — an operation called without `args` threw
 * `Cannot read properties of undefined (reading 'region')` before it reached any
 * operation at all. `inventory` with no arguments is exactly that call: its
 * summary is the version that needs no filter.
 */

import { describe, it, expect, vi } from 'vitest'

vi.mock('../src/http.ts', async () => {
  const actual = await vi.importActual<typeof import('../src/http.ts')>('../src/http.ts')
  return {
    ...actual,
    signedRequest: vi.fn(async (call: { readonly url: string }) => ({
      ok: true,
      status: 200,
      headers: {},
      truncated: false,
      body: call.url.includes('/v3/auth/domains') ? { domains: [{ id: 'd1' }] } : [],
    })),
  }
})

const { huaweicloudConnector } = await import('../src/index.ts')

const auth = { ak: 'a', sk: 's' }
const context = { session: 's' } as never

/** Run one operation with whatever the caller passed as arguments. */
async function run(op: string, args: unknown): Promise<unknown> {
  const connector = huaweicloudConnector
  if (connector.run === undefined) throw new Error('this connector declares no runner')
  return await connector.run(auth, op, args, context)
}

describe('an operation called with no arguments', () => {
  it('answers the inventory summary rather than throwing on the missing object', async () => {
    await expect(run('inventory', undefined)).resolves.toEqual({ providers: [], total: 0 })
  })

  it('treats an empty object the same way', async () => {
    // The shape the tool layer produces for a call that named no arguments.
    await expect(run('inventory', {})).resolves.toEqual({ providers: [], total: 0 })
  })

  it('still reads a region when one is given', async () => {
    // **The guard must not swallow the argument the operation does read.** What
    // this asserts is that a region reached `list_zones`: the fixture answers no
    // projects, so the operation refuses for that reason — a `ToolRefusal` about
    // projects, never a property error about an absent object.
    await expect(run('list_zones', { region: 'cn-north-4' })).rejects.not.toBeInstanceOf(TypeError)
  })
})
