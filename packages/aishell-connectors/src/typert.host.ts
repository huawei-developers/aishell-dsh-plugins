/**
 * The Typert manifest for this package's Remote stream.
 *
 * ## Why it is hand-written
 *
 * `@deepseek-ai/dsh-typert-generator` produces this file from source types, and
 * it cannot run here: it requires `@deepseek-ai/dsh-typert-protocol` to be a
 * workspace member, and in this repository that is a published dependency. The
 * loader has a supported path for exactly this case —
 *
 * > Manual `ctx.typert.register()` remains available for contributions that do
 * > not use a `./typert` artifact (hand-written wire schemas, tests, non-loader
 * > compositions).
 *
 * — and the `./typert` export is the loader's discovery point, so the manifest
 * below is read the same way a generated one would be. Its shape is copied from
 * `@deepseek-ai/dsh-api-remote-access/lib/typert.host.js`, which is the working
 * reference.
 *
 * ## What the Gateway needs, and what each part does
 *
 * - `package` and `face` identify the contribution.
 * - `schemas` are the zod factories the descriptors' codecs name.
 * - `invocations` is what `claimsEndpoint` matches on. Without it the browser's
 *   call answers `invocation-unavailable`, and with a descriptor whose
 *   `mode` is not `'stream'` it answers `signature-invalid` — both are the
 *   Gateway telling you which half is wrong.
 * - `model` is reflection metadata; an empty one is valid for a package whose
 *   services are not themselves Remote-callable.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/typert.host
 */

import { z } from 'zod'
import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info'

/** One framework event, as the wire carries it. */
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

/**
 * The stream's one endpoint.
 *
 * `mode: 'stream'` is not optional: the carrier is the stream half of the mux,
 * and a unary descriptor there is refused at call time. `cancellation` names the
 * reserved final parameter the subscriber's lifetime arrives in, which is how a
 * closed tab ends the generator.
 */
const $remote = createTypertRemoteInfo({
  package: '@huaweidevtools/aishell-dsh-connectors',
  methods: {
    'aishellBusy/stream': {
      service: 'aishellBusy',
      description:
        'Stream the framework events a surface draws: which environment a tool call occupies, a target '
        + 'added/removed/re-routed, and a session\'s authority changing. One stream for all three, '
        + 'because the browser\'s connection budget is the constraint and the kind is a field.',
      mode: 'stream',
      invocation: { kind: 'direct' },
      parameters: [],
      cancellation: { parameter: 'signal' },
      result: {
        mode: 'strict',
        typeSymbol: '@huaweidevtools/aishell-dsh-connectors#ClientEvent',
        create: frameSchema,
        description: 'one framework event.',
        jsonSchema: { type: 'object', additionalProperties: true },
      },
    },
  },
}, z)

/** What the Loader reads from this package's `./typert` export. */
export const TYPERT = {
  package: '@huaweidevtools/aishell-dsh-connectors',
  face: 'host' as const,
  schemas: [{ name: 'ClientEvent', create: frameSchema }],
  get invocations() { return $remote.descriptors },
  model: { services: [], events: [], objects: [] },
}