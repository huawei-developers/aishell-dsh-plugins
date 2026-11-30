/**
 * The browser half's Typert manifest for the framework event stream.
 *
 * **The same descriptor as `../typert.host.ts`, resolved on this side.** The
 * Gateway's `$mount` needs the method facts — namespace, method, whether it
 * streams — to shape the call, and `zod` is available to a dynamic bundle
 * because the shell's main bundle carries it in the platform module table
 * (the shipped `dsh-api-remote-access` client requires `zod` and loads
 * without a module-table error, which is the same reason this may).
 *
 * ## Why the frame schema is the same union as the Host's
 *
 * The two halves describe one wire protocol, so they have to agree or the
 * description becomes a lie that the next editor trusts. **The client does not
 * validate stream frames against this schema** — it parses only the envelope
 * (`parseRemoteStreamServerMessage`) — so a drifted schema here does not drop
 * frames today. It would still be wrong: the
 * next reader comparing the two files cannot tell which one is authoritative, and
 * a future client that does validate would silently lose every frame carrying a
 * `kind` this half never declared.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/client/typert.remote
 */

import { z } from 'zod'
import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info'

/** One framework event, as the wire carries it — the same union the Host declares. */
const frameSchema = () => z.union([
  z.object({
    kind: z.literal('busy'),
    target: z.string(),
    busy: z.boolean(),
    op: z.string(),
    readOnly: z.boolean(),
    session: z.string(),
  }),
  z.object({
    kind: z.literal('target-changed'),
    target: z.string(),
    change: z.enum(['added', 'removed', 'routed']),
  }),
  z.object({
    kind: z.literal('mode-changed'),
    session: z.string(),
    target: z.string(),
    from: z.boolean(),
    to: z.boolean(),
  }),
])

/** What `ctx.remote.$mount` takes. */
export const TYPERT_REMOTE = createTypertRemoteInfo({
  package: '@huaweidevtools/aishell-dsh-connectors',
  methods: {
    'aishellBusy/stream': {
      service: 'aishellBusy',
      description:
        'Stream every framework event a surface draws: which environment a tool call occupies, a target '
        + 'added or removed, and a session\'s authority changing.',
      mode: 'stream',
      invocation: { kind: 'direct' },
      parameters: [],
      cancellation: { parameter: 'signal' },
      result: {
        mode: 'strict',
        typeSymbol: '@huaweidevtools/aishell-dsh-connectors#ClientEvent',
        create: frameSchema,
        description: 'one framework event.',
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