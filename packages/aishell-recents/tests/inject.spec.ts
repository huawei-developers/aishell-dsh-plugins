/**
 * The Page half reaches `ctx.uiWorkspace` inside a single `ctx.effect` and keeps
 * the result for the life of the fiber, so the service has to be in place before
 * activation. `inject` is what makes cordis wait; a service read through
 * `ctx.get` that is not declared there resolves to `undefined` and every row
 * click becomes a no-op with no error to notice.
 *
 * The store specs cannot catch this: they hand the store a navigation object
 * that always exists. This spec pins the declaration itself.
 */

import { describe, it, expect, vi } from 'vitest'

vi.mock('../src/client/Recents.tsx', () => ({ Recents: () => null }))

import { inject } from '../src/client/index.ts'

describe('client inject', () => {
  it('waits for the navigation service the rows call', () => {
    expect(inject).toContain('uiWorkspace')
  })
})