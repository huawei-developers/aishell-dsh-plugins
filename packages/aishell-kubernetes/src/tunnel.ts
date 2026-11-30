/**
 * The tunnelled connection a `serviceRoute` hands this cluster.
 *
 * ## What it has to produce
 *
 * Two things at once, from one stream: an `https.Agent` the generated client's
 * `fetch` uses for REST, and a socket factory its `PortForward` uses for the
 * WebSocket. Both must run TLS over the stream the bastion forwarded, and both
 * must present the cluster's own server name for SNI and certificate checking —
 * the address is taken from the stream, but the *name* still comes from the
 * kubeconfig.
 *
 * ## Why this shape
 *
 * the generated client calls
 * `fetch(url, { agent })`, and the kubeconfig sets its own agent while
 * authenticating — so a `promiseMiddleware` runs after that and can replace it.
 * `PortForward` takes any object shaped `{ connect(path, textHandler,
 * binaryHandler) }`, so a plain object opens the WebSocket over a socket of its
 * own. Neither path reaches into the package's internals.
 *
 * @module @huaweidevtools/aishell-dsh-kubernetes/tunnel
 */

import { readFileSync } from 'node:fs'
import tls from 'node:tls'
import https from 'node:https'
import type { Duplex } from 'node:stream'
import * as k8s from '@kubernetes/client-node'
import type { PromiseHttpLibrary } from '@kubernetes/client-node'
import fetch from 'node-fetch'
import { ToolRefusal } from '@huaweidevtools/aishell-dsh-connectors'

/** One API server, reached through a stream somebody else opened. */
export interface TunnelledServer {
  /** The host TLS should believe it is talking to, from the kubeconfig. */
  readonly host: string
  readonly port: number
  /** The cluster's own authority, inline or read from the file it names. */
  readonly ca?: string
  /**
   * The client's own certificate and key, as the kubeconfig holds them.
   *
   * **A tunnel does its own TLS, so it has to present them itself.** The client
   * library builds a TLS agent from the kubeconfig's `certData`/`keyData` when it
   * dials; a tunnel replaces that agent with one whose socket is already opened,
   * and anything the replacement does not carry is a credential the API server
   * never receives. Measured on a private cluster: the request arrived anonymous
   * and the API answered 401, while the same kubeconfig worked from the host
   * inside the network — the certificate was parsed and simply not sent.
   */
  readonly cert?: string
  readonly key?: string
  /** Whether certificate verification is off for this cluster. */
  readonly skipTlsVerify: boolean
}

/**
 * Read the server a kubeconfig names.
 *
 * `cluster.server` is the only place the API address exists, so nothing is stored
 * beside it — that is what makes a `serviceRoute` need no extra configuration.
 *
 * @param kc - the cluster's kubeconfig.
 */
export function serverOf(kc: k8s.KubeConfig): TunnelledServer {
  const cluster = kc.getCurrentCluster()
  if (cluster === null) throw new Error('this kubeconfig names no current cluster')
  const url = new URL(cluster.server)

  /**
   * One PEM, from whichever of the two roads a kubeconfig took.
   *
   * **A kubeconfig holds material inline or by path**, and a connector that read
   * only one of them would refuse half the kubeconfigs it is given. Inline data
   * is base64; a path is a file the library would have read had it opened the
   * kubeconfig itself.
   *
   * **A relative path resolves against this process's working directory, not the
   * kubeconfig's.** The library makes paths absolute in `loadFromFile`, and this
   * connector loads from a string — the credential arrives from a form, so there
   * is no file whose directory could be the root. A kubeconfig naming its
   * certificate relatively therefore fails to read, rather than silently reading
   * some other file: `readFileSync` throws, and the caller sees which path it
   * tried.
   */
  const pem = (inline: string | undefined, path: string | undefined): string | undefined =>
    inline !== undefined
      ? Buffer.from(inline, 'base64').toString('utf8')
      : path === undefined ? undefined : readFileSync(path, 'utf8')

  // **`cert`/`key` are what the interface above exists to carry**; this reads
  // them from the user the kubeconfig selected, beside the authority it holds.
  const user = kc.getCurrentUser()
  const cert = pem(user?.certData, user?.certFile)
  const key = pem(user?.keyData, user?.keyFile)
  const ca = pem(cluster.caData, cluster.caFile)

  return {
    host: url.hostname,
    port: url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port),
    ...(ca === undefined ? {} : { ca }),
    ...(cert === undefined ? {} : { cert }),
    ...(key === undefined ? {} : { key }),
    skipTlsVerify: cluster.skipTLSVerify,
  }
}

/**
 * Open TLS over a stream that already reaches the server.
 *
 * The stream has no address of its own — it is a forwarded channel — so the
 * `servername` is what tells TLS which certificate to expect. Without it the
 * handshake would check the certificate against no name at all, and a wrong
 * certificate would pass.
 *
 * @param stream - the socket the tunnel produced.
 * @param server - the cluster it leads to.
 */
export function tlsOver(stream: Duplex, server: TunnelledServer): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      socket: stream,
      servername: server.host,
      ...(server.ca === undefined ? {} : { ca: server.ca }),
      // **The client's own proof of who it is.** Without these the handshake
      // completes and every request arrives anonymous: the API server has no
      // certificate to identify the caller by, so it answers 401 and the failure
      // names authentication rather than the tunnel that dropped it.
      ...(server.cert === undefined ? {} : { cert: server.cert }),
      ...(server.key === undefined ? {} : { key: server.key }),
      rejectUnauthorized: !server.skipTlsVerify,
    })
    const onError = (cause: Error): void => { reject(cause) }
    socket.once('secureConnect', () => {
      // **The handshake's listener is handed over to the socket's lifetime.** The
      // one that settles this promise is removed once the promise has settled,
      // and a permanent one takes its place: a TLS socket outlives its handshake,
      // and an `error` emitted with no listener attached is thrown as an uncaught
      // exception — the host process, not the one request.
      socket.removeListener('error', onError)
      resolve(socket)
    })
    socket.once('error', onError)
    // **The permanent listener answers nothing, and that is right.** Whatever was
    // running on the socket settles through its own `close`/`error`, and a
    // request made after the socket died is refused by the agent that would have
    // used it. This one exists so that a death does not take the process with it.
    socket.on('error', () => {})
  })
}

/**
 * An agent whose connection is the tunnel, not a dial.
 *
 * **`createConnection` is where TLS is opened, and here it is opened over a
 * stream rather than a socket.** Everything else about a request — headers, the
 * kubeconfig's credentials, the path — is unchanged.
 *
 * **A connection is reused, because the stream can only carry one.** A forwarded
 * channel is one TCP flow, so a second TLS layer on it reads the same bytes as
 * the first and neither completes; the constructor's `keepAlive` is what keeps
 * `https.Agent` from opening one per request.
 */
export class TunnelAgent extends https.Agent {
  /**
   * @param stream - the forwarded channel the TLS connection is opened inside.
   * @param server - what TLS should be told it is talking to.
   */
  constructor(private readonly stream: Duplex, private readonly server: TunnelledServer) {
    // **Connections are reused, and that is not an optimisation — it is what
    // makes a second request possible.** `createConnection` here opens TLS *over
    // the stream*, and a forwarded channel carries one TCP flow: a fresh
    // connection per request puts a second TLS layer on bytes the first is still
    // reading, and the two fail with `ssl3_read_bytes:unexpected message`.
    //
    // `maxSockets: 1` makes that explicit — a second concurrent connection is the
    // same fault reached by another road, so the pool holds one.
    super({ keepAlive: true, maxSockets: 1 })
  }

  /**
   * Where `https.Agent` would dial, hand it the tunnelled socket instead.
   *
   * The agent accepts a connection either as the return value or through the
   * callback, and a TLS handshake over an existing stream settles asynchronously
   * — so the callback is the channel and the return is `undefined`, which the
   * signature allows for exactly this shape.
   */
  override createConnection(
    _options: unknown,
    callback?: (error: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    void tlsOver(this.stream, this.server).then(
      socket => { callback?.(null, socket) },
      (error: unknown) => { callback?.(error instanceof Error ? error : new Error(String(error)), undefined as unknown as Duplex) },
    )
    return undefined
  }
}

/**
 * The middleware that puts the tunnel's agent on every REST request.
 *
 * It runs **after** the kubeconfig has authenticated and set its own agent, which
 * is why it replaces one rather than configuring it.
 *
 * **One agent for the whole configuration, not one per request.** An agent is a
 * connection pool, and a pool built per request is empty every time — so the
 * `keepAlive` above reuses nothing and each request opens its own TLS over the
 * stream. The constructor says why that cannot work.
 *
 * @param stream - the tunnelled socket.
 * @param server - the cluster it leads to.
 */
export function tunnelMiddleware(stream: Duplex, server: TunnelledServer) {
  // **Built once, here**, so every request the configuration makes shares it.
  const agent = new TunnelAgent(stream, server)
  return {
    // eslint-disable-next-line @typescript-eslint/require-await -- the signature is async
    pre: async <T extends { setAgent(agent: https.Agent): void }>(context: T): Promise<T> => {
      context.setAgent(agent)
      return context
    },
    post: async <T>(response: T): Promise<T> => response,
  }
}

/**
 * The client's HTTP layer, with the caller's cancellation wired into the request.
 *
 * **This is the library's own extension point.** `createConfiguration` accepts
 * `httpApi`, and `HttpLibrary` is one method: `send(request)`. Everything a
 * request needs — URL, method, headers, body, and the agent the tunnel put on it
 * — is read from the `RequestContext` it is handed.
 *
 * **Cancellation belongs here, and nowhere else.** The bundled implementation
 * calls `fetch` without an `AbortSignal`, and a `RequestContext` has no field to
 * carry one — so a caller's cancel reaches nothing, and a request the API server
 * has stopped answering keeps its socket until the server decides. Measured on a
 * hung TLS request: without a signal it was still pending at 413 ms and would
 * have stayed so; with one it rejected at 108 ms with `AbortError`.
 *
 * **`agent` is still what carries the tunnel.** The library passes whatever
 * `setAgent` put on the context, which is the `TunnelAgent` whose
 * `createConnection` opens TLS over the stream a `serviceRoute` walked.
 */
export class CancellableHttpLibrary implements PromiseHttpLibrary {
  /**
   * @param signal - the call's cancellation, as the host provides it.
   *
   * `@types/node-fetch` brings a second declaration of the `AbortSignal` global,
   * and the two are not the same type to `exactOptionalPropertyTypes`. The value
   * is the host's signal either way; the cast crosses that declaration boundary
   * and nothing else.
   */
  constructor(private readonly signal: AbortSignal | undefined) {}

  async send(request: k8s.RequestContext): Promise<k8s.ResponseContext> {
    const url = request.getUrl()
    const response = await fetch(url, {
      method: request.getHttpMethod().toString(),
      body: request.getBody() as never,
      headers: request.getHeaders(),
      ...(request.getAgent() === undefined ? {} : { agent: request.getAgent() }),
      ...(this.signal === undefined ? {} : { signal: this.signal as never }),
    }).catch((cause: unknown) => {
      // **Every failure names the request it belonged to.** A discovery call and
      // the read that follows it travel the same stream, and a bare `FetchError`
      // says nothing about which one stopped — a caller reading it cannot tell a
      // cluster that refused a kind from a tunnel that dropped the connection.
      throw new ToolRefusal(
        'NO_TRANSPORT',
        `the cluster did not answer \`${request.getHttpMethod().toString()} ${url}\`: `
        + `${cause instanceof Error ? cause.message : String(cause)}`,
      )
    })
    const headers: Record<string, string> = {}
    response.headers.forEach((value: string, name: string) => { headers[name] = value })
    return new k8s.ResponseContext(response.status, headers, {
      text: () => response.text(),
      binary: () => response.buffer(),
    })
  }
}

/**
 * A `WebSocketInterface` for `PortForward`, opening over the tunnel.
 *
 * `PortForward` wants an object with one `connect` method; it wires the two
 * handlers onto whatever comes back. The frames are the API's own: one channel
 * byte, then the payload.
 *
 * @param stream - the tunnelled socket.
 * @param server - the cluster it leads to.
 * @param path - the API path the port-forward is for.
 */
export function portForwardHandler(stream: Duplex, server: TunnelledServer) {
  /**
   * The TLS socket, opened once and reused.
   *
   * **`PortForward` calls `connect` more than once** — a port forward opens a
   * WebSocket per port, and reopens one after a drop — and the stream underneath
   * carries a single TCP flow. Handshaking again would put a second TLS layer on
   * bytes the first is still reading, which is the failure a two-request
   * operation reports as `ssl3_read_bytes:unexpected message`.
   */
  let handshake: Promise<tls.TLSSocket> | undefined
  const socketFor = async (): Promise<tls.TLSSocket> => {
    if (handshake === undefined) {
      handshake = tlsOver(stream, server)
      // A refused handshake is retried by the next call rather than cached: the
      // tunnel may have been rebuilt since.
      handshake.catch(() => { handshake = undefined })
    }
    return await handshake
  }
  return {
    async connect(
      path: string,
      textHandler: ((text: string) => boolean) | null,
      binaryHandler: ((channel: number, buff: Buffer) => boolean) | null,
    ): Promise<import('ws').WebSocket> {
      const { WebSocket } = await import('ws')
      const socket = await socketFor()
      const ws = new WebSocket(`wss://${server.host}:${String(server.port)}${path}`, ['v4.channel.k8s.io'], {
        // The connection is the TLS socket already open over the tunnel; `ws`
        // must not dial one of its own.
        createConnection: () => socket,
      })
      // **The data listener is attached before the handshake is awaited, because
      // the first frame can arrive before it settles.** A real API server sends a
      // stream's port number as its own frame the moment the upgrade completes;
      // a listener added after `await open` misses that frame, and the data behind
      // it is then sliced by the client as though it carried the port number.
      // Measured: a Redis probe lost the leading `-N` of `-NOAUTH`, which turned a
      // recognizable reply into a wrong-protocol answer.
      //
      // This is the order the client library itself uses — it sets `onmessage`
      // when the socket is created and resolves `onopen` separately.
      ws.on('message', (data: unknown) => {
        const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)
        if (buffer.length === 0) return
        if (binaryHandler?.(buffer.readUInt8(0), buffer.subarray(1)) === false) ws.close()
        else if (textHandler !== null) textHandler(buffer.toString())
      })
      await new Promise<void>((resolve, reject) => {
        const onError = (cause: Error): void => { reject(cause) }
        ws.once('open', () => {
          // **The listener that settles this promise is removed once it has
          // settled**, and the permanent one below takes its place: a socket
          // outlives its handshake, and an `error` emitted with no listener is
          // thrown as an uncaught exception, ending the host process.
          ws.removeListener('error', onError)
          resolve()
        })
        ws.once('error', onError)
        // **This one answers nothing, and that is right.** Whatever was running
        // over the socket settles through its own `close`/`error`; this exists so
        // a dropped connection is an event rather than a crash.
        ws.on('error', () => {})
        // **A refused upgrade is read before `ws` throws the status away.** An
        // API server that refuses a WebSocket answers HTTP with a body that says
        // why — a missing container, a bad request — and `ws` reports only
        // `Unexpected server response: 400`, which names no cause. Measured: an
        // `exec` in a container the server did not recognize came back as a bare
        // `400`, and nothing in the error said the container was the subject.
        //
        // `unexpected-response` is emitted only when someone listens for it;
        // returning `true` keeps this listener's handling and stops `ws` from
        // emitting the generic error, so the body below is what the caller sees.
        ws.on('unexpected-response', (_req, res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => { chunks.push(chunk) })
          res.on('end', () => {
            const body = Buffer.concat(chunks).toString()
            reject(new Error(
              `the API server refused \`${path}\`: HTTP ${res.statusCode}${body === '' ? '' : ` — ${body}`}`,
            ))
          })
          res.on('error', () => {
            reject(new Error(`the API server refused \`${path}\`: HTTP ${res.statusCode}`))
          })
          return true
        })
      })
      return ws
    },
  }
}