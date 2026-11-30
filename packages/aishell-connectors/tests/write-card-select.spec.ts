/**
 * The write card claims its own request, and nothing else.
 *
 * ## The rule under test
 *
 * `conversation.composer` is a chain: every registration offers a selector, the
 * first non-null elects its entry, `null` passes to the next, and all-null falls
 * to the owner's composer. So the card's routing decision is the whole question
 * of who draws what:
 *
 *   - its own question — the one `ask()` was raised with — is elected;
 *   - **everything else declines**, which is what keeps the host's approval
 *     card, `ask_user_question`, plan review and the credential form on their
 *     own renderers.
 *
 * A selector that elected anything it was handed would take the composer for
 * every pending interaction in the product, which is the failure this suite
 * exists to rule out.
 *
 * ## What is asserted, and what is not
 *
 * The predicate, because the selector is `isTargetWrite` plus a structural guard
 * for the two members the card reads. A test that rendered the card would need
 * a React renderer and the whole slot runtime; what decides every case is the
 * predicate itself.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/tests/write-card-select
 */

import { describe, it, expect } from 'vitest'
import { isTargetWrite, TARGET_WRITE_QUESTION } from '../src/question-id.ts'

/** One question as the host forwards it. */
function question(id: string, extra: Record<string, unknown> = {}): unknown {
  return [{ id, question: 'x', ...extra }]
}

describe('the write card\'s selector', () => {
  it('claims the question this package raised', () => {
    expect(isTargetWrite(question(TARGET_WRITE_QUESTION))).toBe(true)
  })

  it('declines a generic question', () => {
    // `ask_user_question` carries an arbitrary id; a card that claimed it would
    // answer somebody else's question with its own two buttons.
    expect(isTargetWrite(question('some-other-question'))).toBe(false)
  })

  it('declines a plan review', () => {
    expect(isTargetWrite(question('plan-review', { intent: { kind: 'plan-review', approve: 'Approve' } }))).toBe(false)
  })

  it('declines the host approval card', () => {
    // The host's own gate asks about execution through a different channel and a
    // different id; electing here would put a target's permission in front of a
    // sandbox escalation.
    expect(isTargetWrite(question('approval', { intent: { kind: 'approval', approve: 'Allow' } }))).toBe(false)
  })

  it('declines a batch of more than one question', () => {
    // The card draws one question with two actions. A batch has no single
    // approve label to echo, so it is not this card's shape.
    expect(isTargetWrite([{ id: TARGET_WRITE_QUESTION, question: 'a' }, { id: TARGET_WRITE_QUESTION, question: 'b' }]))
      .toBe(false)
  })

  it('declines nothing at all', () => {
    // No pending interaction is the ordinary composer's state, and a selector
    // that threw there would leave the person with no composer at all.
    expect(isTargetWrite(undefined)).toBe(false)
    expect(isTargetWrite([])).toBe(false)
    expect(isTargetWrite(null)).toBe(false)
  })
})