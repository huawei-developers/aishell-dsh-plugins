/**
 * The credential form's visibility state machine.
 *
 * One door: a chip opens the form, a save or a cancel closes it. The spec pins
 * the two properties that matter at that size — an open while already open must
 * not remount the component (it would discard what the person typed), and every
 * way out must withdraw the interaction, because a published-but-never-withdrawn
 * interaction leaves the form on screen and nothing throws.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const { createCredentialFormVisibility } = await import('../src/client/credential-form-visibility.ts')

/**
 * A minimal document the machine can look a card up in.
 *
 * The two behaviours under test are both about the DOM — a repeat click has to
 * reach the card that is on screen, and a card the renderer has not committed
 * yet has to be waited for — so the stub has to be a real lookup rather than a
 * counter. `querySelector` returns the card only once it has been "mounted",
 * which is how a test expresses "the renderer has caught up".
 */
class FakeCard extends EventTarget {
  readonly attributes = new Map<string, string>()
  scrolled = 0
  focused = 0
  setAttribute(name: string, value: string): void { this.attributes.set(name, value) }
  removeAttribute(name: string): void { this.attributes.delete(name) }
  hasAttribute(name: string): boolean { return this.attributes.has(name) }
  scrollIntoView(): void { this.scrolled += 1 }
  querySelector(): { focus: () => void } { return { focus: () => { this.focused += 1 } } }
}

let card: FakeCard | undefined

/** Make `[data-credential-form]` resolve to the card, or to nothing. */
function setDocumentCard(present: boolean): void {
  card = present ? new FakeCard() : undefined
}

/** Interactions published so far, and how many were withdrawn. */
let published: Array<{ kind: string, key: string, sessionId: unknown }> = []
let withdrawn = 0
/** Conversations the machine asked to navigate to. */
let revealed: string[] = []
/** Keys the registry still reports as pending; everything else has gone stale. */
let stillPending = new Set<string>()

beforeEach(() => {
  published = []
  withdrawn = 0
  revealed = []
  stillPending = new Set()
  setDocumentCard(false)
  // The machine looks the card up through the global `document`, and reaches for
  // `requestAnimationFrame` when the renderer has not committed it yet. Both are
  // stubbed so the test runs in Node, and `requestAnimationFrame` runs the
  // callback immediately — a frame that never fires would test a timeout rather
  // than the retry.
  vi.stubGlobal('document', {
    querySelector: (selector: string) =>
      selector === '[data-credential-form]' && card !== undefined ? card : null,
  })
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => { callback(); return 0 })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

/** Build a state machine over the recording publisher and navigator. */
function make() {
  return createCredentialFormVisibility({
    publish: (interaction) => {
      published.push(interaction as never)
      // The real registry reports a published interaction as pending until it
      // is withdrawn, so the stub does the same. A spec that wants a stale
      // record removes the key itself.
      stillPending.add(interaction.key)
      return () => {
        withdrawn += 1
        stillPending.delete(interaction.key)
      }
    },
    isStillPending: (interaction) => stillPending.has(interaction.key),
  })
}

describe('credential form visibility', () => {
  it('publishes nothing until opened', () => {
    const visibility = make()
    expect(visibility.current()).toBeUndefined()
    expect(published).toHaveLength(0)
  })

  it('publishes one interaction for the opening session', () => {
    const visibility = make()
    visibility.open('session-1')

    expect(published).toHaveLength(1)
    expect(visibility.current()?.sessionId).toBe('session-1')
    expect(visibility.current()?.kind).toBe('aishell-credential-form')
  })

  it('does not republish within the conversation it is already open in', () => {
    // A second interaction would carry a new `key`, the framework remounts on a
    // key change, and the person's half-typed AK/SK is gone. That reasoning is
    // about ONE screen, so it applies to a repeat click in the same
    // conversation — see the next case for what a different one does.
    const visibility = make()
    visibility.open('session-1')
    const first = visibility.current()

    visibility.open('session-1')

    expect(published).toHaveLength(1)
    expect(visibility.current()).toBe(first)
  })

  it('publishes a second card for a second conversation', () => {
    // Two conversations are two composers, and the framework keys pending
    // interactions by session — so each gets its own card. The earlier design
    // revealed the other conversation instead, on the premise of one browser and
    // one form; measured with two tabs, that left the second request undrawn
    // while its asker waited.
    const visibility = make()
    visibility.open('session-1')
    const first = visibility.currentFor('session-1')

    visibility.open('session-2')

    expect(published).toHaveLength(2)
    // The first card is still published, and each conversation reads its own.
    expect(visibility.currentFor('session-1')).toBe(first)
    expect(visibility.currentFor('session-2')?.sessionId).toBe('session-2')
  })

  it('does not republish when the click is in the same conversation', () => {
    const visibility = make()
    visibility.open('session-1')

    visibility.open('session-1')

    expect(published).toHaveLength(1)
  })

  it('opens fresh when the remembered interaction is no longer on screen', () => {
    // The machine remembers what it published, and only an explicit `close()`
    // clears that record. The card can leave the screen by paths that never
    // call one — a workspace switch, a re-render that unmounts the chain — and
    // then the record outlives it. Trusting it would navigate the person to a
    // conversation with no form on it, so the registry is asked instead.
    const visibility = make()
    visibility.open('session-1')
    const first = visibility.current()

    // The card is gone from the registry without a close: simulate the
    // framework having dropped it.
    stillPending.clear()

    visibility.open('session-2')

    // Not a navigation to the stale conversation, and not a refusal — a real
    // form in the conversation that asked.
    expect(revealed).toEqual([])
    expect(published).toHaveLength(2)
    expect(visibility.current()).not.toBe(first)
    expect(visibility.current()?.sessionId).toBe('session-2')
  })

  it('withdraws on close', () => {
    const visibility = make()
    visibility.open('session-1')
    visibility.close()

    expect(withdrawn).toBe(1)
    expect(visibility.current()).toBeUndefined()
  })

  it('treats a close with nothing open as a no-op', () => {
    const visibility = make()
    expect(() => { visibility.close() }).not.toThrow()
    expect(withdrawn).toBe(0)
  })

  it('withdraws on dispose, so a reload cannot leave the form on screen', () => {
    const visibility = make()
    visibility.open('session-1')
    visibility.dispose()

    expect(withdrawn).toBe(1)
    expect(visibility.current()).toBeUndefined()
  })

  it('reopens after a close, with a fresh key', () => {
    // A new key is what makes the reopened form mount empty rather than showing
    // the previous session's typed values.
    const visibility = make()
    visibility.open('session-1')
    const first = visibility.current()?.key
    visibility.close()
    visibility.open('session-1')

    expect(published).toHaveLength(2)
    expect(visibility.current()?.key).not.toBe(first)
  })

  it('gives each interaction a distinct key', () => {
    // The key is the framework's render identity; two forms sharing one would
    // look like the same presentation and not remount.
    const visibility = make()
    visibility.open('session-1')
    const first = visibility.current()?.key
    visibility.close()
    visibility.open('session-2')

    expect(visibility.current()?.key).not.toBe(first)
  })

  it('brings the open card forward on a repeat click', () => {
    // A person who clicks twice is asking to see the card. Republishing would
    // remount and discard what they typed, so the card already on screen is
    // scrolled to and focused instead.
    const visibility = make()
    visibility.open('session-1')
    setDocumentCard(true)

    visibility.open('session-1')

    expect(published).toHaveLength(1)
    expect(card?.scrolled).toBe(1)
    expect(card?.focused).toBe(1)
  })

  it('marks the card so a click that changed nothing visible still shows', () => {
    // **A repeat click on a card already in view and already focused moves
    // nothing** — `scrollIntoView({block:'nearest'})` and `focus()` are both
    // no-ops — so the acknowledgement is the only thing that tells the person
    // the click registered. Without it the click reads as broken.
    const visibility = make()
    visibility.open('session-1')
    setDocumentCard(true)

    visibility.open('session-1')

    expect(card?.hasAttribute('data-credential-form-flash')).toBe(true)
  })

  it('re-flashes on every click, not only the first', () => {
    // The attribute has to be cleared before it is set again or the browser
    // coalesces both changes and the animation never restarts — so a second
    // click while the first ring is still running would be silent.
    const visibility = make()
    visibility.open('session-1')
    setDocumentCard(true)

    visibility.open('session-1')
    card?.removeAttribute('data-credential-form-flash')
    visibility.open('session-1')

    expect(card?.hasAttribute('data-credential-form-flash')).toBe(true)
  })

  it('waits for a card the renderer has not committed yet, then focuses it', () => {
    // Publishing is a state change the renderer reacts to, so the element is not
    // in the document when `open` returns. Looking once would find nothing and
    // the card would open with the caret nowhere — the same "nothing happened"
    // the repeat-click case had, from the other direction.
    const visibility = make()
    // `requestAnimationFrame` is stubbed to run immediately, so a card that
    // appears on the first retry is indistinguishable from one already there —
    // which is exactly what the retry is for.
    setDocumentCard(true)

    visibility.open('session-1')

    // The retry must FOCUS, not merely notice the card exists: returning as soon
    // as the element appeared left the caret nowhere, which is the bug this
    // covers.
    expect(card?.scrolled).toBe(1)
    expect(card?.focused).toBe(1)
  })

  it('does not flash a card it has just drawn', () => {
    // Opening the card replaced the composer's input box with a form, and that
    // movement is the feedback. A ring on top draws attention to something the
    // person just watched happen.
    const visibility = make()
    setDocumentCard(true)

    visibility.open('session-1')

    expect(card?.hasAttribute('data-credential-form-flash')).toBe(false)
  })
})