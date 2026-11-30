/**
 * Unmounting a connector is one of the five teardown paths, and it must release
 * the channels that connector spoke for.
 *
 * ## Two defects this pins
 *
 * The disposer returned by `registerConnector` is a Cordis effect, so returning a
 * promise is what makes the framework wait for the closes. It used to `void` the
 * call, which left every handle of that connector alive until its TTL — a reload
 * accumulated sessions on sockets nothing could speak to any more.
 *
 * And it returned early when `connector.kind` was undefined, so a
 * **protocol-only** connector (mysql, ssh) closed nothing at all on unmount. Those
 * are exactly the connectors whose handles hold a socket.
 */

import { describe, it, expect } from 'vitest'
import { ConnectorsService, type ServiceDeps } from '../src/service.ts'
import { withScope } from '../src/call.ts'
import { HandleRegistry } from '../src/registry.ts'
import type { Connector } from '../src/types.ts'

/** What the connector closed. */
const closed: string[] = []

/** A protocol-only connector whose channel records its own close. */
const mysql: Connector<unknown> = {
  protocol: 'mysql',
  label: { en: 'MySQL' },
  // A fixture row needs no drawing; the contract requires one.
  icon: { paths: [], description: { en: 'x' } },
  enrollment: [{ method: 'none' }],
  parse: () => ({ ok: true, auth: {} }),
  describe: () => ({ method: 'none', label: { en: 'MySQL' }, identity: { id: 'mysql' } }),
  connectStream: async () => ({
    // A protocol channel wraps a stream that is already authenticated, so its
    // operations read no credential and the framework has none to hand it.
    ops: [],
    credential: 'none',
    run: async () => ({}),
    close: async () => { closed.push('mysql-channel') },
  }),
}

/** The target's own connector: it serves the kind, and is not the one unmounted. */
const host: Connector<unknown> = {
  kind: 'mysql-host',
  label: { en: 'MySQL host' },
  icon: { paths: [], description: { en: 'x' } },
  enrollment: [{ method: 'none' }],
  parse: () => ({ ok: true, auth: {} }),
  describe: () => ({ method: 'none', label: { en: 'MySQL host' }, identity: { id: 'host' } }),
  connect: async () => ({
    // The edge the walk opens; its socket is what the protocol channel wraps.
    stream: { end() {}, on() { return this } } as never,
    ops: [],
    credential: 'none',
    run: async () => ({}),
    close: async () => {},
  }),
}

/** Build a service holding one target with one mysql resource. */
function make() {
  const target = {
    label: 'db-host',
    kind: 'mysql-host',
    resources: [{ kind: 'mysql', id: 'db-0', protocol: 'mysql' }],
    route: [],
    serviceRoute: [],
  }
  const deps: ServiceDeps = {
    readCredential: () => undefined,
    writeCredential: () => true,
    deleteCredential: () => {},
    store: {
      get: (label: string) => (label === target.label ? (target as never) : undefined),
      all: () => [target as never],
      roster: () => [target.resources[0] as never],
      put: () => {},
      file: () => {},
      remove: () => {},
    } as never,
    hasSession: () => true,
  }
  const service = new ConnectorsService(deps, new HandleRegistry(), 'readOnly')
  service.registerConnector(host)
  return { service, target }
}

describe('unmounting a protocol-only connector releases its channels', () => {
  it('closes the open handle instead of leaving it to the TTL', async () => {
    closed.length = 0
    const { service } = make()
    const unmount = service.registerConnector(mysql)

    await withScope({ session: 'conversation-1' }, async () => {
      await service.openChannel('db-host', { kind: 'mysql', id: 'db-0' })
    })

    // The disposer must be awaited: that is what makes a reload wait for the
    // closes rather than racing the next generation of the same connector.
    await unmount()

    expect(closed).toEqual(['mysql-channel'])
  })

  it('returns a disposer that is awaitable', () => {
    // The shape is the contract: a Cordis effect waits on a returned promise, and
    // a `void`-ed one is invisible to the framework.
    const { service } = make()
    const unmount = service.registerConnector(mysql)
    expect(unmount).toBeTypeOf('function')
    expect(unmount()).toBeInstanceOf(Promise)
  })
})
