/**
 * Anchor and degradation behaviour of the sidebar mount.
 *
 * The block lives outside React's tree, so what matters is not how it looks
 * but that it is placed between the workspace header and the list, that it
 * disappears — without throwing — when the host's anchors change, and that a
 * second appearance re-mounts it exactly once.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { findRecentsAnchor, installRecentsMount, RECENTS_HOST_ATTR } from '../src/client/mount.ts'
import { makeStubDocument, installStubGlobals, StubMutationObserver } from './stub-dom.ts'

interface Fixture {
  readonly doc: Document
  readonly scrollport: HTMLElement
  readonly root: HTMLElement
  readonly header: HTMLElement
  readonly list: HTMLElement
}

function fixture(): Fixture {
  const doc = makeStubDocument()
  const scrollport = doc.createElement('div')
  scrollport.setAttribute('data-sidebar-scrollport', '')
  const root = doc.createElement('div')
  const header = doc.createElement('div')
  header.setAttribute('data-sidebar-workspace-header', '')
  const list = doc.createElement('div')
  list.setAttribute('data-sidebar-list-area', '')
  root.appendChild(header)
  root.appendChild(list)
  scrollport.appendChild(root)
  doc.body.appendChild(scrollport)
  return { doc, scrollport, root, header, list }
}

describe('findRecentsAnchor', () => {
  it('names the header parent and the list as the insertion point', () => {
    const { doc, root, header, list } = fixture()
    expect(findRecentsAnchor(doc)).toEqual({ parent: root, before: list })
    expect(header.parentElement).toBe(root)
  })

  it('finds nothing in the collapsed rail', () => {
    const { doc, scrollport } = fixture()
    scrollport.removeAttribute('data-sidebar-scrollport')
    expect(findRecentsAnchor(doc)).toBeUndefined()
  })

  it('finds nothing when the host structure is absent', () => {
    expect(findRecentsAnchor(makeStubDocument())).toBeUndefined()
  })
})

describe('installRecentsMount', () => {
  let uninstall: () => void
  beforeEach(() => { uninstall = installStubGlobals() })
  afterEach(() => { uninstall() })

  it('places one host between the header and the list and renders into it', () => {
    const { doc, root, header, list } = fixture()
    const render = vi.fn(() => vi.fn())
    const dispose = installRecentsMount(doc, render)

    expect(render).toHaveBeenCalledTimes(1)
    const host = doc.querySelector(`[${RECENTS_HOST_ATTR}]`)
    expect(host).not.toBeNull()
    expect((host as HTMLElement).parentElement).toBe(root)
    expect(root.children[0]).toBe(header)
    expect(root.children[1]).toBe(host)
    expect(root.children[2]).toBe(list)
    dispose()
  })

  it('does not mount twice when an unrelated mutation arrives', () => {
    const { doc } = fixture()
    const render = vi.fn(() => vi.fn())
    const dispose = installRecentsMount(doc, render)

    StubMutationObserver.lastInstance?.notify()
    StubMutationObserver.lastInstance?.notify()

    expect(render).toHaveBeenCalledTimes(1)
    dispose()
  })

  it('takes the block down — without throwing — when the anchor disappears', () => {
    const { doc, header, list } = fixture()
    const teardown = vi.fn()
    const dispose = installRecentsMount(doc, vi.fn(() => teardown))

    header.remove()
    list.remove()
    expect(() => { StubMutationObserver.lastInstance?.notify() }).not.toThrow()

    expect(doc.querySelector(`[${RECENTS_HOST_ATTR}]`)).toBeNull()
    expect(teardown).toHaveBeenCalledTimes(1)
    dispose()
  })

  it('re-mounts when the collapsed rail expands again', () => {
    const { doc, scrollport } = fixture()
    const render = vi.fn(() => vi.fn())
    const dispose = installRecentsMount(doc, render)

    scrollport.removeAttribute('data-sidebar-scrollport')
    StubMutationObserver.lastInstance?.notify()
    expect(doc.querySelector(`[${RECENTS_HOST_ATTR}]`)).toBeNull()

    scrollport.setAttribute('data-sidebar-scrollport', '')
    StubMutationObserver.lastInstance?.notify()

    expect(render).toHaveBeenCalledTimes(2)
    expect(doc.querySelector(`[${RECENTS_HOST_ATTR}]`)).not.toBeNull()
    dispose()
  })

  it('dispose stops observing, unmounts, and removes the host', () => {
    const { doc } = fixture()
    const teardown = vi.fn()
    const dispose = installRecentsMount(doc, vi.fn(() => teardown))

    dispose()

    expect(teardown).toHaveBeenCalledTimes(1)
    expect(doc.querySelector(`[${RECENTS_HOST_ATTR}]`)).toBeNull()
  })
})
