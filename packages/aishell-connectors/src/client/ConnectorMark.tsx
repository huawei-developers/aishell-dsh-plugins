/**
 * The mark a surface draws for the connector serving one environment.
 *
 * ## Why this is its own module
 *
 * Two surfaces need it and they must agree. The right-side panel draws it on the
 * environment's line and the configuration page draws it beside the environment's
 * name; a second copy would be a second place for the tone rule to drift, and the
 * tone is the whole point of the mark — it is how a person sees, without a word,
 * that this environment's credential is missing or was refused.
 *
 * ## Why a drawing and not the connector's name
 *
 * A capsule reading `huaweicloud` said which package serves the environment,
 * which is a fact about the install. The drawing says the same thing in the space
 * the name was taking from the environment's own label, and its colour can carry
 * a fact a word could not.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/client/ConnectorMark
 */

import type { ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { ConnectorRow, TargetRow } from './api.ts'
import styles from './panel.module.css'

/** The bound translator for this plugin's dictionary. */
type Translate = TranslateNS<'aishell-connectors'>

/**
 * One environment's connector mark, toned by that environment's credential state.
 *
 * **The tone is the row's fact, not the connector's.** The drawing is the same for
 * every environment a connector serves; what a surface needs to say is whether
 * *this* one is usable. `state-warn-primary` is the palette's warning ink, which
 * is what the design system paints a state a person has to act on.
 *
 * A connector that declared no mark renders nothing rather than a placeholder: a
 * blank space reads as a layout that has not finished, and a grey box reads as a
 * broken install. The environment's name is already there either way.
 *
 * @param props - the environment, the connectors a surface read, and the
 *   translator.
 * @returns the mark, or nothing when the connector declared none.
 */
export function ConnectorMark({ target, connectors, t, resolveText }: {
  readonly target: Pick<TargetRow, 'label' | 'kind' | 'credential'>
  readonly connectors: readonly ConnectorRow[]
  readonly t: Translate
  /** The reader's language, so the connector's own name is spelled the way they set it. */
  readonly resolveText: (text: { readonly en: string; readonly zh?: string }) => string
}): ReactNode {
  const icon = connectors.find(connector => connector.kind === target.kind)?.icon
  if (icon === undefined) return null
  // **Unusable covers both ends of a credential's life**: nothing filed, and
  // something the system refused. Each needs the same attention, and each reads
  // as the same tone.
  const usable = target.credential === 'verified' || target.credential === 'unverified'
  const name = t('row.connectorMark', {
    connector: resolveText(icon.description),
    target: target.label,
    state: usable ? t('row.markUsable') : t('row.markNeedsAttention'),
  })
  return (
    <span
      className={styles.connectorMark}
      data-state={usable ? 'usable' : 'attention'}
      role="img"
      aria-label={name}
      title={name}
    >
      <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
        {/*
          **Indexed by position, which is the identity of a path.** The array is
          fixed at declaration time and a path has no name of its own; a key
          derived from the `d` string would re-mount every path whenever a
          connector reordered or edited one, and the element carries no state to
          lose either way.
        */}
        {icon.paths.map((d, ordinal) => (
          <path
            // oxlint-disable-next-line no-array-index-key -- a path's position is its identity
            key={ordinal}
            d={d}
            fill="none"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ))}
      </svg>
    </span>
  )
}
