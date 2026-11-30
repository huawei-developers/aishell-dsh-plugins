/**
 * Reading a request body out of a swagger schema.
 *
 * ## The rule under test
 *
 * `required` in the flattened contract means **"a caller must send this path in
 * this request"**, and the document never says that directly: it says what each
 * object requires of its own properties. So the answer is the conjunction down
 * the path, and getting it wrong goes in one of two directions, both measured
 * against the real `CreateServers` swagger:
 *
 *   - Ignoring the parents marks every nested field of a required object
 *     required, so a request that needs a handful is reported as needing all
 *     of them.
 *   - Ignoring the children hides the one line that says the request needs an
 *     array at all: `nics` is required, and the document requires nothing inside
 *     each element, so a required-fields-only reading never mentions it.
 *
 * The other half is shape: a path has to be where a value goes, so containers
 * are dropped — except a required container whose contents it requires nothing
 * of, which is the only line that can carry that fact.
 */

import { describe, it, expect } from 'vitest'
import { flattenBody, type Schema } from '../src/contract.ts'

/** A document's `definitions`, as the swagger holds them. */
function defs(definitions: Record<string, Schema>): Record<string, Schema> {
  return definitions
}

describe('flattenBody', () => {
  it('requires a path only when every object above it required the way here', () => {
    const schema: Schema = {
      $ref: '#/definitions/PrePaidServer',
    }
    const definitions = defs({
      PrePaidServer: {
        required: ['name', 'imageRef'],
        properties: {
          name: { type: 'string' },
          imageRef: { type: 'string' },
          publicip: { $ref: '#/definitions/Publicip' },
        },
      },
      Publicip: {
        required: ['eip'],
        properties: { eip: { $ref: '#/definitions/Eip' } },
      },
      Eip: {
        required: ['bandwidth'],
        properties: { bandwidth: { type: 'integer' } },
      },
    })
    const fields = flattenBody(schema, definitions, '', true, 0)
    const required = fields.filter(f => f.required).map(f => f.path)
    // `publicip` is not required of the body, so nothing inside it is required
    // of the request — even though `publicip` requires `eip` and `eip` requires
    // `bandwidth`.
    expect(required).toEqual(['name', 'imageRef'])
    expect(fields.map(f => f.path)).toContain('publicip.eip.bandwidth')
  })

  it('emits a path for a required array whose contents require nothing', () => {
    // The case a real CreateServers body has: `nics` is required, and each
    // element requires no field of its own.
    const schema: Schema = {
      required: ['nics'],
      properties: {
        nics: { type: 'array', items: { $ref: '#/definitions/Nic' } },
      },
    }
    const definitions = defs({
      Nic: { properties: { subnet_id: { type: 'string' } } },
    })
    const fields = flattenBody(schema, definitions, '', true, 0)
    expect(fields.filter(f => f.required).map(f => f.path)).toEqual(['nics[]'])
    // The child is still listed, and says it is optional.
    expect(fields.find(f => f.path === 'nics[].subnet_id')?.required).toBe(false)
  })

  it('does not duplicate a container whose children already carry the requirement', () => {
    const schema: Schema = {
      required: ['server'],
      properties: { server: { $ref: '#/definitions/Server' } },
    }
    const definitions = defs({
      Server: { required: ['name'], properties: { name: { type: 'string' } } },
    })
    const fields = flattenBody(schema, definitions, '', true, 0)
    expect(fields.map(f => f.path)).toEqual(['server.name'])
  })

  it('drops an optional container with no required contents', () => {
    const schema: Schema = {
      properties: { tags: { type: 'array', items: { type: 'string' } } },
    }
    const fields = flattenBody(schema, defs({}), '', true, 0)
    expect(fields).toEqual([
      { path: 'tags[]', type: 'array<string>', required: false, description: '' },
    ])
  })

  it('keeps only the first sentence of a description', () => {
    // Descriptions are documentation; measured, keeping them whole doubles the
    // contract and says nothing a caller formats a request with.
    const schema: Schema = {
      properties: {
        name: { type: 'string', description: 'The name.\nSecond paragraph with links.' },
      },
    }
    expect(flattenBody(schema, defs({}), '', true, 0)[0]?.description).toBe('The name.')
  })

  it('stops instead of recursing forever on a self-referential schema', () => {
    const schema: Schema = { $ref: '#/definitions/Node' }
    const definitions = defs({
      Node: { properties: { next: { $ref: '#/definitions/Node' }, name: { type: 'string' } } },
    })
    // Depth bounds it; the point is that it returns rather than overflowing.
    expect(() => flattenBody(schema, definitions, '', true, 0)).not.toThrow()
  })
})
