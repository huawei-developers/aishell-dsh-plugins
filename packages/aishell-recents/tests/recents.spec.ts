/**
 * Aggregation rules: cross-workspace ordering, archive visibility, filters,
 * and the relative-time buckets the issue fixes.
 */

import { describe, it, expect } from 'vitest'
import { buildRecents, relativeTime, DEFAULT_RECENTS_LIMIT } from '../src/client/recents.ts'
import type { RecentsFilter, RecentsSessionInput, RecentsWorkspaceInput } from '../src/client/types.ts'

const NOW = 1_700_000_000_000
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const FILTER: RecentsFilter = { workspaceId: 'all', archived: 'exclude', range: 'all' }

const workspaces: RecentsWorkspaceInput[] = [
  { id: 'w1', title: 'Deploy', path: '/work/deploy', sessionIds: ['s1', 's2'] },
  { id: 'w2', title: '', path: '/work/billing', sessionIds: ['s3'] },
]

const sessions: RecentsSessionInput[] = [
  { id: 's1', title: 'Older deploy', cwd: '/work/deploy', updatedAt: NOW - 3 * HOUR, blank: false, running: false },
  { id: 's2', title: 'Newest deploy', cwd: '/work/deploy', updatedAt: NOW - 5 * MINUTE, blank: false, running: true },
  { id: 's3', title: 'Billing fix', cwd: '/work/billing', updatedAt: NOW - 2 * HOUR, blank: false, running: false },
  { id: 's4', title: 'Loose session', cwd: '/work/other', updatedAt: NOW - 1 * HOUR, blank: false, running: false },
  { id: 'blank', title: 'Draft', cwd: '/work/deploy', updatedAt: NOW, blank: true, running: false },
]

describe('buildRecents', () => {
  it('lists sessions from every workspace by updated time, newest first', () => {
    const items = buildRecents(sessions, workspaces, [], FILTER, NOW)
    expect(items.map(item => item.id)).toEqual(['s2', 's4', 's3', 's1'])
  })

  it('skips blank drafts', () => {
    const items = buildRecents(sessions, workspaces, [], FILTER, NOW)
    expect(items.some(item => item.id === 'blank')).toBe(false)
  })

  it('labels each row with its owning workspace, falling back to the directory name', () => {
    const items = buildRecents(sessions, workspaces, [], FILTER, NOW)
    expect(items.find(item => item.id === 's1')).toMatchObject({ workspaceId: 'w1', workspaceTitle: 'Deploy' })
    expect(items.find(item => item.id === 's3')).toMatchObject({ workspaceId: 'w2', workspaceTitle: 'billing' })
    expect(items.find(item => item.id === 's4')?.workspaceId).toBeUndefined()
  })

  it('excludes archived sessions by default', () => {
    const items = buildRecents(sessions, workspaces, ['s3'], FILTER, NOW)
    expect(items.map(item => item.id)).toEqual(['s2', 's4', 's1'])
  })

  it('can include or show only archived sessions', () => {
    const included = buildRecents(sessions, workspaces, ['s3'], { ...FILTER, archived: 'include' }, NOW)
    expect(included.find(item => item.id === 's3')?.archived).toBe(true)

    const only = buildRecents(sessions, workspaces, ['s3'], { ...FILTER, archived: 'only' }, NOW)
    expect(only.map(item => item.id)).toEqual(['s3'])
  })

  it('filters to one workspace', () => {
    const items = buildRecents(sessions, workspaces, [], { ...FILTER, workspaceId: 'w2' }, NOW)
    expect(items.map(item => item.id)).toEqual(['s3'])
  })

  it('applies the time range', () => {
    const day = buildRecents(sessions, workspaces, [], { ...FILTER, range: 'day' }, NOW)
    expect(day.map(item => item.id)).toEqual(['s2', 's4', 's3', 's1'])

    const narrow = buildRecents(
      sessions.map(session => ({ ...session, updatedAt: session.updatedAt - 2 * DAY })),
      workspaces,
      [],
      { ...FILTER, range: 'day' },
      NOW,
    )
    expect(narrow).toEqual([])
  })

  it('caps the list at the requested limit', () => {
    expect(buildRecents(sessions, workspaces, [], FILTER, NOW, 2).map(item => item.id)).toEqual(['s2', 's4'])
    expect(DEFAULT_RECENTS_LIMIT).toBe(20)
  })

  it('is defensive about a missing timestamp and sorts it last', () => {
    const withUnknown = [
      { id: 'x', title: 'No time', updatedAt: Number.NaN, blank: false, running: false },
      ...sessions,
    ]
    const items = buildRecents(withUnknown, workspaces, [], FILTER, NOW)
    expect(items[items.length - 1]?.id).toBe('x')
  })
})

describe('relativeTime', () => {
  it('uses the buckets the issue names', () => {
    expect(relativeTime(NOW - 30_000, NOW)).toEqual({ kind: 'just-now' })
    expect(relativeTime(NOW - 5 * MINUTE, NOW)).toEqual({ kind: 'minutes', value: 5 })
    expect(relativeTime(NOW - 3 * HOUR, NOW)).toEqual({ kind: 'hours', value: 3 })
    expect(relativeTime(NOW - 30 * HOUR, NOW)).toEqual({ kind: 'yesterday' })
    expect(relativeTime(NOW - 3 * DAY, NOW)).toEqual({ kind: 'days', value: 3 })
    expect(relativeTime(NOW - 10 * DAY, NOW)).toEqual({ kind: 'date', value: NOW - 10 * DAY })
  })

  it('never reports a future timestamp as negative', () => {
    expect(relativeTime(NOW + HOUR, NOW)).toEqual({ kind: 'just-now' })
  })
})
