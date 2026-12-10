/**
 * The aggregation behind the Recents block.
 *
 * Pure on purpose: the ordering, the archive rule, and the two filters are the
 * behaviour the feature is judged on, and none of them needs a browser or a
 * Session controller to exercise. The store adapter hands this function the
 * current controller snapshots; the component only formats what comes back.
 *
 * The data comes from the public Session and Workspace controllers rather than
 * from the host's storage files. Those controllers already own the durable
 * list, its titles, its timestamps, and the registry-global archive set, and
 * they publish it to the Page as a snapshot. Reading `workspace.json` and the
 * projection cache directly would reconstruct the same facts from a private
 * schema, and would then disagree with the sidebar the first time that schema
 * changed. The issue's own approach note made the schema provisional
 * ("以实测 schema 为准"); the controllers are the measured contract.
 *
 * @module @huaweidevtools/aishell-dsh-recents/client/recents
 */

import type {
  RecentsFilter,
  RecentsItem,
  RecentsRelativeTime,
  RecentsSessionInput,
  RecentsWorkspaceInput,
} from './types.ts'

/** How many rows the block shows by default. */
export const DEFAULT_RECENTS_LIMIT = 20

/** The filter a fresh install starts with: everything, newest first, no archived rows. */
export const DEFAULT_RECENTS_FILTER: RecentsFilter = {
  workspaceId: 'all',
  archived: 'exclude',
  range: 'all',
}

const DAY_MS = 24 * 60 * 60 * 1000

/** The last path segment, for a Workspace title fallback. */
export function basename(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '')
  const parts = trimmed.split(/[\\/]/)
  return parts[parts.length - 1] ?? ''
}

/**
 * Build the cross-workspace list.
 *
 * Blank Sessions are skipped: a blank is an unsent draft the sidebar already
 * shows in place, and it is not a conversation the Reader wants to "return to"
 * from a recency list. A Session with no durable timestamp sorts last rather
 * than disappearing.
 *
 * @param sessions - every row in the Host's session list.
 * @param workspaces - Workspace rows, in Host order.
 * @param archivedSessionIds - the registry-global archive set.
 * @param filter - the Reader's current filters.
 * @param now - the clock, injected so the range filter is testable.
 * @param limit - rows retained after filtering and sorting.
 * @returns rows newest first, at most `limit`.
 */
export function buildRecents(
  sessions: readonly RecentsSessionInput[],
  workspaces: readonly RecentsWorkspaceInput[],
  archivedSessionIds: readonly string[],
  filter: RecentsFilter,
  now: number,
  limit = DEFAULT_RECENTS_LIMIT,
): RecentsItem[] {
  const archived = new Set(archivedSessionIds)
  const workspaceBySession = new Map<string, RecentsWorkspaceInput>()
  for (const workspace of workspaces) {
    for (const sessionId of workspace.sessionIds) {
      if (!workspaceBySession.has(sessionId)) workspaceBySession.set(sessionId, workspace)
    }
  }

  const rows: RecentsItem[] = []
  for (const session of sessions) {
    if (session.blank) continue
    const isArchived = archived.has(session.id)
    if (filter.archived === 'exclude' && isArchived) continue
    if (filter.archived === 'only' && !isArchived) continue

    // Membership is the sidebar's own grouping key. Falling back to a matching
    // `cwd` would label a Session as belonging to a Workspace the browser lists
    // under Ungrouped, which is the opposite of "show its workspace".
    const workspace = workspaceBySession.get(session.id)

    if (filter.workspaceId !== 'all' && workspace?.id !== filter.workspaceId) continue

    const updatedAt = Number.isFinite(session.updatedAt) ? session.updatedAt : 0
    if (filter.range !== 'all') {
      const span = filter.range === 'day' ? DAY_MS : 7 * DAY_MS
      if (now - updatedAt > span) continue
    }

    const workspaceTitle = workspaceTitleOf(workspace)
    rows.push({
      id: session.id,
      title: session.title.trim() !== '' ? session.title : (workspaceTitle ?? session.id),
      ...(workspace === undefined ? {} : { workspaceId: workspace.id }),
      ...(workspaceTitle === undefined ? {} : { workspaceTitle }),
      ...(session.cwd === undefined ? {} : { cwd: session.cwd }),
      updatedAt,
      running: session.running,
      archived: isArchived,
    })
  }

  rows.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
  return rows.slice(0, Math.max(0, limit))
}

/** A Workspace's title, falling back to the directory name it points at. */
function workspaceTitleOf(workspace: RecentsWorkspaceInput | undefined): string | undefined {
  if (workspace === undefined) return undefined
  const title = workspace.title.trim()
  if (title !== '') return title
  const name = basename(workspace.path)
  return name !== '' ? name : undefined
}

/**
 * Classify how long ago a Session was updated.
 *
 * Returns a shape rather than a sentence so the sentence is written once per
 * language. The boundaries follow the issue: "just now", minutes, hours,
 * yesterday, days within a week, then a date.
 *
 * @param updatedAt - durable timestamp in ms.
 * @param now - current time in ms.
 * @returns the bucket and its count/date.
 */
export function relativeTime(updatedAt: number, now: number): RecentsRelativeTime {
  const diff = Math.max(0, now - updatedAt)
  if (diff < 60_000) return { kind: 'just-now' }
  if (diff < 3_600_000) return { kind: 'minutes', value: Math.max(1, Math.floor(diff / 60_000)) }
  if (diff < DAY_MS) return { kind: 'hours', value: Math.max(1, Math.floor(diff / 3_600_000)) }
  if (diff < 2 * DAY_MS) return { kind: 'yesterday' }
  if (diff < 7 * DAY_MS) return { kind: 'days', value: Math.floor(diff / DAY_MS) }
  return { kind: 'date', value: updatedAt }
}