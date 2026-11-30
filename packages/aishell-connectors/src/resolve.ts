/**
 * Which connector opens one edge, and why the answer is ordered the way it is.
 *
 * ## The clauses, and their order
 *
 * 1. a connector that names **this resource's kind** as one it can open an edge
 *    to, through `connectFor`
 * 2. the connector serving the kind of the **target that holds the hop**, when it
 *    offers `connect`
 * 3. a connector whose `protocol` is the hop's, when it offers `connect`
 * 4. the fallback transport, when the hop's resource has a host to dial
 *
 * ## Why the resource's kind is asked first
 *
 * **A target's kind says how to reach its API, not what listens behind it.** A
 * cloud account is reached by signing an HTTPS request; the cluster inside the
 * account is reached with a kubeconfig, and the machine inside it with SSH.
 * Those answer to different connectors, and which one applies is a fact about
 * the resource.
 *
 * **A resource kind is unique across every connector**, so the name alone decides
 * — the same rule that makes `huaweicloud_compute_instance` and
 * `kubernetes_pod` different types rather than one type in two contexts. A
 * connector names the kinds it opens in `connectFor`; a cloud that enters the
 * clusters it owns files their pods as `huaweicloud-cce-pod`, and a Kubernetes
 * target files its own as `pod`. Neither lookup consults the holder.
 *
 * ## Why the holder's kind is still asked
 *
 * It is what makes a pod reachable in a cluster that is itself the target: the
 * cluster's connector opens the port-forward, and it declared no `connectFor`
 * because every resource it holds is one it can reach. A connector that opens
 * edges for its own kind says so by declaring none.
 *
 * ## Why the third clause is what makes an ECS a hop
 *
 * An ECS is enumerated with no protocol — the cloud knows it is a machine and not
 * what speaks on it — so the person writing the route names `ssh` on the hop, and
 * the lookup finds that connector by name.
 *
 * ## Why `connect` is required on the third clause too
 *
 * A protocol connector declares `protocol: 'mysql'` and implements only
 * `connectStream`. A clause matching on the protocol alone would hand it an edge
 * to open, and it would fail in a way that looks like a broken route rather than
 * a wrong lookup. The field says what the connector speaks; `connect` says
 * whether it can carry an edge.
 *
 * ## Why the clauses are ordered rather than checked up front
 *
 * Every clause is a **fall-through, never a refusal**. A connector that cannot
 * serve a hop answers nothing, and the lookup keeps walking; a design that
 * answered `NO_TRANSPORT` at the first miss would refuse every cloud target
 * before the bastion in its route was ever considered.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/resolve
 */

import type {
  ConfigField,
  Connector,
  ConnectorSummary,
  EnrollmentSummary,
  LocalizedText,
  ResourceRef,
  RouteHop,
  SchemasterySchema,
} from './types.ts'
import type { ToolRefusalCode } from './refusal.ts'

/** One mounted connector and the id it registered under. */
export interface MountedConnector {
  readonly id: string
  readonly connector: Connector<unknown>
}

/**
 * What a transport lookup found, or why it found nothing.
 *
 * A resolver returns the reason rather than throwing, so the gate can decide
 * whether a not-found is a refusal or a fall-through it should keep walking.
 *
 * ## Why the clause is reported
 *
 * **The clause a connector was found by is a fact about what the edge enters,
 * and the credential follows from it.** A resource whose own kind names a
 * connector (`connectFor`) is a system reached in its own right: the cloud
 * issues a kubeconfig for the cluster, and that document is what opens it. A
 * resource reached through the kind of the target holding it is not — a pod has
 * no address and no transport of its own, so the cluster opens a port-forward to
 * it, and the cluster's credential is what makes that work.
 *
 * The clause has to be reported because an answer that says only *which*
 * connector leaves the caller to guess *why*, and the guess is not neutral: a
 * zero-hop edge to a pod would read the pod's Redis password and hand it to the
 * cluster connector, which wants a kubeconfig.
 */
export type TransportLookup =
  | {
    readonly ok: true
    readonly mounted: MountedConnector
    readonly connector: Connector<unknown>
    /**
     * Which clause found it.
     *
     * `declared` — the connector named this resource's kind in `connectFor`, or
     *   speaks the hop's protocol: the resource is a system reached in its own
     *   right, and its own credential is what opens the edge.
     * `holder` — the connector serves the kind of the target holding it, or is
     *   the fallback that dials a bare address: the resource is something its
     *   holder reaches, and the holder's credential is what opens the edge.
     */
    readonly by: 'declared' | 'holder'
  }
  | { readonly ok: false; readonly code: ToolRefusalCode; readonly message: string }

/**
 * The protocol a hop speaks.
 *
 * The hop's own field wins, because that is the person's decision at write time;
 * the roster entry is what an enumeration filed. Absent from both is
 * `route-protocol`, which `setRoute` refuses when the route is written — so a
 * hop reaching connect without one was written before that check existed, or the
 * roster lost its entry.
 */
export function hopProtocol(
  hop: RouteHop,
  roster: (ref: ResourceRef) => { readonly protocol?: string } | undefined,
): string | undefined {
  return hop.protocol ?? roster(hop.resource)?.protocol
}

/**
 * Resolve one edge's transport.
 *
 * @param hop - the hop being opened.
 * @param holdersKind - the kind of the target holding the hop; clauses 1 and 2
 *   match on it. Absent when that target cannot be resolved, which makes both
 *   fall through.
 * @param protocol - the hop's protocol, already resolved through {@link hopProtocol}.
 * @param mounted - every connector mounted right now.
 */
export function resolveTransport(
  hop: RouteHop,
  holdersKind: string | undefined,
  protocol: string | undefined,
  mounted: readonly MountedConnector[],
): TransportLookup {
  // 1. The connector that named this resource's kind as one it opens.
  //
  //    **Global, and by the name alone.** A resource kind is unique across every
  //    connector, which is what lets a name resolve without asking which target
  //    listed it: a cloud files the pods inside its clusters as
  //    `huaweicloud-cce-pod` and a Kubernetes target files its own as `pod`, so
  //    each name means one thing wherever it appears.
  const byResource = mounted.find(
    m => m.connector.connect !== undefined && m.connector.connectFor?.includes(hop.resource.kind) === true,
  )
  if (byResource !== undefined) return { ok: true, mounted: byResource, connector: byResource.connector, by: 'declared' }

  // 2. The connector serving the kind of the target holding the hop, when it
  //    declared no `connectFor` — a target whose own connector reaches
  //    everything it holds, such as a cluster and its pods.
  if (holdersKind !== undefined) {
    const byKind = mounted.find(
      m => m.connector.kind === holdersKind
        && m.connector.connect !== undefined
        && m.connector.connectFor === undefined,
    )
    if (byKind !== undefined) return { ok: true, mounted: byKind, connector: byKind.connector, by: 'holder' }
  }

  // 3. A connector whose protocol is the hop's, and that can open an edge.
  if (protocol !== undefined) {
    const byProtocol = mounted.find(m => m.connector.protocol === protocol && m.connector.connect !== undefined)
    if (byProtocol !== undefined) return { ok: true, mounted: byProtocol, connector: byProtocol.connector, by: 'declared' }
  }

  // 4. The fallback, when there is an address to dial.
  if (hop.resource.endpoint?.host !== undefined) {
    const fallback = mounted.find(m => m.connector.protocol === 'tcp' && m.connector.kind === undefined)
    if (fallback !== undefined) return { ok: true, mounted: fallback, connector: fallback.connector, by: 'holder' }
  }

  const named = `${hop.resource.kind}/${hop.resource.id}`
  return {
    ok: false,
    code: 'NO_TRANSPORT',
    message: protocol === undefined
      ? `${named} cannot be entered: no connector here opens a connection to it, and its protocol is not recorded. `
        + 'Set the route again and say what speaks on that hop.'
      : `${named} cannot be entered: no connector here opens a connection to it, and it has no address to dial. `
        + `Install the connector for \`${protocol}\`, or give that hop an address.`,
  }
}

/**
 * The roles a connector holds, derived from what it implements.
 *
 * Derived rather than declared beside the methods, because a connector that
 * declared "protocol" and then implemented `connect` would be two answers to one
 * question.
 */
export function rolesOf(connector: Connector<unknown>): ConnectorSummary['roles'] {
  const roles: ConnectorSummary['roles'][number][] = []
  if (connector.kind !== undefined) roles.push('target')
  if (connector.connect !== undefined) roles.push('transport')
  if (connector.connectStream !== undefined) roles.push('protocol')
  if (connector.identify !== undefined) roles.push('identify')
  return roles
}

/** Summarize one mounted connector for the configuration page. */
/**
 * One enrollment, as it crosses the wire.
 *
 * `discover` loses its scanner and `issued` loses its issuer: those are
 * functions over the environment, and a list that shipped one would be a
 * declaration a surface cannot serialize and an ability it cannot use. Running
 * either is a call of its own — `discover(kind)`, and the credential step —
 * which is what lets a page draw the ways to add a target without holding a
 * function.
 */
function enrollmentSummary(enrollment: Connector<unknown>['enrollment'][number]): EnrollmentSummary {
  switch (enrollment.method) {
    case 'oauth':
      return {
        method: 'oauth',
        issuer: enrollment.issuer,
        clientId: enrollment.clientId,
        scopes: enrollment.scopes,
        flow: enrollment.flow,
      }
    case 'form':
      return {
        method: 'form',
        schema: enrollment.schema,
        // Spread rather than assigned: `exactOptionalPropertyTypes` treats an
        // explicit `undefined` as a different shape from an absent key.
        ...(enrollment.hidesWhen === undefined ? {} : { hidesWhen: enrollment.hidesWhen }),
      }
    case 'discover':
      return { method: 'discover' }
    case 'issued':
      // **The issuer is a function over the resource, so the wire keeps the fact
      // and drops the ability** — the same rule `discover` follows. The kind is
      // the fact: a surface decides whether to offer the control from it, and a
      // row that could not see one offered it for every resource without a
      // protocol.
      return { method: 'issued', kind: enrollment.kind }
    case 'none':
      return { method: 'none' }
  }
}

export function summarize({ id, connector }: MountedConnector): ConnectorSummary {
  // `exactOptionalPropertyTypes` is on: an optional property may be absent but
  // never explicitly `undefined`. Spreading only the members that exist keeps
  // "this connector has no kind" and "it has one" distinguishable to a reader of
  // the type, without a cast.
  return {
    id,
    ...(connector.kind === undefined ? {} : { kind: connector.kind }),
    ...(connector.protocol === undefined ? {} : { protocol: connector.protocol }),
    label: connector.label,
    icon: connector.icon,
    enrollment: connector.enrollment.map(enrollmentSummary),
    ...(connector.config === undefined ? {} : { configSchema: connector.config.schema }),
    roles: rolesOf(connector),
  }
}

/**
 * The settings a serialized config schema declares, keyed for a caller.
 *
 * **The host half reads the envelope itself**, because a model-facing list
 * cannot rehydrate one: `configSchema` is `{ uid, refs }`, which a form rebuilds
 * and a caller reading JSON cannot. In that envelope the root's own node sits at
 * `refs[uid]`, its `dict` maps each setting's name to a `refs` index, and the
 * node that index names carries the `meta` a setting is described by.
 *
 * A nested object is skipped: a setting is a scalar, and a connector that
 * declared a subtree is declaring a shape a single `config` object cannot name.
 *
 * @param schema - the connector's serialized config schema.
 * @returns its settings, or none when the schema is not an object.
 */
export function configFieldsOf(schema: SchemasterySchema | undefined): readonly ConfigField[] {
  if (schema === undefined) return []
  const refs = (schema as { refs?: Record<string, unknown> }).refs
  const uid = (schema as { uid?: unknown }).uid
  if (refs === undefined || typeof uid !== 'number') return []
  const root = refs[String(uid)] as { type?: string; dict?: Record<string, unknown> } | undefined
  const dict = root?.type === 'object' ? root.dict : undefined
  if (dict === undefined) return []

  const fields: ConfigField[] = []
  for (const [key, index] of Object.entries(dict)) {
    if (typeof index !== 'number') continue
    const node = refs[String(index)] as
      | { type?: string; meta?: { description?: unknown; required?: boolean; comment?: unknown } }
      | undefined
    if (node === undefined || node.type === 'object') continue
    // **`description` first, `comment` second.** A connector writes the sentence
    // it wants read on `description`; `comment` exists because a form draws it
    // as the field's own name, and a schema that declared only that still has a
    // sentence worth carrying. Either may be a translated dictionary.
    const text = node.meta?.description ?? node.meta?.comment
    fields.push({
      key,
      ...(isLocalizedText(text) ? { description: text } : {}),
      // **Required only when the schema says so.** A setting a connector accepts
      // without demanding is one a target can be configured without.
      required: node.meta?.required === true,
    })
  }
  return fields
}

/**
 * Whether a schema's text is a `LocalizedText` a caller can be shown.
 *
 * **`en` is the test, not "some dictionary".** `LocalizedText` is
 * `{ en: string; zh?: string }` — English is the seat every other language
 * falls back to, and the host's `resolveText` reads it as one. A schema that
 * wrote only `{ zh: … }` is not that shape, and reporting it as one would be a
 * cast that lies: the resolver would find no `en` to fall back on and the
 * sentence would arrive empty.
 *
 * A plain non-empty string is accepted because every reader of this type
 * tolerates the verbatim form, which is what a connector writing one language
 * produces.
 *
 * @param value - what the schema's `meta` held.
 * @returns whether it can be carried as `description`.
 */
function isLocalizedText(value: unknown): value is LocalizedText {
  if (typeof value === 'string') return value !== ''
  if (typeof value !== 'object' || value === null) return false
  const raw = value as { en?: unknown; zh?: unknown }
  if (typeof raw.en !== 'string' || raw.en === '') return false
  // `zh` is optional; when present it has to be a sentence too.
  return raw.zh === undefined || typeof raw.zh === 'string'
}
