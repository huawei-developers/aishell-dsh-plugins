/**
 * The slice of the DOM `installRecentsMount` touches.
 *
 * The repo's vitest runs in Node (no jsdom), and the mount module is a wrapper
 * over a handful of selectors, attributes, and observer notifications. This
 * stub provides exactly those, with the same semantics where it matters:
 * `querySelector` walks descendants, `closest` walks ancestors, `insertBefore`
 * places a node before a sibling, and `remove` detaches it.
 *
 * @module tests/stub-dom
 */

class StubElement {
  readonly tagName: string
  readonly attributes = new Map<string, string>()
  readonly childNodes: unknown[] = []
  parentElement: StubElement | null = null
  ownerDocument: StubDocument | null = null

  constructor(tagName: string) { this.tagName = tagName.toUpperCase() }

  get children(): StubElement[] {
    return this.childNodes.filter((node): node is StubElement => node instanceof StubElement)
  }

  get nextSibling(): unknown | null {
    if (this.parentElement === null) return null
    const index = this.parentElement.childNodes.indexOf(this)
    return this.parentElement.childNodes[index + 1] ?? null
  }

  setAttribute(name: string, value: string): void { this.attributes.set(name, value) }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null }
  removeAttribute(name: string): void { this.attributes.delete(name) }
  hasAttribute(name: string): boolean { return this.attributes.has(name) }

  matches(selector: string): boolean {
    return matches(this, selector)
  }

  closest(selector: string): StubElement | null {
    if (matches(this, selector)) return this
    return this.parentElement?.closest(selector) ?? null
  }

  querySelectorAll(selector: string): StubElement[] {
    const found: StubElement[] = []
    const walk = (element: StubElement): void => {
      for (const child of element.children) {
        if (matches(child, selector)) found.push(child)
        walk(child)
      }
    }
    walk(this)
    return found
  }

  querySelector(selector: string): StubElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }

  appendChild<T>(child: T): T {
    const node = child as unknown as StubElement
    node.parentElement = this
    node.ownerDocument = this.ownerDocument
    this.childNodes.push(child)
    return child
  }

  insertBefore<T>(child: T, before: unknown): T {
    const node = child as unknown as StubElement
    const index = before === null ? -1 : this.childNodes.indexOf(before)
    if (index === -1) return this.appendChild(child)
    node.parentElement = this
    node.ownerDocument = this.ownerDocument
    this.childNodes.splice(index, 0, child)
    return child
  }

  remove(): void {
    if (this.parentElement === null) return
    const index = this.parentElement.childNodes.indexOf(this)
    if (index !== -1) this.parentElement.childNodes.splice(index, 1)
    this.parentElement = null
  }
}

class StubDocument {
  readonly head = new StubElement('head')
  readonly body = new StubElement('body')

  constructor() {
    this.head.ownerDocument = this
    this.body.ownerDocument = this
  }

  createElement(tagName: string): StubElement {
    const element = new StubElement(tagName)
    element.ownerDocument = this
    return element
  }

  querySelectorAll(selector: string): StubElement[] {
    return [...this.head.querySelectorAll(selector), ...this.body.querySelectorAll(selector)]
  }

  querySelector(selector: string): StubElement | null {
    return this.head.querySelector(selector) ?? this.body.querySelector(selector)
  }
}

/** One selector form: `tag`, `[attr]`, `[attr="value"]`. */
function matches(element: StubElement, selector: string): boolean {
  const attribute = selector.match(/^\[([a-zA-Z-]+)(?:="([^"]*)")?\]$/)
  if (attribute !== null) {
    const stored = element.attributes.get(attribute[1] as string)
    if (attribute[2] === undefined) return stored !== undefined
    return stored === attribute[2]
  }
  return element.tagName === selector.toUpperCase()
}

/** The document stub, cast at the boundary the mount module sees. */
export function makeStubDocument(): Document {
  return new StubDocument() as unknown as Document
}

/** A stub element, for specs that build the sidebar structure directly. */
export function makeStubElement(tagName: string): StubElement {
  return new StubElement(tagName)
}

/** The element surface the specs use, without the Document cast. */
export type { StubElement }

/** MutationObserver stand-in; the spec drives its callback. */
export class StubMutationObserver {
  static lastInstance: StubMutationObserver | undefined
  private readonly callback: MutationCallback

  constructor(callback: MutationCallback) {
    this.callback = callback
    StubMutationObserver.lastInstance = this
  }

  observe(): void {}
  disconnect(): void {}
  takeRecords(): MutationRecord[] { return [] }

  notify(): void {
    this.callback([], this as unknown as MutationObserver)
  }
}

/** Install the one global the mount module reads; returns the uninstall. */
export function installStubGlobals(): () => void {
  const prior = globalThis.MutationObserver
  StubMutationObserver.lastInstance = undefined
  globalThis.MutationObserver = StubMutationObserver as unknown as typeof MutationObserver
  return () => { globalThis.MutationObserver = prior }
}
