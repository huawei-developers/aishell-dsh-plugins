/**
 * A setting written under the wrong key must be refused, and the right key must
 * be readable before it is written.
 *
 * ## The two failures this pins
 *
 * Measured end to end: a caller sent `{ config: { terraformState: 'obs://…' } }`
 * to a connector whose schema declares `terraformBackend`. The call answered
 * `{}` — success — and the next `terraform_plan` still failed saying the address
 * was unset. Two separate defects produced that:
 *
 *   1. **`validate` kept only the keys it knew and dropped the rest**, so an
 *      object with no recognized key became an empty config and was stored. A
 *      typo was indistinguishable from "clear the settings".
 *   2. **Nothing told the caller what the keys were.** `targets_config` takes a
 *      free object and `targets_list` carried the connector's serialized schema
 *      only, which is a `{ uid, refs }` envelope a model cannot read — so the
 *      only way to learn a name was to guess, and the caller that did this had
 *      to read the connector's source to find it.
 *
 * The rule both now follow: the connector is the authority on its own keys, and
 * it says what they are before anyone writes.
 */

import { describe, it, expect } from 'vitest'
import { ConnectorsService, type ServiceDeps } from '../src/service.ts'
import { HandleRegistry } from '../src/registry.ts'
import { configFieldsOf } from '../src/resolve.ts'
import type { Connector } from '../src/types.ts'

/**
 * A connector with one setting, in the shape a real one declares.
 *
 * **A fixture rather than the cloud connector itself**, because this package's
 * test graph cannot reach another package's sources: `rootDir` here is this
 * package, and importing `aishell-huaweicloud` drags a second `src` tree into a
 * project that does not contain it. The cloud connector's own `validate` is
 * covered by its own suite; what this one pins is the framework's duty — a key
 * outside the declaration must be refused, and the declared keys must be
 * readable.
 */
const configurable: Connector<unknown> = {
  kind: 'cloud',
  label: { en: 'Cloud' },
  icon: { paths: [], description: { en: 'x' } },
  enrollment: [{ method: 'none' }],
  config: {
    // Serialized schemastery, exactly as `z.object({ terraformBackend: … }).toJSON()` emits it.
    schema: {
      uid: 3,
      refs: {
        '1': { type: 'string', meta: { comment: 'Backend', description: 'Where the state lives.' } },
        '3': { type: 'object', meta: { default: {} }, dict: { terraformBackend: 1 } },
      },
    } as never,
    validate(value) {
      const raw = (value ?? {}) as Record<string, unknown>
      const knownKeys = ['terraformBackend']
      const unknown = Object.keys(raw).filter(key => !knownKeys.includes(key))
      if (unknown.length > 0) {
        return {
          ok: false,
          error: `${unknown.join(', ')} is not a setting this connector declares. `
            + `It accepts: ${knownKeys.join(', ')}.`,
        }
      }
      const uri = raw.terraformBackend
      if (uri === undefined || uri === '') return { ok: true, config: {} }
      if (typeof uri !== 'string') return { ok: false, error: 'the state address has to be text' }
      return { ok: true, config: { terraformBackend: uri } }
    },
  },
  parse: () => ({ ok: true, auth: {} }),
  describe: () => ({ method: 'none', label: { en: 'Cloud' }, identity: { id: 'x' } }),
}

/** The target the settings belong to. */
const target = {
  label: 'env',
  kind: 'cloud',
  resources: [],
  route: [],
  serviceRoute: [],
}

/** One target, on a store that keeps what it is handed. */
function make(connector: Connector<unknown>): ConnectorsService {
  const deps: ServiceDeps = {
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
  }
  const service = new ConnectorsService(deps, new HandleRegistry(), 'readOnly')
  ;(service as unknown as { registerConnector: (c: Connector<unknown>) => () => void })
    .registerConnector(connector)
  return service
}

describe('a connector refuses a setting it does not declare', () => {
  const config = configurable.config
  if (config === undefined) throw new Error('this fixture needs a connector with a config')
  const validate = (value: unknown) => config.validate?.(value)

  it('refuses the key the caller guessed, and names the one it accepts', () => {
    // The measured failure: this exact value was answered `ok` with an empty
    // config, so the caller believed the setting was saved.
    const refused = validate({ terraformState: 'obs://bucket/terraform' })
    expect(refused?.ok).toBe(false)
    expect(refused?.ok === false ? refused.error : '').toMatch(/terraformState/)
    // **Naming the accepted key is the point.** A refusal that only said "not
    // recognized" would leave the caller guessing again.
    expect(refused?.ok === false ? refused.error : '').toMatch(/terraformBackend/)
  })

  it('accepts the key it declares', () => {
    const accepted = validate({ terraformBackend: 'obs://bucket/terraform?region=cn-north-4' })
    expect(accepted?.ok).toBe(true)
    expect(accepted?.ok === true ? accepted.config : undefined)
      .toEqual({ terraformBackend: 'obs://bucket/terraform?region=cn-north-4' })
  })

  it('reads an empty object as clearing the settings', () => {
    // The distinction the defect erased: an empty object means "nothing set",
    // which is a different thing from an object full of unrecognized keys.
    const cleared = validate({})
    expect(cleared?.ok).toBe(true)
    expect(cleared?.ok === true ? cleared.config : undefined).toEqual({})
  })

  it('does not store an unrecognized value through the service', () => {
    // The path the tool takes: `setConfig` asks the connector, and a refusal
    // travels back rather than reaching the store.
    const service = make(configurable)
    const refused = service.setConfig('env', { terraformState: 'obs://bucket/terraform' })
    expect(refused.ok).toBe(false)
    expect(refused.ok === false ? refused.message : '').toMatch(/terraformBackend/)
  })
})

describe('a target names the settings its connector accepts', () => {
  it('lists the declared keys, with the sentence that explains each', () => {
    const fields = configFieldsOf(configurable.config?.schema)
    expect(fields.map(field => field.key)).toEqual(['terraformBackend'])
    // The connector's own sentence crosses unchanged — a surface rephrasing it
    // would be a second description to keep in step.
    expect(fields[0]?.description).toBe('Where the state lives.')
  })

  it('lists a setting that carries no sentence, without inventing one', () => {
    // **A key with no description is still a key a caller must know.** Dropping
    // it would leave the setting unwritable; inventing a sentence would be copy
    // the connector never wrote.
    const bare = {
      uid: 1,
      refs: {
        '1': { type: 'object', meta: {}, dict: { region: 2 } },
        '2': { type: 'string', meta: { required: true } },
      },
    } as never
    expect(configFieldsOf(bare)).toEqual([{ key: 'region', required: true }])
  })

  it('carries a translated sentence only when it has the shape the reader resolves', () => {
    // **`LocalizedText` is `{ en, zh? }`, and `en` is required.** A dictionary
    // that wrote only another language is not that type: the host's resolver
    // falls back to `en`, finds nothing, and the sentence arrives empty. Passing
    // it through as `description` would be a cast that says more than the value
    // does, so the field is listed with its key and no sentence instead.
    const schema = {
      uid: 1,
      refs: {
        '1': { type: 'object', meta: {}, dict: { a: 2, b: 3, c: 4 } },
        '2': { type: 'string', meta: { description: { en: 'Both', zh: '两种' } } },
        '3': { type: 'string', meta: { description: { zh: '只有中文' } } },
        '4': { type: 'string', meta: { description: 'Plain' } },
      },
    } as never
    const byKey = Object.fromEntries(configFieldsOf(schema).map(field => [field.key, field.description]))
    expect(byKey).toEqual({ a: { en: 'Both', zh: '两种' }, b: undefined, c: 'Plain' })
  })

  it('skips a nested object rather than flattening it', () => {
    // A setting is a scalar, and `targets_config` takes one object of them: a
    // subtree has no key a caller could write under.
    const nested = {
      uid: 1,
      refs: {
        '1': { type: 'object', meta: {}, dict: { region: 2, advanced: 3 } },
        '2': { type: 'string', meta: {} },
        '3': { type: 'object', meta: {}, dict: {} },
      },
    } as never
    expect(configFieldsOf(nested).map(field => field.key)).toEqual(['region'])
  })

  it('answers nothing for a connector that declares no configuration', () => {
    // Most connectors: a target of theirs has no settings and `targets_config`
    // is refusable for it.
    expect(configFieldsOf(undefined)).toEqual([])
  })

  it('carries the list on every summary of a configured target', () => {
    // **Beside the value, not only on the connector list.** A caller reading a
    // target has to be able to name a setting without a second call, which is
    // what `targets_list` is for.
    const service = make(configurable)
    const summary = service.listTargets()[0]
    expect(summary?.configFields?.map(field => field.key)).toEqual(['terraformBackend'])
  })

  it('omits the list for a target whose connector declares none', () => {
    const bare: Connector<unknown> = {
      kind: 'cloud',
      label: { en: 'Cloud' },
      icon: { paths: [], description: { en: 'x' } },
      enrollment: [{ method: 'none' }],
      parse: () => ({ ok: true, auth: {} }),
      describe: () => ({ method: 'none', label: { en: 'Cloud' }, identity: { id: 'x' } }),
    }
    const summary = make(bare).listTargets()[0]
    // Absent, not empty: "this connector has no settings" is a fact a caller
    // reads from the key's absence, the same rule `probe` follows.
    expect(summary !== undefined && 'configFields' in summary).toBe(false)
  })
})