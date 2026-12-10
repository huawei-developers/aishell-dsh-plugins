/**
 * The store the Recents component subscribes to.
 *
 * It owns three things: the two persisted choices, the live Session/Workspace
 * snapshots, and the derived list. It does not own the data — the controllers
 * do — so every change they publish (a new Session, a rename, an archive, a
 * re-sort) reaches the block on the next notification, which is what "one
 * refresh" in the acceptance criteria means.
 *
 * The structural types below are deliberately narrow: the store needs a list
 * snapshot, two subscriptions, and two navigation calls, and nothing else from
 * the controllers. Keeping the dependency that small is what lets a spec drive
 * the whole store with two fake sources.
 *
 * @module @huaweidevtools/aishell-dsh-recents/client/store
 */

import type {
  RecentsFilter,
  RecentsSnapshot,
  RecentsUiState,
} from './types.ts'
import { buildRecents, DEFAULT_RECENTS_LIMIT, DEFAULT_RECENTS_FILTER } from './recents.ts'
import {
  DEFAULT_RECENTS_UI_STATE,
  loadRecentsState,
  saveRecentsState,
  type RecentsStorage,
} from './persist.ts'

/** One row of the Session controller's list snapshot. */
export interface RecentsSessionSummary {
  readonly displayTitle: string
  readonly title?: string
  readonly cwd?: string
  readonly updatedAt: number
  readonly blank: boolean
  readonly running: boolean
}

/** The part of the Session list snapshot the aggregation reads. */
export interface RecentsSessionList {
  readonly ids: readonly string[]
  readonly byId: Readonly<Record<string, RecentsSessionSummary>>
  readonly phase: 'pending' | 'ready'
}

/** The part of the Session controller the store consumes. */
export interface RecentsSessionsSource {
  readonly list: {
    getSnapshot(): RecentsSessionList
    subscribe(listener: () => void): () => void
  }
  refresh(): Promise<void>
}

/** One Workspace row as the controller publishes it. */
export interface RecentsWorkspaceView {
  readonly workspaceId: string
  readonly title: string
  readonly path: string
  readonly sessionIds: readonly string[]
}

/** The part of the Workspace list snapshot the store reads. */
export interface RecentsWorkspaceList {
  readonly items: readonly RecentsWorkspaceView[]
  readonly archivedSessionIds: readonly string[]
  readonly phase: 'pending' | 'ready'
}

/** The part of the Workspace controller the store consumes. */
export interface RecentsWorkspacesSource {
  readonly list: {
    getSnapshot(): RecentsWorkspaceList
    subscribe(listener: () => void): () => void
  }
}

/** Navigation and creation, both optional so a shell without them degrades. */
export interface RecentsNavigation {
  openSession?(id: string): void
  startSession?(): void
}

/** A locale snapshot subscription, for re-rendering labels on a language switch. */
export interface RecentsLocaleSource {
  subscribe(listener: () => void): () => void
}

export interface RecentsStoreDeps {
  readonly sessions: RecentsSessionsSource
  readonly workspaces: RecentsWorkspacesSource
  readonly navigation?: RecentsNavigation
  readonly storage?: RecentsStorage
  readonly locale?: RecentsLocaleSource
  /** Injected clock; defaults to `Date.now`. */
  readonly now?: () => number
  readonly limit?: number
  /** Diagnostics sink; navigation failures go here instead of disappearing. */
  readonly warn?: (message: string) => void
}

export interface RecentsStore {
  getSnapshot(): RecentsSnapshot
  subscribe(listener: () => void): () => void
  toggleCollapsed(): void
  setFilter(patch: Partial<RecentsFilter>): void
  resetFilter(): void
  open(id: string): void
  newSession(): void
  refresh(): void
  dispose(): void
}

/**
 * Create the store over the live controllers.
 *
 * @param deps - the two sources plus the optional page facilities.
 * @returns the component-facing store; `dispose` releases every subscription.
 */
export function createRecentsStore(deps: RecentsStoreDeps): RecentsStore {
  const now = deps.now ?? (() => Date.now())
  const limit = deps.limit ?? DEFAULT_RECENTS_LIMIT
  let state: RecentsUiState = loadRecentsState(deps.storage)

  let cached: RecentsSnapshot | undefined
  let dirty = true
  const listeners = new Set<() => void>()

  const notify = (): void => {
    dirty = true
    for (const listener of Array.from(listeners)) listener()
  }

  const persist = (): void => {
    saveRecentsState(deps.storage, state)
  }

  const unsubscribeSessions = deps.sessions.list.subscribe(notify)
  const unsubscribeWorkspaces = deps.workspaces.list.subscribe(notify)
  const unsubscribeLocale = deps.locale?.subscribe(notify)

  const compute = (): RecentsSnapshot => {
    const sessions = deps.sessions.list.getSnapshot()
    const workspaces = deps.workspaces.list.getSnapshot()
    const workspaceOptions = workspaces.items.map(item => ({ id: item.workspaceId, title: item.title }))

    // A persisted filter can name a Workspace that has since been deleted.
    // Falling back to "all" keeps the block useful; the stored id stays as-is
    // so restoring that Workspace restores the filter with it.
    const effectiveFilter = state.filter.workspaceId === 'all'
      || workspaces.items.some(item => item.workspaceId === state.filter.workspaceId)
      ? state.filter
      : { ...state.filter, workspaceId: DEFAULT_RECENTS_FILTER.workspaceId }

    const sessionInputs = sessions.ids
      .map((id) => {
        const summary = sessions.byId[id]
        if (summary === undefined) return undefined
        return {
          id,
          title: summary.title ?? summary.displayTitle,
          ...(summary.cwd === undefined ? {} : { cwd: summary.cwd }),
          updatedAt: summary.updatedAt,
          blank: summary.blank,
          running: summary.running,
        }
      })
      .filter((input): input is NonNullable<typeof input> => input !== undefined)

    const workspaceInputs = workspaces.items.map(item => ({
      id: item.workspaceId,
      title: item.title,
      path: item.path,
      sessionIds: item.sessionIds,
    }))

    return {
      items: buildRecents(
        sessionInputs,
        workspaceInputs,
        workspaces.archivedSessionIds,
        effectiveFilter,
        now(),
        limit,
      ),
      workspaces: workspaceOptions,
      collapsed: state.collapsed,
      filter: effectiveFilter,
      ready: sessions.phase === 'ready' && workspaces.phase === 'ready',
      canStartSession: typeof deps.navigation?.startSession === 'function',
    }
  }

  return {
    getSnapshot(): RecentsSnapshot {
      if (cached === undefined || dirty) {
        cached = compute()
        dirty = false
      }
      return cached
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },

    toggleCollapsed(): void {
      state = { ...state, collapsed: !state.collapsed }
      persist()
      notify()
    },

    setFilter(patch: Partial<RecentsFilter>): void {
      state = { ...state, filter: { ...state.filter, ...patch } }
      persist()
      notify()
    },

    resetFilter(): void {
      state = { ...state, filter: DEFAULT_RECENTS_FILTER }
      persist()
      notify()
    },

    open(id: string): void {
      try {
        deps.navigation?.openSession?.(id)
      } catch (error) {
        deps.warn?.(`could not open session ${id}: ${String(error)}`)
      }
    },

    newSession(): void {
      try {
        deps.navigation?.startSession?.()
      } catch (error) {
        deps.warn?.(`could not start a session: ${String(error)}`)
      }
    },

    refresh(): void {
      deps.sessions.refresh().catch((error: unknown) => {
        deps.warn?.(`could not refresh sessions: ${String(error)}`)
      })
    },

    dispose(): void {
      unsubscribeSessions()
      unsubscribeWorkspaces()
      unsubscribeLocale?.()
      listeners.clear()
      cached = undefined
    },
  }
}

/** The state a store with no storage starts from; exported for the spec. */
export { DEFAULT_RECENTS_UI_STATE }