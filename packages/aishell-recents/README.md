# @huaweidevtools/aishell-dsh-recents

Cross-workspace recent sessions for the AI Shell sidebar. Adds a collapsible
**Recents** block above the workspace groups, newest first, with the owning
workspace shown as a muted label and each row opening its session directly.

The block coexists with the existing workspace grouping; it does not replace or
reorder it.

## What it does

- Aggregates sessions from every workspace into one list, sorted by the durable
  `updatedAt` timestamp, capped at 20 rows by default.
- Hides archived sessions by default; can include them or show only them.
- Filters by workspace and by time range (any time / 24 hours / 7 days).
- Shows a relative time per row (just now, minutes, hours, yesterday, days,
  then a date) and a muted workspace label.
- Truncates long titles with an ellipsis and exposes the full title on hover.
- Supports Up/Down + Enter while the list has focus, and never consumes a
  modified key, so the shell's shortcuts keep working.
- Persists the fold state and filters across restarts.
- Offers a "new session" header action when the shell exposes one.

## Where the data comes from

The Session and Workspace **client controllers**, not the host's storage files.
`ctx.sessions.list` already publishes every listed session with its title,
`cwd`, `updatedAt`, blank/running state; `ctx.workspaces.list` publishes the
workspace rows, their `sessionIds`, and the registry-global archive set. Both
are observable, so a new session, a rename, an archive, or a re-sort reaches the
block on the next notification — the "one refresh" acceptance requirement —
without polling a private schema that can change between releases.

The issue's approach note treated the on-disk schema as provisional
("以实测 schema 为准"); the controllers are the measured contract. Reading
`workspace.json` and the projection cache directly would rebuild the same facts
from a private format and then disagree with the sidebar the first time that
format moved.

## How it reaches the sidebar

The sidebar's workspace region is the `single` slot `sidebar.workspaces`, owned
by `ui-workspace`; there is no second seat a plugin can fill. The block is
therefore injected at runtime, the same way `aishell-brand` shadows the title
and running status:

- anchor on `[data-sidebar-workspace-header]` and `[data-sidebar-list-area]`,
  attributes the host writes itself (never CSS-module hashes);
- insert between them, inside the header's parent;
- require the `[data-sidebar-scrollport]` ancestor, which exists only while the
  sidebar is wide, so the 56px rail stays clean;
- if an anchor is missing, remove the block and keep watching. Nothing is thrown
  to the host; a later mutation restores the block.

`MutationObserver` drives re-insertion, and the loader disposer stops the
observer, unmounts the React root, and removes the host. The shadow is a
default, not a force.

## Persistence

Two pieces of view state — `collapsed` and the filter — are written under
`aishell-recents:v1` in the Page's `localStorage`, which is where the shell's
own workspace browser keeps its grouping and archived-filter state.

Unreadable storage opens the block with defaults, and a field that fails
validation falls back by itself; a corrupt entry never blocks the sidebar.
Deleting a workspace that a saved filter names falls back to "all workspaces"
for display while keeping the stored id, so restoring the workspace restores
the filter too.

## Testing

`pnpm run test` covers the aggregation (ordering, archive visibility, the two
filters, blank-draft exclusion, the cap, relative-time buckets), persistence
(round-trip, malformed input, storage failure), the store (live source updates,
persisted actions, workspace deletion fallback, navigation and disposal), and
the mount (placement, single mount, anchor loss, rail collapse, unmount).

## Install

```sh
dsh plugin --profile <name> add link:<repo>/packages/aishell-recents
# or via the bundle:
dsh plugin --profile <name> add @huaweidevtools/aishell-dsh-base
```

## What it does NOT touch

- The workspace groups, their order, expansion, or the sidebar header controls.
- The desktop asar / digest-protected tree.
- `aishell-brand` or any other plugin's slots.
- Session data: all reads go through the public controllers; nothing is written
  except the two view-state fields above.

## License

Apache License 2.0.
