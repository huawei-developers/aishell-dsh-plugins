/**
 * The Recents block itself.
 *
 * It reads only from the store: a snapshot of rows plus the two persisted
 * choices, and four actions. That keeps the component free of controller
 * details and makes every decision the feature is judged on happen in
 * `recents.ts` / `store.ts` where a spec can reach it.
 *
 * Keyboard support follows the sidebar's own tree: Up/Down move a single
 * active row, Enter opens it. The block never handles a key with a modifier,
 * so the shell's shortcuts continue to work while it has focus.
 *
 * @module @huaweidevtools/aishell-dsh-recents/client/Recents
 */

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { KeyboardEvent } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import {
  IconFolderCloseRegular,
  IconFolderOpenRegular,
  IconPlusOutlineRegular,
  IconRefreshOutlineRegular,
  IconSlidersTwoOutlineRegular,
  IconTriangleRightFillRegular,
  relativeTime as compactRelativeTime,
} from '@deepseek-ai/dsh-client-ui-primitives'

import type { RecentsItem } from './types.ts'
import type { RecentsStore } from './store.ts'
import type { RecentsArchivedFilter, RecentsRangeFilter } from './types.ts'
import styles from './recents.module.css'

/** What the mounting code supplies to the React tree. */
export interface RecentsProps {
  readonly store: RecentsStore
  readonly t: TranslateNS<'aishell-recents'>
}

/**
 * The compact trailing label the sidebar's own rows carry.
 *
 * Bucketing comes from the primitives' helper rather than from this plugin, so
 * a Session dated here and the same Session dated in a workspace row say the
 * same thing. The words stay here: a dictionary's texts have one owner.
 *
 * @param t - the dictionary-bound translate function.
 * @param updatedAt - the Session's durable timestamp.
 * @param now - the clock to measure against.
 * @returns the label the row renders.
 */
function trailingLabel(
  t: TranslateNS<'aishell-recents'>,
  updatedAt: number,
  now: number,
): string {
  const { unit, n } = compactRelativeTime(updatedAt, now)
  switch (unit) {
    case 'now': return t('timeNow')
    case 'minutes': return t('timeMinutes', { count: n })
    case 'hours': return t('timeHours', { count: n })
    case 'days': return t('timeDays', { count: n })
    case 'months': return t('timeMonths', { count: n })
    case 'years': return t('timeYears', { count: n })
  }
}

/**
 * Render the collapsible cross-workspace list.
 *
 * @param props - the store and the dictionary-bound translate function.
 */
export function Recents({ store, t }: RecentsProps) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const [filterOpen, setFilterOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const listRef = useRef<HTMLUListElement>(null)
  const now = Date.now()

  const items = snapshot.items
  const safeIndex = items.length === 0 ? -1 : Math.min(activeIndex, items.length - 1)

  useEffect(() => {
    if (activeIndex > Math.max(0, items.length - 1)) setActiveIndex(0)
  }, [activeIndex, items.length])

  const workspaceLabel = useMemo(
    () => (item: RecentsItem) => item.workspaceTitle ?? t('ungrouped'),
    [t],
  )

  const activate = (index: number): void => {
    setActiveIndex(index)
    const item = items[index]
    if (item !== undefined) store.open(item.id)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLUListElement>): void => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActiveIndex(Math.min(items.length - 1, safeIndex + 1))
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActiveIndex(Math.max(0, safeIndex - 1))
    } else if (event.key === 'Home') {
      event.preventDefault()
      setActiveIndex(0)
    } else if (event.key === 'End') {
      event.preventDefault()
      setActiveIndex(items.length - 1)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      activate(safeIndex)
    }
  }

  useEffect(() => {
    if (safeIndex < 0) return
    const element = listRef.current?.querySelector<HTMLElement>(`[data-recents-index="${safeIndex}"]`)
    element?.scrollIntoView({ block: 'nearest' })
  }, [safeIndex])

  return (
    <section className={styles.root} data-aishell-recents-root="">
      <div className={styles.header}>
        <button
          type="button"
          className={styles.headerButton}
          aria-expanded={!snapshot.collapsed}
          aria-label={snapshot.collapsed ? t('expand') : t('collapse')}
          onClick={() => { store.toggleCollapsed() }}
        >
          {/* The leading slot carries the same two-state glyph the sidebar's
              workspace rows do: a folder at rest, replaced by a disclosure
              triangle on hover. A block header that only ever showed the
              triangle claimed to be a tree node, which it is not — it is a
              section that collapses, and the shell already has a way to draw
              that. */}
          <span className={styles.slot} aria-hidden="true">
            <span className={styles.folder}>
              {snapshot.collapsed
                ? <IconFolderCloseRegular />
                : <IconFolderOpenRegular />}
            </span>
            <IconTriangleRightFillRegular
              className={[
                styles.chevron,
                snapshot.collapsed ? '' : styles.chevronOpen,
              ].filter(Boolean).join(' ')}
            />
          </span>
          <span className={styles.title}>{t('title')}</span>
          <span className={styles.count}>{t('count', { count: items.length })}</span>
        </button>
        {!snapshot.collapsed && (
          <div className={styles.headerActions}>
            <button
              type="button"
              className={styles.iconButton}
              aria-label={t('filters')}
              aria-expanded={filterOpen}
              onClick={() => { setFilterOpen(open => !open) }}
            >
              <IconSlidersTwoOutlineRegular size={14} />
            </button>
            {snapshot.canStartSession && (
              <button
                type="button"
                className={styles.iconButton}
                aria-label={t('newSession')}
                onClick={() => { store.newSession() }}
              >
                <IconPlusOutlineRegular size={14} />
              </button>
            )}
            <button
              type="button"
              className={styles.iconButton}
              aria-label={t('refresh')}
              onClick={() => { store.refresh() }}
            >
              <IconRefreshOutlineRegular size={14} />
            </button>
          </div>
        )}
      </div>

      {!snapshot.collapsed && filterOpen && (
        <div className={styles.filters}>
          <label className={styles.filterLabel}>
            <span>{t('workspace')}</span>
            <select
              className={styles.select}
              value={snapshot.filter.workspaceId}
              onChange={(event) => { store.setFilter({ workspaceId: event.target.value }) }}
            >
              <option value="all">{t('allWorkspaces')}</option>
              {snapshot.workspaces.map(workspace => (
                <option key={workspace.id} value={workspace.id}>{workspace.title}</option>
              ))}
            </select>
          </label>
          <label className={styles.filterLabel}>
            <span>{t('archived')}</span>
            <select
              className={styles.select}
              value={snapshot.filter.archived}
              onChange={(event) => {
                store.setFilter({ archived: event.target.value as RecentsArchivedFilter })
              }}
            >
              <option value="exclude">{t('archivedExclude')}</option>
              <option value="include">{t('archivedInclude')}</option>
              <option value="only">{t('archivedOnly')}</option>
            </select>
          </label>
          <label className={styles.filterLabel}>
            <span>{t('range')}</span>
            <select
              className={styles.select}
              value={snapshot.filter.range}
              onChange={(event) => {
                store.setFilter({ range: event.target.value as RecentsRangeFilter })
              }}
            >
              <option value="all">{t('rangeAll')}</option>
              <option value="day">{t('rangeDay')}</option>
              <option value="week">{t('rangeWeek')}</option>
            </select>
          </label>
          <button type="button" className={styles.resetButton} onClick={() => { store.resetFilter() }}>
            {t('reset')}
          </button>
        </div>
      )}

      {!snapshot.collapsed && (
        items.length === 0
          ? (
            <div className={styles.empty} role="status">
              {snapshot.ready ? t('empty') : t('loading')}
            </div>
          )
          : (
            <ul
              ref={listRef}
              className={styles.list}
              role="listbox"
              aria-label={t('title')}
              tabIndex={0}
              onKeyDown={onKeyDown}
            >
              {items.map((item, index) => (
                <li
                  key={item.id}
                  data-recents-index={index}
                  className={[
                    styles.item,
                    index === safeIndex ? styles.itemActive : '',
                    item.archived ? styles.itemArchived : '',
                  ].filter(Boolean).join(' ')}
                  role="option"
                  aria-selected={index === safeIndex}
                  onMouseEnter={() => { setActiveIndex(index) }}
                  onClick={() => { activate(index) }}
                >
                  {/* The row is the sidebar's own session row: a leading
                      status slot, the title, then the trailing time that
                      yields to the running marker. Recents adds the owning
                      Workspace under the title, which is the one fact a
                      cross-workspace list carries that a workspace row
                      cannot — the sidebar already knows which group it drew. */}
                  <span className={styles.slot} aria-hidden="true">
                    {item.running && <span className={styles.runningDot} />}
                  </span>
                  <span className={styles.itemMain}>
                    <span className={styles.itemTitle} title={item.title}>{item.title}</span>
                    <span className={styles.itemMeta}>
                      <span className={styles.workspaceTag}>{workspaceLabel(item)}</span>
                    </span>
                  </span>
                  <span className={styles.time}>{trailingLabel(t, item.updatedAt, now)}</span>
                </li>
              ))}
            </ul>
          )
      )}
    </section>
  )
}