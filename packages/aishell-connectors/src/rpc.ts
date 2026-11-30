/**
 * The RPC channel a browser reaches the framework through.
 *
 * ## Why a browser needs one at all
 *
 * A browser cannot call a Cordis service. The host gives two carriers, chosen by
 * shape: **logical RPC** for request and response, and **a fetch route** for
 * something streaming or browser-native. Configuration is request/response,
 * so it is an RPC channel; the event stream is the fetch route.
 *
 * ## The one rule about the envelope
 *
 * **The handler always returns the envelope and never throws.** The host turns
 * an uncaught throw into an `internal` failure, which loses the code a form has
 * to match on — and a form that cannot tell "label taken" from "the store broke"
 * can only show a generic message. So every refusal here becomes
 * `{ ok: false, error: { code, message } }`.
 *
 * ## Why payloads are the service's own arguments
 *
 * **A payload is the service method's own arguments.** To reshape a record
 * here would be a second signature to keep in step with the first. `target/set`
 * carries `{ record, create? }` because that
 * is what `setTarget` takes.
 *
 * ## Why every session-naming endpoint checks the session
 *
 * A page could otherwise act on a session that does not exist, and `writable`
 * would read `false` for it — which looks like a working refusal rather than a
 * broken request. One check at the edge covers every endpoint that
 * declares it takes a session.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/rpc
 */

import type { ServiceFailureCode, ServiceOutcome } from './service.ts'
import type { ConnectorsService } from './service.ts'
import type { CredentialScope } from './service.ts'
import { isPermission, type Enrollment, type RouteHop, type TargetRecord } from './types.ts'
import type { ToolRefusalCode } from './refusal.ts'
import { ToolRefusal } from './refusal.ts'
import { withScope } from './call.ts'

/** Run one endpoint's whole body under the session it named. */
const inScope = <T>(session: string, body: () => Promise<T>): Promise<T> => withScope({ session }, body)


/** One endpoint's answer, as the host's envelope spells it. */
export type RpcAnswer =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }

/**
 * The refusal code a service failure names on this surface.
 *
 * Same mapping the tools use: the service answers through an RPC envelope and
 * the tools through `HarnessError`, so the two vocabularies exist — and a
 * browser reading a code must see the same spelling a model does.
 */
function refusalCodeFor(code: ServiceFailureCode): ToolRefusalCode {
  switch (code) {
    case 'unknown-target': return 'UNKNOWN_TARGET'
    case 'label-taken': return 'LABEL_TAKEN'
    case 'write-failed': return 'CREDENTIAL_WRITE_FAILED'
    case 'enrollment-failed': return 'NO_ENROLLMENT'
    case 'cancelled': return 'CANCELLED'
    case 'route-hop': return 'ROUTE_HOP'
    case 'route-resource': return 'ROUTE_RESOURCE'
    case 'route-protocol': return 'ROUTE_PROTOCOL'
    case 'route-cycle': return 'ROUTE_CYCLE'
    case 'service-route': return 'SERVICE_ROUTE'
  }
}

/**
 * The credential scope a payload names, checked here rather than trusted.
 *
 * A resource scope names the target that holds it; the namespace rides along
 * when the resource has one, because the credential key includes it.
 */
function credentialScopeOf(payload: Record<string, unknown>): CredentialScope {
  const scope = payload['scope']
  if (typeof scope !== 'object' || scope === null) {
    throw new ToolRefusal('NO_CREDENTIAL', '`scope` is required')
  }
  const raw = scope as { target?: unknown; resource?: unknown; namespace?: unknown }
  if (typeof raw.target !== 'string' || raw.target === '') {
    throw new ToolRefusal('NO_CREDENTIAL', '`scope.target` is required')
  }
  return {
    target: raw.target,
    ...(typeof raw.resource === 'string' && raw.resource !== '' ? { resource: raw.resource } : {}),
    ...(typeof raw.namespace === 'string' && raw.namespace !== '' ? { namespace: raw.namespace } : {}),
  }
}

/**
 * The session a payload names, when an endpoint can work without one.
 *
 * **`list` is the one endpoint that serves two readers.** A panel inside a
 * conversation wants each row's `writable`; the configuration page has no
 * conversation at all — the `main` slot is `scope: 'root'` — and wants the
 * registry. Demanding a session there made the page unusable, which is what a
 * person saw: "this endpoint needs the session it is acting for" above an empty
 * list.
 *
 * So the name is optional, and a name that *is* given is still checked: an
 * invented one is refused exactly as `sessionOf` refuses it. The difference is
 * only that omitting it means "the registry", not "an invalid request".
 */
async function optionalSession(payload: Record<string, unknown>, service: ConnectorsService): Promise<void> {
  const session = payload['session']
  if (session === undefined || session === '') return
  await sessionOf(payload, service)
}

/**
 * The session a payload names, as every session-scoped endpoint must.
 *
 * **A named session is refused, not trusted.** A page could otherwise
 * act on a session that does not exist, and `writable` would read `false` for
 * it — a working-looking refusal over a broken request, which is the one
 * failure mode a person cannot diagnose.
 *
 * The check is the host's own: a session is real when the store holds it.
 */
async function sessionOf(payload: Record<string, unknown>, service: ConnectorsService): Promise<string> {
  const session = payload['session']
  if (typeof session !== 'string' || session === '') {
    throw new ToolRefusal('HANDLE_NOT_FOUND', 'this endpoint needs the session it is acting for')
  }
  if (!await service.hasSession(session)) {
    throw new ToolRefusal(
      'HANDLE_NOT_FOUND',
      `there is no conversation named \`${session}\`, so this request has nothing to act for. Reload the page; `
      + 'it may have been closed.',
    )
  }
  return session
}

/**
 * The endpoints, keyed by the name the browser calls.
 *
 * Each entry is the service method with its arguments in the payload. The
 * session each one needs is read from the payload rather than from the
 * framework's ambient context — the browser is not an agent turn, so nothing
 * ambient points at one — and then established as the call scope for the whole
 * body, which is what the service reads (see `call.ts`).
 */
export function endpointsFor(service: ConnectorsService): Record<string, (payload: Record<string, unknown>) => Promise<unknown>> {
  return {
    /** What exists: the targets and the connectors that can serve them. */
    list: async (payload) => {
      // Optional: see `optionalSession`. With no conversation the rows carry
      // `writable: false`, which is the registry's answer rather than anyone's
      // authority.
      await optionalSession(payload, service)
      const session = typeof payload['session'] === 'string' && payload['session'] !== ''
        ? payload['session']
        : undefined
      const read = () => ({ targets: service.listTargets(), connectors: service.listConnectors() })
      return session === undefined ? read() : withScope({ session }, read)
    },

    /**
     * Which targets a tool call is occupying right now.
     *
     * **A poll, not a subscription, and the reason is a browser limit.** A
     * `text/event-stream` holds a connection from the per-origin pool for as long
     * as it lives, and a page with more than one stream drains that pool: every
     * later request — `list`, the credential form — queues behind it, and closing
     * a tab makes it work, which is the signature of a full pool.
     *
     * What the panel wants is transient: which rows are busy *now*, which is
     * worth a 20 ms request every couple of seconds and not worth a permanent
     * connection. The stream route stays registered for consumers that need
     * push; the panel does not.
     */
    busy: async (payload) => {
      await optionalSession(payload, service)
      const session = typeof payload['session'] === 'string' && payload['session'] !== ''
        ? payload['session']
        : undefined
      const read = (): readonly string[] => [...service.busyTargets(session)]
      return session === undefined ? read() : withScope({ session }, read)
    },

    /** Write a target's record. `create` asks for `label-taken` rather than an overwrite. */
    'target/set': async (payload) => {
      const record = payload['record'] as TargetRecord | undefined
      if (record === undefined) throw new ToolRefusal('UNKNOWN_TARGET', '`record` is required')
      const create = payload['create'] === true
      const outcome = service.setTarget(record, create ? { create: true } : undefined)
      if (!outcome.ok) throw new ToolRefusal(refusalCodeFor(outcome.code), outcome.message)
      return outcome.value
    },

    /** Write a target's routes. Session-scoped, because `setRoute` reads `writable`. */
    'route/set': async (payload) => {
      return await inScope(await sessionOf(payload, service), async () => {
        const target = payload['target']
        if (typeof target !== 'string') throw new ToolRefusal('UNKNOWN_TARGET', '`target` is required')
        const route = (payload['route'] ?? []) as RouteHop[]
        const serviceRoute = (payload['serviceRoute'] ?? []) as RouteHop[]
        const outcome = await service.setRoute(target, route, serviceRoute)
        if (!outcome.ok) throw new ToolRefusal(refusalCodeFor(outcome.code), outcome.message)
        return outcome.value
      })
    },

    /** Remove a target and everything filed under it. */
    'target/remove': async (payload) => {
      return await inScope(await sessionOf(payload, service), async () => {
        const label = payload['label']
        if (typeof label !== 'string') throw new ToolRefusal('UNKNOWN_TARGET', '`label` is required')
        const report = await service.removeTarget(label)
        if (report === undefined) throw new ToolRefusal('UNKNOWN_TARGET', `no target is named \`${label}\``)
        return null
      })
    },

    /**
     * File a credential the person supplied in the page.
     *
     * The value arrives here rather than through the credential package's
     * form route because this endpoint is the general one: a page that already
     * holds the fields (a discovered candidate, a prefill) writes them here.
     */
    /**
     * Write one target's own configuration.
     *
     * **No session, like `target/set`.** This page draws the registry and the
     * `main` slot is root-scoped, so it has none to name — and `setConfig` reads
     * none either: the value belongs to the environment, and the connector that
     * declared its shape is the one that validates it.
     */
    'config/set': async (payload) => {
      const target = payload['target']
      if (typeof target !== 'string') throw new ToolRefusal('UNKNOWN_TARGET', '`target` is required')
      const outcome = service.setConfig(target, payload['config'])
      if (!outcome.ok) throw new ToolRefusal(refusalCodeFor(outcome.code), outcome.message)
      return outcome.value
    },

    'credential/set': async (payload) => {
      // **A credential is global, so this needs no session.** Its key is
      // `target/<label>`, which names no conversation, and `setCredential`
      // reads none. A session requirement would close the configuration page's
      // only way to file one: `main` is `scope: 'root'` and has none to name.
      const scope = payload['scope'] as CredentialScope | undefined
      if (scope === undefined || typeof scope.target !== 'string') {
        throw new ToolRefusal('UNKNOWN_TARGET', '`scope` with a `target` is required')
      }
      const value = payload['value']
      const via = (payload['via'] ?? 'form') as Enrollment['method']
      const outcome = await service.setCredential(scope, via, value)
      if (!outcome.ok) throw new ToolRefusal(refusalCodeFor(outcome.code), outcome.message)
      return outcome.value
    },

    /**
     * Ask the person for one credential, through the form its connector declares.
     *
     * **This is the panel's door to the same form the agent uses.** The round
     * trip — a refusal that names the credential tool, the form, the model
     * calling again — is how a *tool* obtains a secret. A person clicking a row
     * wants the same form for the same credential, and the mechanism is the same
     * one value: `askCredential` hands the request to `aishell/credential-request`
     * and the credentials package draws it at the bottom of the conversation.
     *
     * Every surface files into one credential: the right panel, the
     * configuration page, and the model's tool.
     * They differ in who asks, not in what is stored.
     *
     * No agent is needed — and none is used. The form is opened by the browser
     * half that already listens for these requests, so this endpoint must not
     * go through `userQuestions`, whose `ask` requires the exact live Agent.
     */
    'credential/ask': async (payload) => {
      return await inScope(await sessionOf(payload, service), async () => {
        const scope = credentialScopeOf(payload)
        // **`open`, not `ask`: this endpoint answers at once.** A button press
        // that waited for the form's answer holds an HTTP connection per click,
        // and repeated clicks exhaust the browser's per-origin pool, so the page
        // hangs. The form's answer is collected in the background and announced
        // when it lands.
        const outcome = await service.openCredentialForm(scope)
        if (!outcome.ok) throw new ToolRefusal(refusalCodeFor(outcome.code), outcome.message)
        return outcome.value
      })
    },

    /** Test one target's credential now, and record the answer. */
    probe: async (payload) => {
      return await inScope(await sessionOf(payload, service), async () => {
        const label = payload['label']
        if (typeof label !== 'string') throw new ToolRefusal('UNKNOWN_TARGET', '`label` is required')
        const outcome = await service.probeTarget(label)
        if (!outcome.ok) throw new ToolRefusal(refusalCodeFor(outcome.code), outcome.message)
        return outcome.value
      })
    },

    /** Add a resource a person knows about, before anything has reached it. */
    'resource/add': async (payload) => {
      const record = payload['record'] as { kind?: unknown; id?: unknown } | undefined
      if (record === undefined || typeof record.kind !== 'string' || typeof record.id !== 'string') {
        throw new ToolRefusal('UNKNOWN_RESOURCE', '`record` with a `kind` and an `id` is required')
      }
      const target = payload['target']
      if (typeof target !== 'string') throw new ToolRefusal('UNKNOWN_TARGET', '`target` is required')
      return unwrap(service.addResource(target, record as never))
    },

    /**
     * Obtain one resource's credential from the system that issues it.
     *
     * **The page's arm for a credential a person cannot type.** A cluster's
     * kubeconfig is minted by the cloud; a form showing access-key fields over it
     * would ask for the wrong secret in the right slot. The connector that
     * declared `issued` is asked instead, and the document is filed under the
     * resource's scope exactly as a submitted form's value would be.
     *
     * **No session.** The value belongs to the resource, and its key names no
     * conversation — the same reason `credential/set` takes none.
     */
    'resource/issue': async (payload) => {
      const target = payload['target']
      const id = payload['id']
      if (typeof target !== 'string' || typeof id !== 'string') {
        throw new ToolRefusal('UNKNOWN_RESOURCE', '`target` and `id` are required')
      }
      const outcome = await service.issueResourceCredential({
        target,
        resource: id,
        ...(typeof payload['namespace'] === 'string' ? { namespace: payload['namespace'] } : {}),
      })
      if (!outcome.ok) throw new ToolRefusal(refusalCodeFor(outcome.code), outcome.message)
      return { credential: outcome.value }
    },

    /** Remove one resource from a target's roster. */
    'resource/remove': async (payload) => {
      // **A session is optional, because the roster belongs to the environment.**
      // The configuration page is `scope: 'root'` and has no conversation to
      // name; forgetting a roster entry changes what the registry holds rather
      // than what anybody is allowed to do, and `removeResource` reads no
      // authority. A session that is given is still checked.
      await optionalSession(payload, service)
      const body = async (): Promise<unknown> => {
        const target = payload['target']
        const id = payload['id']
        if (typeof target !== 'string' || typeof id !== 'string') {
          throw new ToolRefusal('UNKNOWN_RESOURCE', '`target` and `id` are required')
        }
        // The namespace and kind ride along when the page knows them: the key is
        // `(kind, namespace, id)`, and a pod name alone names several rows.
        const namespace = typeof payload['namespace'] === 'string' ? payload['namespace'] : undefined
        const kind = typeof payload['kind'] === 'string' ? payload['kind'] : undefined
        const removal = service.removeResource(target, id, namespace, kind)
        if (!removal.removed) {
          throw new ToolRefusal(
            'UNKNOWN_RESOURCE',
            `\`${target}\` has no resource \`${id}\``
            + `${namespace === undefined ? '' : ` in namespace \`${namespace}\``}.`,
          )
        }
        // **Reported, because the removal changed more than the roster.** The
        // page confirms the removal by naming these hops; a caller that got
        // `null` would have no way to say which routes stopped working.
        return { hops: removal.hops, credential: removal.credential }
      }
      const session = payload['session']
      return typeof session === 'string' && session !== '' ? await inScope(session, body) : await body()
    },

    /** Run one connector's discovery enrollment and report what it found. */
    discover: async (payload) => {
      const kind = payload['kind']
      if (typeof kind !== 'string') throw new ToolRefusal('CONNECTOR_NOT_INSTALLED', '`kind` is required')
      return unwrap(await service.discover(kind))
    },

    /** Carry out one OAuth enrollment. Session-scoped: a person is signing in. */
    authorize: async (payload) => {
      return await inScope(await sessionOf(payload, service), async () => {
        const kind = payload['kind']
        if (typeof kind !== 'string') throw new ToolRefusal('CONNECTOR_NOT_INSTALLED', '`kind` is required')
        return unwrap(await service.authorizeEnrollment(kind))
      })
    },

    /** This session's authority over one target. */
    writable: async (payload) => {
      return await inScope(await sessionOf(payload, service), async () => {
        const target = payload['target']
        if (typeof target !== 'string') throw new ToolRefusal('UNKNOWN_TARGET', '`target` is required')
        return service.writable(target)
      })
    },

    /**
     * Set what this conversation may do to one target.
     *
     * **Three values, not a boolean.** Two of the three tiers permit writes; the
     * middle one confirms each of them first. A caller that sent a boolean would
     * have to decide which tier it meant, and the two callers would decide
     * differently.
     *
     * The row renders from the event, not from this reply.
     */
    'writable/set': async (payload) => {
      return await inScope(await sessionOf(payload, service), async () => {
        const target = payload['target']
        const permission = payload['permission']
        if (typeof target !== 'string'
          || !isPermission(permission)) {
          throw new ToolRefusal(
            'UNKNOWN_TARGET',
            '`target` and `permission` are required; `permission` is `readOnly`, `approvedWrite` or `autonomousWrite`.',
          )
        }
        return service.setWritable(target, permission)
      })
    },

    /** Close one channel. Idempotent, like the tool. */
    'handle/close': async (payload) => {
      return await inScope(await sessionOf(payload, service), async () => {
        const handle = payload['handle']
        if (typeof handle !== 'string') throw new ToolRefusal('HANDLE_NOT_FOUND', '`handle` is required')
        return await service.closeChannel(handle)
      })
    },
  }
}

/**
 * A service method that answers `ServiceOutcome`.
 *
 * The endpoint handlers establish the call scope themselves (see `sessionOf`),
 * so a refusal's code is all this has to translate.
 */
function unwrap<T>(outcome: ServiceOutcome<T>): T {
  if (!outcome.ok) throw new ToolRefusal(refusalCodeFor(outcome.code), outcome.message)
  return outcome.value
}

/**
 * Dispatch one call.
 *
 * **Never throws to the host.** Every refusal becomes the envelope's `ok: false`
 * arm, because the host would turn a throw into `internal` and lose the code the
 * page matches on.
 *
 * **The session the page named is adopted for the length of the call.** A
 * browser request has no agent and no ambient session, so the payload is the
 * only place the conversation exists; every session-bearing endpoint reads it
 * through `sessionOf` and then runs its whole body inside `withScope`, which is
 * what makes the page's answer and the framework's agree. Without that, this
 * framework authorized one conversation and the page acted as another.
 *
 * @param service - the framework.
 * @param endpoint - the endpoint name.
 * @param payload - the call's arguments.
 */
export async function dispatch(
  service: ConnectorsService,
  endpoint: string,
  payload: unknown,
): Promise<RpcAnswer> {
  const handlers = endpointsFor(service)
  const handler = handlers[endpoint]
  if (handler === undefined) {
    return { ok: false, error: { code: 'UNKNOWN_OPERATION', message: `no endpoint is named \`${endpoint}\`` } }
  }
  try {
    const body = payload === null || typeof payload !== 'object'
      ? {}
      : payload as Record<string, unknown>
    return { ok: true, value: await handler(body) }
  } catch (error) {
    if (error instanceof ToolRefusal) {
      return { ok: false, error: { code: error.code, message: error.message } }
    }
    // Anything else is this framework's own failure, and the code says so rather
    // than pretending it was the caller's mistake — `UNKNOWN_OPERATION` is the
    // code *above* this catch for an endpoint that does not exist, and reusing it
    // here made a full disk indistinguishable from a typo.
    return {
      ok: false,
      error: { code: 'INTERNAL', message: error instanceof Error ? error.message : String(error) },
    }
  }
}