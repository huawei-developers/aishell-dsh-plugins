/**
 * How AI Shell works — the product's own handbook, for the model to answer
 * from rather than guess at.
 *
 * ## Why a handbook at all
 *
 * Every other prompt contribution in this repo answers "what can I do": the
 * tool descriptions, the deployment workflow, the sandbox tier. None of them
 * answers "how does this product behave", which is what a user asks when they
 * want to report a problem or wonder why something was refused. A model
 * without that knowledge either invents an answer — naming a menu item that
 * does not exist — or says it does not know, which is worse than the truth for
 * a fact this stable.
 *
 * ## Why the text is a list of topics
 *
 * Each topic is one question a user can ask, answered on its own, under its own
 * heading, and nothing in the text counts them. Growth is therefore an append:
 * a new capability becomes a new heading, and no existing sentence has to be
 * rewritten to accommodate it. A preamble that stated how many topics there
 * are would make every addition an edit to the line introducing all of them,
 * which is the one part of this file that has to stay true as it grows.
 *
 * ## Why the UI facts are stated as facts
 *
 * The model is told where a control lives so it can *tell the user*, not so it
 * can transcribe this text. A hotel-desk answer — "the panel named 环境, in the
 * sidebar, and the row's trailing switch" — is useful; pasting this section's
 * prose into a reply is not, and would leak the handbook's shape to someone who
 * only wanted one fact. The section says so explicitly.
 *
 * ## Why a section and not a runtime context
 *
 * Everything here is true for the life of the process: where a control lives,
 * what the tier governs. `context()` exists for facts that flip — the
 * read-only policy uses it for exactly that reason — and a constant belongs in
 * a section, where it costs nothing to re-render.
 *
 * @module @huaweidevtools/aishell-dsh-handbook/prompt
 */

import type { Context } from '@deepseek-ai/cordis'
// Type-only and seemingly empty, but load-bearing: the declaration merge that
// puts `systemPrompt` on `Context` lives in this module, and TypeScript only
// applies a merge it was made to read. Drop this import and `scope.systemPrompt`
// below stops compiling.
import type {} from '@deepseek-ai/dsh-system-prompt'

/**
 * Position of the handbook in the assembled prompt.
 *
 * A number because the framework's placement table is closed:
 * `PromptSectionOrderName` is `keyof` a fixed constant, and no entry names
 * product background. The Huawei Cloud documentation pointer resolves its own
 * position the same way, one step ahead of this one.
 *
 * 110 puts this immediately after that pointer (100), both inside the gap the
 * table leaves between the persona prefix (0) and the first policy (500). The
 * two are one band: read where to look things up, then how this product
 * behaves, then what you are asked to reason about.
 */
export const HANDBOOK_ORDER = 110

/** Name this contribution registers under; unique across the assembled prompt. */
export const HANDBOOK_SECTION_NAME = 'aishell:handbook'

/**
 * What the model reads.
 *
 * Written in English like every other host-side prompt string in this repo. The
 * model relays it in the user's language; the source does not need to change
 * language to do that.
 *
 * UI names appear as the shell renders them in English, with the Chinese label
 * beside it where the two differ — a model telling a Chinese user where a
 * button is needs the label that user will actually see, and vice versa.
 */
export const HANDBOOK = `# AI Shell handbook

How AI Shell behaves, as facts to answer from. This is background, not instruction: use it to tell the user what to do or why something happened. Do not paste or paraphrase this section's structure into a reply — answer the user's actual question.

## Environments

An **environment** is one system this conversation may act on — a cloud account,
a cluster, a host. The agent reaches what an environment holds through the
aishell__targets_* calls.

**The permission is per environment, per conversation.** Each environment has its
own answer in this conversation, and the same environment can be read-only here
and writable in another conversation. It decides whether the agent may change
that environment: read a database, create a resource, restart a host.

**Where it is.** The **Environments** panel（环境）, in the sidebar. Each row is one
environment, and the permission control sits on the row's trailing edge with
three stops: 只读 (Read-only), 授权写 (Approved write), 自主写 (Autonomous write).
Only a person can move it; no tool takes it as an argument. A move takes effect
immediately, and it holds for this conversation only. The tier is not stored
with the environment: a new conversation starts at the AIShell instance's own
default, so a person who widened one conversation and later finds writes
refused in a new one has not lost a setting — that conversation has simply
never had one.

**When a write is refused.** The refusal names the environment, the operation
that did not run, and that environment's row as where a person allows writing.
Say that, and stop: never look for another call, another route or another target
that reaches the same change.

If a person cannot find the control, name the panel（环境, in the sidebar）and the
row by the environment's own name. There is no separate "permission settings"
page in this UI.

## Extending the agent

The agent's abilities are the plugins AIShell has mounted. A user who wants a capability that is missing installs a DSH-compatible plugin into their profile; it contributes its tools, prompt sections and UI in the same way AI Shell's own plugins do. There is no in-conversation way to add one, so a request for a new ability is answered by saying what to install, not by improvising the capability locally.`

/**
 * Register the handbook section.
 *
 * Deferred behind `ctx.inject` rather than declared in this plugin's own
 * `inject`: the handbook is an enhancement, and an AIShell instance without a system
 * prompt should lose it rather than fail to mount.
 *
 * @param ctx - host context.
 */
export function registerHandbook(ctx: Context): void {
  ctx.inject(['systemPrompt'], (scope) => {
    scope.systemPrompt.section({
      name: HANDBOOK_SECTION_NAME,
      order: HANDBOOK_ORDER,
      // Prose, not a template. `renderPrompt` interpolates a section's text by
      // default, and a text carrying a `{{` that is not a known variable makes
      // assembly throw — inside the agent step, where nothing catches it and
      // the turn dies. Nothing in this text is a variable, so the scan is
      // switched off rather than left to luck.
      interpolate: false,
      text: HANDBOOK,
    })
  })
}