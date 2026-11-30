/**
 * Decides when the credential form is up.
 *
 * Kept out of the plugin body because it is the part that is easy to get wrong
 * and impossible to see going wrong: an interaction that is published and never
 * withdrawn leaves the form on screen, and nothing throws. The plugin body wires
 * this to the slot registry; this module holds only the decision.
 *
 * ## One way the form comes up
 *
 * A chip opens it, and that is the whole model. Every rule here exists to serve
 * that single door:
 *
 *   - An open while the form is already up is a no-op. Publishing a second
 *     interaction would remount the component and discard what was typed.
 *   - A close, or a dispose, withdraws it, and the ordinary composer comes back.
 *
 * No other producer exists, so no rule is needed for one. A second source would
 * need rules about which owns the form and how a takeover republishes it — and
 * those rules would be describing a situation the system cannot reach.
 *
 * ## Why a closure and not a class
 *
 * Written as a factory because the browser half is compiled by oxc, and a class
 * with private (`#`) fields makes that compiler panic
 * (`oxc_transformer ... es2022/class_properties/class_details.rs:138:
 * internal error: entered unreachable code`), which fails the CJS build and
 * leaves `lib/client.js` unwritten — DSH then refuses to start. The state here
 * is two variables either way, so the closure costs nothing and cannot trip it.
 *
 * @module @huaweidevtools/aishell-dsh-client-credentials/client/credential-form-visibility
 */

import { credentialFormInteraction, type CredentialFormInteraction } from './CredentialFormInteraction.ts'
import { CREDENTIAL_FORM_FLASH } from './form-motion.ts'

/** Publishes one interaction and returns the function that withdraws it. */
export type PublishInteraction = (interaction: CredentialFormInteraction) => () => void

/**
 * How many frames to keep trying to reach a card the renderer has not committed.
 *
 * Six is roughly a tenth of a second at 60Hz — long enough to cover a React
 * commit landing on the next frame or two, short enough that a card which is
 * never coming stops the retry before a person would notice anything looping.
 */
const CARD_REVEAL_FRAMES = 6

/**
 * Whether the framework still has this interaction in front of a composer.
 *
 * The machine's own `open` variable is not authority for that. It is set when
 * the interaction is published and cleared only by an explicit `close()`, while
 * the card can leave the screen by paths that never call one — a workspace
 * switch, a re-render that unmounts the chain. Reading the registry back is
 * what keeps a stale record from sending someone to a conversation with no form
 * on it.
 *
 * @param interaction - the interaction this machine last published.
 */
export type IsStillPending = (interaction: CredentialFormInteraction) => boolean

/** Opens and closes the form on the composer's pending interaction. */
export interface CredentialFormVisibility {
  /**
   * Open the form for one session, or show the session that already has it.
   *
   * Three cases, and the third is why this is not just "publish if absent":
   *
   *   - Nothing open — publish, and the form appears here.
   *   - Open in THIS conversation — no-op. The person is looking at it, and a
   *     second interaction would carry a new key, so the framework would remount
   *     the component and throw away the half-typed AK/SK.
   *   - Open in a DIFFERENT conversation — **this tab is looking at another
   *     conversation, so publish this request there too.** The Host keeps one
   *     pending request *per conversation*: two tabs on two conversations are
   *     two live questions with two ids, and each must be answerable in the tab
   *     that shows it. Navigating the person to the other card would answer
   *     somebody else's question and leave this one waiting.
   *
   * @param sessionId - the conversation the person is acting in.
   */
  readonly open: (sessionId: string, request?: CredentialFormInteraction['request']) => void
  /** Withdraw the open form, if any, restoring the ordinary composer. */
  readonly close: () => void
  /**
   * Withdraw the card published for one conversation.
   *
   * Used when a request is answered **somewhere else**: one request takes one
   * answer, so a tab still showing it holds a card that can only fail.
   *
   * @param sessionId - the conversation whose card should go.
   */
  readonly closeFor: (sessionId: string) => void
  /** The card published for one conversation, if any. */
  readonly currentFor: (sessionId: string) => CredentialFormInteraction | undefined
  /** The card for whichever conversation has one. For tests and diagnostics. */
  readonly current: () => CredentialFormInteraction | undefined
  /** Withdraw any open form. Called when the plugin fiber is disposed. */
  readonly dispose: () => void
}

/** How the visibility state machine reaches the rest of the product. */
export interface CredentialFormVisibilityDeps {
  /** How to put an interaction in front of the composer. */
  readonly publish: PublishInteraction
  /**
   * How to ask whether a published interaction is still on screen.
   *
   * See {@link IsStillPending} for why the machine cannot answer this itself.
   */
  readonly isStillPending: IsStillPending
}

/**
 * Build the visibility state machine.
 *
 * @param deps - publishing and navigation.
 */
export function createCredentialFormVisibility(
  deps: CredentialFormVisibilityDeps,
): CredentialFormVisibility {
  const { publish, isStillPending } = deps
  /**
   * One published card per conversation, by session id.
   *
   * **A map and not one slot**, because the framework's own pending-interaction
   * registry is keyed by session: `publishPendingInteractions` keeps the
   * highest-precedence interaction *for each session id*, so several
   * conversations can each have a card and the composer sees its own. One slot
   * here threw that away — a second conversation's request withdrew the first
   * conversation's card, and the first asker waited until its turn ended.
   *
   * This tab renders one conversation, so only the entry for the conversation on
   * screen is visible; the others are published and simply not drawn here. That
   * is the same fact the framework already lives by.
   */
  const open = new Map<string, { readonly interaction: CredentialFormInteraction, readonly withdraw: () => void }>()

  /**
   * Put the card on screen in front of the person, where it already is.
   *
   * **The DOM is the only handle there is.** The card is this package's own
   * component rendered into the composer; it carries a marker attribute, and a
   * second request for the same conversation means "show me that again". So the
   * existing element is scrolled into view and its first field is focused —
   * no remount, so the half-typed value survives, and a person who clicked
   * twice gets the thing they asked for rather than an error saying it exists.
   *
   * A card that is not in this tab's document (another conversation) is a
   * different matter: nothing here to focus, and the Host's own navigation is
   * where that belongs.
   */
  const revealCard = (flash: boolean): boolean => {
    if (typeof document === 'undefined') return false
    const card = document.querySelector<HTMLElement>('[data-credential-form]')
    if (card === null) return false
    card.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    const field = card.querySelector<HTMLElement>('input, select, textarea, button')
    field?.focus({ preventScroll: true })
    if (flash) flashCard(card)
    return true
  }

  /**
   * Say that the card was brought forward.
   *
   * **Scrolling and focusing are both no-ops when the card is already in view
   * and its field already focused**, so a repeat click would otherwise change
   * nothing at all on screen and read as broken. The ring is that acknowledgement
   * — see `form-motion.ts` for why it is an attribute toggled across two frames
   * and not a class.
   *
   * **A card being drawn does not flash.** Opening it moved the whole composer
   * from an input box to a card, which is the feedback; a ring on top of that
   * would draw attention to a change the person just watched happen. The ring is
   * for the click that *changed nothing visible*.
   *
   * @param card - the card to flash.
   */
  const flashCard = (card: HTMLElement): void => {
    card.removeAttribute(CREDENTIAL_FORM_FLASH)
    // The attribute has to be *removed and re-added* with a frame between, or
    // the browser coalesces both changes into one and the animation never
    // restarts — so a second click on a card still animating would be silent.
    const start = (): void => { card.setAttribute(CREDENTIAL_FORM_FLASH, 'true') }
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(start)
    else start()
  }

  /**
   * Bring the card forward, allowing the renderer time to put it on screen.
   *
   * **A freshly published card is not in the document yet.** Publishing is a
   * state change the renderer reacts to, and React commits it after this call
   * returns — often on the next frame, sometimes not until an idle slice. Trying
   * once immediately would find nothing and leave the card open with the caret
   * nowhere, which is the same "click did nothing" the repeat-click case had.
   *
   * So: try now, and while the card is not there keep trying for a few frames.
   * Bounded rather than open-ended, because a card that never appears is a card
   * this tab is not rendering (another conversation, or a slot that took over),
   * and no amount of retrying changes that.
   *
   * @param flash - mark the card, for a reveal of a card already on screen.
   */
  const revealCardSoon = (flash: boolean): void => {
    if (typeof document === 'undefined') return
    if (revealCard(flash)) return
    if (typeof requestAnimationFrame !== 'function') return
    let frames = CARD_REVEAL_FRAMES
    const retry = (): void => {
      frames -= 1
      if (revealCard(flash)) return
      if (frames <= 0) return
      requestAnimationFrame(retry)
    }
    requestAnimationFrame(retry)
  }

  const clear = (sessionId: string): void => {
    const entry = open.get(sessionId)
    if (entry === undefined) return
    entry.withdraw()
    open.delete(sessionId)
  }

  return {
    /** The card for the conversation on screen, if one is published there. */
    current: () => {
      // The conversation this tab is showing is the only one it can draw; the
      // component asks for the card it is about to render.
      for (const entry of open.values()) {
        if (isStillPending(entry.interaction)) return entry.interaction
      }
      return undefined
    },
    currentFor: (sessionId: string) => open.get(sessionId)?.interaction,

    open: (sessionId: string, request?: CredentialFormInteraction['request']) => {
      const existing = open.get(sessionId)
      if (existing !== undefined && isStillPending(existing.interaction)) {
        // **The card is already up, so bring it to the front.** Republishing
        // would remount the form and discard what the person has typed, but
        // doing nothing leaves a second click with no visible effect at all —
        // and a person who clicks twice is asking to see the card, not to be
        // told it exists. This is the case that flashes: the card is where it
        // was, so committing the reveal is all that proves the click landed.
        revealCardSoon(true)
        return
      }
      // Its record is gone from the registry — the card left the screen without
      // an explicit close — so withdraw it before publishing a fresh one.
      if (existing !== undefined) clear(sessionId)
      const interaction = credentialFormInteraction(sessionId, request)
      open.set(sessionId, { interaction, withdraw: publish(interaction) })
      // **A card being drawn is a card the person asked to see**, so it takes the
      // focus too. Without this, a click that had to open the card (a reload, or
      // the first click after one) drew it and left the caret nowhere — the same
      // "no visible response" the repeat-click case had.
      //
      // No flash here: opening the card already replaced the composer's input
      // box with a form, and that movement is the feedback.
      revealCardSoon(false)
    },

    close: () => {
      // A copy: `clear` deletes from the map while this iterates it.
      // oxlint-disable-next-line no-useless-spread -- see above
      for (const sessionId of [...open.keys()]) clear(sessionId)
    },

    closeFor: (sessionId: string) => { clear(sessionId) },

    dispose: () => {
      // A copy: `clear` deletes from the map while this iterates it.
      // oxlint-disable-next-line no-useless-spread -- see above
      for (const sessionId of [...open.keys()]) clear(sessionId)
    },
  }
}