/**
 * The Typert manifest for the credential form's push channel.
 *
 * **Hand-written**, because `@deepseek-ai/dsh-typert-generator` cannot run in this
 * repository: it requires `@deepseek-ai/dsh-typert-protocol` to be a workspace
 * member, and here it is a published dependency. The loader supports exactly this
 * case — "Manual `ctx.typert.register()` remains available for contributions that
 * do not use a `./typert` artifact (hand-written wire schemas, …)" — and
 * `./typert` is its discovery point. The shape is copied from
 * `@deepseek-ai/dsh-api-remote-access/lib/typert.host.js`, the working reference.
 *
 * @module @huaweidevtools/aishell-dsh-client-credentials/typert.host
 */

import { z } from 'zod'
import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info'

/**
 * One form request.
 *
 * `schema` is `unknown` on the wire on purpose: it is the connector's serialized
 * schemastery declaration, and this package draws it without interpreting it —
 * a typed shape here would be a second opinion about a declaration the connector
 * owns.
 */
const frameSchema = () => z.union([
  z.object({
    kind: z.literal('request'),
    id: z.string(),
    sessionId: z.string(),
    title: z.string(),
    schema: z.unknown(),
    // Declared, not merely allowed: a zod object strips keys it does not name,
    // so a field left out here would be dropped in transit. See `error` below.
    hidesWhen: z.record(z.string(), z.array(z.string())).optional(),
    // **Declared, not merely allowed.** A zod object strips keys it does not
    // name, so an unstripped field left out here would be dropped in transit and
    // the reopened card would arrive with nothing to say.
    error: z.string().optional(),
  }),
  z.object({
    kind: z.literal('settled'),
    id: z.string(),
    sessionId: z.string(),
    outcome: z.enum(['submitted', 'cancelled', 'unavailable']),
  }),
])

const $remote = createTypertRemoteInfo({
  package: '@huaweidevtools/aishell-dsh-client-credentials',
  methods: {
    'aishellCredentialForm/stream': {
      service: 'aishellCredentialForm',
      description:
        'Stream every credential form a connector asks for, for as long as the caller listens. The '
        + 'request carries the fields and the conversation; the answer goes back on the submit route, '
        + 'so nothing secret travels here.',
      mode: 'stream',
      invocation: { kind: 'direct' },
      parameters: [],
      cancellation: { parameter: 'signal' },
      result: {
        mode: 'strict',
        typeSymbol: '@huaweidevtools/aishell-dsh-client-credentials#FormRequestFrame',
        create: frameSchema,
        description: 'one form request.',
        jsonSchema: {
          type: 'object',
          properties: { kind: { type: 'string' } },
          required: ['kind'],
          additionalProperties: true,
        },
      },
    },
  },
}, z)

/** What the Loader reads from this package's `./typert` export. */
export const TYPERT = {
  package: '@huaweidevtools/aishell-dsh-client-credentials',
  face: 'host' as const,
  schemas: [{ name: 'FormRequestFrame', create: frameSchema }],
  get invocations() { return $remote.descriptors },
  model: { services: [], events: [], objects: [] },
}