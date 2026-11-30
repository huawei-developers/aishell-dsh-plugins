/**
 * `exec` needs a stream of its own, to the API server.
 *
 * ## The defect this pins
 *
 * A port-forward and an `exec` are two Kubernetes subresources, and each upgrades
 * its own HTTP connection to a WebSocket. **A WebSocket owns the socket it
 * upgraded**: a second one written onto the same TLS socket is parsed as garbage.
 *
 * Measured on a real cluster — `list_pods`, then `connect`, then `exec` — the
 * second upgrade's request line landed in a byte stream the first WebSocket was
 * already reading, and the client answered `Parse Error: Expected HTTP/`
 * (`HPE_INVALID_CONSTANT`). Measured again directly: two WebSockets over one TLS
 * socket, the second failing with `HPE_INVALID_CONSTANT` while the first opened.
 *
 * ## What the second stream must be
 *
 * **The API server's, not the pod's.** `Exec` upgrades an HTTPS connection to the
 * API server, so the stream it writes the upgrade onto has to reach that server:
 * the same `serviceRoute` the port-forward came through. Measured: handing `exec`
 * the port-forward's own stream sent a TLS ClientHello to the pod's application
 * port, and the exec failed with `Client network socket disconnected before
 * secure TLS connection was established`.
 *
 * ## The contract
 *
 * `RunContext.openServiceStream` is how an operation asks for that stream. When
 * the target has a `serviceRoute` the framework walks it again and hands back the
 * stream; when it has none, it answers `undefined` and the operation dials the
 * API server itself. The operation releases what it was given.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { PassThrough } from 'node:stream'
import { PortForward } from '@kubernetes/client-node'
import { clientOf, openPortForward } from '../src/index.ts'

/** A kubeconfig naming an API server nothing dials in this test. */
const KUBECONFIG = JSON.stringify({
  apiVersion: 'v1',
  kind: 'Config',
  clusters: [{ name: 'c', cluster: { server: 'https://192.0.2.10:6443' } }],
  users: [{ name: 'u', user: {} }],
  contexts: [{ name: 'x', context: { cluster: 'c', user: 'u' } }],
  'current-context': 'x',
})

/**
 * A port-forward that opens without touching a cluster.
 *
 * `PortForward.portForward` is what dials; replacing it leaves the rest of the
 * library in place, so what is measured is this package's own wiring.
 *
 * **The original goes back in `afterEach`, and that is not tidiness.** Vitest
 * runs a file's tests in one module instance, and a prototype left replaced
 * escapes into whatever runs next in the same worker — a later suite would then
 * see a `PortForward` that never dials and pass for the wrong reason.
 *
 * **The cast is over the same boundary `pod-protocol.spec.ts` crosses.** The
 * declared return is a `WebSocket`; the code under test only closes it and reads
 * nothing from it, and implementing thirty unused members to satisfy a type
 * would describe a socket this test is not using.
 */
const realPortForward = PortForward.prototype.portForward

afterEach(() => { PortForward.prototype.portForward = realPortForward })

beforeEach(() => {
  PortForward.prototype.portForward = async () =>
    ({ readyState: 1, close() {}, on() {}, once() {} }) as never
})

describe('the exec operation', () => {
  it('asks for a stream of its own, to the service, and releases it', async () => {
    const channel = await openPortForward(clientOf(KUBECONFIG), {
      kind: 'pod', id: 'redis-0', namespace: 'default', endpoint: { port: 6379 },
    })
    let asked = 0
    let closed = 0
    const context = {
      session: 's',
      openServiceStream: async () => {
        asked += 1
        return {
          stream: new PassThrough(),
          close: async () => { closed += 1 },
        }
      },
    }
    // `exec` runs against a cluster it cannot reach here, so it fails — what is
    // asserted is that it asked for a stream to the service and released it.
    await expect(channel.run(undefined, 'exec', { command: ['true'] }, context)).rejects.toThrow()
    expect(asked).toBe(1)
    expect(closed).toBe(1)
  }, 20_000)
})
