/**
 * The vocabulary both the pure aggregation and the UI share.
 *
 * Kept independent of the DSH controller types on purpose: the aggregation is
 * the part with behaviour worth a spec, and it should be testable without
 * constructing a Session controller. The store adapter (`store.ts`) is the one
 * place that maps the controllers' shapes onto these.
 *
 * @module @huaweidevtools/aishell-dsh-recents/client/types
 */

/** Visibility of archived Sessions in the list. */
export type RecentsArchivedFilter = 'exclude' | 'include' | 'only'

/** How far back a row may be. */
export type RecentsRangeFilter = 'all' | 'day' | 'week'

/** The persisted filter state. `workspaceId` is `all` or a Workspace id. */
export interface RecentsFilter {
  readonly workspaceId: string
  readonly archived: RecentsArchivedFilter
  readonly range: RecentsRangeFilter
}

/** Everything the Reader chose that survives a restart. */
export interface RecentsUiState {
  readonly collapsed: boolean
  readonly filter: RecentsFilter
}

/** One Workspace as the aggregation needs it. */
export interface RecentsWorkspaceInput {
  readonly id: string
  readonly title: string
  readonly path: string
  readonly sessionIds: readonly string[]
}

/** One Session as the aggregation needs it. */
export interface RecentsSessionInput {
  readonly id: string
  readonly title: string
  readonly cwd?: string
  readonly updatedAt: number
  readonly blank: boolean
  readonly running: boolean
}

/** One row the Recents block renders. */
export interface RecentsItem {
  readonly id: string
  readonly title: string
  /** Owning Workspace id, or absent when the Session is in no Workspace. */
  readonly workspaceId?: string
  /** Owning Workspace's display title, or absent when none matches. */
  readonly workspaceTitle?: string
  readonly cwd?: string
  readonly updatedAt: number
  readonly running: boolean
  readonly archived: boolean
}

/** The full state a render reads. */
export interface RecentsSnapshot {
  readonly items: readonly RecentsItem[]
  readonly workspaces: readonly { readonly id: string; readonly title: string }[]
  readonly collapsed: boolean
  readonly filter: RecentsFilter
  /** False until the Session list's first successful pull has landed. */
  readonly ready: boolean
  /** Whether this shell can create a new Session from the block's header. */
  readonly canStartSession: boolean
}

/** A coarse relative-time answer, formatted by the UI in the active language. */
export type RecentsRelativeTime =
  | { readonly kind: 'just-now' }
  | { readonly kind: 'minutes'; readonly value: number }
  | { readonly kind: 'hours'; readonly value: number }
  | { readonly kind: 'yesterday' }
  | { readonly kind: 'days'; readonly value: number }
  | { readonly kind: 'date'; readonly value: number }