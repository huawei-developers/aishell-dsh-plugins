import type { ReactNode } from 'react'

/** Props every product icon component takes. */
export interface EnvironmentsIconProps {
  /** Rendered size in CSS px; the default is the sidebar row's own. */
  readonly size?: number | undefined
  /** Extra class for layout placement; colour rides `currentColor`. */
  readonly className?: string | undefined
}

/**
 * The environments mark: a stack of layers.
 *
 * Environments are systems, and the mark says "more than one" without implying a
 * cloud, a cluster or a database — this framework knows none of those.
 *
 * The same component serves the left-sidebar entry and the right-sidebar tab's
 * guide card, which is why it takes the product icon's props rather than a fixed
 * size: the two seats draw at different dimensions, and a hard-coded 16 would be
 * the wrong one in one of them.
 *
 * @param props - size and class, both optional.
 * @returns the icon.
 */
export function EnvironmentsIcon({ size = 16, className }: EnvironmentsIconProps = {}): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M8 2 1.5 5 8 8l6.5-3L8 2ZM1.5 8 8 11l6.5-3M1.5 11 8 14l6.5-3"
        fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round"
      />
    </svg>
  )
}