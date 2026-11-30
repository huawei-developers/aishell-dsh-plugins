/**
 * Every field a handler returns has to be declared in its output schema.
 *
 * ## The failure this pins
 *
 * A tool's `output.schema` is validated by the host with
 * `additionalProperties: false`, and an undeclared property does not merely get
 * dropped — **it fails the whole call**. So a handler that returns a field the
 * declaration forgot turns the tool into one that never answers, and nothing in
 * the type system connects the two: the handler builds a plain object, the
 * schema is a separate literal, and the gap only opens at run time.
 *
 * Measured: `configFields` was added to the target summary so a caller could
 * name a setting, and the handler began returning it, while `targets_list`'s
 * declaration still listed only `config`. Every listing would have failed.
 *
 * ## Why it walks rather than names the fields
 *
 * A test that asserted `configFields` specifically would pass the moment that
 * one field were declared and say nothing about the next one. This compares the
 * two sides — what the handler returns, and what the schema admits — so the gap
 * is reported in the same breath as it is created.
 */

import { describe, it, expect } from 'vitest'
import { registerTargetTools, type ToolDeps } from '../src/tools.ts'
import { ConnectorsService } from '../src/service.ts'
import { HandleRegistry } from '../src/registry.ts'
import type { Connector } from '../src/types.ts'

/** One target whose connector declares a setting, so the list has one to name. */
const configurable: Connector<unknown> = {
  kind: 'cloud',
  label: { en: 'Cloud' },
  icon: { paths: [], description: { en: 'x' } },
  enrollment: [{ method: 'none' }],
  config: {
    schema: {
      uid: 3,
      refs: {
        '1': { type: 'string', meta: { description: 'Where the state lives.' } },
        '3': { type: 'object', meta: { default: {} }, dict: { terraformBackend: 1 } },
      },
    } as never,
    validate: value => ({ ok: true, config: (value ?? {}) as Record<string, unknown> }),
  },
  parse: () => ({ ok: true, auth: {} }),
  describe: () => ({ method: 'none', label: { en: 'Cloud' }, identity: { id: 'x' } }),
}

/** The target that connector serves. */
const target = { label: 'env', kind: 'cloud', resources: [], route: [], serviceRoute: [] }

/** One registered tool, as the fake registry captured it. */
/** One registered tool, as `defineTool` produced it. */
interface Captured {
  readonly name: string
  /** The validated result shape; `additionalProperties: false` at the root. */
  readonly output?: { readonly schema?: { readonly properties?: Readonly<Record<string, unknown>> } }
  readonly execute: (args: unknown, exec: unknown) => Promise<unknown>
}

/** Capture every `defineTool` definition without mounting a host. */
function tools(): readonly Captured[] {
  const captured: Captured[] = []
  const deps: ToolDeps = {
    service: new ConnectorsService({
      readCredential: () => ({ ak: 'x', sk: 'y' }),
      writeCredential: () => true,
      deleteCredential: () => {},
      store: {
        get: (label: string) => (label === target.label ? (target as never) : undefined),
        all: () => [target as never],
        roster: () => [],
        put: () => {},
        file: () => {},
        remove: () => {},
      } as never,
      hasSession: () => true,
    }, new HandleRegistry(), 'readOnly'),
    // The confirmation channel is absent: every case here is a read.
  }
  const ctx = {
    tools: {
      register: (definition: Captured) => {
        captured.push(definition)
        return () => {}
      },
    },
  }
  const service = deps.service as ConnectorsService
  ;(service as unknown as { registerConnector: (c: Connector<unknown>) => () => void })
    .registerConnector(configurable)
  registerTargetTools(ctx as never, deps)
  return captured
}

/** The keys of a plain object, one level down, for the values a handler built. */
function keysOf(value: unknown): readonly string[] {
  return typeof value === 'object' && value !== null ? Object.keys(value) : []
}

describe('a tool answers only what its output schema declares', () => {
  it('returns nothing the declaration forgot', async () => {
    const listed = tools().find(tool => tool.name === 'aishell__targets_list')
    expect(listed).toBeDefined()
    if (listed?.output?.schema === undefined) throw new Error('the listing declares no output schema')

    // A tool reads the conversation's authority, so the fake call names one.
    const answer = await listed.execute({}, { agent: { session: { id: 'conversation-1' } } })
    const declared = Object.keys(listed.output.schema.properties ?? {})
    // **What the handler returned, minus what the declaration admits.** The
    // expectation is the empty list: every returned key is declared. Written
    // this way rather than "returned ⊆ returned" so a forgotten field shows up
    // as a name, and so the assertion cannot pass by comparing an array to
    // itself.
    const undeclared = keysOf(answer).filter(key => !declared.includes(key))
    expect(undeclared).toEqual([])

    // The same question one level down, where the target rows live: a field
    // added to `TargetSummary` and projected by the handler is exactly the shape
    // that slipped through before.
    const rowSchema = (listed.output.schema.properties?.['targets'] as
      | { items?: { properties?: Readonly<Record<string, unknown>> } }
      | undefined)?.items
    const declaredRowKeys = Object.keys(rowSchema?.properties ?? {})
    const firstRow = (answer as { targets?: readonly Record<string, unknown>[] }).targets?.[0]
    const undeclaredRow = keysOf(firstRow).filter(key => !declaredRowKeys.includes(key))
    expect(undeclaredRow).toEqual([])
  }, 10_000)

  it('declares the setting names a caller has to write under', async () => {
    // **This one is named on purpose.** `config` is opaque and `targets_config`
    // takes a free object, so a listing that carries the value but not its keys
    // leaves the caller guessing — and the guess this pins was stored as an
    // empty config.
    const listed = tools().find(tool => tool.name === 'aishell__targets_list')
    if (listed?.output?.schema === undefined) throw new Error('the listing declares no output schema')
    const answer = (await listed.execute({}, { agent: { session: { id: 'conversation-1' } } })) as {
      targets: readonly Record<string, unknown>[]
    }
    const row = answer.targets[0]
    expect(row?.['configFields']).toEqual([
      { key: 'terraformBackend', description: 'Where the state lives.', required: false },
    ])
  }, 10_000)
})