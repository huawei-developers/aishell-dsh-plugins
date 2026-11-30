/**
 * The credential form, rendered into `conversation.composer`.
 *
 * ## What renders here, and only this
 *
 * One thing: **the fields a connector declared**, for the request a person is
 * answering. A connector asks through `aishell/credential-request`, the Host
 * hands the request to this package, and `SchemaFields` draws the fields — a
 * MySQL password form for a database, an AK/SK pair for a cloud account, an
 * SSH key for a bastion. This package knows none of those systems; it draws a
 * schema and returns a value.
 *
 * ## Why the Huawei Cloud account card is gone
 *
 * It predated the operations framework and held one AK/SK pair under one
 * global key (`aishell-credential`), beside the per-environment credentials the
 * framework files under `target/<label>`. The same account was therefore
 * entered twice, on two surfaces, into two stores — and the chip that opened
 * the card could not answer "which environment is this key for".
 *
 * Environments own their credentials, and AI Shell's own login is OIDC, which is
 * a different question from any cloud account's key.
 * So the card, its chips and its IAM login are removed rather than kept beside
 * the framework: two answers to "where is a credential" is the state this
 * design exists to avoid.
 *
 * @module @huaweidevtools/aishell-dsh-client-credentials/client/CredentialRequestForm
 */

import { type ReactNode } from 'react'
import { SchemaFields } from './SchemaFields.tsx'
import type { CredentialFormInteraction } from './CredentialFormInteraction.ts'

/** The fields a person is being asked to fill. */
export type CredentialFormRequestView = NonNullable<CredentialFormInteraction['request']>

/** What the conversation slot injects into this body. */
export interface CredentialRequestFormInjected {
  /** The request to answer, or `undefined` when none is open. */
  readonly currentRequest: () => CredentialFormRequestView | undefined
  /**
   * The host's language picker.
   *
   * A connector may declare a field's name as `{ en, zh }` through
   * schemastery's `extra`, and which language is active is the host's fact, not
   * this card's.
   */
  readonly resolveText: (text: { readonly en: string; readonly [locale: string]: string }) => string
}

/**
 * The form body.
 *
 * @param props - the open request, or nothing.
 * @returns the fields for that request.
 */
export function CredentialRequestForm({
  currentRequest, resolveText,
}: CredentialRequestFormInjected): ReactNode {
  const request = currentRequest()
  // Render nothing when no connector is asking: the composer keeps its ordinary
  // input, which is the state the chain's selector already chose for us.
  if (request === undefined) return null
  return (
    <SchemaFields
      schema={request.schema}
      title={request.title}
      {...(request.hidesWhen === undefined ? {} : { hidesWhen: request.hidesWhen })}
      {...(request.error === undefined ? {} : { error: request.error })}
      resolveText={resolveText}
      onSubmit={value => { request.answer({ kind: 'submitted', value }) }}
      onCancel={() => { request.answer({ kind: 'cancelled' }) }}
    />
  )
}
