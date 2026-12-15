/**
 * The operations guidance, read through a real assembly.
 *
 * ## Why this exists as its own file
 *
 * The text is a private constant, registered only when the tool registry carries
 * both target tools. Reading it the way the runtime does — mount the plugin, let
 * the injection settle, assemble — is the only access a spec has, and it is also
 * the way a mistake here surfaces: a sentence that never reaches the model is
 * indistinguishable from one written badly.
 *
 * ## What it pins
 *
 * Three routing decisions the text used to leave ambiguous:
 *
 *   1. **Money is not a resource question.** The inventory answers "what exists"
 *      for every service and region; balances, bills and spending are BSS. A
 *      model that treats the inventory as the general first question spends a
 *      call and comes back with a listing that says nothing about a balance, and
 *      a listing reads as an answer.
 *   2. **A transaction list is read for its milestones, not its pages.** The
 *      balance steps are the answer; the records between them are kilobytes of
 *      detail per page.
 *   3. **The documentation pointer stops at the index line** when that line
 *      already carries the fact — the case that produced these notes.
 */

import { describe, it, expect } from 'vitest'
import { OPERATIONS_SECTION_NAME, registerCloudGuidance } from '../src/prompt.ts'

/** Both target tools present: the operations block applies. */
const TARGET_TOOLS = ['aishell__targets_run', 'aishell__targets_connect']

/** Assemble the guidance and return the operations section's text. */
async function operationsText(tools: readonly string[] = TARGET_TOOLS): Promise<string> {
  const sections: { name: string, text: string }[] = []
  // The text callback receives the render scope; the blocks read `tools.get`
  // off it to decide whether they apply.
  const renderScope = { tools: { get: (name: string) => (tools.includes(name) ? {} : undefined) } }
  const ctx = {
    inject: (_names: unknown, run: (scope: unknown) => void) => { run(ctx) },
    effect: (fn: () => void) => { fn() },
    systemPrompt: {
      section(options: { name: string, text: string | ((...a: unknown[]) => string) }) {
        sections.push({
          name: options.name,
          text: typeof options.text === 'function'
            ? (options.text as (arg: unknown) => string)({ scope: renderScope })
            : options.text,
        })
      },
    },
    tools: renderScope.tools,
  }
  registerCloudGuidance(ctx as never)
  return sections.find(section => section.name === OPERATIONS_SECTION_NAME)?.text ?? ''
}

describe('operations guidance', () => {
  it('routes resource questions to the inventory', async () => {
    const text = await operationsText()
    expect(text).toMatch(/question about resources/u)
    expect(text).toMatch(/the cheap first question/u)
  })

  it('does not let the inventory answer a question about money', async () => {
    // The failure this sentence exists to prevent: a balance question answered
    // by an inventory call, which returns services and regions and reads as an
    // answer to something nobody asked.
    const text = await operationsText()
    expect(text).toMatch(/question about money is not a resource question/u)
    expect(text).toMatch(/the inventory cannot answer it/u)
    expect(text).toMatch(/BSS/u)
    expect(text).toMatch(/Go to BSS directly/u)
    // It must say why the wrong answer looks right, or the model repeats it.
    expect(text).toMatch(/reads as an answer and is not one/u)
  })

  it('asks for the milestones of a ledger rather than the ledger', async () => {
    const text = await operationsText()
    expect(text).toMatch(/Read the milestones, not the ledger/u)
    // **The type is what compresses the page, not the balance.** Every record
    // carries a balance and every record changes it, so a balance-based filter
    // selects the whole page — the advice has to name the types that move money.
    expect(text).toMatch(/filter to the types that move money/u)
    expect(text).toMatch(/recharge, order deduction, refund, freeze/u)
    expect(text).toMatch(/leave the usage rows out/u)
    // And says why the intuitive filter does not work, or it gets reinvented.
    expect(text).toMatch(/every row carries a balance and every row changes it/u)
    // The reason, so the rule survives the next rephrasing.
    expect(text).toMatch(/tens of kilobytes/u)
    // And the same discipline applied to the request itself.
    expect(text).toMatch(/Passing 'fields'/u)
  })

  it('is absent when the write-side tool is not mounted', async () => {
    // A read-only account still gets the text — but a shell with neither tool
    // must not carry instructions it cannot act on.
    expect(await operationsText([])).toBe('')
  })
})