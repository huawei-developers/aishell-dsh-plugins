/**
 * The service this plugin provides: who the browser is signed in as.
 *
 * ## What it is for
 *
 * One caller: the audit trail reads `identity()` to name the actor on a
 * record. Reaching a target is not on the list — that is the target's own
 * credential, and it works whether anybody has signed in or not. Signing in
 * and out happen on the routes this package mounts, not through a call here.
 *
 * ## Why `identity()` is synchronous
 *
 * It is read while a record is being written, and a record that had to wait on
 * a network round trip would hold the operation behind it. The reader is a
 * closure over the plugin's own state, so the answer is available without
 * awaiting anything.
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

/**
 * The service class, so `ctx.oidc` is a real Cordis service and not a shape.
 *
 * It holds no cookie, no key and no flow: the reader is handed in at
 * construction, so a surface that only wants the actor cannot reach anything
 * that would let it mint a session.
 */
export class Oidc extends Service {
  /**
   * @param ctx - the context that owns the service and withdraws it on unload.
   * @param read - the plugin's current identity, read at each call.
   */
  constructor(ctx: Context, private readonly read: () => Identity | undefined) {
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
}

export default Oidc