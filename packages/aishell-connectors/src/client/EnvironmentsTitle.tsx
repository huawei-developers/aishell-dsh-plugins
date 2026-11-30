/**
 * The environments tab's chip title: the mark, then the tab's label.
 *
 * ## Why this exists at all
 *
 * A tab's chip shows the title it captured when it was opened unless the type
 * registers here — `SidebarRight.tsx` dispatches this seat with
 * `fallback={tab.title}`, plain text. Every other tab type that carries a glyph
 * does it the same way (`ui-sidebar-right`'s own guide registers `GuideTitle`
 * with a compass), so this is the mechanism, not a workaround.
 *
 * **The label comes from the tab, not from this package.** The title was
 * translated when the tab opened and re-read by the strip on a language change;
 * asking the dictionary again here would be a second source for the same words.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/client/EnvironmentsTitle
 */

import type { ReactNode } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { EnvironmentsIcon } from './EnvironmentsIcon.tsx'
import C from './panel.module.css'

/**
 * The chip's title content.
 *
 * @param props - the runtime seat, which carries the tab information hook.
 * @returns the mark followed by the tab's title text.
 */
export function EnvironmentsTitle({ useTabInfo }: PropsRuntime<'sidebar.right.pane.tab.title'>): ReactNode {
  const { tab } = useTabInfo()
  return (
    <>
      <EnvironmentsIcon className={C.tabIcon} />
      {tab.title}
    </>
  )
}