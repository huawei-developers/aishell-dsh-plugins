/**
 * The generic credential form's contract: a Host request a person answers with a
 * value.
 *
 * ## Why an event and not a settings field
 *
 * The AK/SK card learns of a request by watching a volatile settings field, which
 * works because there is one form and one question. A credential form is not like
 * that: any connector may ask, for any fields, and the answer is a value rather
 * than "done". A waterfall event carries exactly that — a request with a lifetime,
 * and an answer that comes back to whoever asked.
 *
 * ## Why the value never rides the request
 *
 * `CredentialFormRequest` carries the **schema**, which is public: it is what the
 * connector declared and what the page draws. It never carries a value. The answer
 * travels back on the waterfall's promise, which the asker holds — so nothing
 * secret crosses a channel a browser can read, and the form's own submit path is
 * the only place a secret exists in the page at all.
 *
 * ## Why `signal`
 *
 * A tool call can be cancelled — the turn is stopped, the session is disposed. The
 * request has to know that, or a card stays on screen for a question nobody is
 * waiting on any more. `AbortSignal` is the host's own shape for it, and its
 * absence means "this request has no deadline".
 *
 * @module @huaweidevtools/aishell-dsh-client-credentials/credential-request
 */

/**
 * One question a person answers by filling fields.
 *
 * The fields come from a connector's `Enrollment.form.schema`, which is a
 * serialized schemastery object. The form rehydrates it with the host's own
 * `settingsSchema.rehydrate` rather than parsing the envelope itself — the host
 * already owns that format.
 */
export interface CredentialFormRequest {
  /** Which conversation can answer. The card renders in this session's composer. */
  readonly sessionId: string
  /** What the person is being asked for, already localized by the asker. */
  readonly title: string
  /**
   * The fields, as `schema.toJSON()` produced them.
   *
   * Public by construction: it is a declaration, not a credential.
   */
  readonly schema: unknown
  /**
   * Which fields each choice hides, when the form asks one of two ways in.
   *
   * **A declaration, exactly like the schema beside it** — so it crosses the
   * same boundary and for the same reason. A serialized schema describes one
   * node at a time and cannot say that picking `password` makes `privateKey`
   * unnecessary; the connector states that link here, and the form draws only
   * the fields the choice asks for.
   */
  readonly hidesWhen?: Readonly<Record<string, readonly string[]>>
  /**
   * Why the previous answer was refused, when this request is a second ask.
   *
   * **The refusal belongs against the fields that produced it.** A connector's
   * `parse` decides whether an answer is a credential, and a card that closed on
   * a refusal left the person with nothing to read while the row still said no
   * credential. Carrying the sentence back here is what turns that into a form
   * they can correct.
   */
  readonly error?: string
  /**
   * Cancelled when the asker stops waiting — the turn ended, the call was
   * aborted, the session went away.
   */
  readonly signal?: AbortSignal
}

/**
 * What came back.
 *
 * `submitted` carries the value because the asker is the one that stores it: this
 * package has no idea which system the fields belong to, and a form that wrote to
 * a store itself would be a second answer to "where does a credential live".
 */
export type CredentialFormAnswer =
  /** The person filled the fields and accepted them. */
  | { readonly kind: 'submitted'; readonly value: Record<string, unknown> }
  /** The person declined. */
  | { readonly kind: 'cancelled' }
  /**
   * Nobody could be asked: no browser half, or the request could not be shown.
   *
   * **The browser never sends this.** It is the Host's own answer for an
   * AIShell instance where no form can appear — a fact only the Host can establish,
   * because only it knows whether anything is listening.
   */
  | { readonly kind: 'unavailable' }

/**
 * What a browser can answer with.
 *
 * `unavailable` is excluded: it is the Host's conclusion about the AIShell instance,
 * not a decision a person makes. A form that could not show itself never asks
 * the browser anything.
 */
export type BrowserCredentialFormAnswer =
  | { readonly kind: 'submitted'; readonly value: Record<string, unknown> }
  | { readonly kind: 'cancelled' }

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Ask composed answerers for one filled form. Return an answer to claim the
     * request, or call `next()` to delegate.
     *
     * **Waterfall**, like `approval/request`: an AIShell instance with no credential UI
     * mounted reaches the end of the chain and answers `unavailable`, which is a
     * fact the asker can report rather than a hang.
     *
     * @param req - the fields and the lifetime.
     * @mode waterfall
     */
    'aishell/credential-request'(
      req: CredentialFormRequest,
      next: () => Promise<CredentialFormAnswer>,
    ): Promise<CredentialFormAnswer>
    /**
     * Bring the open form back to the front.
     *
     * **A repeated request is a person asking to see the card again**, not a
     * request for a second one. The framework emits this rather than opening a
     * second collection, and the party that drew the form is the only one that
     * can focus it.
     *
     * Declared here beside the request for the same reason that one is: the two
     * packages do not import each other, and this block is the whole interface
     * between them.
     *
     * @mode emit
     */
    'aishell/credential-reveal'(request: { readonly sessionId: string }): void
  }
}