/**
 * Host-half entry for the Recents plugin.
 *
 * The feature is entirely a Page concern: it reads the session and workspace
 * catalogues the client controllers already publish, renders a block into the
 * sidebar, and persists two pieces of view state in the Page. No route, no
 * filesystem read, and no Host service is needed.
 *
 * This entry still exists because mounting the package as a loader row is what
 * makes its `dsh.client` declaration visible to the client-modules scanner and
 * its browser bundle discoverable at `/plugins/<id>/client.js`. A package with
 * no Node entry would never be scanned, so the Page half in
 * `src/client/index.ts` would never load.
 *
 * @module @huaweidevtools/aishell-dsh-recents
 */

import type { Context } from '@deepseek-ai/cordis'

export const name = 'aishell-recents'

/** No Host services: the feature lives in the Page. */
export const inject: readonly string[] = []

export function apply(_ctx: Context): void {
  // Intentionally empty. The Page half owns every behaviour.
}