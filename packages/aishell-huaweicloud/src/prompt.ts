/**
 * What the model reads that is specific to Huawei Cloud.
 *
 * ## Why this is a module of its own
 *
 * The text and the mechanism that delivers it belong together. Split across
 * `index.ts` — a string in one place, the `systemPrompt.section()` call in
 * another — the only way to see what the model reads is to read both files.
 *
 * ## What belongs here, and what belongs in the framework's section
 *
 * The framework that owns `targets_*` says how those calls work: list first, a
 * name is learned rather than invented, a channel is opened before an operation
 * runs on it. None of that is repeated here.
 *
 * What is here is what an operator of a Huawei Cloud account knows and no other
 * account's tools can say: which of this account's own calls answer which
 * question, what a network that does not route looks like from the API, and
 * which facts make a deployment illegal or a bill surprising. A tool's own
 * description answers "what does calling this do"; this answers "which question
 * comes next", and the two must not restate each other.
 *
 * ## The blocks
 *
 * - **Deployment.** Getting something that does not exist yet into the account.
 * - **Filing.** What mainland China's law requires before a site may serve
 *   traffic. It follows deployment because it is the step a mainland deployment
 *   cannot skip: the site cannot go live until the filing is through, so a
 *   person choosing a region needs this next.
 * - **Operations.** Looking after what is already there.
 *
 * They read in the order a person meets them, though a conversation may start
 * at any of them.
 *
 * @module @huaweidevtools/aishell-dsh-huaweicloud/prompt
 */

import type { Context } from '@deepseek-ai/cordis'
// Type-only and seemingly empty, but load-bearing: the declaration merge that
// puts `systemPrompt` on `Context` lives in this module.
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'

/** Where the first block of this cloud's guidance sits among the assembled sections. */
export const CLOUD_GUIDANCE_ORDER = 120

/** The section naming deployment on Huawei Cloud. */
export const DEPLOYMENT_SECTION_NAME = 'aishell:huaweicloud-deployment'

/** The section naming the filing a mainland deployment needs before it can go live. */
export const FILING_SECTION_NAME = 'aishell:huaweicloud-filing'

/** The section naming operation of a Huawei Cloud account. */
export const OPERATIONS_SECTION_NAME = 'aishell:huaweicloud-operations'

/** What putting something new into the account takes. */
const DEPLOYMENT = `Deploying on Huawei Cloud.

**Know the account before designing for it.** An account that already runs a network decides most of a design: what can be reused, what must not collide, which regions the account actually has a presence in. Find that out first — a configuration file cannot tell you what exists.

**A price is part of the specification, not a footnote to it.** Quote what the plan will actually contain, and treat a resource that could not be priced as unknown rather than free. A figure with a missing line understates what the person will pay.

**Show the change before it is made, and name every replacement on its own.** A replacement destroys and rebuilds, so whatever was on that disk is gone. Never describe a plan as reversible.

**A change needs the person's agreement on both the specification and the cost**, not on one of them. Agreement to the shape of a deployment is not agreement to its bill.

**Adopting an existing resource does not check that the block matches it.** An import records what the cloud holds; a plan straight afterwards is the only thing that says whether applying would change something the person asked to leave alone.

**The configuration is yours to write; its credential is not.** An access key never appears in a configuration file. The key pair belongs to the target, and the tools are handed it from there.

**Check the filing rule before choosing a region.** A site served from mainland China has a legal precondition that no configuration satisfies and that takes weeks to meet. Where the person has nothing filed, a server outside the mainland is often the answer — see the filing section before committing to a region.`

/** What looking after an account that already runs something takes. */
const OPERATIONS = `Operating a Huawei Cloud account.

**Start from what exists, and start cheap.** The account's own inventory answers every service and every region in one request; a per-service listing answers one region in detail and is also what makes those resources nameable. Reading is always available, including in an account left read-only, and it is usually enough to find the answer.

**A resource that cannot be reached is usually a question about the network.** Before changing anything, read: the account's VPCs, their subnets, their route tables and their security groups each answer over the API, and a route table tells you whether two networks can see each other at all. The inventory does not model this; the VPC API does.

**A failed connection says where it stopped, and each place has its own repair.** An address that cannot be dialled is a network question; a missing credential for a hop is a secret to supply; a far side that does not speak what the route claims is the route's own description being wrong. Read the refusal before acting on it, because only the first is usually about the network.

**Repairing is a change, and a change is the person's decision.** Connecting two networks, adding a route, opening a rule, restarting a machine — each needs write access on that target. An account left read-only refuses and says where a person can allow writing. Do not look for a different call that reaches the same repair, and do not describe a repair as done before it is allowed.

**Say what a change affects, not only what it targets.** A security group rule applies to everything in that group, and one opened to the world is open to the world. A route changes where every resource in its table sends traffic. Name the scope.
`

/** What mainland China requires before a site may serve traffic. */
const FILING = `Filing a site hosted in mainland China.

**This is law, not a provider policy.** Under 《互联网信息服务管理办法》, a site or app served from a mainland node must be filed (备案) before it serves anything, and must carry the ICP filing number the communications administration issues. There is no configuration that substitutes for it.

**What triggers it is where the server is.** A website, app or service served from a mainland node needs filing, whatever it is called and however it is addressed. A server outside mainland China — Hong Kong among them — needs no filing for this reason.

**A domain cannot be filed on its own.** Filing is submitted through the provider whose mainland server hosts the site, and a server has to exist first. That ordering is the first thing to plan: the site cannot go live before the filing, and the filing cannot start before the server.

**A domain filed through another provider still needs work here.** Moving a mainland site to this account means filing a change of access provider (新增接入) before the site answers again; an existing filing elsewhere does not cover the new host.

**What a person has to supply.** A verified Huawei Cloud account, a domain registered to the filing subject, a mainland server bought for the purpose, and identity and organisation documents. Individual provinces add their own requirements — who may be the responsible person, which documents, how many domains one order may add — so the filing console is where the specific case is answered.

**It takes weeks, and nothing technical shortens it.** So when a person has nothing filed yet and the site does not depend on a mainland audience, put it on a server outside mainland China — Hong Kong, for instance — rather than starting a filing they did not plan for. Say what the choice costs them: latency for mainland visitors, and data that leaves the mainland. When the site does need to be in the mainland, say the filing has to come first and takes weeks.

**The reference is kept with the account's documentation.** The provider publishes the filing handbook at https://support.huaweicloud.com/icp/llms.txt, including each province's requirements; read it for a case these notes do not settle rather than answering from memory.`

/** Whether one block's calls are all reachable from this render. */
function blockApplies(
  tools: readonly string[],
  present: (name: string) => boolean,
): boolean {
  return tools.every(name => present(name))
}

/**
 * Register the guidance.
 *
 * **One section per task, so each can be dropped on its own.** An agent allowed
 * to look at an account but not to write in it still needs the operations text,
 * and a single section carrying everything would either show guidance it cannot
 * act on or hide guidance it can.
 *
 * Deferred behind `ctx.inject` rather than declared in this plugin's own
 * `inject`: the guidance is an enhancement, and a deployment without a system
 * prompt should lose it rather than fail to mount.
 *
 * @param ctx - host context.
 */
export function registerCloudGuidance(ctx: Context): void {
  ctx.inject(['systemPrompt'], (scope) => {
    const present = (renderScope: object | undefined) => (name: string): boolean =>
      ctx.tools.get(name, renderScope) !== undefined
    scope.systemPrompt.section({
      name: DEPLOYMENT_SECTION_NAME,
      order: CLOUD_GUIDANCE_ORDER,
      // Prose, not a template: an unknown `{{` in a section's text makes
      // assembly throw inside the agent step, where nothing catches it.
      interpolate: false,
      text: ({ scope: renderScope }) =>
        blockApplies(['aishell__targets_run', 'aishell__target_credential'], present(renderScope))
          ? DEPLOYMENT
          : '',
    })
    // **The filing comes before operation, because it is a condition of getting
    // a site live at all.** Reading it after the reading about fixing a running
    // system puts a prerequisite where it is already too late to plan for.
    //
    // It names no tool: a person reads it whether or not they own a server yet,
    // which is exactly when it is worth reading. So it is not conditioned on
    // anything.
    scope.systemPrompt.section({
      name: FILING_SECTION_NAME,
      order: CLOUD_GUIDANCE_ORDER + 1,
      interpolate: false,
      text: FILING,
    })
    scope.systemPrompt.section({
      name: OPERATIONS_SECTION_NAME,
      order: CLOUD_GUIDANCE_ORDER + 2,
      interpolate: false,
      text: ({ scope: renderScope }) =>
        blockApplies(['aishell__targets_run', 'aishell__targets_connect'], present(renderScope))
          ? OPERATIONS
          : '',
    })
  })
}