/**
 * The store is the seam the component sees: persisted choices, live catalogue
 * snapshots, and navigation. These specs drive it with two fake sources so
 * every acceptance path that is not purely visual is pinned.
 */

import { describe, it, expect, vi } from 'vitest'
import {
  createRecentsStore,
  type RecentsSessionList,
  type RecentsWorkspaceList,
} from '../src/client/store.ts'
import type { RecentsStorage } from '../src/client/persist.ts'

const NOW = 1_700_000_000_000

function memoryStorage(initial?: string): RecentsStorage & { value: string | null } {
  return {
    value: initial ?? null,
    getItem(): string | null { return this.value },
    setItem(_key: string, value: string): void { this.value = value },
  }
}

function fakeSessions(initial: RecentsSessionList) {
  const listeners = new Set<() => void>()
  let snapshot = initial
  const refresh = vi.fn(async (): Promise<void> => {})
  return {
    source: {
      list: {
        getSnapshot: () => snapshot,
        subscribe: (listener: () => void) => {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      },
      refresh,
    },
    set(next: RecentsSessionList): void {
      snapshot = next
      for (const listener of listeners) listener()
    },
    listenerCount: () => listeners.size,
    refresh,
  }
}

function fakeWorkspaces(initial: RecentsWorkspaceList) {
  const listeners = new Set<() => void>()
  let snapshot = initial
  return {
    source: {
      list: {
        getSnapshot: () => snapshot,
        subscribe: (listener: () => void) => {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      },
    },
    set(next: RecentsWorkspaceList): void {
      snapshot = next
      for (const listener of listeners) listener()
    },
    listenerCount: () => listeners.size,
  }
}

const sessionList: RecentsSessionList = {
  ids: ['s1', 's2'],
  byId: {
    s1: { displayTitle: 'Older', cwd: '/w1', updatedAt: NOW - 60_000, blank: false, running: false },
    s2: { displayTitle: 'Newer', cwd: '/w2', updatedAt: NOW - 1_000, blank: false, running: true },
  },
  phase: 'ready',
}

const workspaceList: RecentsWorkspaceList = {
  items: [
    { workspaceId: 'w1', title: 'One', path: '/w1', sessionIds: ['s1'] },
    { workspaceId: 'w2', title: 'Two', path: '/w2', sessionIds: ['s2'] },
  ],
  archivedSessionIds: [],
  phase: 'ready',
}

function makeStore(overrides: Partial<Parameters<typeof createRecentsStore>[0]> = {}) {
  const sessions = fakeSessions(sessionList)
  const workspaces = fakeWorkspaces(workspaceList)
  const navigation = { openSession: vi.fn(), startSession: vi.fn() }
  const storage = memoryStorage()
  const store = createRecentsStore({
    sessions: sessions.source,
    workspaces: workspaces.source,
    navigation,
    storage,
    now: () => NOW,
    ...overrides,
  })
  return { store, sessions, workspaces, navigation, storage }
}

describe('createRecentsStore', () => {
  it('exposes the cross-workspace list newest first', () => {
    const { store } = makeStore()
    const snapshot = store.getSnapshot()
    expect(snapshot.items.map(item => item.id)).toEqual(['s2', 's1'])
    expect(snapshot.items[0]).toMatchObject({ workspaceId: 'w2', workspaceTitle: 'Two' })
    expect(snapshot.ready).toBe(true)
    expect(snapshot.canStartSession).toBe(true)
    store.dispose()
  })

  it('persists the fold state immediately', () => {
    const { store, storage } = makeStore()
    store.toggleCollapsed()
    expect(store.getSnapshot().collapsed).toBe(true)
    expect(JSON.parse(storage.value ?? '{}')).toMatchObject({ collapsed: true })
    store.dispose()
  })

  it('persists a filter and applies it to the derived list', () => {
    const { store, storage } = makeStore()
    store.setFilter({ workspaceId: 'w1' })
    expect(store.getSnapshot().items.map(item => item.id)).toEqual(['s1'])
    expect(JSON.parse(storage.value ?? '{}')).toMatchObject({
      filter: { workspaceId: 'w1', archived: 'exclude', range: 'all' },
    })
    store.dispose()
  })

  it('recomputes when either catalogue publishes a change', () => {
    const { store, sessions, workspaces } = makeStore()
    const listener = vi.fn()
    const unsubscribe = store.subscribe(listener)

    sessions.set({
      ...sessionList,
      ids: ['s1', 's2', 's3'],
      byId: {
        ...sessionList.byId,
        s3: { displayTitle: 'Newest', cwd: '/w1', updatedAt: NOW, blank: false, running: false },
      },
    })
    expect(listener).toHaveBeenCalledTimes(1)
    expect(store.getSnapshot().items[0]?.id).toBe('s3')

    workspaces.set({ ...workspaceList, archivedSessionIds: ['s3'] })
    expect(listener).toHaveBeenCalledTimes(2)
    expect(store.getSnapshot().items.some(item => item.id === 's3')).toBe(false)

    unsubscribe()
    store.dispose()
  })

  it('falls back to all workspaces when the stored filter names a deleted one', () => {
    const { store, workspaces, storage } = makeStore()
    store.setFilter({ workspaceId: 'w2' })
    workspaces.set({
      items: [{ workspaceId: 'w1', title: 'One', path: '/w1', sessionIds: ['s1'] }],
      archivedSessionIds: [],
      phase: 'ready',
    })

    expect(store.getSnapshot().filter.workspaceId).toBe('all')
    expect(store.getSnapshot().items.map(item => item.id)).toEqual(['s2', 's1'])
    // The stored id is retained for the Workspace's return.
    expect(JSON.parse(storage.value ?? '{}')).toMatchObject({ filter: { workspaceId: 'w2' } })
    store.dispose()
  })

  it('routes opening, creating, and refreshing to the controller', () => {
    const { store, sessions, navigation } = makeStore()
    store.open('s1')
    expect(navigation.openSession).toHaveBeenCalledWith('s1')
    store.newSession()
    expect(navigation.startSession).toHaveBeenCalledTimes(1)
    store.refresh()
    expect(sessions.refresh).toHaveBeenCalledTimes(1)
    store.dispose()
  })

  it('stops listening after dispose', () => {
    const { store, sessions, workspaces } = makeStore()
    expect(sessions.listenerCount()).toBe(1)
    expect(workspaces.listenerCount()).toBe(1)
    store.dispose()
    expect(sessions.listenerCount()).toBe(0)
    expect(workspaces.listenerCount()).toBe(0)
  })

  it('survives navigation failures and reports them', () => {
    const warn = vi.fn()
    const { store } = makeStore({
      navigation: { openSession: () => { throw new Error('gone') } },
      warn,
    })
    expect(() => { store.open('s1') }).not.toThrow()
    expect(warn).toHaveBeenCalledTimes(1)
    store.dispose()
  })
})
