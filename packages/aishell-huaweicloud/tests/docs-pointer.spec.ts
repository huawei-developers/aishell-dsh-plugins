/**
 * The documentation pointer this package registers.
 *
 * ## What is pinned, and why placement comes first
 *
 * The pointer is a prompt section, and its position is the part that decides
 * whether it works: after the persona opens, ahead of the first policy and every
 * tool slot, so the model knows where the authority is before it plans. Two
 * numbers pin that (`HUAWEICLOUD_DOCS_ORDER` against the framework's table), and
 * one real assembly pins the sentence those numbers exist to support.
 *
 * ## Why the flag alone is not enough
 *
 * `interpolate` defaults to true, and a `{{` the renderer cannot resolve throws
 * during assembly — inside the agent step, where nothing catches it and the turn
 * dies. The shipped text has no brace, so a test that only asserted the flag
 * would pass on a text that merely happens to lack one. This drives the real
 * renderer with a braced copy instead.
 */

import { describe, it, expect } from 'vitest'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import {
  BILLING_INDEX_URL,
  DOCS_INDEX_URL,
  DOCS_POINTER,
  DOCS_SECTION_NAME,
  HUAWEICLOUD_DOCS_ORDER,
  RECHARGE_URL,
  productIndexUrl,
} from '../src/prompt.ts'

/** One registered section, as a stubbed service receives it. */
interface RegisteredSection {
  name: string
  order: number
  text: string | ((context: unknown) => string)
  interpolate?: boolean
}

/**
 * A ctx whose `systemPrompt` records what gets registered.
 *
 * `ctx.inject` is stubbed to call back immediately with the recorder: what this
 * file measures is this package's own half — which sections it asks for and in
 * what order — not the framework's activation rules.
 */
function recorder(): {
  readonly ctx: never
  readonly sections: RegisteredSection[]
  readonly injected: string[][]
} {
  const sections: RegisteredSection[] = []
  const injected: string[][] = []
  const ctx = {
    tools: { get: () => ({}) },
    inject: (deps: string[], fn: (scope: unknown) => void) => {
      injected.push([...deps])
      fn({
        systemPrompt: {
          section: (section: RegisteredSection) => {
            sections.push(section)
            return () => {}
          },
        },
      })
    },
  }
  return { ctx: ctx as never, sections, injected }
}

/** The docs section out of everything this package registers. */
function docsSection(sections: readonly RegisteredSection[]): RegisteredSection | undefined {
  return sections.find(section => section.name === DOCS_SECTION_NAME)
}

describe('the documentation pointer', () => {
  it('registers through ctx.inject, so a deployment without a prompt loses it rather than the package', async () => {
    const { ctx, injected } = recorder()
    const { registerCloudGuidance } = await import('../src/prompt.ts')
    registerCloudGuidance(ctx)
    expect(injected).toContainEqual(['systemPrompt'])
  })

  it('places the pointer before the policy band and ahead of this package\'s own guidance', () => {
    // Placement is a number against the framework's closed table: the persona
    // prefix opens at 0, the first policy sits at 500. This package's operational
    // guidance starts at 120, so the pointer has to be below that too — where to
    // look things up reads before what to do with them.
    expect(HUAWEICLOUD_DOCS_ORDER).toBeGreaterThan(0)
    expect(HUAWEICLOUD_DOCS_ORDER).toBeLessThan(500)
    expect(HUAWEICLOUD_DOCS_ORDER).toBeLessThan(120)
  })

  it('registers the pointer with that order, and only once', async () => {
    const { ctx, sections } = recorder()
    const { registerCloudGuidance } = await import('../src/prompt.ts')
    registerCloudGuidance(ctx)
    const docs = sections.filter(section => section.name === DOCS_SECTION_NAME)
    expect(docs).toHaveLength(1)
    expect(docs[0]?.order).toBe(HUAWEICLOUD_DOCS_ORDER)
  })

  it('lands after the persona and before the policy slots in a real assembly', async () => {
    const { SystemPrompt } = await import('@deepseek-ai/dsh-system-prompt')
    const cordis = await import('@deepseek-ai/cordis')

    // A projection registry stub, not the real one: `SystemPrompt` requires
    // `sessionProjections` only to register its admission fold, and reading an
    // actual section order needs no fold to run. Stand up the real registry and
    // the mount drags in `sessionData`, whose concrete providers pull the whole
    // persistence stack into a test about ordering.
    const app = new cordis.Context()
    app.provide('sessionProjections', {
      register: () => ({ release: () => {} }),
      viewOf: () => undefined,
    } as never)
    await app.plugin(SystemPrompt, { personaPrefix: 'PERSONA', personaSuffix: 'SUFFIX' })
    app.systemPrompt.section({ name: 'probe:plan-policy', order: 500, text: 'PLAN' })
    app.systemPrompt.section({ name: 'probe:tool-bash', order: 1000, text: 'BASH' })

    /**
     * A tool registry that knows every name.
     *
     * The guidance's blocks read `tools.get` to decide whether they apply, and
     * Cordis refuses an undeclared service read. This test is about order, not
     * about which blocks a given tool set selects, so every block is made to
     * apply: the pointer itself is unconditional either way.
     */
    await app.plugin({
      name: 'probe-tools',
      inject: [],
      apply: (ctx: { provide?: (name: string, value: unknown) => void }) => {
        ctx.provide?.('tools', { get: () => ({}) })
      },
    })

    const { registerCloudGuidance } = await import('../src/prompt.ts')
    // **Mounted as a plugin, not called directly.** `registerCloudGuidance`
    // takes the prompt through `ctx.inject`, and a bare call on a live context
    // registers nothing until the framework activates the dependency. Mounting
    // is what lets the injection settle before `assemble`.
    await app.plugin({ name: 'probe-docs', apply: registerCloudGuidance, inject: ['tools'] })

    const assembly = await app.systemPrompt.assemble({ signal: new AbortController().signal })
    const names = assembly.sections.map(section => section.name).filter(name => name.length > 0)
    const at = names.indexOf(DOCS_SECTION_NAME)

    expect(at).toBeGreaterThan(-1)
    expect(at).toBeGreaterThan(names.indexOf('deployment:persona-prefix'))
    expect(at).toBeLessThan(names.indexOf('probe:plan-policy'))
    expect(at).toBeLessThan(names.indexOf('probe:tool-bash'))
    expect(at).toBeLessThan(names.indexOf('deployment:persona-suffix'))
  })

  it('registers its text verbatim through the real renderer', async () => {
    const { ctx, sections } = recorder()
    const { registerCloudGuidance } = await import('../src/prompt.ts')
    registerCloudGuidance(ctx)
    const section = docsSection(sections)
    expect(section?.text).toBe(DOCS_POINTER)

    const rendered = renderPrompt({
      sections: [{
        name: section?.name ?? '',
        order: section?.order ?? 0,
        text: section?.text as string,
        ...(section?.interpolate === undefined ? {} : { interpolate: section.interpolate }),
      }],
      contexts: [],
      tools: [],
      systemUpdates: () => [],
      variables: {},
    })
    expect(rendered).toBe(DOCS_POINTER)
  })

  it('survives a brace in the text, because the scan is off', async () => {
    const { ctx, sections } = recorder()
    const { registerCloudGuidance } = await import('../src/prompt.ts')
    registerCloudGuidance(ctx)
    const section = docsSection(sections)
    expect(section?.interpolate).toBe(false)

    const braced = `${DOCS_POINTER}\n\nSet it in ${'{{'}config}} as an example.`
    expect(() => renderPrompt({
      sections: [{ name: section?.name ?? '', order: 0, text: braced, interpolate: section?.interpolate ?? true }],
      contexts: [],
      tools: [],
      systemUpdates: () => [],
      variables: {},
    })).not.toThrow()

    // The same text with the flag dropped is exactly the failure above.
    expect(() => renderPrompt({
      sections: [{ name: 'probe', order: 0, text: braced, interpolate: true }],
      contexts: [],
      tools: [],
      systemUpdates: () => [],
      variables: {},
    })).toThrow(/prompt variable/u)
  })

  it('names the index, and says the documentation outranks memory', () => {
    expect(DOCS_INDEX_URL).toBe('https://support.huaweicloud.com/llms.txt')
    expect(DOCS_POINTER).toMatch(/product's own llms\.txt/iu)
    expect(DOCS_POINTER).toMatch(/documentation is the authority/iu)
  })

  it('derives a product index from the site origin', () => {
    expect(productIndexUrl('billing')).toBe(BILLING_INDEX_URL)
    expect(BILLING_INDEX_URL).toBe('https://support.huaweicloud.com/billing/llms.txt')
    expect(DOCS_POINTER).toContain(BILLING_INDEX_URL)
    expect(DOCS_POINTER).toMatch(/real-name verified/iu)
  })

  it('stops at the billing index line, which already carries both facts', () => {
    // The entry's index line states the two facts, so opening the entry is a
    // second fetch that adds nothing. Only a question past those facts earns
    // it — otherwise the most expensive path is the default one.
    expect(DOCS_POINTER).toMatch(/the index line is the answer/iu)
    expect(DOCS_POINTER).toMatch(/only when the question goes past/iu)
    // The instruction this replaced sent every recharge question to the entry.
    expect(DOCS_POINTER).not.toMatch(/Read that entry rather than answering from memory/u)
  })

  it('carries the recharge address, which the billing page never gives', () => {
    expect(RECHARGE_URL).toContain('account.huaweicloud.com')
    expect(RECHARGE_URL).toContain('balanceRecharge')
    expect(DOCS_POINTER).toContain(RECHARGE_URL)
  })

  it('asks for a QR code and the URL together, and names no tool', () => {
    // The page is meant to be scanned, and the URL stays visible for a reader
    // who cannot scan.
    expect(DOCS_POINTER).toMatch(/QR code/u)
    expect(DOCS_POINTER).toMatch(/selectable text/u)
    // Which device a person recharges from is theirs to decide.
    expect(DOCS_POINTER).not.toMatch(/phone|mobile|手机/iu)
    // **No tool name, file name or encoder command.** The pointer states what
    // the user needs, not how another package produces it; naming one would make
    // the two texts depend on each other.
    expect(DOCS_POINTER).not.toMatch(/aishell__qr/u)
    expect(DOCS_POINTER).not.toMatch(/qrencode|zbarimg/u)
    expect(DOCS_POINTER).not.toMatch(/\.png/u)
    // And no improvising fallback: telling the model to write a script when no
    // tool is present invites an unscannable code.
    expect(DOCS_POINTER).not.toMatch(/if it does not|install|script/iu)
  })
})