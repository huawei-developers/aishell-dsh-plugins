/**
 * The kubeconfig field has to reach the form as a document, not a word.
 *
 * ## The failure this pins
 *
 * Measured end to end: a person pasted a kubeconfig into the credential card and
 * the host answered
 *
 * ```
 * this kubeconfig could not be read: bad indentation of a mapping entry (1:24)
 *  1 | apiVersion: v1 clusters: - cluster:     certificate-aut ...
 * ```
 *
 * The document had arrived as one line. That is not the parser's fault and not
 * the paste's: **`<input type="text">` drops line breaks while taking a value**,
 * so a YAML file loses the only structure it has. The schema has to say that this
 * field holds a document, and the form has to draw the control that keeps one.
 */

import { describe, it, expect } from 'vitest'
import { kubernetesConnector } from '../src/index.ts'
import type { Connector } from '@huaweidevtools/aishell-dsh-connectors'

/** The serialized enrollment schema this connector declares. */
function schemaOf(): { readonly uid?: unknown; readonly refs?: Record<string, unknown> } {
  const connector = kubernetesConnector as Connector<unknown>
  const form = connector.enrollment.find(entry => entry.method === 'form')
  if (form?.method !== 'form') throw new Error('the connector declares no form')
  return form.schema as never
}

/** One field's `meta`, by the name it is declared under. */
function metaOf(field: string): Record<string, unknown> {
  const schema = schemaOf()
  const root = schema.refs?.[String(schema.uid)] as { dict?: Record<string, number> } | undefined
  const index = root?.dict?.[field]
  const node = index === undefined ? undefined : schema.refs?.[String(index)] as { meta?: Record<string, unknown> }
  return node?.meta ?? {}
}

describe('the kubeconfig field', () => {
  it('declares that its value is a document', () => {
    // Without this a form draws an `<input>`, which takes the line breaks out of
    // whatever is pasted into it.
    expect(metaOf('kubeconfig')['extra']).toMatchObject({ multiline: true })
  })

  it('keeps its secret role, whatever else it declares', () => {
    // The flag rides `role`'s second argument precisely so the role survives: a
    // field that stopped being a secret would be one the form draws in the clear.
    expect(metaOf('kubeconfig')['role']).toBe('secret')
  })

  it('accepts a kubeconfig that arrived with its line breaks', () => {
    // The shape the field is for: several lines, indentation carrying meaning.
    const document = [
      'apiVersion: v1',
      'kind: Config',
      'clusters:',
      '- cluster:',
      '    server: https://127.0.0.1:6443',
      '    certificate-authority-data: Y2E=',
      '  name: default',
      'contexts:',
      '- context:',
      '    cluster: default',
      '    user: default',
      '  name: default',
      'current-context: default',
      'users:',
      '- name: default',
      '  user:',
      '    token: t',
    ].join('\n')
    const connector = kubernetesConnector as Connector<unknown>
    const parsed = connector.parse({ kubeconfig: document }, 'form')
    expect(parsed.ok).toBe(true)
  })

  it('refuses the same document when its line breaks were lost', () => {
    // **This is what the person sent**, and the refusal is the honest answer: the
    // fix belongs to the form, not to the parser, which cannot recover a
    // structure the paste destroyed.
    const flattened = 'apiVersion: v1 kind: Config clusters: - cluster: server: https://127.0.0.1:6443'
    const connector = kubernetesConnector as Connector<unknown>
    const parsed = connector.parse({ kubeconfig: flattened }, 'form')
    expect(parsed.ok).toBe(false)
    expect(parsed.ok ? '' : parsed.error).toMatch(/could not be read/)
  })
})
