/**
 * The handbook's registration contract, and the properties of its text that are
 * easy to lose in an edit.
 *
 * The placement and registration checks mirror the documentation pointer's
 * spec one package over. The text checks are this package's own:
 *
 *   1. The section is a list of topics, not an essay with a count in its
 *      opening line. Adding a topic must be an append, so nothing in the text
 *      may assert how many topics there are.
 *   2. Every UI location the text names is one the shell really has, and the
 *      permission chip's two positions are both given. A made-up menu item, or
 *      a landmark that is only true on half the screens, is the failure mode
 *      this section exists to prevent.
 */

import { describe, it, expect } from 'vitest'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'

const { apply, HANDBOOK, HANDBOOK_SECTION_NAME, HANDBOOK_ORDER } = await import('../src/index.ts')

/** One registered section, as the stubbed service received it. */
interface RegisteredSection {
  name: string
  order: number
  text: string | ((context: unknown) => string)
  interpolate?: boolean
}

/** Build a ctx whose systemPrompt records what gets registered. */
function makeCtx(options: { systemPrompt?: boolean } = {}): {
  ctx: never
  sections: RegisteredSection[]
  injectedDeps: string[][]
} {
  const sections: RegisteredSection[] = []
  const injectedDeps: string[][] = []
  const ctx = {
    inject: (deps: string[], fn: (scope: unknown) => void) => {
      injectedDeps.push([...deps])
      // This stub models the absent case below rather than reproducing the
      // framework's: the real `ctx.inject` calls back once the dependency is
      // available and not before. What the test can hold is this package's own
      // half — that it asks through `inject` and registers nothing when the
      // callback never comes.
      if (options.systemPrompt !== false) {
        fn({
          systemPrompt: {
            section: (section: RegisteredSection) => {
              sections.push(section)
              return () => {}
            },
          },
        })
      }
    },
  }
  return { ctx: ctx as never, sections, injectedDeps }
}

describe('aishell-handbook — registration', () => {
  it('takes the system prompt through ctx.inject, not as a required service', async () => {
    const { ctx, injectedDeps } = makeCtx()
    apply(ctx)

    expect(injectedDeps).toEqual([['systemPrompt']])
    // A required service would make the whole entry fail to activate where the
    // system prompt is absent; injecting it does not.
    const mod = await import('../src/index.ts')
    expect(mod.inject).toEqual([])
  })

  it('registers exactly one section', () => {
    const { ctx, sections } = makeCtx()
    apply(ctx)

    expect(sections).toHaveLength(1)
    expect(sections[0]?.name).toBe(HANDBOOK_SECTION_NAME)
    expect(sections[0]?.order).toBe(HANDBOOK_ORDER)
  })

  it('places the handbook after the docs pointer and before the first policy', () => {
    // The framework's table: DEPLOYMENT_PERSONA_PREFIX 0, PLAN_POLICY 500.
    // The docs pointer sits at 100, and these two are one band: read where to
    // look things up, then how the product behaves, then what to reason about.
    expect(HANDBOOK_ORDER).toBeGreaterThan(100)
    expect(HANDBOOK_ORDER).toBeLessThan(500)
  })

  it('lands after the persona and before the policy slots in a real assembly', async () => {
    // The ordering claim, measured rather than asserted: mount the plugin
    // against the framework's own SystemPrompt service and read the order out.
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
    app.systemPrompt.section({ name: 'probe:docs', order: 100, text: 'DOCS' })
    app.systemPrompt.section({ name: 'probe:plan-policy', order: 500, text: 'PLAN' })
    app.systemPrompt.section({ name: 'probe:tool-bash', order: 1000, text: 'BASH' })

    await app.plugin({ name: 'probe-handbook', apply, inject: [] })

    const assembly = await app.systemPrompt.assemble({
      signal: new AbortController().signal,
    })
    const names = assembly.sections.map(section => section.name).filter(name => name.length > 0)

    const handbook = names.indexOf(HANDBOOK_SECTION_NAME)
    expect(handbook).toBeGreaterThan(-1)
    expect(handbook).toBeGreaterThan(names.indexOf('deployment:persona-prefix'))
    // After the docs pointer, before the first policy and every tool slot.
    expect(handbook).toBeGreaterThan(names.indexOf('probe:docs'))
    expect(handbook).toBeLessThan(names.indexOf('probe:plan-policy'))
    expect(handbook).toBeLessThan(names.indexOf('probe:tool-bash'))
    // Inside the persona envelope: the suffix closes the prompt.
    expect(handbook).toBeLessThan(names.indexOf('deployment:persona-suffix'))
  })

  it('contributes no section when the system prompt is absent', () => {
    const { ctx, sections, injectedDeps } = makeCtx({ systemPrompt: false })
    expect(() => { apply(ctx) }).not.toThrow()

    expect(injectedDeps).toEqual([['systemPrompt']])
    expect(sections).toHaveLength(0)
  })

  it('registers its text verbatim through the real renderer', () => {
    const { ctx, sections } = makeCtx()
    apply(ctx)

    const section = sections[0]
    expect(section?.text).toBe(HANDBOOK)

    // Drive `renderPrompt`, not a hand-rolled join: the point is that the
    // framework hands the model this exact text.
    const rendered = renderPrompt({
      sections: [
        {
          name: section?.name ?? '',
          order: section?.order ?? 0,
          text: section?.text as string,
          ...(section?.interpolate === undefined ? {} : { interpolate: section.interpolate }),
        },
      ],
      contexts: [],
      tools: [],
      systemUpdates: () => [],
      variables: {},
    })
    expect(rendered).toBe(HANDBOOK)
  })

  it('survives a brace in the text, because the scan is off', () => {
    // The failure this guards: `interpolate` defaults to true, and a `{{` the
    // renderer cannot resolve throws at assembly — inside the agent step, with
    // no catch above it, so one stray brace ends the turn.
    const { ctx, sections } = makeCtx()
    apply(ctx)
    const section = sections[0]
    expect(section?.interpolate).toBe(false)

    const braceText = `${HANDBOOK}\n\nSet it in ${'{{'}config}} as an example.`
    expect(() => renderPrompt({
      sections: [{ name: section?.name ?? '', order: 0, text: braceText, interpolate: section?.interpolate ?? true }],
      contexts: [],
      tools: [],
      systemUpdates: () => [],
      variables: {},
    })).not.toThrow()
  })
})

describe('aishell-handbook — the text', () => {
  it('does not count its own topics', () => {
    // The failure this guards: an opening line like "AI Shell has two
    // behaviours worth explaining" makes adding a third behaviour an edit to
    // the sentence that introduces all of them, rather than an append. Every
    // topic is a heading, so the text is free to grow.
    expect(HANDBOOK).not.toMatch(/\b(two|three|four|five) (behaviours|topics|things)\b/i)
    // And the shape that makes growth an append: one heading per topic.
    expect(HANDBOOK.match(/^## /gm)?.length ?? 0).toBeGreaterThanOrEqual(3)
  })

  it('names the feedback entry points the shell actually renders', () => {
    // Pinned to the strings the shell ships — `dsh-client-ui-commands` carries
    // the `/feedback` label, `dsh-session-log-export` the ⋯ menu, and
    // `dsh-client-ui-message-feedback` the per-message pair. A made-up entry
    // point is the exact failure this section exists to prevent.
    expect(HANDBOOK).toContain('/feedback')
    expect(HANDBOOK).toContain('More actions')
    expect(HANDBOOK).toContain('更多操作')
    expect(HANDBOOK).toMatch(/Like \/ Dislike/)
  })

  it('distinguishes the session-wide entry point from the per-message one', () => {
    // Both open the same dialog, so an explanation that does not say which is
    // which sends the user to the wrong control.
    expect(HANDBOOK).toMatch(/whole session/)
    expect(HANDBOOK).toMatch(/one message/)
  })

  it('names the share entry points the shell actually renders', () => {
    // Pinned to the labels `aishell-share` registers: a session's ⋯ menu row,
    // and the action row under a reply. A made-up control is the failure this
    // section exists to prevent.
    expect(HANDBOOK).toContain('Share session')
    expect(HANDBOOK).toContain('分享会话')
    expect(HANDBOOK).toContain('Share conversation so far')
    expect(HANDBOOK).toContain('分享以上对话')
    expect(HANDBOOK).toContain('Copy link')
  })

  it('says what each share entry point cuts', () => {
    // The two do not share the same package, and a user who wonders why a link
    // stops early is asking exactly this.
    expect(HANDBOOK).toMatch(/Shares the whole conversation/)
    expect(HANDBOOK).toMatch(/only through that reply's Turn/)
  })

  it('does not describe the package internals', () => {
    // This section answers "where is the button", not "how is a package
    // serialized". Event names and transport detail belong in the design
    // document, and a reply that recites them tells the user nothing they can
    // act on.
    expect(HANDBOOK).not.toMatch(/event type/)
    expect(HANDBOOK).not.toMatch(/serializ/)
  })

  it('names where an import starts, and that a link opens it by itself', () => {
    // `requestImport` from a Workspace's menu, and the deeplink claim for a link
    // that arrives. A user paste searching for an import button needs the menu.
    expect(HANDBOOK).toContain('Import conversation')
    expect(HANDBOOK).toContain('导入会话')
    expect(HANDBOOK).toMatch(/opens the import dialog by itself/)
  })

  it('says an import from a Workspace skips the directory question', () => {
    // The one behavioural difference between the two ways in, and the reason a
    // reader who came from a menu sees a shorter flow.
    expect(HANDBOOK).toMatch(/that question is already answered/)
  })

  it('names the three tiers, in the words the control shows', () => {
    // The row's control has three stops, and the prompt has to name them the
    // way the UI does or a person cannot map the sentence to what they see.
    expect(HANDBOOK).toContain('Read-only')
    expect(HANDBOOK).toContain('Approved write')
    expect(HANDBOOK).toContain('Autonomous write')
    expect(HANDBOOK).toContain('只读')
    expect(HANDBOOK).toContain('授权写')
    expect(HANDBOOK).toContain('自主写')
  })

  it('puts the control in the Environments panel, which is where it is', () => {
    // The older copy sent a person to a pill beside the account chip under the
    // composer. That control is gone: the tier is one row per environment, in
    // the sidebar's Environments panel.
    expect(HANDBOOK).toMatch(/Environments\*\*\s+panel/)
    expect(HANDBOOK).toContain('环境')
    expect(HANDBOOK).not.toMatch(/chip/)
    expect(HANDBOOK).not.toMatch(/Huawei logo/)
  })

  it('does not send the user to a settings page that does not exist', () => {
    // The tier is a control on each row, not a settings surface. Naming a
    // "permission settings page" is a dead end.
    expect(HANDBOOK).toMatch(/no separate "permission settings"\s+page/i)
  })

  it('says the tier is per conversation and per environment', () => {
    // One environment can be read-only in one conversation and writable in
    // another, and the prompt has to say so: a model that treats the tier as a
    // property of the environment would tell a person the other conversation
    // changed too.
    expect(HANDBOOK).toMatch(/per environment, per\s+conversation/)
    expect(HANDBOOK).toMatch(/only/i)
  })

  it('says the permission decides what may happen to that environment', () => {
    // The section answers one question — may the agent change this system —
    // rather than describing the tiers' philosophy, which the framework's own
    // guidance already carries.
    expect(HANDBOOK).toMatch(/decides whether the agent may change/)
    expect(HANDBOOK).toMatch(/read a database, create a resource, restart a host/)
  })

  it('tells the model not to route around a refusal', () => {
    expect(HANDBOOK).toMatch(/another call, another route or another target/)
  })

  it('tells the model not to transcribe the section into a reply', () => {
    // The section is background. A model that pastes its structure into an
    // answer gives the user a manual instead of the one line they needed, and
    // discloses the shape of the prompt to them.
    expect(HANDBOOK).toMatch(/Do not paste or paraphrase/)
  })
})