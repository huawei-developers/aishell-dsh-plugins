/**
 * The approval request is one the host's `ask()` accepts.
 *
 * ## The rule under test
 *
 * `dsh-user-questions` validates an `approval` intent before it dispatches, and
 * one of its checks is that the request carries **no** `wait`:
 *
 * > `approval question … requires a blocking request without wait`
 *
 * `wait` is what `askTimed` adds for a foreground wait a browser may claim, and
 * a permission decision holds the tool call until it is answered — so it is a
 * plain `ask()`. A request carrying both would be refused with `BAD_INTENT`
 * before any card was drawn, and the tool call would die on a question nobody
 * ever saw.
 *
 * ## What is asserted
 *
 * The object the surface is handed, because that object *is* the rule: the
 * checks the host runs are on its members, and every one of them is readable
 * here without a mounted host. The other card tests inject a recording channel
 * and are right for testing wording; this one tests the shape, which nobody
 * would notice drifting.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/tests/approval-request
 */

import { describe, it, expect } from 'vitest'
import { approvalAsk, approvalQuestion } from '../src/approval-request.ts'
import { TARGET_WRITE_QUESTION } from '../src/question-id.ts'

/** Copy as the caller writes it: the model's sentence, and the values beside it. */
const COPY = {
  purpose: 'Open the office SSH port on env',
  detail: { en: 'command: ls', zh: 'command: ls' },
  approve: { en: 'Run act', zh: '执行 act' },
  cancel: { en: 'Do not run it', zh: '不执行' },
}

/** The agent every request needs; the object itself is not read here. */
const AGENT = { id: 'agent-1' }

describe('the approval request the surface receives', () => {
  it('has every language member the builder reads', () => {
    // **The failure this pins reached a person as a sentence about a dialog.** A
    // caller passed the three members it had and left `approve` and `cancel`
    // absent, so the builder read `.en` off `undefined` — and the refusal that
    // came back said no dialog was available, which named the wrong thing.
    //
    // Reading every language member is what the builder does before it returns, so
    // a request that reaches the host at all has passed through here.
    const request = approvalAsk(COPY, { agent: AGENT })
    const question = (request['questions'] as Record<string, unknown>[])[0]!
    expect(typeof question['question']).toBe('string')
    expect(typeof question['detail']).toBe('string')
    const intent = question['intent'] as Record<string, unknown>
    expect(typeof intent['approve']).toBe('string')
    expect(typeof intent['reject']).toBe('string')
    const display = intent['display'] as Record<string, Record<string, string>>
    expect(typeof display['question']?.['en']).toBe('string')
    expect(typeof display['detail']?.['en']).toBe('string')
    expect(typeof display['approve']?.['en']).toBe('string')
  })

  it('carries no `wait`, which is the host\'s approval precondition', () => {
    // The one member whose presence is `BAD_INTENT`. A blocking permission
    // decision must not look like a claimable foreground wait.
    expect(approvalAsk(COPY, { agent: AGENT })).not.toHaveProperty('wait')
  })

  it('asks exactly one question, which the approval presentation requires', () => {
    const request = approvalAsk(COPY, { agent: AGENT })
    expect(request['questions']).toHaveLength(1)
  })

  it('carries the detail the host requires of an approval intent', () => {
    // `ask()` refuses an approval with no `detail` — it is the scope the person
    // is granting, and the check exists so a card never asks for a blank one.
    const question = approvalQuestion(COPY)
    expect(question.detail).toBeTruthy()
    expect(question.detail).toBe(COPY.detail.en)
  })

  it('offers exactly the two action labels its intent names', () => {
    // `options.length` must equal the intent's actions, and the labels must be
    // distinct: the answer is the echoed label, so two of the same would be an
    // answer nobody could read.
    const question = approvalQuestion(COPY)
    expect(question.options.map(option => option.label)).toEqual([COPY.approve.en, COPY.cancel.en])
    expect(new Set(question.options.map(option => option.label)).size).toBe(2)
    expect(question.intent.approve).toBe(COPY.approve.en)
    expect(question.intent.reject).toBe(COPY.cancel.en)
  })

  it('carries the model\'s sentence as the heading, unchanged', () => {
    // **One string, not a dictionary.** The model already chose a language when
    // it spoke; a translated heading would be a wording nobody wrote.
    const question = approvalQuestion(COPY)
    expect(question.question).toBe(COPY.purpose)
    expect(question.intent.display.question.en).toBe(COPY.purpose)
  })

  it('declares both languages on the detail, which a card renders', () => {
    const question = approvalQuestion(COPY)
    expect(question.intent.display.detail.zh).toBe(COPY.detail.zh)
    expect(question.intent.display.approve.zh).toBe(COPY.approve.zh)
  })

  it('carries the plain strings the wire contract requires', () => {
    // `question`, `detail` and every option label are typed `string`. A card
    // that does not read `intent.display` draws these, so they must be legible
    // rather than `[object Object]`.
    const question = approvalQuestion(COPY)
    expect(typeof question.question).toBe('string')
    expect(typeof question.detail).toBe('string')
    for (const option of question.options) expect(typeof option.label).toBe('string')
  })

  it('is raised under the id the write card claims', () => {
    // The browser decides whether a pending request is its own by this id; a
    // different one here would leave the card unable to recognise its request.
    expect(approvalQuestion(COPY).id).toBe(TARGET_WRITE_QUESTION)
  })

  it('passes the caller\'s cancellation through when there is one', () => {
    const controller = new AbortController()
    const request = approvalAsk(COPY, { agent: AGENT, signal: controller.signal })
    expect(request['signal']).toBe(controller.signal)
    // Absent when the caller has none, rather than present and undefined.
    expect(approvalAsk(COPY, { agent: AGENT })).not.toHaveProperty('signal')
  })
})