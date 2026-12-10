# Issue #18 — cross-workspace Recents in the sidebar

## Goal

Add a collapsible **Recents** block to the AI Shell sidebar that lists sessions
from every workspace, newest first (default 10–20 rows), each row showing its
title, a muted owning-workspace label, and a relative time. Clicking a row opens
that session. The block coexists with the existing workspace grouping.

## Scope

In scope: a new plugin package `@huaweidevtools/aishell-dsh-recents`; aggregation
across workspaces; archived-session visibility; workspace and time-range
filters; fold and filter persistence; click-to-open; keyboard Up/Down + Enter;
long-title truncation with a full title on hover; unit tests; inclusion in the
`aishell-base` bundle.

Out of scope: modifying the desktop asar or digest-protected tree; replacing the
workspace grouping; cloud/cross-device sync; any `aishell-brand` change.

## Acceptance criteria

- With many workspaces, Recents shows the newest sessions immediately, ordered
  by their durable update time.
- A row opens the session in its own workspace; no cross-workspace mix-up.
- A new, renamed, or archived session is reflected within one UI refresh.
- Fold state and filters survive a client restart.
- The workspace grouping and its interactions do not regress.
- Long titles truncate and expose the full title on hover.
- `pnpm run typecheck`, `test`, `lint`, `build` pass, including new unit tests.

## Data source decision

The Session and Workspace client controllers (`ctx.sessions.list`,
`ctx.workspaces.list`) publish the same durable facts the issue listed from
`workspace.json` and the projection cache: titles, `cwd`, `updatedAt`, the
workspace membership, and the registry-global archive set. They are the measured
public contract and are observable. The block therefore aggregates from those
controllers rather than re-parsing a private host schema that the issue itself
called provisional.
