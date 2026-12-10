/**
 * Persistence is defensive by contract: unreadable or stale storage must open
 * the block with its defaults rather than fail the render.
 */

import { describe, it, expect } from 'vitest'
import {
  DEFAULT_RECENTS_UI_STATE,
  RECENTS_STORAGE_KEY,
  loadRecentsState,
  saveRecentsState,
  type RecentsStorage,
} from '../src/client/persist.ts'

function memoryStorage(initial?: string): RecentsStorage & { value: string | null, keys: string[] } {
  return {
    value: initial ?? null,
    keys: [],
    getItem(key: string): string | null { this.keys.push(key); return this.value },
    setItem(key: string, value: string): void { this.keys.push(key); this.value = value },
  }
}

describe('loadRecentsState', () => {
  it('returns defaults with no storage or no stored value', () => {
    expect(loadRecentsState(undefined)).toEqual(DEFAULT_RECENTS_UI_STATE)
    expect(loadRecentsState(memoryStorage())).toEqual(DEFAULT_RECENTS_UI_STATE)
  })

  it('reads a value written by saveRecentsState', () => {
    const storage = memoryStorage()
    const state = {
      collapsed: true,
      filter: { workspaceId: 'w2', archived: 'only' as const, range: 'week' as const },
    }
    saveRecentsState(storage, state)
    expect(JSON.parse(storage.value ?? 'null')).toEqual(state)
    expect(storage.keys).toContain(RECENTS_STORAGE_KEY)
    expect(loadRecentsState(storage)).toEqual(state)
  })

  it('falls back field by field when the shape is stale or damaged', () => {
    const storage = memoryStorage(JSON.stringify({ collapsed: 'yes', filter: { workspaceId: 3, archived: 'all', range: 'year' } }))
    expect(loadRecentsState(storage)).toEqual(DEFAULT_RECENTS_UI_STATE)
  })

  it('keeps a valid field while replacing an invalid sibling', () => {
    const storage = memoryStorage(JSON.stringify({ collapsed: true, filter: { workspaceId: 'w1', archived: 'nope', range: 'day' } }))
    expect(loadRecentsState(storage)).toEqual({
      collapsed: true,
      filter: { workspaceId: 'w1', archived: 'exclude', range: 'day' },
    })
  })

  it('returns defaults for malformed JSON or a non-object', () => {
    expect(loadRecentsState(memoryStorage('{'))).toEqual(DEFAULT_RECENTS_UI_STATE)
    expect(loadRecentsState(memoryStorage('[]'))).toEqual(DEFAULT_RECENTS_UI_STATE)
    expect(loadRecentsState(memoryStorage('null'))).toEqual(DEFAULT_RECENTS_UI_STATE)
  })

  it('does not throw when storage itself fails', () => {
    const failing: RecentsStorage = {
      getItem(): string | null { throw new Error('blocked') },
      setItem(): void { throw new Error('blocked') },
    }
    expect(() => loadRecentsState(failing)).not.toThrow()
    expect(loadRecentsState(failing)).toEqual(DEFAULT_RECENTS_UI_STATE)
    expect(() => saveRecentsState(failing, DEFAULT_RECENTS_UI_STATE)).not.toThrow()
  })
})
