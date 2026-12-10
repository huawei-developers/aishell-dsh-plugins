/**
 * The two pieces of view state that must survive a restart.
 *
 * This uses the Page's own `localStorage`, which is where the shell's other
 * client stores keep their view state (`ui-workspace` persists its grouping and
 * archived filter the same way). A host file would add a route and a process
 * boundary for two booleans and an enum, and would still have to be read after
 * the Page loaded.
 *
 * Corruption is not a failure. Storage can hold a value from an older build, a
 * half-written string, or something a person edited by hand; the block then
 * opens with its defaults instead of refusing to render. The same applies when
 * storage is unavailable at all (a locked-down webview, a private window): the
 * feature works for the session, it just cannot remember the choice.
 *
 * @module @huaweidevtools/aishell-dsh-recents/client/persist
 */

import type {
  RecentsArchivedFilter,
  RecentsFilter,
  RecentsRangeFilter,
  RecentsUiState,
} from './types.ts'
import { DEFAULT_RECENTS_FILTER } from './recents.ts'

/** Versioned key: a future shape can change the suffix rather than misread old data. */
export const RECENTS_STORAGE_KEY = 'aishell-recents:v1'

/** The slice of `Storage` this module uses, so a spec can supply a plain object. */
export interface RecentsStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/** The state a fresh install (or unreadable storage) starts from. */
export const DEFAULT_RECENTS_UI_STATE: RecentsUiState = {
  collapsed: false,
  filter: DEFAULT_RECENTS_FILTER,
}

const ARCHIVED_VALUES = new Set<RecentsArchivedFilter>(['exclude', 'include', 'only'])
const RANGE_VALUES = new Set<RecentsRangeFilter>(['all', 'day', 'week'])

/**
 * Read the persisted state.
 *
 * @param storage - the Page storage, or undefined when unavailable.
 * @returns a complete state; never throws.
 */
export function loadRecentsState(storage: RecentsStorage | undefined): RecentsUiState {
  if (storage === undefined) return DEFAULT_RECENTS_UI_STATE
  let raw: string | null
  try {
    raw = storage.getItem(RECENTS_STORAGE_KEY)
  } catch {
    return DEFAULT_RECENTS_UI_STATE
  }
  if (raw === null) return DEFAULT_RECENTS_UI_STATE

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return DEFAULT_RECENTS_UI_STATE
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return DEFAULT_RECENTS_UI_STATE
  }

  const record = parsed as Record<string, unknown>
  const filterRecord = typeof record.filter === 'object' && record.filter !== null && !Array.isArray(record.filter)
    ? record.filter as Record<string, unknown>
    : {}
  const filter: RecentsFilter = {
    workspaceId: typeof filterRecord.workspaceId === 'string'
      ? filterRecord.workspaceId
      : DEFAULT_RECENTS_FILTER.workspaceId,
    archived: ARCHIVED_VALUES.has(filterRecord.archived as RecentsArchivedFilter)
      ? filterRecord.archived as RecentsArchivedFilter
      : DEFAULT_RECENTS_FILTER.archived,
    range: RANGE_VALUES.has(filterRecord.range as RecentsRangeFilter)
      ? filterRecord.range as RecentsRangeFilter
      : DEFAULT_RECENTS_FILTER.range,
  }

  return {
    collapsed: typeof record.collapsed === 'boolean' ? record.collapsed : DEFAULT_RECENTS_UI_STATE.collapsed,
    filter,
  }
}

/**
 * Persist the view state. A write that fails is ignored: the in-memory state
 * still governs this run, and losing a remembered fold is not worth an error
 * banner over the sidebar.
 *
 * @param storage - the Page storage, or undefined when unavailable.
 * @param state - the state to record.
 */
export function saveRecentsState(storage: RecentsStorage | undefined, state: RecentsUiState): void {
  if (storage === undefined) return
  try {
    storage.setItem(RECENTS_STORAGE_KEY, JSON.stringify(state))
  } catch {
    // Storage full or blocked; the session keeps the state in memory.
  }
}