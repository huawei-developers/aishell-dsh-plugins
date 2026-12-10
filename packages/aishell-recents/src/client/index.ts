/**
 * Recents, Page half.
 *
 * The block is a runtime shadow of the sidebar's workspace region: there is no
 * slot for it (`sidebar.workspaces` is a `single` seat owned by ui-workspace),
 * so the supported route is the one `aishell-brand` established — observe the
 * DOM, anchor on stable `data-` attributes, and take everything down on unload.
 *
 * The data does not need shadowing. The Session and Workspace controllers are
 * public client services; the store subscribes to their snapshots, so a new
 * session, a rename, an archive, or a fresh sort arrives without polling and
 * without reading the Host's private storage schema.
 *
 * @module @huaweidevtools/aishell-dsh-recents/client
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: pulls the Session controller's Context merge (ctx.sessions).
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
// Type-only: pulls the Workspace controller's Context merge (ctx.workspaces).
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
// Type-only: pulls the UI Workspace navigation service (ctx.uiWorkspace).
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'

import { createElement } from 'react'
import { createRoot } from 'react-dom/client'

import { NS, zh, en } from './locales.ts'
import { Recents } from './Recents.tsx'
import { createRecentsStore, type RecentsSessionsSource, type RecentsWorkspacesSource } from './store.ts'
import type { RecentsStorage } from './persist.ts'
import { installRecentsMount } from './mount.ts'

export const name = 'aishell-recents'

/**
 * Everything the block reads, in the order it must be there.
 *
 * `uiWorkspace` belongs here even though the block degrades to a list without
 * it: the service is read once inside the fiber's effect and kept, so a fiber
 * that activates before ui-workspace publishes it captures `undefined` and
 * every row click becomes a no-op — without an error, a warning or a missing
 * element to notice. Declaring it makes cordis hold the fiber until the
 * navigation exists.
 */
export const inject = ['sessions', 'workspaces', 'locale', 'uiWorkspace']

/** Navigation the block drives when a row is clicked. */
interface RecentsNavigationService {
  openSession(id: string): void
  startSession?(): void
}

/**
 * The Page's durable storage, or undefined when the webview withholds it.
 *
 * Access itself can throw (a storage-disabled context), which is why this is a
 * try rather than a `typeof` check.
 */
function pageStorage(): RecentsStorage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'aishell-recents: dictionaries')

  // The block only exists in a browser. The Host half is intentionally empty.
  if (typeof document === 'undefined') return

  ctx.effect(() => {
    const sessions = ctx.get('sessions') as unknown as RecentsSessionsSource | undefined
    const workspaces = ctx.get('workspaces') as unknown as RecentsWorkspacesSource | undefined
    if (sessions === undefined || workspaces === undefined) return () => {}

    const navigation = ctx.get('uiWorkspace') as unknown as RecentsNavigationService | undefined
    const storage = pageStorage()
    const store = createRecentsStore({
      sessions,
      workspaces,
      ...(navigation === undefined
        ? {}
        : {
          navigation: {
            openSession: (id: string) => { navigation.openSession(id) },
            ...(typeof navigation.startSession === 'function'
              ? { startSession: () => { navigation.startSession?.() } }
              : {}),
          },
        }),
      ...(storage === undefined ? {} : { storage }),
      locale: ctx.locale,
      warn: (message: string) => { ctx.logger(name).warn(message) },
    })
    const t = ctx.locale.bind(NS)

    const disposeMount = installRecentsMount(document, (host) => {
      const root = createRoot(host)
      root.render(createElement(Recents, { store, t }))
      return () => { root.unmount() }
    })

    return () => {
      disposeMount()
      store.dispose()
    }
  }, 'aishell-recents: sidebar block')
}

export { NS } from './locales.ts'
export { DEFAULT_RECENTS_LIMIT, buildRecents, relativeTime } from './recents.ts'
export { RECENTS_STORAGE_KEY, loadRecentsState, saveRecentsState } from './persist.ts'
export { createRecentsStore, type RecentsStore } from './store.ts'
export { findRecentsAnchor, installRecentsMount, RECENTS_HOST_ATTR } from './mount.ts'
export type {
  RecentsFilter,
  RecentsItem,
  RecentsRelativeTime,
  RecentsSnapshot,
  RecentsUiState,
} from './types.ts'