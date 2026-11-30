/**
 * The one animation the credential card needs: **coming back to the front.**
 *
 * ## Why a stylesheet rather than an inline style
 *
 * `@keyframes` has no inline form — there is no `style` property for it — and the
 * thing being expressed is a brief movement of a ring around the card. So it
 * lives in a rule, injected once per plugin fiber.
 *
 * ## Why the card needs a visible acknowledgement at all
 *
 * A repeat click means "show me that card". If the card is already scrolled into
 * view and its field already focused, `scrollIntoView({ block: 'nearest' })` and
 * `focus()` both do nothing observable — nothing moves, the caret is already
 * there — so the click reads as broken even though every step ran. A person who
 * clicks twice is checking that the click registered, so something has to say
 * so. The ring is that acknowledgement: one sweep, about a third of a second,
 * then gone.
 *
 * **Colour is not the only carrier.** The ring is a size change too, so it is
 * visible to someone who cannot tell the accent colour from the card behind it.
 *
 * ## What it does not do
 *
 * It never remounts the form. The ring animates the card that is already on
 * screen, so a half-typed credential survives the acknowledgement — which is the
 * whole reason a repeat click focuses instead of reopening.
 *
 * @module @huaweidevtools/aishell-dsh-client-credentials/client/form-motion
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'

/** Plugin id stamped on the tag, so the loader can sweep it on teardown. */
const PLUGIN_ID = '@huaweidevtools/aishell-dsh-client-credentials'

/** Dedupe key, as `shared/tsdown.client.ts` spells it for generated modules. */
const STYLE_KEY = 'form-motion.css'

/**
 * The attribute a surface sets to request one acknowledgement sweep.
 *
 * An attribute and not a class: the flash is an *event*, not a state, so the
 * element has to be able to carry it twice in a row. Toggling an attribute off
 * and on across two animation frames is how a running animation is restarted;
 * a class would have the same problem, and a data attribute is the plainer
 * spelling of "this element is doing this now".
 */
export const CREDENTIAL_FORM_FLASH = 'data-credential-form-flash'

/**
 * Marks the card's action buttons, so the rules below can give them the hover
 * the product's `Button` has.
 *
 * An attribute rather than a class because the card's styling is inline: an
 * inline style cannot express `:hover`, and the alternative — a second CSS module
 * for a component that predates this package's build pipeline — is more
 * machinery than one hover wash is worth.
 */
export const CREDENTIAL_ACTION = 'data-credential-action'

/**
 * The rules.
 *
 * The ring is drawn in `box-shadow` rather than as a pseudo-element because the
 * card is a `<form>` whose inline styles already give it `box-shadow:
 * var(--dsw-elevation-panel)`. An animation on that property replaces the
 * inline value for its duration and restores it after — so each frame restates
 * the elevation and adds one ring on top, and the card never drops its lift.
 */
const CSS = `
@keyframes aishell-credential-form-flash {
  0% {
    box-shadow: var(--dsw-elevation-panel), 0 0 0 0 var(--dsw-alias-state-business-primary);
  }
  30% {
    box-shadow: var(--dsw-elevation-panel), 0 0 0 3px var(--dsw-alias-state-business-primary);
  }
  100% {
    box-shadow: var(--dsw-elevation-panel), 0 0 0 0 var(--dsw-alias-state-business-primary);
  }
}

[${CREDENTIAL_FORM_FLASH}='true'] {
  animation: aishell-credential-form-flash 380ms ease-out;
}

/*
 * **The card's actions hover like every other control in the product.**
 *
 * The card's fields are styled inline, which cannot express :hover, so the
 * buttons carried none — the one place in this card that did not respond to the
 * pointer. The wash and the disabled guard are the product button's own
 * (ghost:hover / outline:hover), so the two cannot drift apart.
 */
[${CREDENTIAL_ACTION}] {
  transition: background-color 120ms ease;
}

@media (hover: hover) {
  [${CREDENTIAL_ACTION}]:not(:disabled):hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
  [${CREDENTIAL_ACTION}='primary']:not(:disabled):hover {
    /* The filled variant darkens its own fill instead of washing it. */
    background: var(--dsw-alias-button-primary-hover);
  }
}

[${CREDENTIAL_ACTION}]:not(:disabled):active {
  background: var(--dsw-alias-interactive-bg-active);
}

@media (prefers-reduced-motion: reduce) {
  [${CREDENTIAL_ACTION}] { transition: none; }
}

/* **The acknowledgement is dropped, not shortened.** Under reduced motion the
   remaining feedback is the scroll and the focused field, which are the two
   things that actually settle "did that click do something" — a fast ring would
   be motion with the same information at a worse moment to read it. */
@media (prefers-reduced-motion: reduce) {
  [${CREDENTIAL_FORM_FLASH}='true'] { animation: none; }
}
`

/**
 * Install the stylesheet, once per plugin fiber.
 *
 * @param ctx - client context, for the effect that owns the tag.
 */
export function installFormMotionStyles(ctx: ClientContext): void {
  if (typeof document === 'undefined') return
  ctx.effect(() => {
    const tag = document.createElement('style')
    tag.dataset.plugin = PLUGIN_ID
    tag.dataset.pluginCss = STYLE_KEY
    tag.textContent = CSS
    document.head.appendChild(tag)
    return () => { tag.remove() }
  }, 'aishell-credentials: form motion styles')
}