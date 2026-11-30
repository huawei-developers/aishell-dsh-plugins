/**
 * The browser half's Typert manifest for the form-request stream.
 *
 * The same descriptor as `../typert.host.ts`, resolved on this side; `$mount`
 * needs the method facts to shape the call. `zod` is available to a dynamic
 * bundle because the shell's main bundle carries it in the platform module table
 * (the shipped `dsh-api-remote-access` client requires `zod` and loads
 * without a module-table error).
 *
 * @module @huaweidevtools/aishell-dsh-client-credentials/client/typert.remote
 */

import { z } from 'zod'
import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info'

const frameSchema = () => z.union([
  z.object({
    kind: z.literal('request'),
    id: z.string(),
    sessionId: z.string(),
    title: z.string(),
    schema: z.unknown(),
    // See the host manifest: an undeclared key is stripped before it reaches
    // the card.
    hidesWhen: z.record(z.string(), z.array(z.string())).optional(),
    error: z.string().optional(),
  }),
  z.object({
    kind: z.literal('settled'),
    id: z.string(),
    sessionId: z.string(),
    outcome: z.enum(['submitted', 'cancelled', 'unavailable']),
  }),
])

export const TYPERT_REMOTE = createTypertRemoteInfo({
  package: '@huaweidevtools/aishell-dsh-client-credentials',
  methods: {
    'aishellCredentialForm/stream': {
      service: 'aishellCredentialForm',
      description: 'Stream every credential form a connector asks for.',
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
