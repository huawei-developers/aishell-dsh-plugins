/**
 * How the model reaches a configured system, independent of which system it is.
 *
 * ## Why this text exists at all
 *
 * The tools in this package say what each call does. What they cannot say is the
 * order they come in: which call establishes a name, which one opens the thing
 * that is worked on, and when a refusal is a boundary rather than a defect.
 * That is a fact about the set, so it lives in a prompt section rather than
 * repeated in a description that would be a second copy to keep in step.
 *
 * ## Why nothing here names a system
 *
 * This package knows no provider. A target's kind comes from a connector mounted
 * beside it, so a text that named an account, a cloud or a cluster product would
 * be wrong the day another connector is installed. What is stated here is true
 * of every parse: a name is learned by listing, an edge needs a credential, and
 * authority is granted by a person.
 *
 * ## Why a section rather than a tool description
 *
 * A description answers "what happens if I call this". This answers "what do I do
 * next" — a question that spans several calls and cannot be attached to any one
 * of them.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/prompt
 */

import type { Context } from '@deepseek-ai/cordis'
// Type-only and seemingly empty, but load-bearing: the declaration merge that
// puts `systemPrompt` on `Context` lives in this module.
import type {} from '@deepseek-ai/dsh-system-prompt'
// Type-only: pulls the `ctx.tools` registry merge.
import type {} from '@deepseek-ai/dsh-tools'

/** Where this guidance sits among the assembled sections. */
export const TARGETS_PROMPT_ORDER = 100

/** Name this contribution registers under; unique across the assembled prompt. */
export const TARGETS_SECTION_NAME = 'aishell:targets'

/** The tools this text is about; all of them, since none is useful alone. */
const REQUIRED_TOOLS = [
  'aishell__targets_list',
  'aishell__targets_run',
  'aishell__targets_connect',
] as const

/** What the model reads about working through a configured target. */
export const TARGETS_GUIDANCE = `Reaching a system this AI Shell has been configured for goes through the aishell__targets_* tools. That system may be an account whose APIs are called, a cluster whose API server is called, or anything else a mounted connector serves — the calls below are the same for all of them.

Start with aishell__targets_list. It answers which targets are configured, which connectors are installed, and — for each target — what it can do, what it has already reached, and whether this conversation may change it. A target's label is what every later call names, so read the list before anything else rather than guessing a name.

What exists inside a target is learned, never invented. An operation that lists returns entries whose kind and id a connection can name, and those entries become known to the target as they are returned. Call the listing first: a name that was never listed is refused, and the refusal will not say which operation would have supplied it.

A target has two faces, and the call differs. aishell__targets_run acts on the target itself, through the operations its connector declares. aishell__targets_connect opens a channel to one resource inside it, and aishell__targets_exec runs an operation that belongs to that channel rather than to the target — a channel speaks whatever protocol it was opened with, and the target's own operations are not the ones it offers. Read \`ops\` from whichever call you made: those are the names, and no other operation exists.

Write access belongs to the conversation, not to you. A target may be left read-only, and then a call that would change a real system is refused rather than answered with a dialog. The refusal names the surface where a person allows writing; ask them to allow it if the work needs it, and do not look for another call that reaches the same change.

A route is configuration, not a per-call choice. If a resource cannot be reached from where this runs, the target needs a route through whatever does reach it, written once with aishell__targets_route. A route is how a private network, a bastion, or any other missing hop is supplied — it is a fact about the target's surroundings, not about the resource. Adding a target, removing one, and changing its route are changes to this configuration rather than to a system; each asks the person first.

When a credential is missing, the refusal names the tool that collects it. aishell__target_credential is for a target's own credential and aishell__resource_credential for one resource's. Calling the one it named is how a secret is supplied — a secret is never passed as an argument.`

/**
 * Register the guidance.
 *
 * Deferred behind `ctx.inject` rather than declared in this package's own
 * `inject`: the guidance is an enhancement, and an AIShell instance without a system
 * prompt should lose it rather than fail to mount.
 *
 * @param ctx - host context.
 */
export function registerTargetsGuidance(ctx: Context): void {
  ctx.inject(['systemPrompt'], (scope) => {
    scope.systemPrompt.section({
      name: TARGETS_SECTION_NAME,
      order: TARGETS_PROMPT_ORDER,
      // Prose, not a template: an unknown `{{` in a section's text makes
      // assembly throw inside the agent step, where nothing catches it.
      interpolate: false,
      // Silent when the tools are absent, which happens when another plugin has
      // restricted this agent's toolset: guidance about a call the model cannot
      // make invites it to try one. The rendering scope is passed through
      // because a tool restricted away for *this* agent is exactly the case this
      // guard exists to catch — an unscoped lookup would still find the global
      // registration and announce it.
      text: ({ scope: renderScope }) =>
        REQUIRED_TOOLS.every(name => ctx.tools.get(name, renderScope) !== undefined)
          ? TARGETS_GUIDANCE
          : '',
    })
  })
}