/**
 * Kubernetes as an operations target.
 *
 * ## Two roles, and they are genuinely two
 *
 * A cluster is a **target kind**: a person configures one with a kubeconfig, and
 * it answers `list_pods`, `get`, `logs`, `apply` and `delete`. It is also a
 * **transport**: it opens a stream to one pod's port through the cluster API.
 *
 * That combination is what makes a private cluster work. Its API server sits
 * inside a network AI Shell cannot dial, so `serviceRoute` reaches it
 * through a bastion first, and the transport port-forwards **inside that
 * stream** rather than dialling from here.
 *
 * ## What a pod's protocol is
 *
 * Nothing a cluster can tell you. `containerPort` is informational in the
 * Kubernetes API — it declares no routing rule and no protocol — so `list_pods`
 * reports a pod's ports and **no protocol**. A pod's protocol is supplied when a
 * person makes it reachable, exactly as an ECS's is.
 *
 * @module @huaweidevtools/aishell-dsh-kubernetes
 */

import { Duplex, PassThrough } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import * as k8s from '@kubernetes/client-node'
import z from '@deepseek-ai/schemastery'
import type {
  Connector,
  ConnectorChannel,
  Endpoint,
  Enrollment,
  OpSpec,
  ParseResult,
  ProbeResult,
  ResourceRecord,
  ResourceRef,
  RunContext,
} from '@huaweidevtools/aishell-dsh-connectors'
import { ToolRefusal } from '@huaweidevtools/aishell-dsh-connectors'
import { CancellableHttpLibrary, portForwardHandler, serverOf, tunnelMiddleware } from './tunnel.ts'
import { wrapHttpLibrary } from '@kubernetes/client-node'

/**
 * How long one credential probe may wait before the cluster counts as unanswered.
 *
 * **The deadline is this module's, not the library's.** The direct path's HTTP
 * library takes no signal, so a cluster at an address that silently drops
 * packets leaves the request open until the socket gives up — minutes, during
 * which the row reads as busy for a question nobody can cancel. Ten seconds is
 * longer than a healthy `list pods` and short enough that the row settles while
 * the person is still looking at it.
 */
const PROBE_TIMEOUT_MS = 10_000

/**
 * A promise that never settles, used to bound a call the library will not cancel.
 *
 * The rejection is `unknown` at the call site — nothing was learned about the
 * credential, only that the cluster did not answer — and the timer is unref'd so
 * a host is not kept alive by a probe that has already been forgotten.
 */
function deadline(): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`the cluster did not answer within ${String(PROBE_TIMEOUT_MS)} ms`))
    }, PROBE_TIMEOUT_MS)
    timer.unref?.()
  })
}

/** What a person supplies: a kubeconfig, and which context in it. */
export interface KubeAuth {
  readonly kubeconfig: string
  readonly context?: string
}

const ENROLLMENT: readonly Enrollment[] = [{
  method: 'form',
  // Built with schemastery and serialized: two packages read this shape, and the
  // serializer is what produces the envelope both expect.
  schema: z.object({
    // **`multiline` is a rendering fact the schema has to carry.** A kubeconfig
    // is YAML, and YAML is line breaks: a single-line `<input>` drops them as it
    // takes the paste, so the document arrives as one long line and fails to
    // parse with "bad indentation of a mapping entry". The credential form reads
    // this flag and draws a textarea instead.
    kubeconfig: z.string().required().role('secret', { multiline: true })
      // **A label, not a sentence.** `description` is the only member that can
      // carry a translation, so it is the field's name on screen; a sentence
      // here would be drawn above the textarea as the field's name, and nothing
      // under it. The form shows a name and nothing else.
      .extra('description', { en: 'kubeconfig', zh: 'kubeconfig' }),
    context: z.string()
      .extra('description', { en: 'context', zh: 'context' }),
  }).toJSON(),
}]

/** Read a kubeconfig into a client, bound to one context. */
function clientFor(auth: KubeAuth): k8s.KubeConfig {
  const kc = new k8s.KubeConfig()
  kc.loadFromString(auth.kubeconfig)
  if (auth.context !== undefined) kc.setCurrentContext(auth.context)
  return kc
}

/** The operations a cluster offers on the target itself. */
const TARGET_OPS: readonly OpSpec[] = [
  {
    name: 'list_pods',
    description: 'List pods in one namespace, with the ports their containers declare.',
    readOnly: true,
    runsOn: 'target',
    args: {
      type: 'object',
      additionalProperties: false,
      properties: {
        namespace: { type: 'string', required: true },
        labelSelector: { type: 'string' },
      },
    },
    output: { type: 'json' },
  },
  {
    name: 'get',
    description: 'Read one object, named by a manifest that identifies it.',
    readOnly: true,
    runsOn: 'target',
    args: {
      type: 'object',
      additionalProperties: false,
      properties: { manifest: { type: 'string', description: 'YAML naming the object: apiVersion, kind, metadata.name.', required: true } },
    },
    output: { type: 'json' },
  },
  {
    name: 'logs',
    description: 'Read a pod container’s recent log output.',
    readOnly: true,
    runsOn: 'target',
    args: {
      type: 'object',
      additionalProperties: false,
      properties: {
        namespace: { type: 'string', required: true },
        pod: { type: 'string', required: true },
        container: { type: 'string' },
        tailLines: { type: 'integer', enum: [50, 100, 500] },
      },
    },
    output: { type: 'json' },
  },
  {
    name: 'apply',
    description: 'Apply one manifest, creating or updating it.',
    readOnly: false,
    runsOn: 'target',
    // **The object, and the manifest that will write it.** A `kind` and a name
    // are what a person recognises the target of the change by; the manifest is
    // what actually lands, and the second is what a person reads when the first
    // is not enough.
    args: {
      type: 'object',
      additionalProperties: false,
      properties: { manifest: { type: 'string', description: 'The manifest as YAML.', required: true } },
    },
    output: { type: 'json' },
  },
  {
    name: 'delete',
    description: 'Delete one object, named by a manifest that identifies it.',
    readOnly: false,
    runsOn: 'target',
    args: {
      type: 'object',
      additionalProperties: false,
      properties: { manifest: { type: 'string', description: 'YAML naming the object: apiVersion, kind, metadata.name.', required: true } },
    },
    output: { type: 'json' },
  },
]

/**
 * The cluster's own configuration, wired to the tunnel when there is one.
 *
 * A `serviceRoute` hands a stream that already reaches the API server, so the
 * generated client's REST calls must travel over it instead of dialling. The
 * middleware runs after the kubeconfig authenticated and set its own agent, which
 * is why it replaces one rather than configuring it.
 */
export function configurationFor(kc: k8s.KubeConfig, upstream?: Duplex, signal?: AbortSignal): k8s.Configuration {
  const server = serverOf(kc)
  const baseServer = new k8s.ServerConfiguration(kc.getCurrentCluster()?.server ?? '', {})
  if (upstream === undefined) {
    // Direct dial: the client's own agent and its own HTTP library, where a
    // cancel reaches nothing because the library takes no signal either way.
    return k8s.createConfiguration({ baseServer, authMethods: { default: kc } })
  }
  return k8s.createConfiguration({
    baseServer,
    authMethods: { default: kc },
    promiseMiddleware: [tunnelMiddleware(upstream, server)],
    // **The tunnel always brings its own HTTP layer.** It is where a request's
    // failure learns the URL and method it belonged to — a discovery call and the
    // read after it travel one stream, and an error that names neither leaves a
    // caller unable to tell a refused kind from a dropped connection. The
    // caller's signal rides along when there is one, and is absent otherwise.
    httpApi: wrapHttpLibrary(new CancellableHttpLibrary(signal)),
  })
}

export const kubernetesConnector: Connector<KubeAuth> = {
  kind: 'kubernetes',
  label: { en: 'Kubernetes', zh: 'Kubernetes' },
  // **A helm, drawn from strokes rather than lifted from the project's mark.** A
  // wheel with spokes says "a cluster steers these" without reproducing an asset
  // this repository does not own.
  icon: {
    paths: [
      'M8 1.9a6.1 6.1 0 1 0 0 12.2A6.1 6.1 0 0 0 8 1.9Z',
      'M8 1.9v12.2M1.9 8h12.2M3.6 3.6l8.8 8.8M12.4 3.6l-8.8 8.8',
    ],
    description: { en: 'Kubernetes', zh: 'Kubernetes' },
  },
  enrollment: ENROLLMENT,

  parse(value: unknown): ParseResult<KubeAuth> {
    const raw = value as { kubeconfig?: unknown; context?: unknown }
    if (typeof raw.kubeconfig !== 'string' || raw.kubeconfig.trim() === '') {
      return { ok: false, error: 'a kubeconfig is required' }
    }
    // Read once here so a kubeconfig that cannot be parsed fails at the form
    // rather than on the first call, where the message would say nothing about
    // why.
    try {
      const kc = new k8s.KubeConfig()
      kc.loadFromString(raw.kubeconfig)
      if (kc.getCurrentCluster() === null) return { ok: false, error: 'this kubeconfig names no cluster' }
    } catch (error) {
      return {
        ok: false,
        error: `this kubeconfig could not be read: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
    return {
      ok: true,
      auth: {
        kubeconfig: raw.kubeconfig,
        ...(typeof raw.context === 'string' && raw.context !== '' ? { context: raw.context } : {}),
      },
    }
  },

  describe(auth: KubeAuth) {
    const kc = clientFor(auth)
    const name = kc.getCurrentCluster()?.name ?? 'unknown'
    return {
      method: 'kubeconfig',
      label: { en: 'Kubeconfig' },
      // **A kubeconfig names both facts itself.** The cluster is the id — it is
      // what a person picks out — and the qualified name with its context is the
      // identity, because one cluster reached through two contexts is two ways
      // in. Neither is material.
      identity: {
        id: name,
        name: auth.context === undefined ? name : `${name} (${auth.context})`,
      },
    }
  },

  /**
   * Where this cluster's API server listens.
   *
   * Read from the kubeconfig, which is the only place that holds it. A `serviceRoute`
   * therefore needs nothing stored beside the credential.
   */
  async serviceAddress(auth: KubeAuth): Promise<Endpoint> {
    try {
      const { host, port } = serverOf(clientFor(auth))
      return { host, port }
    } catch (error) {
      // The code says exactly what happened — the service exists and
      // AI Shell has no address for it — and it runs before any edge opens, so
      // there is no live pipe to unwind.
      throw new ToolRefusal('NO_ENDPOINT', error instanceof Error ? error.message : String(error))
    }
  },

  /**
   * Whether this kubeconfig reaches its cluster.
   *
   * **One read answers the whole question.** Listing the default namespace's
   * pods is a single API call that proves the address, the TLS trust and the
   * credential together, and it is the same call the connector's `list_pods`
   * makes — so a target shown as verified is a target whose documented
   * operation works. `limit: 1` keeps the answer small; the listing is a probe,
   * not an inventory, and nothing here reads what it returned.
   *
   * **The name reported back is the cluster's own**, read from the kubeconfig.
   * `describe` composes the same value, and a probe that omitted it would leave
   * the row naming this cluster without the check behind that name.
   *
   * @param auth - the stored kubeconfig.
   * @param upstream - the stream a `serviceRoute` walked to this cluster's API
   *   server, when the target has one.
   * @returns verified with the cluster's name, or the reason it could not be
   *   reached.
   */
  async probe(auth: KubeAuth, upstream?: Duplex): Promise<ProbeResult> {
    const checkedAt = Date.now()
    let kc: k8s.KubeConfig
    try {
      kc = clientFor(auth)
    } catch (error) {
      // The value was filed but is not a document: there is no cluster to ask,
      // and the credential is what is wrong.
      return {
        outcome: 'rejected',
        reason: `this kubeconfig could not be read: ${error instanceof Error ? error.message : String(error)}`,
        checkedAt,
      }
    }
    const name = kc.getCurrentCluster()?.name
    try {
      // **The same client `run` uses, over the same tunnel.** A private
      // cluster's API server answers only from inside its network, and
      // `configurationFor` is what sends the request through the stream the
      // framework walked.
      const core = new k8s.CoreV1Api(configurationFor(kc, upstream))
      await Promise.race([core.listNamespacedPod({ namespace: 'default', limit: 1 }), deadline()])
      return {
        outcome: 'verified',
        checkedAt,
        ...(name === undefined ? {} : { identity: { name } }),
      }
    } catch (error) {
      // **A refused credential and an unreachable server are different answers**,
      // and only the HTTP status tells them apart: 401 and 403 mean the cluster
      // was asked and said no, which a person fixes by replacing the kubeconfig.
      // Anything else — a dead address, a TLS mismatch, this probe's own deadline
      // — means the cluster could not be asked at all, and replacing the
      // credential would not help.
      const status = (error as { readonly response?: { readonly statusCode?: number } }).response?.statusCode
      const refused = status === 401 || status === 403
      return {
        outcome: refused ? 'rejected' : 'unknown',
        reason: refused
          ? `this cluster refused the kubeconfig (HTTP ${String(status)})`
          : (error instanceof Error ? error.message : String(error)),
        checkedAt,
      }
    }
  },

  targetOps: TARGET_OPS,

  async run(auth: KubeAuth, op: string, args: unknown, context: RunContext, upstream?: Duplex) {
    // **The call's cancellation reaches the request.** Discarding it would make a
    // person's cancel change nothing: the request would keep waiting on the API
    // server, and the row would read as running after they stopped it.
    return await runClusterOperation(configurationFor(clientFor(auth), upstream, context.signal), op, args)
  },

  /**
   * Open a port-forward to `ref`'s pod and port.
   *
   * `next` is absent: a port-forward has nowhere to forward on, so a cluster ends
   * a route and never sits in the middle of one.
   */
  async connect(
    auth: KubeAuth,
    ref: ResourceRef,
    _next: ResourceRef | undefined,
    upstream?: Duplex,
  ): Promise<ConnectorChannel<KubeAuth>> {
    return await openPortForward(clientFor(auth), ref, upstream)
  },
}

/**
 * Run one operation against a cluster, through a client configuration.
 *
 * **Exported so a caller holding a kubeconfig can run the same operations.** A
 * cluster the cloud lists is entered with a kubeconfig the cloud issues, and the
 * operations inside it are this package's: reading pods, reading a log, applying
 * a manifest. Those are facts about Kubernetes rather than about how a person
 * obtained the credential, so they live in one place and both paths call it.
 *
 * @param config - a client configuration bound to the cluster.
 * @param op - the operation's name.
 * @param args - its arguments, as the model gave them.
 */
export async function runClusterOperation(
  config: k8s.Configuration,
  op: string,
  args: unknown,
): Promise<unknown> {
  // **A call may arrive with no arguments.** Normalised here so a missing object
  // answers the operation's own refusal rather than a property error on the first
  // read.
  const typed: Record<string, unknown> =
    typeof args === 'object' && args !== null ? args as Record<string, unknown> : {}
  switch (op) {
    case 'list_pods':
      return await listPods(config, typed.namespace as string,
        typeof typed.labelSelector === 'string' ? typed.labelSelector : undefined)
    case 'logs': {
      const core = new k8s.CoreV1Api(config)
      const log = await core.readNamespacedPodLog({
        namespace: typed.namespace as string,
        name: typed.pod as string,
        ...(typed.container === undefined ? {} : { container: typed.container as string }),
        ...(typed.tailLines === undefined ? {} : { tailLines: typed.tailLines as number }),
      })
      return { log }
    }
    case 'apply':
      return await applyManifest(config, String(typed.manifest))
    case 'delete':
      return await deleteObject(config, String(typed.manifest))
    case 'get':
      return await readObject(config, String(typed.manifest))
    default:
      throw new ToolRefusal('UNKNOWN_OPERATION', `this cluster does not offer \`${op}\``)
  }
}

/**
 * The pods one namespace holds, as the roster takes them.
 *
 * **Exported for a caller that holds a kubeconfig rather than a form's answer.**
 * A cluster the cloud lists is an entry in the account's roster, and the pods
 * inside it are the next level of the same roster: entering the cluster is what
 * makes them addressable, so the caller that obtained the kubeconfig enumerates
 * them through this rather than opening a second target.
 *
 * @param config - a client configuration bound to the cluster.
 * @param namespace - which namespace to list.
 * @param labelSelector - a selector to narrow it, when the caller gave one.
 * @param kind - the resource kind each entry is filed as; a caller whose
 *   resources need a name of their own passes one.
 */
export async function listPods(
  config: k8s.Configuration,
  namespace: string,
  labelSelector?: string,
  kind: string = POD_KIND,
): Promise<ResourceRecord[]> {
  const core = new k8s.CoreV1Api(config)
  const list = await core.listNamespacedPod({
    namespace,
    ...(labelSelector === undefined ? {} : { labelSelector }),
  })
  return list.items.map((item: k8s.V1Pod) => podRecord(item, namespace, kind))
}

/**
 * The resource kind a pod carries in a target of this connector's kind.
 *
 * A cluster that is a target of its own lists pods as `pod`. A cluster the cloud
 * lists is reached through that cloud's connector, which files them under its
 * own name — resource kinds are unique across connectors, so the two cannot both
 * be `pod`.
 */
export const POD_KIND = 'pod'

/**
 * One duplex over the port-forward's two halves.
 *
 * ## Why the whole protocol needs one object
 *
 * `portForward` takes the two directions as separate streams: bytes the container
 * sends arrive on `output`, and bytes **this end sends** must be written to
 * `input`. Handing `output` to a protocol connector therefore gives it a stream it
 * can read from and whose writes go nowhere — and a Redis client on it reported
 * `SET` succeeding while the server received no byte at all, then read back its own
 * echo as the reply. A protocol speaks one conversation, so it needs one object
 * whose writes and reads belong to the same connection.
 *
 * ## The four things a duplex has to get right
 *
 * - a write goes to `input`, which is where the port-forward reads what to send;
 * - a push from `output` becomes a read, so a reader sees the reply;
 * - `output` ending ends the readable side, which is how a server that closed its
 *   session is told apart from one that is slow;
 * - destroying either side tears both down, because a channel that lost its
 *   transport must not leave a half-open stream behind.
 *
 * **Back-pressure is the readable side's, and `Duplex` runs it.** `push`
 * answering `false` pauses `output` until the protocol reads again, and `read`
 * resumes it — measured: a 4 MB push arrives whole, and nothing arrives while the
 * reader is stalled. The writable half gets its pacing from `input`'s own
 * `drain`, which is where the port-forward reads what to send.
 *
 * @param out - what the container sends, as `portForward` was given it.
 * @param input - what this end sends, as `portForward` was given it.
 */
export function portForwardStream(out: PassThrough, input: PassThrough, socket?: CloseSignalling): Duplex {
  let ended = false
  const duplex = new Duplex({
    read: () => { out.resume() },
    write: (chunk: Buffer, _encoding, done) => {
      // **A write into a dead channel has to be refused here.** Measured: after
      // the readable side ended, a write still reached `input` and its callback
      // answered success — so a protocol connector would report a command sent
      // over a channel that is gone, which is the same lie the readable half used
      // to tell.
      //
      // **No `error` and nothing thrown: a destroyed stream is the answer.**
      // Measured: `ioredis` installs a one-shot `error` handler on the stream and
      // the base class's own `write` is what reports a destroyed destination —
      // `ERR_STREAM_DESTROYED` reaches the write's callback. Ending this stream
      // and letting Node answer the write is both the ordinary shape and the one
      // that needs no listener the caller may not have installed.
      if (ended) { done(); return }
      if (input.write(chunk)) done()
      else input.once('drain', done)
    },
    // The protocol ended its side, so the port-forward is told to close the
    // WebSocket the way the library expects — by ending its stdin.
    final: (done) => { input.end(); done() },
    destroy: (cause, done) => {
      out.destroy()
      input.destroy()
      done(cause)
    },
  })
  out.on('data', (chunk: Buffer) => { if (!duplex.push(chunk)) out.pause() })
  out.on('end', () => { finish() })
  out.on('error', () => { finish() })
  // **The WebSocket is what says the transport died, not `out`.** `out` is a
  // `PassThrough` the caller created and nothing ends it: measured, neither `end`
  // nor `close` fires on it, and it is not destroyed, when the socket closes. A
  // watch on `out` would be a handler that never runs. `portForward` hands the
  // socket back for exactly this reason, and its `close` was measured to fire.
  socket?.on('close', () => { finish() })
  return duplex

  /**
   * End the readable side, mark the channel dead, and tear the halves down.
   *
   * **No error is raised on the duplex, and that is the point.** The protocol
   * connector speaking on this stream installs no `error` listener, because a
   * stream it did not open has no failure to report to it — so Node's own
   * "unhandled `error`" rule applies. Measured: a port-forward closing under a
   * Redis session, handled as a `destroy(cause)`, ended `dsh` with
   * `fatal uncaught exception: the port-forward closed`.
   *
   * **What the protocol is told instead is `end` plus a refusing write.** A
   * reader sees `end`, which is the answer it needs: nothing more is coming. A
   * write afterwards is refused by `write` above, so it cannot be mistaken for
   * one that went through.
   */
  function finish(): void {
    if (ended) return
    ended = true
    duplex.push(null)
    out.destroy()
    input.destroy()
    // **Destroyed on the next turn of the loop, after `end` has been delivered.**
    // Measured: a `destroy()` in the same turn suppresses the `end` the reader is
    // waiting for, and the protocol would then see a channel that died without
    // answering. Once Node has answered the empty readable side itself, a write
    // gets `ERR_STREAM_DESTROYED` — measured — and no `error` is raised because
    // the destructor is given no cause.
    setImmediate(() => { duplex.destroy() })
  }
}

/**
 * The one member of a port-forward's socket this module uses.
 *
 * `portForward` answers an `isomorphic-ws` WebSocket, whose two libraries are
 * exported under different names and neither is what `close` needs — the shape is
 * all that matters, and narrowing it here keeps this module off the socket's type.
 */
export interface CloseSignalling {
  on(event: 'close', listener: () => void): unknown
}

/**
 * Open a port-forward inside a cluster, and hand back the channel.
 *
 * **Exported because a kubeconfig is not always a person's to supply.** A cluster
 * the cloud lists can be reached with the account's own key pair — the cloud
 * answers a kubeconfig for it — and a caller that obtains one that way needs the
 * same channel this connector opens, without going through a `Connector` or a
 * credential form.
 *
 * @param kc - a client bound to the cluster.
 * @param ref - the pod and the port to forward to.
 * @param upstream - the stream to open inside, when a route provided one.
 */
export async function openPortForward(
  kc: k8s.KubeConfig,
  ref: ResourceRef,
  upstream?: Duplex,
): Promise<ConnectorChannel<KubeAuth>> {
  const port = ref.endpoint?.port
  if (port === undefined) {
    throw new ToolRefusal('NO_ENDPOINT', `${ref.kind}/${ref.id} has no port to forward to`)
  }
  const namespace = ref.namespace ?? 'default'

  const out = new PassThrough()
  const input = new PassThrough()
  /**
   * The tunnel's WebSocket handler, built once for the channel.
   *
   * **`PortForward` and `Exec` share this object**, and they must: each opens a
   * WebSocket over the same forwarded stream, and the stream carries one TCP
   * flow. A handler per use would handshake again on bytes the other is still
   * reading — the `ssl3_read_bytes:unexpected message` a second TLS layer
   * produces. `portForwardHandler` keeps one TLS socket for exactly this reason.
   */
  const handler = upstream === undefined ? undefined : portForwardHandler(upstream, serverOf(kc))
  const forward = handler === undefined
    ? new k8s.PortForward(kc, false)
    : new k8s.PortForward(kc, false, handler)

  const socket = await forward.portForward(namespace, ref.id, [port], out, null, input)

  // **What `stream` hands on is the pair, not the readable half.** See
  // `portForwardStream`: the container's bytes arrive on `out`, and what this end
  // sends leaves through `input`, so a protocol given only `out` reads replies and
  // writes into a stream the port-forward never reads.
  //
  // **The socket comes along because it is the death signal.** See the same
  // function: `out` is never ended or closed, so a channel that stopped forwarding
  // would otherwise be indistinguishable from a slow reply.
  const stream = portForwardStream(out, input, socket as unknown as CloseSignalling)

  return {
    ops: [{
      name: 'exec',
      description: 'Run a command in the container.',
      readOnly: false,
      runsOn: 'channel',
      args: { type: 'object', additionalProperties: false, properties: { command: { type: 'array', required: true, items: { type: 'string' } } } },
      output: { type: 'json' },
    }],
    stream,
    // The port-forward authenticated when it opened; its operations need no
    // credential of their own.
    credential: 'none',
    // `_auth` is unused because `credential: 'none'` says so: the port-forward
    // authenticated when it opened. `context` carries no cancellation this
    // channel can honour — `Exec.exec` takes none, and the deadline below is what
    // bounds the wait.
    run: async (_auth, op, args, context) => {
      if (op !== 'exec') throw new ToolRefusal('UNKNOWN_OPERATION', `this channel does not offer \`${op}\``)
      // **`exec` upgrades its connection, and a WebSocket owns the socket it upgraded.**
      // A second one written onto the socket this channel already opened for the
      // port-forward is parsed as garbage — measured on a real cluster as
      // `Parse Error: Expected HTTP/`, because the upgrade request line lands in a
      // byte stream another WebSocket is already reading. So `exec` asks the
      // framework for a second stream to the **API server** — the same
      // `serviceRoute` the port-forward came through — and closes it when the
      // command is done. Handing it the port-forward's stream instead would make
      // it speak TLS to the pod's own port, which is measured to fail before the
      // request line is written.
      //
      // **A direct cluster has no route to re-walk**, and `own` is then
      // `undefined`: the operation dials the API server itself, which is what the
      // no-`upstream` path of `kubernetesConnector.run` does.
      const own = context.openServiceStream === undefined
        ? undefined
        : await context.openServiceStream()
      try {
        // **The container Kubernetes' `exec` takes is the pod's own container
        // name, which the enumeration recorded on the reference.** A pod is named
        // `redis-cbd644d46-6msjv` and its container `redis`; naming the pod as the
        // container is refused by the API server with `container … is not valid
        // for pod …` (measured). Reading the pod again to learn the name would
        // open a second TLS connection through the one forwarded stream a
        // `serviceRoute` provides. `container` rides on `ref` for the same reason
        // `endpoint` does.
        const container = ref.container ?? ref.id
        const exec = new k8s.Exec(kc, own === undefined ? handler as never : portForwardHandler(own.stream, serverOf(kc)))
        const stdout = new PassThrough()
        const chunks: Buffer[] = []
        stdout.on('data', (d: Buffer) => chunks.push(d))
        await exec.exec(
          namespace,
          ref.id,
          container,
          ((args as { command?: string[] }).command ?? []),
          stdout,
          null,
          null,
          false,
        )
        /**
         * Wait for the stream to end, and give up after a second if it does not.
         *
         * **A fixed delay is a guess about a network.** The command's output arrives
         * after `exec` resolves, and how long it takes depends on the cluster and the
         * command: a hundred milliseconds is right for `echo` and wrong for `dmesg`.
         * `end` is the fact that says nothing more is coming, and the deadline is
         * what keeps a stream that never ends from holding the call forever.
         */
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1_000)
          stdout.once('end', () => {
            clearTimeout(timer)
            resolve()
          })
        })
        return { output: Buffer.concat(chunks).toString() }
      } finally {
        // **The stream `exec` asked for is released here**, and that is the
        // operation's own teardown: the framework registered no handle for it,
        // because the model never named it. Its `close` releases the bastion
        // behind it too.
        await own?.close()
      }
    },
    close: async () => {
      // **One call tears the pair down.** `portForwardStream`'s destructor
      // destroys both halves, so a close here reaches the same state through the
      // object the protocol was given rather than reaching around it.
      stream.destroy()
    },
  }
}

/**
 * A client bound to one kubeconfig's text.
 *
 * The same read `connect` makes, exported for a caller that holds the document
 * rather than a form's answer.
 *
 * @param kubeconfig - the document's contents.
 */
export function clientOf(kubeconfig: string): k8s.KubeConfig {
  return clientFor({ kubeconfig })
}

/**
 * One pod as the roster takes it.
 *
 * Ports are reported, the protocol is not: `containerPort` declares no protocol
 * in the Kubernetes API, so a connector that inferred one would be guessing where
 * the roster stores facts.
 */
/**
 * One pod as the roster takes it.
 *
 * **The kind is the caller's to name.** A pod reached through a Kubernetes
 * target and a pod inside a cloud-owned cluster are the same object, but a
 * resource kind has to be unique across every connector — that is what makes a
 * name resolvable without knowing which target listed it. So the caller that
 * holds the cluster says which name its own resources carry.
 *
 * @param pod - the object the API answered.
 * @param namespace - the namespace it lives in.
 * @param kind - the resource kind this pod is filed as.
 */
function podRecord(pod: k8s.V1Pod, namespace: string, kind: string): ResourceRecord {
  const ports = (pod.spec?.containers ?? []).flatMap(c => (c.ports ?? []).map(p => p.containerPort))
  const first = ports[0]
  // **The container's own name, read in the same pass as its port.** Kubernetes'
  // `exec` takes a container, and the pod's name is not it — measured, an exec
  // naming the pod as the container is refused with `container … is not valid for
  // pod …`. The object is already here for its ports, so the name is recorded
  // rather than looked up later, when a `serviceRoute` cluster would have to
  // open a second connection through its one forwarded stream to ask.
  const container = pod.spec?.containers?.[0]?.name
  return {
    kind,
    id: pod.metadata?.name ?? '',
    namespace,
    ...(first === undefined ? {} : { endpoint: { port: first } }),
    ...(container === undefined ? {} : { container }),
    ...(pod.metadata?.annotations?.['aishell.io/protocol'] === undefined
      ? {}
      : { protocol: pod.metadata.annotations['aishell.io/protocol'] }),
  }
}

/**
 * The verbs that take any object.
 *
 * `KubernetesObjectApi` is the generically typed surface: it accepts a manifest,
 * reads the API's own discovery document to find the endpoint for its `kind`, and
 * issues the request. That is why this connector needs no table mapping a kind to
 * a generated API class — the cluster answers that question itself, and a table
 * here would be a second, staler copy of it.
 *
 * All three take a **manifest**, not a path, because the object is what identifies
 * it: `apiVersion`, `kind` and `metadata.name` are exactly what the discovery
 * lookup needs. A path would make the caller responsible for a URL scheme the
 * cluster already knows.
 *
 * The configuration carries the tunnel's agent when a `serviceRoute` provided one,
 * so a private cluster's `get`, `apply` and `delete` travel over the same stream
 * its `list_pods` does.
 */
function objectApi(config: k8s.Configuration): k8s.KubernetesObjectApi {
  return new k8s.KubernetesObjectApi(config)
}

/** A manifest as the object the API takes, or a refusal naming what was wrong. */
function manifestOf(yaml: string): k8s.KubernetesObject {
  let parsed: unknown
  try {
    // The client's own loader, not a dependency of ours: it is the one the
    // kubeconfig itself is parsed with, so the two cannot disagree about YAML.
    parsed = k8s.loadYaml(yaml)
  } catch (error) {
    throw new ToolRefusal(
      'UNKNOWN_OPERATION',
      `that manifest is not valid YAML: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ToolRefusal('UNKNOWN_OPERATION', 'a manifest must be one YAML object')
  }
  const object = parsed as k8s.KubernetesObject
  if (object.apiVersion === undefined || object.kind === undefined || object.metadata?.name === undefined) {
    throw new ToolRefusal(
      'UNKNOWN_OPERATION',
      'a manifest needs `apiVersion`, `kind` and `metadata.name` for the cluster to tell what it is',
    )
  }
  return object
}

async function readObject(config: k8s.Configuration, yaml: string): Promise<unknown> {
  return await objectApi(config).read(manifestOf(yaml))
}

async function applyManifest(config: k8s.Configuration, yaml: string): Promise<unknown> {
  const api = objectApi(config)
  const manifest = manifestOf(yaml)
  // Create, or patch when it is already there: `apply` means "make it so", and a
  // create that failed on an existing object would make the second call fail where
  // the first succeeded.
  try {
    return await api.create(manifest)
  } catch (error) {
    // The client's conflict is an `ApiException`, whose status lives on `code` —
    // not `statusCode`. Reading the wrong field would make every second `apply`
    // of a manifest fail as though the cluster had refused it.
    // `new ApiException(409, …)` answers `code: 409`, `statusCode: undefined`.
    const status = (error as { code?: number }).code
    if (status !== 409) throw error
    return await api.patch(manifest)
  }
}

async function deleteObject(config: k8s.Configuration, yaml: string): Promise<unknown> {
  return await objectApi(config).delete(manifestOf(yaml))
}


export const name = 'aishell-kubernetes'

/**
 * Required services.
 *
 * `connectors` is the framework this package extends: it registers the connector
 * on mount and removes it on unload, through `registerConnector`'s disposer.
 */
export const inject = ['connectors']

/**
 * Mount the Kubernetes connector.
 *
 * One registration, behind `ctx.effect`, so an unload or a reload removes it
 * rather than leaving a second copy claiming the same name — which
 * `registerConnector` refuses anyway, and would turn a reload into a failed
 * mount.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.connectors.registerConnector(kubernetesConnector as Connector<unknown>), 'aishell-kubernetes: connector')
}
export { serverOf, tunnelMiddleware } from './tunnel.ts'