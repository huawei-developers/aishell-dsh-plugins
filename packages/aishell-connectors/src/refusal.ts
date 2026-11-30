/**
 * The refusals this framework throws, and the one code space they share.
 *
 * ## Why a `HarnessError` subclass
 *
 * The host routes on `code`: `dsh-tools`' `errorInfo` keeps `{ name, code }` only
 * for an `instanceof HarnessError`. A plain `Error` reaches the model as text
 * alone, and a caller wanting to branch on *why* has to parse the sentence — the
 * one thing the host forbids. The host's own pipeline answers:
 *
 * ```
 * HarnessError subclass → { isError: true, error: { message, info: { name, code } } }
 * plain Error           → { isError: true, error: { message } }        ← no code
 * ```
 *
 * ## One type, not one per connector
 *
 * A connector throwing its own class would be a second thing to catch: the
 * framework would need both arms everywhere it handles a refusal.
 *
 * ## The set is closed
 *
 * A code is a contract with whatever reads it. A code invented at a call site is
 * a second vocabulary for the same refusals, and the day somebody renames one,
 * the readers matching the old name silently stop matching.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/refusal
 */

import { HarnessError } from '@deepseek-ai/dsh-error'

/**
 * Every refusal this framework produces.
 *
 * Grouped by what the reader has to do about it, because that is what the model
 * branches on.
 */
export type ToolRefusalCode =
  // The caller named something that is not there.
  | 'UNKNOWN_TARGET'
  /** A label another target already holds, when the caller asked to create. */
  | 'LABEL_TAKEN'
  | 'UNKNOWN_RESOURCE'
  | 'UNKNOWN_OPERATION'
  /**
   * This framework failed, and the caller did nothing wrong.
   *
   * **Not `UNKNOWN_OPERATION`.** That code means "no endpoint is named so", so
   * reusing it for a framework failure reports a disk that filled, a store that
   * threw and a connector's own bug all as "you called something that does not
   * exist" — the one diagnosis nobody can act on, and one that hides a real
   * defect behind a protocol mistake.
   */
  | 'INTERNAL'
  | 'HANDLE_NOT_FOUND'
  | 'HANDLE_FOREIGN'
  /**
   * The channel is mid-operation and the operation cannot overlap.
   *
   * The call did not run and nothing is wrong with it: a connector declared
   * `concurrent: false` for this operation because the state it holds — a cursor,
   * an open transaction — does not survive a second call on the same connection.
   * A refusal rather than a failure, because the model's next step is a move it
   * can make, not a defect to investigate.
   */
  | 'HANDLE_BUSY'
  // AI Shell cannot do this yet, and a person or an install fixes it.
  | 'CONNECTOR_NOT_INSTALLED'
  | 'NO_TRANSPORT'
  | 'NO_PROTOCOL'
  /**
   * This connector has no way to collect the value at all.
   *
   * **Not `NO_CREDENTIAL`.** That code's remedy is "ask the person for one", and
   * asking is precisely what cannot happen: the connector declares no form
   * enrollment, or no form UI is mounted to draw one. These reach the model as
   * `NO_CREDENTIAL`, so it calls the credential tool again and gets the
   * same refusal — a loop with no exit, and the real remedy (install a connector
   * with a form, or mount the form UI) never named.
   */
  | 'NO_ENROLLMENT'
  | 'NO_CREDENTIAL'
  /**
   * The credential store refused the write, or a connector accepted no value.
   *
   * **Not `NO_CREDENTIAL`.** That code's contract is "ask the person for one",
   * and every one of them names the credential tool. A store that cannot be
   * written is a different fact with a different remedy — retrying the form
   * re-collects the same value and fails the same way. `write-failed`
   * was folded into `NO_CREDENTIAL`, so a full disk reached the model as "no
   * credential is stored" and sent it round the same loop it had just come from.
   */
  | 'CREDENTIAL_WRITE_FAILED'
  | 'CREDENTIAL_REJECTED'
  /**
   * The system understood the request and refused it on policy.
   *
   * **Not `CREDENTIAL_REJECTED`.** That code's remedy is "replace the key", and
   * a 403 often means the key is fine and this principal, project or host is not
   * allowed: measured against a real OBS bucket, a request to the wrong domain
   * form answers `403 VirtualHostDomainRequired`, which says to fix the URL — and
   * reporting it as a refused credential sent the model to ask a person to
   * replace a key that worked.
   *
   * The message quotes the system's own reason, which is the only thing that
   * distinguishes a missing IAM policy from a wrong region.
   */
  | 'FORBIDDEN'
  | 'NO_ENDPOINT'
  | 'PROTOCOL_MISMATCH'
  // This session may not.
  | 'READ_ONLY'
  /**
   * The person closed the form without answering.
   *
   * A refusal, because the call did not run and the model must not retry it
   * blindly — the next step is to ask the person, not to call again.
   */
  | 'CANCELLED'
  // A route the service would not accept.
  | 'ROUTE_HOP'
  | 'ROUTE_RESOURCE'
  | 'ROUTE_PROTOCOL'
  | 'ROUTE_CYCLE'
  | 'SERVICE_ROUTE'

/**
 * A refusal the model can act on.
 *
 * The `message` is for the model and carries the next step; the `code` is for
 * code and is never parsed. A refusal whose message does not name a remedy the
 * model can invoke is the refusal-with-no-next-step this design exists to
 * prevent — so every `NO_CREDENTIAL` names the credential tool, and every
 * `NO_TRANSPORT` names the route.
 */
export class ToolRefusal extends HarnessError {
  constructor(code: ToolRefusalCode, message: string) {
    super(message, code)
  }
}

/**
 * Whether an unknown thrown value is a refusal, so a caller that has to let one
 * through can tell it from a connector's own failure.
 *
 * A connector's own throw reaches the model as text: it is a failure of that
 * system, not a statement about AI Shell, and turning it into a refusal
 * would make the trail say the framework refused when the far side failed.
 */
export function isToolRefusal(value: unknown): value is ToolRefusal {
  return value instanceof ToolRefusal
}