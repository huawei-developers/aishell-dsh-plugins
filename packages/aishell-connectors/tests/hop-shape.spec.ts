/**
 * A hop names two environments, and each name has one place.
 *
 * ## The confusion this pins
 *
 * A route hop can name a resource held by **another** environment: a private
 * cluster reached through a cloud account's bastion. That takes two names —
 * whose route this is, and whose resource the hop enters — and they sit at
 * different levels of one object:
 *
 * ```
 * { "target": "<the environment holding it>",  // the hop
 *   "resource": { "kind": "<kind>", "id": "<id>" }, "protocol": "<protocol>" }
 * ```
 *
 * Measured: a model sent `serviceRoute: [{ protocol: 'ssh', resource: { target:
 * 'hw-prod', kind: 'ecs', id: 'bastion' } }]` — the environment inside the
 * resource. The refusal it got back was `serviceRoute[0].resource.target is not
 * a declared property (additionalProperties: false)`, which names the field and
 * nothing about where it belongs, and it concluded that cross-environment hops
 * were unsupported. They are supported; it had put the name one level down.
 *
 * ## What the schema can do about it
 *
 * The levels themselves are right and have to stay: a resource belongs to
 * whoever enumerated it. What was missing is that the model-visible text never
 * stated the shape — so a caller reading the parameter list saw `target` among
 * the hop's properties and nothing telling it that `resource` is a sibling
 * rather than a container. These cases read the schema exactly as the host
 * hands it over.
 */

import { describe, it, expect } from 'vitest'
import { registerTargetTools, type ToolDeps } from '../src/tools.ts'
import { ConnectorsService } from '../src/service.ts'
import { HandleRegistry } from '../src/registry.ts'

/** One property schema as the model receives it. */
interface Property {
  readonly type?: string
  readonly description?: string
  readonly properties?: Record<string, Property>
  readonly items?: Property
}

/** The `targets_route` parameter schema, captured from the registration. */
function routeParameters(): Record<string, Property> {
  const captured: { name: string; parameters: Property }[] = []
  const service = new ConnectorsService({
    readCredential: () => undefined,
    writeCredential: () => true,
    deleteCredential: () => {},
    store: {
      get: () => undefined,
      all: () => [],
      roster: () => [],
      put: () => {},
      file: () => {},
      remove: () => {},
    } as never,
    hasSession: () => true,
  }, new HandleRegistry(), 'readOnly')
  const deps = { service, initiator: () => ({ session: { id: 'conversation-1' } }) } as unknown as ToolDeps
  const ctx = { tools: { register: (definition: never) => { captured.push(definition as never); return () => {} } } }
  registerTargetTools(ctx as never, deps)
  const route = captured.find(definition => definition.name === 'aishell__targets_route')
  if (route === undefined) throw new Error('the route tool was not registered')
  return route.parameters.properties ?? {}
}

/** The object one hop is, whichever list it came from. */
function hopShape(field: 'route' | 'serviceRoute'): Property {
  const parameter = routeParameters()[field]
  const items = parameter?.items
  if (items === undefined) throw new Error(`\`${field}\` declares no item shape`)
  return items
}

describe('a hop\'s two environment names', () => {
  it('puts the holding environment beside the resource, not inside it', () => {
    for (const field of ['route', 'serviceRoute'] as const) {
      const hop = hopShape(field)
      // `target` is the hop's own property …
      expect(hop.properties?.['target']?.type, `${field}: no hop-level target`).toBe('string')
      // … and the resource names a thing inside an environment, nothing more.
      expect(Object.keys(hop.properties?.['resource']?.properties ?? {})).not.toContain('target')
    }
  })

  it('spells the shape out where a caller reads it', () => {
    // **The text is the fix.** A parameter list shows `target` among the hop's
    // properties and says nothing about the resource being a sibling, so a
    // caller that mistook the levels had only the `additionalProperties`
    // refusal to learn from — which names the field and not its place.
    for (const field of ['route', 'serviceRoute'] as const) {
      const description = hopShape(field).properties?.['target']?.description ?? ''
      expect(description, `${field}: says nothing about the placement`).toMatch(/beside `resource`/i)
      // The example is the shape itself, with placeholders — no name from any
      // real AIShell instance to be mistaken for one.
      expect(description).toMatch(/\{\s*"target":\s*"<environment>"/)
    }
  })
})