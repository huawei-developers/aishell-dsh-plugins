/**
 * The panel's request/response channel: one fetch route, not a wire framework.
 *
 * ## Why a fetch route and not typert
 *
 * A browser cannot reach `ctx.connection.rpc`
 * (its `connection` handle carries `interactions`, `openWebSocket`, `isLoopback`
 * and `generation`, and no `rpc`), and the typert path needs a manifest on both
 * faces whose generator cannot run in this repository — `@deepseek-ai/dsh-typert-protocol`
 * must be a workspace member, and here it is a published dependency. A
 * hand-written manifest then needs `zod` and `remote-info` inside the browser
 * bundle, because the shell's module table carries only `react` and its own
 * loader.
 *
 * **A fetch route needs none of that.** It is the mechanism this repository
 * already ships — `aishell-credentials` registers five of them, including the
 * SSE stream this package's panel listens to — and the browser's own `fetch` is
 * the client. The route answers the same envelope the RPC channel did, so the
 * dispatch in `rpc.ts` is unchanged.
 *
 * ## The envelope
 *
 * `POST` with `{ endpoint, payload }`; the answer is `{ ok: true, value }` or
 * `{ ok: false, error: { code, message } }`. A refusal is a value, so a form
 * shows the code it matched on — never a thrown error, which the host
 * would turn into an opaque `internal`.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/api-route
 */

import { dispatch } from './rpc.ts'
import type { ConnectorsService } from './service.ts'

/**
 * The route's absolute path, with its leading slash.
 *
 * **The host rejects a relative path.** `fetch.register({ path: 'api/…' })`
 * throws `connection: invalid exact Fetch route`, because a route is matched
 * against `/api/`, and a bare segment also takes the sibling routes registered in
 * the same effect down with it.
 */
export const API_PATH = '/api/aishell/connectors'

/**
 * Answer one call.
 *
 * @param service - the framework.
 * @param request - the HTTP request.
 * @returns the envelope, as JSON.
 */
export async function apiRoute(service: ConnectorsService, request: Request): Promise<Response> {
  if (request.method !== 'POST') {
    return Response.json({ ok: false, error: { code: 'UNKNOWN_OPERATION', message: 'POST a call' } }, { status: 405 })
  }

  let body: { endpoint?: unknown; payload?: unknown }
  try {
    body = await request.json() as { endpoint?: unknown; payload?: unknown }
  } catch {
    return Response.json({ ok: false, error: { code: 'UNKNOWN_OPERATION', message: 'the body is not JSON' } }, { status: 400 })
  }
  if (typeof body.endpoint !== 'string' || body.endpoint === '') {
    return Response.json({ ok: false, error: { code: 'UNKNOWN_OPERATION', message: '`endpoint` is required' } }, { status: 400 })
  }

  // `dispatch` never throws: every refusal comes back in the envelope.
  const answer = await dispatch(service, body.endpoint, body.payload)
  return Response.json(answer, { headers: { 'cache-control': 'no-store' } })
}