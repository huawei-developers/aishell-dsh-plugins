/**
 * The fallback transport: dial an address from this host and hand back the stream.
 *
 * ## Why it is a connector rather than something the framework does itself
 *
 * The rule everywhere else in this design is that a connector owns what a
 * connection is and the framework owns when it closes. A framework that dialled on
 * its own would be the one exception, and the exception would have to handle TLS,
 * IPv6, timeouts, and every other choice a transport makes — inside the code that
 * is supposed to know nothing about any system.
 *
 * ## When it is chosen
 *
 * Resolving a hop's transport asks, in order: the connector serving the kind of
 * the target holding the hop, then one whose `protocol` is the hop's protocol,
 * then this one when the hop's resource has a host to dial. So it is the answer
 * for a plain database in a cloud account, whose kind has no transport connector.
 *
 * ## Why it refuses an upstream
 *
 * A hop that carries a stream forward needs a transport that can open inside one.
 * This connector only ever dials from here, so being asked to continue a stream
 * means it was chosen for a hop something else should have served — usually an
 * SSH hop whose own connector is not installed. Saying so is better than silently
 * doing something else, and `NO_ENDPOINT` at the hop is better than a failure at
 * the far end.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/direct
 */

import { connect as netConnect, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import type { Connector, ConnectorChannel, ResourceRef } from './types.ts'
import { ToolRefusal } from './refusal.ts'

/** Open a TCP connection, and turn the platform's failure into a refusal. */
async function dial(host: string, port: number): Promise<Socket> {
  return await new Promise<Socket>((resolve, reject) => {
    const socket = netConnect({ host, port })
    socket.once('connect', () => {
      socket.removeListener('error', reject)
      resolve(socket)
    })
    socket.once('error', (cause: NodeJS.ErrnoException) => {
      // A refused or timed-out dial is the one thing this design can tell the
      // caller to fix: the address is right, the network path is not.
      reject(new ToolRefusal(
        'NO_TRANSPORT',
        `cannot reach ${host}:${port} from here: ${cause.code ?? cause.message}`,
      ))
    })
  })
}

/** A channel with no operations: the stream is all there is. */
function streamChannel(stream: Duplex): ConnectorChannel<Record<string, never>> {
  return {
    ops: [],
    stream,
    // The socket was opened here and carries no credential of its own, so an
    // operation on it would have nothing to authenticate with.
    credential: 'none',
    run: () => Promise.reject(new ToolRefusal(
      'UNKNOWN_OPERATION',
      'this connection offers no operations; the stream itself is what it hands on',
    )),
    close: () => {
      stream.destroy()
      return Promise.resolve()
    },
  }
}

/**
 * The fallback connector.
 *
 * It declares no `kind`: nothing configures a target of this sort, because
 * reaching an address is not a system a person configures. It declares
 * `protocol: 'tcp'` so a hop that says `tcp` finds it by name; in practice it is
 * reached as the last clause of transport resolution rather than by protocol.
 *
 * It declares `enrollment: { method: 'none' }` because reaching an address is not
 * a credential. The address is on the hop; what lets you use it is being on the
 * network, which no connector can verify and no store can hold.
 */
export const directConnector: Connector<Record<string, never>> = {
  protocol: 'tcp',
  label: { en: 'Direct connection', zh: '直连' },
  // A socket dialled from here: two brackets and a line between them, which is
  // what "no hop, straight to the address" looks like.
  icon: {
    paths: [
      'M3 4v8M13 4v8M5.5 8h5',
      'M5.5 6.5 8 8l-2.5 1.5M10.5 6.5 8 8l2.5 1.5',
    ],
    description: { en: 'Direct connection', zh: '直连' },
  },
  enrollment: [{ method: 'none' }],
  parse: () => ({ ok: true, auth: {} }),
  describe: () => ({
    method: 'none',
    label: { en: 'Network position', zh: '网络位置' },
    // This connector authenticates by where it runs, so the identity is that
    // fact and nothing else. There is no account to name.
    identity: { id: 'direct' },
  }),

  async connect(
    _auth: Record<string, never>,
    ref: ResourceRef,
    // A route of zero reaches here: no hop, so nothing to forward to.
    _next: ResourceRef | undefined,
    upstream?: Duplex,
  ): Promise<ConnectorChannel<Record<string, never>>> {
    const endpoint = ref.endpoint
    if (endpoint?.host === undefined) {
      throw new ToolRefusal(
        'NO_ENDPOINT',
        `${ref.kind}/${ref.id} has no address to dial; list it again so its address is learned`,
      )
    }
    if (upstream !== undefined) {
      // This hop was chosen for something that should have served it. Usually an
      // SSH hop whose connector is not installed.
      throw new ToolRefusal(
        'NO_ENDPOINT',
        `this hop needs a transport that can open inside a stream, and \`direct\` can only dial from here. `
        + 'Install the connector for its protocol — `ssh` for a host.',
      )
    }
    return streamChannel(await dial(endpoint.host, endpoint.port))
  },
}

export { dial as dialForTest }