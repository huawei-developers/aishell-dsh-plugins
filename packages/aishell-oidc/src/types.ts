/**
 * The types that cross this package's boundary.
 *
 * @module @huaweidevtools/aishell-dsh-oidc/types
 */

/**
 * One signed-in person.
 *
 * **This is the identity of the person using AI Shell, and it has nothing to
 * do with any target.** It grants no cloud permission: a record's actor is
 * attribution, not authority.
 */
export interface Identity {
  /** The issuer's stable subject identifier. */
  readonly subject: string
  /** The issuer this identity was minted by. */
  readonly issuer: string
  readonly email?: string
  /** Display name, when the issuer publishes one. */
  readonly name?: string
  /** Group or role claims the issuer asserted. Read by nothing yet. */
  readonly groups?: readonly string[]
  /** When the session stops being honoured, in milliseconds. */
  readonly expiresAt: number
}