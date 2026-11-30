/**
 * Walking a route: open one stream per edge, carry it to the next.
 *
 * ## What an edge is
 *
 * `(auth, ref, next, upstream?) => stream`. `ref` is what the edge enters — its
 * credential and the address to dial it at. `next` is where the bytes go, absent
 * when nothing forwards. `upstream` absent means dial from here, present means
 * open a channel inside it.
 *
 * ## Which list is walked
 *
 * A target's resources are reached either through this host and `route`, or
 * through its service and `serviceRoute` — never both. The last hop of the route
 * in play forwards to the resource; a route of zero opens the resource itself.
 *
 * ## Ownership
 *
 * **The framework opens an edge and the framework closes it.** A connector's
 * `close()` releases that channel and nothing else: it never closes an `upstream`
 * it was handed, because it did not open it. So every channel `connect` returns
 * is kept here in the order it was opened, and released in **reverse** when
 * whatever opened it settles — the open completed, the open failed halfway, an
 * operation finished, the handle expired, or the session was disposed.
 *
 * Reverse order is not a convention, it is the only order that works: the stream
 * of edge *n* is the transport edge *n+1* is running inside, so closing *n* first
 * would tear the socket out from under a channel still live on top of it.
 *
 * ## Why every await here is inside a loop
 *
 * Opening is sequential by construction — edge *n+1* is opened **inside** the
 * stream edge *n* produced, so parallelising them would mean opening them without
 * the stream that makes them work. Closing is sequential for the mirror reason.
 * The `no-await-in-loop` warnings are silenced per call site, not per file, so a
 * future `await` that is genuinely parallel becomes a fresh warning.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/walk
 */

import type { Duplex } from 'node:stream'
import type { Connector, ConnectorChannel, Endpoint, ResourceRef, RouteHop } from './types.ts'
import { ToolRefusal } from './refusal.ts'
import type { MountedConnector } from './resolve.ts'
import { hopProtocol, resolveTransport } from './resolve.ts'

/** What a roster entry tells a walk that a reference may not carry itself. */
export interface RosterEntry {
  readonly protocol?: string
  /** Where an enumeration learned to dial it. The hop's own `endpoint` wins
   *  when it has one; this is the default a caller did not have to repeat. */
  readonly endpoint?: Endpoint
  /** The container an operation on it runs in, when the enumeration named one. */
  readonly container?: string
}

/**
 * A hop's reference with the roster's cached facts filled in when it has none.
 *
 * A hop names a resource, and the address and container are the roster's
 * defaults, which a hop's own values override. Doing this once here is what keeps
 * a `targets_route` call from having to repeat what the enumeration already
 * learned — and keeps the two from drifting when the machine is rebuilt.
 */
function thisHopRef(deps: WalkDeps, holder: string, resource: ResourceRef): ResourceRef {
  const entry = deps.rosterEntry(holder, resource)
  if (entry === undefined) return resource
  const endpoint = resource.endpoint ?? entry.endpoint
  const container = resource.container ?? entry.container
  if (endpoint === undefined && container === undefined) return resource
  return {
    ...resource,
    ...(endpoint === undefined ? {} : { endpoint }),
    ...(container === undefined ? {} : { container }),
  }
}

/**
 * Whether an edge entering through this connector needs a stored credential.
 *
 * **The enrollment is what answers**, not the connector's role: `{ method:
 * 'none' }` says the system is reached by network position alone, which is
 * exactly what `aishell-dsh-direct` declares and why it has to be honoured
 * here. Every other enrollment collects a value, and the value is what opens
 * the edge.
 *
 * A connector may declare several; one that collects anything means the edge is
 * authenticated with what it collected.
 */
export function connectorNeedsCredential(connector: Connector<unknown>): boolean {
  return !connector.enrollment.some(entry => entry.method === 'none')
    || connector.enrollment.some(entry => entry.method !== 'none')
}

/** What a walk needs from the framework around it. */
export interface WalkDeps {
  readonly mounted: readonly MountedConnector[]
  /** The credential stored for one scope, or undefined when there is none. */
  readCredential(scope: { target: string; resource?: string; namespace?: string }): unknown
  /** The kind of a target by label, or undefined when it does not exist. */
  kindOf(target: string): string | undefined
  /** A roster entry, for the protocol and the cached address a hop omits. */
  rosterEntry(target: string, resource: ResourceRef): RosterEntry | undefined
  /**
   * Where a target's own service listens, from **that target's** connector.
   *
   * Not the connector that opens the last edge: an SSH hop has no idea where a
   * cluster's API server is. Nor is it given a credential here — the service
   * reads the target's own record, because deciding which record an edge is
   * authenticated with is the service's job, not the walk's (a hop's credential
   * would be the bastion's key, and the API server does not accept one).
   */
  serviceAddress(target: string): Promise<Endpoint>
}

/** The result of walking a route: the final stream and every channel behind it. */
export interface WalkedRoute {
  /** Every channel opened, in the order opened. Closed in reverse by the caller. */
  readonly opened: readonly ConnectorChannel<unknown>[]
  /** The stream the last edge produced — what a protocol connector wraps, or what
   *  `run` speaks over. */
  readonly stream: Duplex | undefined
}

/**
 * Open every channel a route needs, and stop on the first failure.
 *
 * **A failure unwinds what it opened.** The channels already live are closed in
 * reverse before the refusal propagates, because a model that retries a two-hop
 * route would otherwise leak one SSH connection per attempt — and the failure
 * that caused the retry says nothing about the connections behind it.
 *
 * **`startUpstream` is how the second walk of a `serviceRoute` begins.** A
 * private cluster's chain is two walks: the hops to its service, then one edge
 * *inside* that stream that reaches the resource, because the cluster's API
 * performs the port-forward. The second walk opens its first edge on the stream
 * the first produced, so it is handed that stream instead of dialling. Channels
 * unwound here are the ones this walk opened; the caller still owns what it
 * handed in.
 *
 * @param target - the target whose route is being walked.
 * @param route - the hops to pass through; empty means AI Shell is already
 *   inside the network and the resource is opened directly.
 * @param destination - what the last hop forwards to. For `route` this is the
 *   resource being opened; for `serviceRoute` it is the target's own service,
 *   resolved through `serviceAddress`.
 * @param reachesService - when true the final destination is the target's own
 *   service, so the last hop's `next` is a reference with the service's address
 *   filled in.
 * @param startUpstream - a stream this walk opens its first edge inside, when a
 *   previous walk produced one. Absent means dial from here.
 */
export async function walkRoute(
  deps: WalkDeps,
  target: string,
  route: readonly RouteHop[],
  destination: ResourceRef,
  reachesService: boolean,
  startUpstream?: Duplex,
): Promise<WalkedRoute> {
  const opened: ConnectorChannel<unknown>[] = []

  /** Close what this walk opened, newest first. Idempotent per channel. */
  const unwind = async (cause: unknown): Promise<never> => {
    for (let i = opened.length - 1; i >= 0; i -= 1) {
      const channel = opened[i]
      if (channel === undefined) continue
      try {
        // Teardown is ordered: this channel may be the transport the one closed
        // before it ran inside.
        // eslint-disable-next-line no-await-in-loop
        await channel.close()
      } catch {
        // A close failing must not replace the failure that caused the unwind:
        // the caller needs the reason the walk stopped, not the reason cleanup
        // was noisy.
      }
    }
    throw cause
  }

  let upstream: Duplex | undefined = startUpstream
  const lastIndex = route.length - 1

  /**
   * Where the walk stops, when a hop names the destination itself.
   *
   * **A resource that is already a hop in the route is not traversed when it is
   * the resource being opened.** `bastion` written in a target's route is how a
   * machine became a way in; asking for `bastion` afterwards means opening that
   * machine, and forwarding to itself would build a chain that enters a host and
   * tells it to forward to its own address — the last edge produces a forwarded
   * channel, so the destination ends up with a pipe instead of a session.
   *
   * Measured: a target with `route: [{ resource: { kind: 'ecs', id: 'bastion' } }]`
   * and then `connect('hw-prod', { kind: 'ecs', id: 'bastion' })` walked one hop
   * whose `next` was itself.
   *
   * **The first such hop ends the walk**, because the hops after it lead
   * somewhere the caller did not ask for. A `serviceRoute` is exempt: its
   * destination is the target's own service, which no hop names.
   */
  const stopAt = reachesService
    ? -1
    : route.findIndex(hop => hop !== undefined && hop.resource.id === destination.id
      && hop.resource.kind === destination.kind
      && hop.resource.namespace === destination.namespace)
  const last = stopAt >= 0 ? stopAt : lastIndex

  try {
    // **The walk ends at the hop that is the destination**, not at the end of
    // the list: the hops behind it lead somewhere the caller did not name.
    for (let i = 0; i <= last; i += 1) {
      const hop = route[i]
      if (hop === undefined) continue

      const holder = hop.target ?? target
      const kind = deps.kindOf(holder)
      const entry = deps.rosterEntry(holder, hop.resource)
      const protocol = hopProtocol(hop, () => entry)
      // **The hop is the entry, with the roster's address filled in.** A
      // route hop carries the resource, the protocol, and — when the hop wants a
      // public address rather than the private one an enumeration cached — an
      // overriding `endpoint`. Without the fill-in the transport receives a bare
      // `{ kind, id }` and refuses `NO_ENDPOINT` — which is the standard way a
      // private database is reached: enumerate it, then hop through a bastion.
      const ref: ResourceRef = thisHopRef(deps, holder, hop.resource)
      const lookup = resolveTransport(hop, kind, protocol, deps.mounted)
      if (!lookup.ok) throw new ToolRefusal(lookup.code, lookup.message)

      // The credential is the one filed under the resource this edge enters, and
      // the target's when the resource has none of its own.
      //
      // **A connector that declared `{ method: 'none' }` needs none.** A
      // credential is read only when the enrollment asks for one. This connector
      // reaches its system by network position alone, so demanding one refuses
      // the case the fallback transport exists for — and the remedy a
      // `NO_CREDENTIAL` names cannot help, because a protocol is what selects a
      // form and this kind declares none.
      //
      // **Which clause found the connector decides what the edge enters**, the
      // same rule the zero-hop edge follows. A hop written as the pod itself is
      // resolved by the *holder* clause: the cluster port-forwards to it, and the
      // pod's password is what the protocol connector gets, never the transport.
      // Reading the resource's credential for a `holder` hop hands that password
      // to the Kubernetes connector as if it were a kubeconfig, which it refuses
      // as a document it cannot read.
      const auth = !connectorNeedsCredential(lookup.connector)
        ? ({} as unknown)
        : lookup.by === 'declared'
          ? deps.readCredential({
            target: holder,
            resource: hop.resource.id,
            ...(hop.resource.namespace === undefined ? {} : { namespace: hop.resource.namespace }),
          }) ?? deps.readCredential({ target: holder })
          : deps.readCredential({ target: holder })
      // Refused here rather than inside the connector: a hop with no credential
      // would fail as the system's own authentication error — "all configured
      // methods failed" — which says nothing about the fact a person can fix. The
      // message names the hop and the tool that opens its form.
      if (auth === undefined) {
        throw new ToolRefusal(
          'NO_CREDENTIAL',
          `\`${holder}\` cannot enter \`${hop.resource.kind}/${hop.resource.id}\`: no credential is stored for it. `
          + 'Call `aishell__resource_credential` for it so the person can add one, then retry.',
        )
      }

      // Where this edge sends its bytes: the next hop, or — on the last hop — the
      // destination. A `serviceRoute`'s last destination needs the service's
      // address, which only the connector can answer.
      //
      // **A hop that is the destination carries no `next`.** The same hop would
      // otherwise forward to itself. That is the one shape a connector reads as
      // "this host *is* the channel" rather than "carry these bytes onward".
      let next: ResourceRef | undefined
      if (i < last) {
        const following = route[i + 1]
        next = following === undefined ? destination : thisHopRef(deps, following.target ?? target, following.resource)
      } else if (i === last && stopAt >= 0) {
        next = undefined
      } else if (reachesService) {
        // The last hop cannot be built until its destination is known. It is
        // the **target's own** service, so its address comes from that
        // target's connector and credential — `destination.id` is the target's
        // label here, because a `serviceRoute` is walked with the target as its
        // destination.
        // eslint-disable-next-line no-await-in-loop
        const address = await deps.serviceAddress(destination.id)
        if (address === undefined) {
          throw new ToolRefusal(
            'NO_ENDPOINT',
            `this target's service has no address: its connector declares \`serviceAddress\` but answers none. `
            + 'Check that credential.',
          )
        }
        next = { ...destination, endpoint: address }
      } else {
        next = destination
      }

      // Edge n+1 opens inside the stream edge n produced; the chain is the point.
      // eslint-disable-next-line no-await-in-loop
      const channel = await lookup.connector.connect!(auth, ref, next, upstream)
      opened.push(channel)
      upstream = channel.stream
    }

    // A route of zero has no hop to open, so the resource itself is the edge:
    // one `connect` with no `next`. Without this the commonest case — a
    // database AI Shell can dial — would resolve to no channel at all, and a
    // protocol connector would be handed an undefined stream.
    //
    // **It opens inside `upstream` when one was handed in.** That is the second
    // walk of a private cluster's chain: the cluster's port-forward runs inside
    // the stream that already reaches its API server. Passing
    // `undefined` there would make it dial from here, which is the one thing a
    // private API server does not answer.
    if (route.length === 0) {
      const holder = target
      const entry = deps.rosterEntry(holder, destination)
      const ref = thisHopRef(deps, holder, destination)
      const lookup = resolveTransport(
        { resource: destination },
        deps.kindOf(holder),
        entry?.protocol,
        deps.mounted,
      )
      if (!lookup.ok) throw new ToolRefusal(lookup.code, lookup.message)

      /**
       * **Which credential opens this edge is decided by the clause that found
       * the connector**, and the two clauses mean different things about what the
       * edge enters.
       *
       * `declared` — the connector is here because the resource is, or says it
       * speaks the resource's protocol. An ECS reached with `ssh` is a machine to
       * log in to, and its own key is what does it. A cluster named by the cloud's
       * `connectFor` is the same: the cloud issues a kubeconfig for it, filed
       * under the cluster.
       *
       * `holder` — the connector is here because it serves the *target* holding
       * the resource. That is a pod, which has no address and no transport of its
       * own: the cluster port-forwards to it, and the cluster's kubeconfig is what
       * makes the port-forward work. `direct` dialling a bare address is the same
       * shape — the address is the target's, and the target is what is reached.
       *
       * Reading the resource's credential for a `holder` edge is the fault this
       * distinction prevents: a Redis password stored under a pod reaches the
       * cluster's connector as though it were a kubeconfig, and the cluster
       * refuses a document it cannot read.
       */
      const scope = lookup.by === 'declared'
        ? {
          target: holder,
          resource: destination.id,
          ...(destination.namespace === undefined ? {} : { namespace: destination.namespace }),
        }
        : { target: holder }
      const auth = connectorNeedsCredential(lookup.connector)
        ? deps.readCredential(scope) ?? (lookup.by === 'declared' ? deps.readCredential({ target: holder }) : undefined)
        : ({} as unknown)
      if (auth === undefined) {
        throw new ToolRefusal(
          'NO_CREDENTIAL',
          lookup.by === 'declared'
            ? `\`${holder}\` cannot enter \`${destination.kind}/${destination.id}\`: no credential is stored for it. `
              + 'Call `aishell__resource_credential` for it so the person can add one, then retry.'
            : `\`${holder}\` cannot enter \`${destination.kind}/${destination.id}\`: no credential is stored for `
              + `\`${holder}\` itself. Call \`aishell__target_credential\` so the person can add one, then retry.`,
        )
      }

      const channel = await lookup.connector.connect!(auth, ref, undefined, upstream)
      opened.push(channel)
      upstream = channel.stream
    }
  } catch (error) {
    return unwind(error)
  }

  return { opened, stream: upstream }
}

/**
 * Close a walked route's channels, newest first.
 *
 * The caller runs this when whatever opened the route settles — an operation
 * finished, a handle closed, a session was disposed. It never throws: a cleanup
 * failure must not turn a completed operation into a failed one.
 */
export async function closeWalked(opened: readonly ConnectorChannel<unknown>[]): Promise<void> {
  for (let i = opened.length - 1; i >= 0; i -= 1) {
    const channel = opened[i]
    if (channel === undefined) continue
    try {
      // Closing is reverse-ordered for the same reason opening is forward-ordered.
      // eslint-disable-next-line no-await-in-loop
      await channel.close()
    } catch {
      // See `unwind`: cleanup noise is not the caller's failure.
    }
  }
}