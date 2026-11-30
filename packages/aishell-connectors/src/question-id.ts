/**
 * The id of the question that authorises one write on a target.
 *
 * ## Why it lives in a file of its own
 *
 * Two halves need it and neither may reach the other's module. The host builds
 * the request (`tools.ts`, which imports the host's tool registry); the browser
 * decides whether a pending question is its own (`client/WriteCard.tsx`, which
 * must not bundle a host module into the page). A constant shared through one
 * of them would drag the other half's dependencies in with it.
 *
 * ## Why a fixed string
 *
 * A card matches on it. A generated id would leave the browser unable to tell
 * its own request from anybody else's, which is the one thing this decides.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/question-id
 */

/** The question id that names one write authorisation. */
export const TARGET_WRITE_QUESTION = 'aishell-target-write'

/**
 * Whether one pending request is the write card's own.
 *
 * **The id is the discriminator, not the intent.** Every request this package
 * did not raise either carries another id or declares no intent at all, and the
 * id settles which one this is without reading a shape another surface also
 * uses.
 *
 * **Kept beside the id and away from the card, because this is the decision.**
 * The card is a renderer over the framework's UI primitives; the selector that
 * decides whether the card runs at all has no business depending on them, and a
 * test of the decision should not need a renderer to run.
 *
 * @param questions - the pending request's questions.
 * @returns whether this card draws it.
 */
export function isTargetWrite(questions: unknown): boolean {
  if (!Array.isArray(questions) || questions.length !== 1) return false
  const question = questions[0] as { id?: unknown } | null | undefined
  return question?.id === TARGET_WRITE_QUESTION
}
