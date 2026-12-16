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

/**
 * Position of the documentation pointer in the assembled prompt.
 *
 * **Ahead of this package's guidance, and that gap is deliberate.** The pointer
 * says where to read about a product; the guidance below says how to operate
 * this account. Knowing where the authority is belongs before the instructions
 * that would otherwise be answered from memory.
 *
 * A number rather than a named slot, because the framework's placement table is
 * closed: `PromptSectionOrderName` is `keyof` a fixed constant, so there is no
 * entry for product-domain background. The table leaves the gap between the
 * persona prefix (0) and the first policy (500) empty, and 100 sits inside it —
 * after the prompt has said what it is, before it asks anything of the model.
 * `aishell-handbook` follows at 110.
 */
export const HUAWEICLOUD_DOCS_ORDER = 100

/** The section naming Huawei Cloud's product documentation. */
export const DOCS_SECTION_NAME = 'aishell:huaweicloud-docs'

/** Root the documentation site is served from. */
const DOCS_ORIGIN = 'https://support.huaweicloud.com'

/**
 * One product's documentation index.
 *
 * The site's top-level index names each product's `llms.txt` as a path off the
 * same origin, so a product page is derived rather than written out again.
 *
 * @param product - the product path segment, as the index spells it.
 * @returns that product's documentation index.
 */
export const productIndexUrl = (product: string): string => `${DOCS_ORIGIN}/${product}/llms.txt`

/** The Huawei Cloud documentation index. */
export const DOCS_INDEX_URL = `${DOCS_ORIGIN}/llms.txt`

/** The billing documentation index, which carries the recharge entry. */
export const BILLING_INDEX_URL = productIndexUrl('billing')

/**
 * The Huawei Cloud account recharge page.
 *
 * Measured rather than quoted: the billing documentation says "the 总览 page or
 * the 充值 page" without giving either address, and no address is guessable from
 * the others.
 *
 * `account.huaweicloud.com` rather than `console.huaweicloud.com`: the recharge
 * route lives in the account user center. The `#/userindex/balanceRecharge`
 * fragment is the route itself — a URL without it opens the user center's
 * default page, and a fragment never reaches the server, so it survives as long
 * as the client-side router keeps the name.
 *
 * `region` is context only. A balance is account-wide, not per region, so the
 * value is what the console itself puts in the link, not a choice.
 */
export const RECHARGE_URL =
  'https://account.huaweicloud.com/usercenter/?region=cn-north-4#/userindex/balanceRecharge'

/**
 * What the model reads about the documentation.
 *
 * The last sentence carries the weight: a model asked about a product's quotas
 * or billing answers from memory unless told not to, and those numbers move
 * between releases. Naming the authority is what makes the pointer worth
 * carrying.
 */
export const DOCS_POINTER = `Huawei Cloud product documentation — for what a product is, what it supports, its quotas and limits, or its billing model — is indexed at ${DOCS_INDEX_URL}

That index lists every Huawei Cloud product by category, each entry naming the product's own llms.txt. Read it to find the product, then read that product's file for the detail. Do not answer questions about a product's capabilities or limits from memory; they change between releases, and the documentation is the authority.

## Account recharge

When a user needs to top up a Huawei Cloud account, or asks for the recharge page, the page is at a fixed address:

${RECHARGE_URL}

**Show it as a QR code, with the URL underneath as selectable text.** A code can be scanned from another device; the URL is what remains readable when it cannot be.

Two facts decide whether the account can recharge at all, and both are stated in the billing index itself — <${BILLING_INDEX_URL}>, entry 账户充值: the account must be real-name verified first, and the payment channels depend on the contracting entity. **The index line is the answer.** Open that entry only when the question goes past those two facts — which channel applies to this contracting entity, or what verification a particular account still needs.`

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

**Start from what exists.** For a question about resources — what runs somewhere, what a change would touch — the account's inventory answers every service and every region in one request, and it is the cheap first question; a per-service listing answers one region in detail and is also what makes those resources nameable. Reading is always available, including in an account left read-only, and it is usually enough to find the answer.

**The inventory says where, and the per-service listing says what you can reach.** An inventory entry carries a name and a region and no address, so nothing in it can be connected to: it is the map that tells you which region to ask. Following it with that region's list_ecs (or list_rds, list_cce) is what files the address a connection needs. A resource you found in the inventory and cannot connect to is the expected behaviour of the two answers being different, not a broken tool.

**A question about money is not a resource question, and the inventory cannot answer it.** Balance, bills and transactions are BSS, not a resource listing: the inventory will come back with services and regions that say nothing about what the account owes or has paid, which reads as an answer and is not one. Go to BSS directly for anything about balances, charges or spending.

**Read the milestones, not the ledger.** A transaction list is tens of kilobytes of detail per page, and almost all of it is hourly usage rows. What compresses it is the record's type, not its amount or its running balance: filter to the types that move money — recharge, order deduction, refund, freeze — and leave the usage rows out. Asking for "the rows where the balance changed" selects nothing, because every row carries a balance and every row changes it. Passing 'fields' is the same discipline applied to the request itself — ask for the shape of the answer, not the raw feed.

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
 * `inject`: the guidance is an enhancement, and an AIShell instance without a system
 * prompt should lose it rather than fail to mount.
 *
 * @param ctx - host context.
 */
export function registerCloudGuidance(ctx: Context): void {
  ctx.inject(['systemPrompt'], (scope) => {
    const present = (renderScope: object | undefined) => (name: string): boolean =>
      ctx.tools.get(name, renderScope) !== undefined
    // **The documentation pointer comes first, and names no tool.** Where to
    // read about a product is background the model needs before it plans
    // anything, and it is as true of an account read-only as of one being
    // written to. So it is registered unconditionally, at the order the
    // separate docs package used to take.
    scope.systemPrompt.section({
      name: DOCS_SECTION_NAME,
      order: HUAWEICLOUD_DOCS_ORDER,
      interpolate: false,
      text: DOCS_POINTER,
    })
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