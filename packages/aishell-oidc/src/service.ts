/**
 * The service this plugin provides: who is signed in, and what that person's
 * authorisation can reach.
 *
 * ## What it is for
 *
 * Two things, and they are deliberately different shapes:
 *
 * - `identity()` answers **who** — the audit trail names its actor with it.
 * - `accessToken()` answers **what may this AI Shell present** to a service
 *   that accepts the issuer's own authorisation.
 *
 * Reaching a target is not on the list: that is the target's own credential,
 * and it works whether anybody has signed in or not. Signing in and out happen
 * on the request paths this package answers, not through a call here.
 *
 * ## Why `identity()` is synchronous
 *
 * It is read while a record is being written, and a record that had to wait on
 * a network round trip would hold the operation behind it. The reader is a
 * closure over the plugin's own state, so the answer is available without
 * awaiting anything.
 *
 * ## Why `accessToken()` is asynchronous
 *
 * A bearer token outlives the process and has to survive a restart, so it is
 * held in the credential store and read from there — a synchronous read of a
 * durable secret is not what that store offers. It is also the only place a
 * refresh can happen, and a refresh is a network call.
 *
 * ## Why the identity is absent rather than anonymous
 *
 * An AI Shell running without a login writes records with no actor, and the
 * field is left out. A placeholder name would be a fabricated attribution,
 * which is worse than an honest gap.
 *
 * @module @huaweidevtools/aishell-dsh-oidc/service
 */

import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import type { Identity } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Who the browser is signed in as, when anybody is. */
    oidc: Oidc
  }
}

/** One bearer credential, as a caller receives it. */
export interface AccessToken {
  /** The credential itself, presented as `Authorization: Bearer <token>`. */
  readonly token: string
  /**
   * When the issuer says it stops working, in milliseconds.
   *
   * Absent when the issuer published no lifetime. A caller that needs one
   * treats absence as "unknown", not as "never expires".
   */
  readonly expiresAt?: number
}

/**
 * The service class, so `ctx.oidc` is a real Cordis service and not a shape.
 *
 * It holds no cookie, no key and no flow: the readers are handed in at
 * construction, so a surface that only wants the actor cannot reach anything
 * that would let it mint a session.
 */
export class Oidc extends Service {
  /**
   * @param ctx - the context that owns the service and withdraws it on unload.
   * @param read - the plugin's current identity, read at each call.
   * @param readToken - the stored bearer token, read at each call.
   */
  constructor(
    ctx: Context,
    private readonly read: () => Identity | undefined,
    private readonly readToken: () => Promise<AccessToken | undefined>,
  ) {
    super(ctx, 'oidc')
  }

  /**
   * The signed-in person, or `undefined` when nobody is.
   *
   * Read at record-writing time rather than captured when work started: a
   * background operation settles minutes after it began, and the person may
   * have signed out in between.
   */
  identity(): Identity | undefined {
    return this.read()
  }

  /**
   * The bearer token this AI Shell may present to the issuer's own services.
   *
   * @returns the token and its expiry, or `undefined` when nobody has signed in
   *   or the issuer granted no access token.
   */
  async accessToken(): Promise<AccessToken | undefined> {
    return await this.readToken()
  }
}

export default Oidc