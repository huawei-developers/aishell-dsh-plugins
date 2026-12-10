/**
 * Where the Recents block goes in the sidebar, and how it stays there.
 *
 * The sidebar's workspace browser has no slot a second plugin can fill: the
 * `sidebar.workspaces` seat is `single` and `ui-workspace` owns it. This is the
 * same situation `aishell-brand` handles for the title and running status —
 * the supported route is a runtime shadow anchored on stable attributes, not on
 * CSS-module hashes.
 *
 * Two anchors are used together, both written by `ui-workspace` and
 * `ui-sidebar` themselves:
 *
 *   - `[data-sidebar-workspace-header]` — the section header above the groups;
 *   - `[data-sidebar-list-area]` — the scrolling list below it.
 *
 * The block is inserted between them, inside the header's parent, so it reads
 * as a second section above the workspace groups and scrolls with them.
 *
 * The `[data-sidebar-scrollport]` ancestor is the wide-sidebar marker: it is
 * present only while the sidebar is expanded, so the block is absent in the
 * 56px rail instead of overflowing it. When neither anchor is present the
 * host's DOM has changed; the block is removed and the observer keeps looking
 * on later mutations. Nothing is thrown to the host.
 *
 * @module @huaweidevtools/aishell-dsh-recents/client/mount
 */

/** Identifies the container this plugin owns, for re-install and tests. */
export const RECENTS_HOST_ATTR = 'data-aishell-recents'

/** The header anchor written by `ui-workspace`. */
const HEADER_SELECTOR = '[data-sidebar-workspace-header]'

/** The list anchor written by `ui-workspace`. */
const LIST_SELECTOR = '[data-sidebar-list-area]'

/** Present only while the sidebar is wide. */
const SCROLLPORT_SELECTOR = '[data-sidebar-scrollport]'

/** Where a container belongs: inside `parent`, immediately before `before`. */
interface RecentsAnchor {
  readonly parent: Element
  readonly before: Node | null
}

/**
 * Locate the insertion point, or undefined when the host offers none.
 *
 * @param target - the document to search.
 * @returns the parent and sibling to insert before.
 */
export function findRecentsAnchor(target: Document): RecentsAnchor | undefined {
  const header = target.querySelector(HEADER_SELECTOR)
  if (header === null) return undefined
  // Collapsed rail: the scrollport attribute is absent, so the header is not
  // a place a wide block can live.
  if (header.closest(SCROLLPORT_SELECTOR) === null) return undefined
  const parent = header.parentElement
  if (parent === null) return undefined

  const list = parent.querySelector(LIST_SELECTOR)
  const before = list !== null && list.parentElement === parent ? list : header.nextSibling
  return { parent, before }
}

/** A renderer returns the teardown for whatever it mounted into the host. */
export type RecentsRenderer = (host: HTMLElement) => () => void

/**
 * Keep one Recents host mounted at the anchor.
 *
 * @param target - the document to shadow.
 * @param render - mounts the React tree into the host and returns its teardown.
 * @returns the disposer: stop observing, unmount, remove the host.
 */
export function installRecentsMount(target: Document, render: RecentsRenderer): () => void {
  if (typeof target.querySelector !== 'function') return () => {}

  let unmount: (() => void) | undefined
  let disposed = false

  const sync = (): void => {
    if (disposed) return
    const anchor = findRecentsAnchor(target)
    let host = target.querySelector<HTMLElement>(`[${RECENTS_HOST_ATTR}]`)

    if (anchor === undefined) {
      // The anchor is gone (collapsed rail, a different shell layout). Take
      // the block down and keep watching; a later mutation may restore it.
      unmount?.()
      unmount = undefined
      host?.remove()
      return
    }

    if (host === null) {
      host = target.createElement('div')
      host.setAttribute(RECENTS_HOST_ATTR, '')
    }
    if (host.parentElement !== anchor.parent) {
      if (host.parentElement !== null) host.remove()
      anchor.parent.insertBefore(host, anchor.before)
    }
    if (unmount === undefined) unmount = render(host)
  }

  sync()
  const observer = new MutationObserver(() => { sync() })
  observer.observe(target.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-sidebar-scrollport'],
  })

  return () => {
    if (disposed) return
    disposed = true
    observer.disconnect()
    unmount?.()
    unmount = undefined
    target.querySelector<HTMLElement>(`[${RECENTS_HOST_ATTR}]`)?.remove()
  }
}