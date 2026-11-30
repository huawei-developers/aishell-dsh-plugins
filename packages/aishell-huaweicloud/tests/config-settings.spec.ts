/**
 * The settings a connector draws and the settings it accepts are one list.
 *
 * ## The drift this pins
 *
 * A connector declares its settings twice: a schema a form draws, and a
 * `validate` that decides whether a write may be stored. Nothing in the type
 * system connects them, so a key can be added to one and forgotten in the
 * other — and the two failures look nothing alike:
 *
 *   - a key in `validate` and not in the schema is a name no form offers,
 *   - a key in the schema and not in `validate` is a field the form shows and
 *     the write then refuses.
 *
 * Measured: a caller sent `{ terraformState: 'obs://…' }` to this connector,
 * whose schema declares `terraformBackend`. The write was accepted with an empty
 * config, the next `terraform_plan` failed saying the address was still unset,
 * and the key the caller needed was in a list it could not read.
 *
 * ## Why the expectation is derived rather than typed out
 *
 * A test naming `terraformBackend` would keep passing after a second setting was
 * added to one side only. Reading the keys out of the schema is what makes the
 * comparison cover whatever the connector declares today.
 */

import { describe, it, expect } from 'vitest'
import { huaweicloudConnector } from '../src/index.ts'

/** The keys the serialized schema declares, read the way a form reads them. */
function schemaKeys(schema: unknown): readonly string[] {
  const root = schema as { uid?: unknown; refs?: Record<string, unknown> } | undefined
  const refs = root?.refs
  if (refs === undefined || typeof root?.uid !== 'number') return []
  const node = refs[String(root.uid)] as { type?: string; dict?: Record<string, unknown> } | undefined
  return node?.type === 'object' ? Object.keys(node.dict ?? {}) : []
}

describe('the settings this connector declares', () => {
  const config = huaweicloudConnector.config
  if (config === undefined) throw new Error('the cloud connector declares no configuration')

  it('accepts exactly the keys its schema draws', () => {
    const declared = schemaKeys(config.schema)
    expect(declared.length).toBeGreaterThan(0)
    // Every drawn key is one a write may carry …
    const value = Object.fromEntries(declared.map(key => [key, 'obs://bucket/terraform?region=cn-north-4']))
    expect(config.validate?.(value)?.ok).toBe(true)
    // … and a key the schema does not draw is refused, whatever it is called.
    const invented = config.validate?.({ ...value, notASetting: 'x' })
    expect(invented?.ok).toBe(false)
  })

  it('names the accepted keys when it refuses one', () => {
    // **Naming them is the whole value of the refusal.** A caller that guessed
    // wrong cannot tell which spelling was right; the message has to say it.
    const refused = config.validate?.({ terraformState: 'obs://bucket/terraform' })
    expect(refused?.ok).toBe(false)
    const message = refused?.ok === false ? refused.error : ''
    for (const key of schemaKeys(config.schema)) expect(message).toContain(key)
  })

  it('reads an empty object as clearing the settings, not as a mistake', () => {
    // The distinction the old `validate` erased: "nothing set" is a real answer,
    // and it is what a target with no address stores.
    const cleared = config.validate?.({})
    expect(cleared?.ok).toBe(true)
    expect(cleared?.ok === true ? cleared.config : undefined).toEqual({})
  })
})