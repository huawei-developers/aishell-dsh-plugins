/**
 * How an ECS listing turns a server object into a roster entry.
 *
 * ## Why this is worth its own file
 *
 * `ecsRecord` is the one place a listing decides which address a later connection
 * dials, and it has a wrong answer that looks right: the cloud reports both
 * addresses, the private one usually comes first, and taking it made every server
 * in a measured account reachable only through a route — seventeen of those
 * servers had a floating IP the listing never surfaced.
 *
 * The other half is what a caller has to ask for twice when it is omitted. A
 * listing is the call everybody makes; leaving state and the address inventory out
 * of it turned "which of these is running" into one request per question.
 */

import { describe, it, expect } from 'vitest'
import { ecsRecord } from '../src/index.ts'

/** A server object as `/cloudservers/detail` reports it. */
function server(addresses: Record<string, unknown>, extra: Record<string, unknown> = {}): unknown {
  return {
    id: 'f6b4c314-0006-4c4e-a8cd-f8a334a4ae8e',
    name: 'ecs-grape-master-001',
    status: 'ACTIVE',
    flavor: { id: 'c6.large.2' },
    addresses,
    ...extra,
  }
}

describe('ecsRecord — which address a connection dials', () => {
  it('dials the floating address even when the private one is listed first', () => {
    // The measured shape: the object lists the VPC network first and the public
    // one after it. Reading the first entry made this server unreachable from
    // anywhere outside the VPC.
    const record = ecsRecord(server({
      'grape-net': [{ addr: '172.16.2.31', 'OS-EXT-IPS:type': 'fixed' }],
      'grape-public': [{ addr: '1.92.126.251', 'OS-EXT-IPS:type': 'floating' }],
    }))
    expect(record?.endpoint).toEqual({ host: '1.92.126.251', port: 22 })
  })

  it('dials the private address when the server has no public one', () => {
    // A database behind a bastion is exactly this, and it must keep working.
    const record = ecsRecord(server({
      'grape-net': [{ addr: '10.10.3.7', 'OS-EXT-IPS:type': 'fixed' }],
    }))
    expect(record?.endpoint).toEqual({ host: '10.10.3.7', port: 22 })
  })

  it('leaves the endpoint absent when the server reports no address at all', () => {
    const record = ecsRecord(server({}))
    expect(record?.endpoint).toBeUndefined()
    expect(record?.id).toBe('ecs-grape-master-001')
  })
})

describe('ecsRecord — what the listing answers without a second call', () => {
  it('carries both addresses, so a failed dial can name the cause', () => {
    // The connection refusal uses these to tell "the address is private and
    // nothing else is known" from "the path is what to look at".
    const record = ecsRecord(server({
      'grape-net': [{ addr: '172.16.2.31', 'OS-EXT-IPS:type': 'fixed' }],
      'grape-public': [{ addr: '1.92.126.251', 'OS-EXT-IPS:type': 'floating' }],
    }))
    expect(record?.facts).toMatchObject({
      publicHost: '1.92.126.251',
      privateHost: '172.16.2.31',
      status: 'ACTIVE',
      flavor: 'c6.large.2',
    })
  })

  it('names a server by its own name, and falls back to the id', () => {
    // A route names a machine the way a person says it; a uuid is unreadable and
    // is only the fallback for one the cloud never named.
    expect(ecsRecord(server({}))?.id).toBe('ecs-grape-master-001')
    expect(ecsRecord({ id: 'uuid-only', addresses: {} })?.id).toBe('uuid-only')
  })

  it('refuses a server with no id at all', () => {
    // Nothing to file: the roster merges on the name, so a nameless entry would
    // collide with every other nameless one.
    expect(ecsRecord({ name: 'nameless', addresses: {} })).toBeUndefined()
  })
})