/**
 * A connector may produce a channel with no stream, and the framework must accept it.
 *
 * ## The defect this pins
 *
 * `ConnectorChannel.stream` is optional by declaration — a channel *is* the
 * connection when it runs commands on itself rather than forwarding — but
 * `finishChannel` tested `upstream === undefined` and refused with
 * `NO_TRANSPORT: nothing could open a channel`. So the type said a streamless
 * channel was legal and the only code that registers channels said it was not.
 *
 * Measured against a real SSH session: a host reached as its own destination
 * opened successfully, offered `exec`, and was refused by the framework before a
 * handle existed. The connector was right and the framework was wrong.
 *
 * ## Why this drives the service rather than the connector
 *
 * The connector's own suite proves `connect` returns the right shape. What
 * failed was the step after it — the walk handing a channel with no stream to
 * the code that registers one — and only a walk reaches that.
 */

import { describe, it, expect } from 'vitest'
import { ConnectorsService, type ServiceDeps } from '../src/service.ts'
import { HandleRegistry } from '../src/registry.ts'
import { withScope } from '../src/call.ts'
import type { Connector, ConnectorChannel } from '../src/types.ts'

/** A target whose one resource is reached with no route: this host is the edge. */
const target = {
  label: 'env',
  kind: 'host',
  resources: [{ kind: 'ecs', id: 'machine-a', protocol: 'ssh', endpoint: { host: '192.0.2.10', port: 22 } }],
  route: [],
  serviceRoute: [],
}

/**
 * A transport that is also the session.
 *
 * It declares `protocol: 'ssh'`, opens an edge, and reports **no stream**: the
 * operations run on the connection itself, which is the shape an SSH host has
 * when it is the destination rather than a hop.
 */
const session: Connector<unknown> = {
  protocol: 'ssh',
  label: { en: 'SSH access' },
  icon: { paths: [], description: { en: 'x' } },
  connect: async (): Promise<ConnectorChannel<unknown>> => ({
    ops: [{
      name: 'exec',
      description: 'Run one command.',
      readOnly: false,
      runsOn: 'channel',
      args: { type: 'object', additionalProperties: false, properties: { command: { type: 'string', required: true } } },
      output: { type: 'json' },
    }],
    // **Absent on purpose.** Nothing is forwarded, so there is no stream to
    // report and no socket anyone could read.
    credential: 'none',
    run: async () => ({ stdout: 'ok', stderr: '', exitCode: 0 }),
    close: async () => {},
  }),
  // `{ method: 'none' }` would bypass the credential; this connector requires
  // one, so the case exercises the ordinary path a route takes.
  enrollment: [{ method: 'form', schema: { type: 'object' } as never }],
  parse: () => ({ ok: true, auth: {} }),
  describe: () => ({ method: 'none', label: { en: 'SSH' }, identity: { id: 'ssh' } }),
}

/** Build a service over that connector and store. */
function make(): ConnectorsService {
  const deps: ServiceDeps = {
    readCredential: () => ({ username: 'ops', privateKey: 'k' }),
    writeCredential: () => true,
    deleteCredential: () => {},
    store: {
      get: (label: string) => (label === target.label ? (target as never) : undefined),
      all: () => [target as never],
      roster: () => target.resources as never,
      put: () => {},
      file: () => {},
      remove: () => {},
    } as never,
    hasSession: () => true,
  }
  const service = new ConnectorsService(deps, new HandleRegistry(), 'readOnly')
  ;(service as unknown as { registerConnector: (c: Connector<unknown>) => unknown })
    .registerConnector(session)
  return service
}

describe('a channel that forwards nothing', () => {
  it('opens a handle over a connector that reports no stream', async () => {
    // The defect: this refused with `NO_TRANSPORT: nothing could open a channel`,
    // although the connector had opened one and offered an operation on it.
    const opened = await withScope({ session: 'conversation-1' }, () =>
      make().openChannel('env', { kind: 'ecs', id: 'machine-a' }))

    expect(opened.handle).toBeTruthy()
    // **The operation travels with the handle.** A model reads `ops` to learn
    // what it may call, so a handle that registered without them would be one
    // nothing can name.
    expect(opened.ops.map(op => op.name)).toEqual(['exec'])
  })

  it('registers the operations a model reads off the handle', async () => {
    // **What a streamless channel must still carry is its operation list.** The
    // handle is how a caller names an operation, and a handle registered with an
    // empty list would be one the connector opened and nothing could use. The
    // operation itself runs through `runOnChannel`, which resolves the connector
    // by the target's kind — a path this fixture does not have, because a real
    // SSH connector serves a protocol rather than a kind.
    const opened = await withScope({ session: 'conversation-1' }, () =>
      make().openChannel('env', { kind: 'ecs', id: 'machine-a' }))
    expect(opened.ops).toHaveLength(1)
    expect(opened.ops[0]?.readOnly).toBe(false)
  })
})