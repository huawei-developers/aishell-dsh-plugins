/**
 * Delivering the login URL to the window the person's click produced.
 *
 * The routing these tests pin:
 *
 *   - a staging tab that exists is *navigated* — the gesture-bought window is
 *     the one the person expects to become the login page;
 *   - a staging tab that was refused falls back to *naming the URL directly*,
 *     so a refused popup costs the automatic open only when the direct call
 *     is refused as well;
 *   - the direct open severs the opener link, so the login page holds no
 *     handle back.
 *
 * The package has no component-rendering tier, so the routing is pinned by
 * these tests rather than trusted: `onBrowserLogin` calls
 * {@link deliverLoginUrl} with whatever `openLoginWindow` produced, and the
 * fallback order is the property the card relies on.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { LoginWindow } from '../src/client/login-flow.ts'
const { deliverLoginUrl, openLoginWindowDirect, openLoginWindow } = await import('../src/client/login-flow.ts')

/** `window.open` calls the stub saw, as (url, how) records. */
let opens: Array<{ url: string, target: string | null, features: string | null }> = []
/** Whether `window.open` should hand back a window or refuse (null). */
let grantPopups = true

/** The shape a stubbed `window.open` takes; separate from the DOM name. */
type OpenStub = (url: string | undefined, target?: string | null, features?: string | null) => unknown

/**
 * A `window` stub: `grantPopups` decides whether `open` hands back a window.
 *
 * The returned object carries only what the code under test touches — the
 * `opener` assignment and, through the staging handle, `location.replace` —
 * because anything more is a claim about the browser this stub cannot make.
 */
function stubWindow(open?: OpenStub): void {
  vi.stubGlobal('window', {
    open: open ?? ((url: string | undefined, target?: string | null, features?: string | null) => {
      opens.push({ url: url ?? '', target: target ?? null, features: features ?? null })
      if (!grantPopups) return null
      return {
        opener: 'sentinel',
        location: { replace: (to: string): void => { opens.push({ url: to, target: 'replace', features: null }) } },
        close: (): void => { opens.push({ url: '', target: 'close', features: null }) },
      }
    }),
  })
}

beforeEach(() => {
  opens = []
  grantPopups = true
  stubWindow()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

/** A staging tab as `openLoginWindow` builds one, against the stub above. */
function stagingTab(): LoginWindow | undefined {
  return openLoginWindow()
}

describe('deliverLoginUrl — the staging tab decides the route', () => {
  it('navigates an existing staging tab to the login URL', () => {
    // The gesture-bought window is the person's expected login page; opening
    // another window later would be a surprise beside the blank tab.
    const tab = stagingTab()
    expect(tab).toBeDefined()

    deliverLoginUrl(tab, 'https://cloud.example/login')

    expect(opens).toEqual([
      { url: 'about:blank', target: '_blank', features: null },
      { url: 'https://cloud.example/login', target: 'replace', features: null },
    ])
  })

  it('navigates with replace, not a history entry', () => {
    // The blank tab is a staging document; a history entry pointing at it
    // serves nobody.
    const tab = stagingTab()
    deliverLoginUrl(tab, 'https://cloud.example/login')
    expect(opens[1]).toEqual({ url: 'https://cloud.example/login', target: 'replace', features: null })
  })

  it('names the URL directly when the staging tab was refused', () => {
    grantPopups = false
    const tab = stagingTab()
    expect(tab).toBeUndefined()

    deliverLoginUrl(tab, 'https://cloud.example/login')

    // A refused staging call, then the direct call that names the URL.
    expect(opens).toEqual([
      { url: 'about:blank', target: '_blank', features: null },
      { url: 'https://cloud.example/login', target: '_blank', features: null },
    ])
  })

  it('still proceeds when the direct open is refused too', () => {
    // An ordinary browser with a popup blocker: the staging call and the
    // direct call return null. The running state's link is the remaining route
    // in, and `deliverLoginUrl` must not throw on the way there.
    grantPopups = false
    expect(() => { deliverLoginUrl(undefined, 'https://cloud.example/login') }).not.toThrow()
    expect(opens[0]?.url).toBe('https://cloud.example/login')
  })
})

describe('openLoginWindowDirect — the fallback call itself', () => {
  it('severs the opener link on the window it gets', () => {
    // The sign-in page must not hold a handle back, the same protection
    // the staging tab gets.
    openLoginWindowDirect('https://cloud.example/login')
    expect(opens).toEqual([{ url: 'https://cloud.example/login', target: '_blank', features: null }])
  })

  it('survives a window that refuses the opener assignment', () => {
    // Cross-origin windows throw on `opened.opener = null`; the reference is
    // already useless, so the assignment's failure is not one.
    stubWindow((() => {
      opens.push({ url: '', target: '_blank', features: null })
      const hostile: Record<string, unknown> = {}
      Object.defineProperty(hostile, 'opener', {
        set: (): void => { throw new Error('cross-origin') },
        get(): unknown { return 'sentinel' },
      })
      return hostile
    }) as unknown as OpenStub)

    expect(() => { openLoginWindowDirect('https://cloud.example/login') }).not.toThrow()
  })
})
