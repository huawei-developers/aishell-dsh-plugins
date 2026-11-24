/**
 * The gate `terraform_apply` runs on the cost record.
 *
 * ## Two questions, both about the record's honesty
 *
 * **Was anything priced?** `cost.json` exists and carries one of three
 * answers: a quote; a statement that the plan holds nothing to charge for;
 * or — when the catalogue could not be read and the user has explicitly agreed
 * to figures from a named source — a confirmation recording that agreement.
 * A deployment with none of the three has no approved cost, and applying it
 * spends money nobody agreed to.
 *
 * An empty quote list alone is not an answer: a network of VPCs, subnets and
 * security groups has no items and costs nothing, while a deployment of
 * unpriced databases has no items and costs something nobody established. The
 * record's `nothing_billable` flag separates the first two; the confirmation
 * — written only by `recordCostConfirmation`, reached only through
 * `terraform_apply` — separates the third, and nothing else opens it.
 *
 * **Is the record current?** The record stores the digest of the configuration
 * it was priced against. This gate recomputes that digest from the files on
 * disk and refuses when they differ. A price is a property of the
 * configuration: edit a flavour, an image or a resource count and the old total
 * describes something that will not be built.
 *
 * ## What the record is now
 *
 * `cost.json` is written by `price_resources` from the BSS rating API, so every
 * figure in it came from an inquiry. It is not a form the model fills in — the
 * tool that writes it is the only writer, which is why there is no separate
 * "did you cost it" step to enforce. This gate guards the two ways a correct
 * record can still be wrong at apply time: absent, and stale.
 *
 * ## Why it does not re-price
 *
 * Re-pricing here would make apply depend on a live billing call — a rate limit
 * or a catalogue hiccup would block a deployment that was fully reviewed five
 * minutes earlier. The digest answers "was this configuration priced", which is
 * the question that matters; a price that has moved since is a difference the
 * user accepted when they approved that number.
 *
 * @module @huaweidevtools/aishell-dsh-deploy/gates/cost_gate
 */

import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { computeTfHash } from '../utils/hash.ts'

/** The file `price_resources` writes. */
const COST_FILE = 'cost.json'

/**
 * The user's agreement to figures from a source outside the rating API.
 *
 * Written only by `terraform_apply` (see `recordCostConfirmation`), after the
 * model has shown the user the figures and their source and the user has
 * explicitly agreed. It exists for one case: every billable resource fell
 * `unknown` because the price catalogue could not be read — the figures were
 * established, but by a manual inquiry or a published price page rather than by
 * the API. The source is mandatory and quoted, because "the user agreed" names
 * who stands behind the figure and the source names what they agreed TO.
 */
export interface CostConfirmation {
  /** When the user agreed. */
  readonly confirmed_at: string
  /** The source the figures came from, as the user saw it. */
  readonly source: string
}

/**
 * Whether a value is a confirmation `recordCostConfirmation` could have
 * written.
 *
 * Anything else — a bare `true`, a string, an object without both fields — is
 * not a confirmation, and the gate treats it as absent. That is the safe
 * direction: the confirmation is the one thing that can pass an unpriced
 * record, so a shape the writer would never produce cannot pass it either.
 *
 * @param value - whatever the record carries under `cost_confirmation`.
 * @returns whether the value is a written confirmation.
 */
export function isCostConfirmation(value: unknown): value is CostConfirmation {
  if (value === null || typeof value !== 'object') return false
  const confirmation = value as { confirmed_at?: unknown, source?: unknown }
  return typeof confirmation.confirmed_at === 'string' && confirmation.confirmed_at !== ''
    && typeof confirmation.source === 'string' && confirmation.source !== ''
}

/**
 * The cost record, as `price_resources` writes it.
 *
 * Only the fields the gate reads are named. The rest of the file is the record
 * of the quotes themselves, and typing all of it here would mean this module
 * knows the billing model — which it deliberately does not.
 */
interface CostRecord {
  readonly priced_at?: unknown
  readonly tf_hash?: unknown
  readonly total_monthly?: unknown
  readonly items?: unknown
  readonly unpriced?: unknown
  /**
   * Set by `price_resources` when the plan holds nothing that carries a charge
   * of its own — a network of VPCs, subnets and security groups.
   *
   * Without it the record is indistinguishable from "everything was unpriced",
   * because both have no items. That distinction decides whether an empty
   * record is an approval or a gap, so the writer states which one it is rather
   * than leaving the gate to infer it from an absence.
   */
  readonly nothing_billable?: unknown
  /** The user's agreement, when they gave one — see {@link CostConfirmation}. */
  readonly cost_confirmation?: unknown
}

/**
 * Read the cost record, or say why it is not usable.
 *
 * @param dir - the deployment workspace directory.
 * @returns the record, or a message naming the remedy.
 */
async function readCostRecord(dir: string): Promise<CostRecord> {
  let raw: string
  try {
    raw = await readFile(join(dir, COST_FILE), 'utf8')
  } catch {
    throw new Error(
      `no ${COST_FILE} in this deployment. Call price_resources — it reads the .tf and quotes `
      + 'each priceable resource against this account\'s own on-demand prices. Applying '
      + 'without a quote spends money nobody approved.',
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(
      `${COST_FILE} is not valid JSON, so the recorded cost cannot be read. `
      + 'Call price_resources again; it rewrites the file from a fresh inquiry.',
    )
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw new Error(
      `${COST_FILE} does not hold a cost record. Call price_resources to write one.`,
    )
  }
  return parsed as CostRecord
}

/**
 * Refuse an apply whose cost record is absent, empty, or stale.
 *
 * @param dir - the deployment workspace directory.
 * @throws when the record is unusable.
 */
export async function runCostGate(
  dir: string,
  hashConfiguration: (directory: string) => Promise<string> = computeTfHash,
): Promise<void> {
  const record = await readCostRecord(dir)

  const items = Array.isArray(record.items) ? record.items : []
  if (items.length === 0 && record.nothing_billable !== true) {
    // The one escape: the record classifies every billable resource as
    // `unknown` — the catalogue could not be read, not the region refusing to
    // sell — and the user has explicitly agreed to figures from a source the
    // confirmation names. `unknown` is never free and never passes on its own;
    // a confirmation this module could not have written (see
    // `isCostConfirmation`) does not pass either.
    if (!isCostConfirmation(record.cost_confirmation)) {
      throw new Error(
        `${COST_FILE} records no priced resource. price_resources found nothing it could quote `
        + '— read the unpriced entries it reported and act on the reason: a spec from a '
        + 'variable is a configuration gap to fix, an unreadable catalogue is a call failure '
        + 'to retry. When the failure is on the catalogue side and the user has explicitly '
        + 'agreed to figures from a source they trust (a manual BSS inquiry, the official '
        + 'price page), call terraform_apply with cost_confirmation naming that source — '
        + 'that records their approval and is the only way this record passes. An empty '
        + 'cost is not an approved one.',
      )
    }
  }

  if (record.priced_at === undefined) {
    throw new Error(
      `${COST_FILE} carries no inquiry timestamp, so there is no telling when its figures were `
      + 'true. Call price_resources to record a dated quote.',
    )
  }

  const recorded = typeof record.tf_hash === 'string' ? record.tf_hash : undefined
  if (recorded === undefined) {
    // The record is one `price_resources` writes, and it always writes the
    // digest. A file without one was not produced here — hand-edited, truncated,
    // or copied from elsewhere — so it names no configuration this gate can
    // check. The remedy is the same either way: quote again.
    throw new Error(
      `${COST_FILE} does not record which configuration it priced. Call price_resources to `
      + 're-quote the current .tf.',
    )
  }

  const current = await hashConfiguration(dir)
  if (current !== recorded) {
    throw new Error(
      'the .tf files changed after they were priced. The recorded total describes a '
      + 'configuration that will not be built. Call price_resources again and show the user '
      + 'the new figure before applying.',
    )
  }
}

/**
 * Write the user's cost confirmation into the record.
 *
 * Called by `terraform_apply` when its `cost_confirmation` parameter is
 * present — the tool is the writer, which is the same discipline the rest of
 * the record follows: the gate trusts `price_resources` because the model
 * cannot write `cost.json`, and it trusts a confirmation because only this
 * function, reached only through the apply tool, writes one.
 *
 * ## What it refuses
 *
 * A record that already holds priced items needs no confirmation — the gate
 * passes it on the quotes — and writing one there would let a manual source
 * read as the basis of figures the API itself produced. A record that states
 * `nothing_billable` needs none either. Both refusals keep the confirmation
 * meaning exactly one thing: the user agreed to figures nothing else could
 * establish.
 *
 * @param dir - the deployment workspace directory.
 * @param source - the source the user agreed to, quoted in their terms.
 * @throws when there is no record to confirm, or one a confirmation cannot
 *   apply to.
 */
export async function recordCostConfirmation(dir: string, source: string): Promise<void> {
  const record = await readCostRecord(dir)
  const items = Array.isArray(record.items) ? record.items : []
  if (items.length > 0) {
    throw new Error(
      `${COST_FILE} already holds ${items.length} priced resource(s), so the cost gate passes on `
      + 'those quotes and no confirmation is needed. cost_confirmation is only for a record '
      + 'where every billable resource is unpriced.',
    )
  }
  if (record.nothing_billable === true) {
    throw new Error(
      `${COST_FILE} states the plan holds nothing billable, so the cost gate passes it as a `
      + 'free deployment and no confirmation is needed.',
    )
  }
  const unpriced = Array.isArray(record.unpriced) ? record.unpriced : []
  if (unpriced.length === 0) {
    throw new Error(
      `${COST_FILE} holds no priced item and no unpriced entry either — it is not a record `
      + 'price_resources would write for this plan. Call price_resources before confirming.',
    )
  }
  // Read-modify-write rather than a rewrite: every field the writer produced
  // stays as it was, so the confirmation adds the user's agreement to the
  // record instead of replacing the record with an agreement.
  await writeFile(join(dir, COST_FILE), JSON.stringify({
    ...record,
    cost_confirmation: { confirmed_at: new Date().toISOString(), source },
  }, null, 2))
}
