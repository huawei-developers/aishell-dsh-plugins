# Implementation plan — Issue #18

## Shape

`packages/aishell-recents` is a client-side plugin with an intentionally empty
Host half. The Host entry exists so the client-modules scanner sees `dsh.client`
and serves `lib/client.js`.

## Layers

1. **`recents.ts`** — pure aggregation: join sessions to workspace membership,
   skip blank drafts, apply archive/workspace/range filters, sort by `updatedAt`
   descending, cap at 20. Also classifies a relative-time bucket.
2. **`persist.ts`** — versioned `localStorage` key (`aishell-recents:v1`) for
   `collapsed` and the filter, with per-field validation and failure tolerance.
3. **`store.ts`** — subscribes to the two controller snapshots (and the locale
   registry), caches an immutable snapshot for `useSyncExternalStore`, persists
   view actions, and routes open/create/refresh to the controller.
4. **`Recents.tsx`** — the block: fold header, filter panel, list, keyboard
   navigation, title truncation, muted workspace label and relative time.
5. **`mount.ts`** — runtime shadow. Anchors on `[data-sidebar-workspace-header]`
   and `[data-sidebar-list-area]`, requires `[data-sidebar-scrollport]` (wide
   sidebar only), inserts between header and list, re-inserts on mutations, and
   removes/unmounts when anchors vanish.
6. **`locales.ts`** — `aishell-recents` namespace with zh/en dictionaries.

## Why a shadow

`sidebar.workspaces` is a `single` slot owned by `ui-workspace`; no second seat
exists. The repository's established pattern for this situation is
`aishell-brand`'s runtime shadow over stable host attributes, not CSS-module
class names.

## Test seams

Pure functions (`buildRecents`, `relativeTime`, persistence), the store over
two fake sources, and the mount over a minimal DOM stub. This keeps ordering,
filtering, persistence, live updates, navigation, and anchor loss all testable
without a browser.
